/**
 * @file Потокобезопасный кэш рыночных данных в оперативной памяти (in-memory) для ускорения
 * бэктестов, Grid-Search оптимизации и портфельного симулятора, плюс бинарный поиск ставки ЦБ РФ.
 */
import { asc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  corporateEvents,
  instruments,
  marketBars,
  pitFinancials,
  strategies,
} from '../db/schema.ts';
import { CacheStatusInfo } from '../types/quant.ts';

/** Нормализованный дневной бар инструмента в кэше. */
export interface BarPoint {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  adjClose: number;
  volume: number;
  turnoverRub: number;
  openInterest: number | null;
  /** Actual quarterly FORTS contract behind a continuous futures bar, when known. */
  contractSecid?: string | null;
  isValid: boolean;
  qualityFlag: string;
}

/** Справочные метаданные инструмента в кэше. */
export interface InstrumentMeta {
  secid: string;
  name: string;
  shortName: string;
  assetType: string;
  sector: string;
  currency: string;
  lotSize: number;
  underlyingSecid: string | null;
  expiryDate: string | null;
  listingStartDate: string;
  delistingDate: string | null;
  isActive: boolean;
  avgDailyTurnoverRub: number;
}

/** Снимок фундаментальных показателей Point-in-Time без заглядывания в будущее. */
export interface PitSnapshot {
  secid: string;
  reportPeriod: string;
  standard: string;
  publicationDate: string;
  effectiveTradeDate: string;
  isRestatement: boolean;
  pe: number;
  evEbitda: number | null;
  pb: number | null;
  evSales: number | null;
  fcfYield: number | null;
  debtEbitda: number | null;
  roe: number | null;
}

/** Точка исторического ряда ключевой ставки Банка России. */
export interface KeyRatePoint {
  date: string;
  ratePct: number;
}

/** Полный снимок рыночного датасета в памяти для вычислений без повторных обращений к БД. */
export interface MarketDataset {
  version: number;
  loadedAt: string;
  cacheHit: boolean;
  allDates: string[];
  dateToIndex: Map<string, number>;
  /** MOEX-traded session calendar, excluding foreign factor-only dates. */
  moexDateToIndex?: Map<string, number>;
  instrumentsBySecid: Map<string, InstrumentMeta>;
  barsBySecid: Map<string, BarPoint[]>;
  barBySecidDate: Map<string, Map<string, BarPoint>>;
  barIdxMapBySecid: Map<string, Map<string, number>>;
  /** Intraday hourly bars, kept separate from daily series to prevent mixing horizons. */
  hourlyBarsBySecid?: Map<string, BarPoint[]>;
  hourlyBarBySecidTime?: Map<string, Map<string, BarPoint>>;
  hourlyBarIdxMapBySecid?: Map<string, Map<string, number>>;
  keyRateSeries: KeyRatePoint[];
  pitBySecid: Map<string, PitSnapshot[]>;
  eventsBySecid: Map<string, Array<{ eventType: string; exDate: string; announcementDate: string; valueNumeric: number; currency: string; description: string }>>;
  strategiesList: Array<typeof strategies.$inferSelect>;
}

let cachedDataset: MarketDataset | null = null;
let cacheVersion = 0;
let cacheLoadedAt: string | null = null;
let cacheLoadDurationMs = 0;
let cacheDailyBarsCount = 0;
let cacheHourlyBarsCount = 0;
let cacheLatestHourlyBarAt: string | null = null;
let inflightLoadPromise: Promise<MarketDataset> | null = null;

/** Сбрасывает закэшированный рыночный датасет (вызывается после синхронизации с MOEX/ЦБ). */
export function invalidateMarketCache(): void {
  cachedDataset = null;
}

/**
 * Бинарным поиском находит официальную ключевую ставку ЦБ РФ на дату `dateStr`.
 * Если дата попадает между заседаниями/точками ряда, возвращает ставку, действовавшую на тот момент.
 */
export function getKeyRateForDate(dataset: MarketDataset, dateStr: string): number | null {
  const series = dataset.keyRateSeries;
  if (!series || series.length === 0) return null;
  if (dateStr <= series[0].date) return series[0].ratePct;
  if (dateStr >= series[series.length - 1].date) return series[series.length - 1].ratePct;

  let lo = 0;
  let hi = series.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = series[mid].date;
    if (d === dateStr) return series[mid].ratePct;
    if (d < dateStr) lo = mid + 1;
    else hi = mid - 1;
  }
  return series[Math.max(0, hi)].ratePct;
}

/** True only when two dates are adjacent in the dataset's observed MOEX session calendar. */
export function areConsecutiveMarketSessions(dataset: MarketDataset, previousDate: string, currentDate: string): boolean {
  const calendar = dataset.moexDateToIndex ?? dataset.dateToIndex;
  const previousIndex = calendar.get(previousDate);
  const currentIndex = calendar.get(currentDate);
  return previousIndex !== undefined && currentIndex === previousIndex + 1;
}

/** Возвращает диагностику состояния кэша в памяти для UI и API. */
export function getMarketCacheStatus(): CacheStatusInfo {
  const keySeries = cachedDataset?.keyRateSeries ?? [];
  const latestKey = keySeries.length > 0 ? keySeries[keySeries.length - 1] : null;
  let hourlyH1PairsCount = 0;
  let hourlyH1MatchedBarsCount = 0;
  if (cachedDataset?.hourlyBarBySecidTime) {
    for (const future of cachedDataset.instrumentsBySecid.values()) {
      if (future.assetType !== 'future' || !future.underlyingSecid) continue;
      const futureTimes = cachedDataset.hourlyBarBySecidTime.get(future.secid);
      const spotTimes = cachedDataset.hourlyBarBySecidTime.get(future.underlyingSecid);
      if (!futureTimes || !spotTimes) continue;
      let matched = 0;
      const [smaller, larger] = futureTimes.size <= spotTimes.size
        ? [futureTimes, spotTimes]
        : [spotTimes, futureTimes];
      for (const timestamp of smaller.keys()) {
        if (larger.has(timestamp)) matched++;
      }
      if (matched > 0) hourlyH1PairsCount++;
      hourlyH1MatchedBarsCount += matched;
    }
  }

  return {
    warm: cachedDataset !== null,
    version: cacheVersion,
    loadedAt: cacheLoadedAt,
    loadDurationMs: cacheLoadDurationMs,
    instrumentsCount: cachedDataset ? cachedDataset.instrumentsBySecid.size : 0,
    dailyBarsCount: cachedDataset ? cacheDailyBarsCount : 0,
    hourlyBarsCount: cachedDataset ? cacheHourlyBarsCount : 0,
    hourlyH1PairsCount,
    hourlyH1MatchedBarsCount,
    latestHourlyBarAt: cachedDataset ? cacheLatestHourlyBarAt : null,
    keyRatePointsCount: keySeries.length,
    latestKeyRatePct: latestKey ? latestKey.ratePct : null,
    latestKeyRateDate: latestKey ? latestKey.date : null,
  };
}

/**
 * Загружает рыночный датасет из PostgreSQL или возвращает тёплый кэш из памяти.
 * Дедуплицирует параллельные запросы на прогрев через `inflightLoadPromise`.
 */
/** Keep the warm market cache aligned with an approved status change without reloading historical bars. */
export function updateCachedStrategyLifecycle(
  code: string,
  patch: { status: string; recommendedStatus: string; statusEvidenceExperimentCode: string | null }
): void {
  if (!cachedDataset) return;
  const strategy = cachedDataset.strategiesList.find((item) => item.code === code);
  if (!strategy) return;
  strategy.status = patch.status;
  strategy.recommendedStatus = patch.recommendedStatus;
  strategy.statusEvidenceExperimentCode = patch.statusEvidenceExperimentCode;
}

export async function loadMarketDataset(forceReload = false): Promise<MarketDataset> {
  if (!forceReload && cachedDataset) {
    return { ...cachedDataset, cacheHit: true };
  }

  if (!forceReload && inflightLoadPromise) {
    return inflightLoadPromise;
  }

  const startMs = Date.now();
  const loadPromise = (async (): Promise<MarketDataset> => {
    const [instRows, barRows, hourlyRows, pitRows, eventRows, stratRows] = await Promise.all([
      db.select().from(instruments),
      db.select().from(marketBars).where(eq(marketBars.timeframe, '1d')).orderBy(asc(marketBars.tradeDate)),
      db.select().from(marketBars).where(eq(marketBars.timeframe, '1h')).orderBy(asc(marketBars.tradeDate)),
      db.select().from(pitFinancials).orderBy(asc(pitFinancials.effectiveTradeDate)),
      db.select().from(corporateEvents).orderBy(asc(corporateEvents.exDate)),
      db.select().from(strategies),
    ]);

    const instrumentsBySecid = new Map<string, InstrumentMeta>();
    for (const r of instRows) {
      instrumentsBySecid.set(r.secid, r);
    }

    const dateSet = new Set<string>();
    const moexDateSet = new Set<string>();
    const barsBySecid = new Map<string, BarPoint[]>();
    const barBySecidDate = new Map<string, Map<string, BarPoint>>();
    const barIdxMapBySecid = new Map<string, Map<string, number>>();
    const keyRateSeries: KeyRatePoint[] = [];
    const hourlyBarsBySecid = new Map<string, BarPoint[]>();
    const hourlyBarBySecidTime = new Map<string, Map<string, BarPoint>>();
    const hourlyBarIdxMapBySecid = new Map<string, Map<string, number>>();

    for (const b of barRows) {
      if (b.secid === 'KEYRATE') {
        keyRateSeries.push({ date: b.tradeDate, ratePct: b.close });
      } else {
        dateSet.add(b.tradeDate);
        const assetType = instrumentsBySecid.get(b.secid)?.assetType;
        if (assetType === 'stock' || assetType === 'pref' || assetType === 'future' || assetType === 'index') {
          moexDateSet.add(b.tradeDate);
        }
      }

      if (!barsBySecid.has(b.secid)) {
        barsBySecid.set(b.secid, []);
        barBySecidDate.set(b.secid, new Map());
        barIdxMapBySecid.set(b.secid, new Map());
      }
      const pt: BarPoint = {
        tradeDate: b.tradeDate,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        adjClose: b.adjClose,
        volume: b.volume,
        turnoverRub: b.turnoverRub,
        openInterest: b.openInterest,
        contractSecid: b.contractSecid ?? null,
        isValid: b.isValid,
        qualityFlag: b.qualityFlag,
      };
      const arr = barsBySecid.get(b.secid)!;
      const idx = arr.length;
      arr.push(pt);
      barBySecidDate.get(b.secid)!.set(b.tradeDate, pt);
      barIdxMapBySecid.get(b.secid)!.set(b.tradeDate, idx);
    }

    for (const b of hourlyRows) {
      if (!hourlyBarsBySecid.has(b.secid)) {
        hourlyBarsBySecid.set(b.secid, []);
        hourlyBarBySecidTime.set(b.secid, new Map());
        hourlyBarIdxMapBySecid.set(b.secid, new Map());
      }
      const point: BarPoint = {
        tradeDate: b.tradeDate,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        adjClose: b.adjClose,
        volume: b.volume,
        turnoverRub: b.turnoverRub,
        openInterest: b.openInterest,
        contractSecid: b.contractSecid ?? null,
        isValid: b.isValid,
        qualityFlag: b.qualityFlag,
      };
      const series = hourlyBarsBySecid.get(b.secid)!;
      const index = series.length;
      series.push(point);
      hourlyBarBySecidTime.get(b.secid)!.set(b.tradeDate, point);
      hourlyBarIdxMapBySecid.get(b.secid)!.set(b.tradeDate, index);
    }

    const allDates = Array.from(dateSet).sort();
    const dateToIndex = new Map<string, number>();
    allDates.forEach((d, idx) => dateToIndex.set(d, idx));
    const moexDates = Array.from(moexDateSet).sort();
    const moexDateToIndex = new Map<string, number>();
    moexDates.forEach((d, idx) => moexDateToIndex.set(d, idx));

    const pitBySecid = new Map<string, PitSnapshot[]>();
    for (const p of pitRows) {
      if (!pitBySecid.has(p.secid)) pitBySecid.set(p.secid, []);
      pitBySecid.get(p.secid)!.push(p);
    }

    const eventsBySecid = new Map<
      string,
      Array<{ eventType: string; exDate: string; announcementDate: string; valueNumeric: number; currency: string; description: string }>
    >();
    for (const ev of eventRows) {
      if (!eventsBySecid.has(ev.secid)) eventsBySecid.set(ev.secid, []);
      eventsBySecid.get(ev.secid)!.push({
        eventType: ev.eventType,
        exDate: ev.exDate,
        announcementDate: ev.announcementDate,
        valueNumeric: ev.valueNumeric,
        currency: ev.currency,
        description: ev.description,
      });
    }

    cacheVersion += 1;
    cacheLoadedAt = new Date().toISOString();
    cacheLoadDurationMs = Date.now() - startMs;
    cacheDailyBarsCount = barRows.length;
    cacheHourlyBarsCount = hourlyRows.length;
    cacheLatestHourlyBarAt = hourlyRows.length > 0 ? hourlyRows[hourlyRows.length - 1].tradeDate : null;

    const dataset: MarketDataset = {
      version: cacheVersion,
      loadedAt: cacheLoadedAt,
      cacheHit: false,
      allDates,
      dateToIndex,
      moexDateToIndex,
      instrumentsBySecid,
      barsBySecid,
      barBySecidDate,
      barIdxMapBySecid,
      hourlyBarsBySecid,
      hourlyBarBySecidTime,
      hourlyBarIdxMapBySecid,
      keyRateSeries,
      pitBySecid,
      eventsBySecid,
      strategiesList: stratRows,
    };

    cachedDataset = dataset;
    return dataset;
  })();

  inflightLoadPromise = loadPromise;
  try {
    return await loadPromise;
  } finally {
    if (inflightLoadPromise === loadPromise) {
      inflightLoadPromise = null;
    }
  }
}
