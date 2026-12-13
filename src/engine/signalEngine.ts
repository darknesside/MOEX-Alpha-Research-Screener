/**
 * @file Движок генерации торговых сигналов по стратегиям H1–H7:
 * базис акция/фьючерс (H1), секторная реверсия (H2), сырьевые/валютные факторы (H3),
 * Point-in-Time оценка P/E (H4), закрытые гипотезы (H5/H6) и парный трейдинг (H7).
 */
import { PairUniverseMode, SignalDirection, StrategyParamSchema } from '../types/quant.ts';
import { H7_PAIR_DEFINITIONS } from './h7Pairs.ts';
import { engleGrangerAdf, estimateOuHalfLife, fitLevelHedgeRatio } from './h7Statistics.ts';
import { deduplicateH4PitSnapshots, getH4PitPeriodFrequency } from './h4EarningsSensitivity.ts';
import {
  calculateH1DividendAdjustedFairBasis,
  getKnownForwardDividends,
} from './h1DividendFairValue.ts';
import { BarPoint, MarketDataset, getKeyRateForDate, areConsecutiveMarketSessions } from './marketCache.ts';
import {
  calcDaysToQuarterlyFortsExpiry,
  getNextQuarterlyFortsExpiry,
  getPrevQuarterlyFortsExpiry,
} from './moexCalendar.ts';

/** Оценённый сигнал, сформированный по закрытию торговой сессии `signalDate`. */
export interface EvaluatedSignal {
  secid: string;
  pairSecid: string | null;
  strategyCode: string;
  direction: SignalDirection;
  signalDate: string;
  signalStrength: number; // Нормализованная оценка 0..100 (не является вероятностью)
  deviationMetricName: string;
  deviationValue: number;
  closePrice: number;
  holdingDays: number;
  dataQualityFlag: 'OK' | 'Data Warning';
  turnoverRatio40d: number;
  avgTurnoverRub: number;
  atrPct: number | null;
  hedgeRatio?: number | null;
  reasonSummary: string;
  riskNotes: string[];
  paramsSnapshot: Record<string, number | string | boolean>;
}

const SECTOR_INDEX_MAP: Record<string, string> = {
  'Финансы': 'MOEXFN',
  'Нефть и газ': 'MOEXOG',
  'Металлы и добыча': 'MOEXMM',
  'Ритейл': 'MOEXCN',
  'ИТ и Телеком': 'MOEXINN',
  'Электроэнергетика': 'MOEXEU',
  'Транспорт': 'MOEXTN',
  'Химия': 'MOEXCH',
  'Недвижимость': 'IMOEX',
};

const COMMODITY_FACTOR_MAP: Record<string, string> = {
  LKOH: 'BRENT',
  ROSN: 'BRENT',
  TATN: 'BRENT',
  SNGS: 'BRENT',
  SNGSP: 'BRENT',
  BANE: 'BRENT',
  BANEP: 'BRENT',
  TRNFP: 'BRENT',
  GAZP: 'NATGAS',
  NVTK: 'NATGAS',
  PLZL: 'GOLD',
  POLY: 'GOLD',
  SELG: 'GOLD',
  UGLD: 'GOLD',
  GMKN: 'PALLADIUM',
  RUAL: 'ALUMINUM',
  ENPG: 'ALUMINUM',
  CHMF: 'COPPER',
  NLMK: 'COPPER',
  MAGN: 'COPPER',
  MTLR: 'COPPER',
  ALRS: 'GOLD',
};

function addCalendarDays(dateStr: string, days: number): string {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function getFxCloseForDate(
  fxMap: Map<string, BarPoint>,
  dateStr: string
): number | null {
  const direct = fxMap.get(dateStr);
  if (direct?.isValid && direct.close > 0) return direct.close;
  for (let shift = 1; shift <= 4; shift++) {
    const prevIso = addCalendarDays(dateStr, -shift);
    const bar = fxMap.get(prevIso);
    if (bar?.isValid && bar.close > 0) return bar.close;
  }
  return null;
}

function hasUpcomingDividendCutoff(
  dataset: MarketDataset,
  secid: string,
  dateStr: string,
  cutoffDays: number
): string | null {
  if (cutoffDays <= 0) return null;
  const events = dataset.eventsBySecid.get(secid);
  if (!events || events.length === 0) return null;
  const horizon = addCalendarDays(dateStr, cutoffDays);
  const hit = events.find(
    (ev) => ev.eventType === 'dividend' && ev.announcementDate <= dateStr && ev.exDate >= dateStr && ev.exDate <= horizon
  );
  return hit ? hit.exDate : null;
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

function stdDev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    s += d * d;
  }
  return Math.sqrt(s / (arr.length - 1));
}

function computeBetaAndCorr(x: number[], y: number[]): { beta: number; corr: number } {
  if (x.length !== y.length || x.length < 10) return { beta: 1, corr: 0 };
  const mx = mean(x);
  const my = mean(y);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const beta = vx > 1e-12 ? cov / vx : 1;
  const corr = vx > 1e-12 && vy > 1e-12 ? cov / Math.sqrt(vx * vy) : 0;
  return { beta: Math.max(-2, Math.min(3, beta)), corr };
}

/** Average turnover over the requested calendar-bar window, using valid observations only. */
export function getAvgTurnover(bars: BarPoint[], idx: number, window = 20): number {
  if (!Number.isInteger(idx) || idx < 0 || idx >= bars.length || !Number.isFinite(window) || window <= 0) {
    return 0;
  }
  const start = Math.max(0, idx - Math.floor(window) + 1);
  let sum = 0;
  let count = 0;
  for (let i = start; i <= idx; i++) {
    const bar = bars[i];
    if (!bar?.isValid || !Number.isFinite(bar.turnoverRub) || bar.turnoverRub < 0) continue;
    sum += bar.turnoverRub;
    count++;
  }
  return count > 0 ? sum / count : 0;
}

/** Current turnover divided by the mean of up to 40 prior valid observations. */
export function getTurnoverRatio40d(bars: BarPoint[], idx: number): number {
  if (!Number.isInteger(idx) || idx < 0 || idx >= bars.length) return 0;
  const current = bars[idx];
  if (!current?.isValid || !Number.isFinite(current.turnoverRub) || current.turnoverRub < 0) return 0;
  if (idx < 40) return 1.0;
  let sum = 0;
  let count = 0;
  for (let i = idx - 40; i < idx; i++) {
    const bar = bars[i];
    if (!bar?.isValid || !Number.isFinite(bar.turnoverRub) || bar.turnoverRub < 0) continue;
    sum += bar.turnoverRub;
    count++;
  }
  if (count === 0) return 0;
  const avg = sum / count;
  return avg > 0 ? current.turnoverRub / avg : 0;
}

/** Средний истинный диапазон ATR(period) в процентах от скорректированной цены закрытия. */
export function computeAtrPct(bars: BarPoint[], idx: number, period = 14): number | null {
  if (idx < period) return null;
  let trSum = 0;
  let count = 0;
  for (let i = idx - period + 1; i <= idx; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    if (!cur || !prev || cur.close <= 0 || prev.close <= 0) continue;
    const curAdj = cur.adjClose / cur.close;
    const high = cur.high * curAdj;
    const low = cur.low * curAdj;
    const prevClose = prev.adjClose;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trSum += tr;
    count++;
  }
  const curClose = bars[idx]?.adjClose ?? 0;
  if (count === 0 || curClose <= 0) return null;
  const atr = trSum / count;
  return Number(((atr / curClose) * 100).toFixed(2));
}

/** Наблюдение диагностической метрики кандидата до проверки торгового порога. */
export interface SignalDiagnosticObservation {
  strategyCode: string;
  secid: string;
  pairSecid: string | null;
  date: string;
  metricName: string;
  value: number;
  transform: 'absolute' | 'distance_from_one' | 'lower_tail' | 'identity';
}

/** Результат оценки сигналов за сессию со статистикой отсева защитных фильтров. */
export interface SignalEvaluationResult {
  signals: EvaluatedSignal[];
  diagnosticObservations: SignalDiagnosticObservation[];
  regimeFilteredCount: number;
  dividendFilteredCount: number;
  atrFilteredCount: number;
  candidateCount: number;
  validDataCount: number;
  insufficientHistoryCount: number;
  contractProvenanceFilteredCount: number;
  liquidityFilteredCount: number;
  modelDataFilteredCount: number;
  correlationFilteredCount: number;
  zScoreEvaluatedCount: number;
  thresholdPassedCount: number;
  temporalGapFilteredCount: number;
  staleFxObservationCount: number;
}

/**
 * Рассчитывает сигналы выбранной стратегии на дату `dateStr` с учётом рыночного режима (RVI),
 * дивидендной отсечки, фильтра волатильности ATR и ликвидности.
 */
export function evaluateSignalsWithStats(
  dataset: MarketDataset,
  strategyCode: string,
  params: StrategyParamSchema,
  dateStr: string
): SignalEvaluationResult {
  const signals: EvaluatedSignal[] = [];
  const diagnosticObservations: SignalDiagnosticObservation[] = [];
  const lookback = Math.max(15, params.lookbackDays);
  const zThresh = params.zScoreThreshold;
  const holdingDays = Math.max(1, params.holdingDays);
  const minTurnover = params.minTurnoverRub;
  const allowShort = params.allowShort !== false;
  const skipDivDays = params.skipDividendCutoffDays ?? 2;
  const useRegimeFilter = params.useRegimeFilter ?? false;
  const maxRvi = params.maxRviThreshold ?? 40;
  const maxAtrPct = params.maxAtrPct && params.maxAtrPct > 0 ? params.maxAtrPct : null;

  let regimeFilteredCount = 0;
  let dividendFilteredCount = 0;
  let atrFilteredCount = 0;
  let contractProvenanceFilteredCount = 0;
  let candidateCount = 0;
  let validDataCount = 0;
  let insufficientHistoryCount = 0;
  let liquidityFilteredCount = 0;
  let modelDataFilteredCount = 0;
  let correlationFilteredCount = 0;
  let zScoreEvaluatedCount = 0;
  let thresholdPassedCount = 0;
  let temporalGapFilteredCount = 0;
  let staleFxObservationCount = 0;

  // Market Regime Filter via real MOEX RVI Volatility Index
  const rviBar = dataset.barBySecidDate.get('RVI')?.get(dateStr);
  const currentRvi = rviBar?.close ?? null;
  if (useRegimeFilter && currentRvi !== null && currentRvi > maxRvi) {
    return { signals: [], diagnosticObservations, regimeFilteredCount: 1, dividendFilteredCount: 0, atrFilteredCount: 0, candidateCount: 0, validDataCount: 0, insufficientHistoryCount: 0, contractProvenanceFilteredCount: 0, liquidityFilteredCount: 0, modelDataFilteredCount: 0, correlationFilteredCount: 0, zScoreEvaluatedCount: 0, thresholdPassedCount: 0, temporalGapFilteredCount: 0, staleFxObservationCount: 0 };
  }

  // Evaluate Equities for H2, H3, H4, H5, H6
  if (strategyCode !== 'H1' && strategyCode !== 'H7') {
    const equityMetas = Array.from(dataset.instrumentsBySecid.values()).filter(
      (inst) =>
        (inst.assetType === 'stock' || inst.assetType === 'pref') &&
        inst.listingStartDate <= dateStr &&
        (!inst.delistingDate || dateStr <= inst.delistingDate)
    );

    candidateCount += equityMetas.length;

    // H2's leave-one-out sector benchmark is shared by every stock in the same
    // sector/date pair. Pre-aggregate peer contributions once, then subtract
    // the current stock's own contribution instead of rescanning every peer.
    const sectorGroups = new Map<string, typeof equityMetas>();
    if (strategyCode === 'H2') {
      for (const meta of equityMetas) {
        const group = sectorGroups.get(meta.sector) ?? [];
        group.push(meta);
        sectorGroups.set(meta.sector, group);
      }
    }
    const h2BasketAggregateCache = new Map<string, { weightedReturnSum: number; weightSum: number }>();
    const getH2BasketAggregate = (sector: string, dPrev: string, dCur: string) => {
      const cacheKey = `${sector}\\u0000${dPrev}\\u0000${dCur}\\u0000${params.benchmarkMode ?? 'equal_weight_basket'}`;
      const cached = h2BasketAggregateCache.get(cacheKey);
      if (cached) return cached;

      let weightedReturnSum = 0;
      let weightSum = 0;
      for (const peer of sectorGroups.get(sector) ?? []) {
        const peerMap = dataset.barBySecidDate.get(peer.secid);
        const peerNow = peerMap?.get(dCur);
        const peerPrev = peerMap?.get(dPrev);
        if (peerNow?.isValid && peerPrev?.isValid && peerPrev.adjClose > 0) {
          const weight = params.benchmarkMode === 'turnover_weighted_basket'
            ? Math.max(1, peerPrev.turnoverRub)
            : 1;
          weightedReturnSum += weight * (peerNow.adjClose / peerPrev.adjClose - 1);
          weightSum += weight;
        }
      }
      const aggregate = { weightedReturnSum, weightSum };
      h2BasketAggregateCache.set(cacheKey, aggregate);
      return aggregate;
    };

    for (const inst of equityMetas) {
      const dateMap = dataset.barBySecidDate.get(inst.secid);
      const barToday = dateMap?.get(dateStr);
      if (!barToday || !barToday.isValid) { modelDataFilteredCount++; continue; }
      validDataCount++;

      // Dividend ex-date guard (prevents false mean-reversion triggers on dividend gaps)
      const nearExDate = hasUpcomingDividendCutoff(dataset, inst.secid, dateStr, skipDivDays);
      if (nearExDate) {
        dividendFilteredCount++;
        continue;
      }

      const stockBars = dataset.barsBySecid.get(inst.secid) ?? [];
      const barIdx = dataset.barIdxMapBySecid.get(inst.secid)?.get(dateStr) ?? -1;
      if (barIdx < lookback + 3) { insufficientHistoryCount++; continue; }

      const atrPct = computeAtrPct(stockBars, barIdx, 14);
      if (maxAtrPct !== null && atrPct !== null && atrPct > maxAtrPct) {
        atrFilteredCount++;
        continue;
      }

      const avgTurn20 = getAvgTurnover(stockBars, barIdx, 20);
      if (avgTurn20 < minTurnover) { liquidityFilteredCount++; continue; }

      const turnoverRatio40d = getTurnoverRatio40d(stockBars, barIdx);
      const dataQualityFlag: 'OK' | 'Data Warning' =
        barToday.qualityFlag === 'DATA_WARNING' ? 'Data Warning' : 'OK';

      // --- H2: Stock vs Sector (Leave-One-Out Basket or Sector Index) ---
      if (strategyCode === 'H2') {
        // Historical point-in-time market capitalization is not available in the dataset.
        // Legacy cap-weight settings are explicitly downgraded to equal weights, never turnover weights.
        const mode =
          params.benchmarkMode === 'cap_weight_basket'
            ? 'equal_weight_basket'
            : (params.benchmarkMode ?? 'equal_weight_basket');
        const sectorMetas = sectorGroups.get(inst.sector) ?? [];
        const hasSectorPeers = sectorMetas.length > 1;
        const sectorIdxSecid = SECTOR_INDEX_MAP[inst.sector] ?? 'IMOEX';

        let stockRets: number[] = [];
        let benchRets: number[] = [];

        for (let k = barIdx - lookback + 1; k <= barIdx; k++) {
          const stockNow = stockBars[k];
          const stockPrev = stockBars[k - 1];
          if (!stockNow?.isValid || !stockPrev?.isValid || stockPrev.adjClose <= 0) {
            if (stockRets.length > 0) temporalGapFilteredCount++;
            stockRets = [];
            benchRets = [];
            continue;
          }
          const dCur = stockNow.tradeDate;
          const dPrev = stockPrev.tradeDate;
          if (!areConsecutiveMarketSessions(dataset, dPrev, dCur)) {
            temporalGapFilteredCount++;
            stockRets = [];
            benchRets = [];
            continue;
          }
          const rStock = stockNow.adjClose / stockPrev.adjClose - 1;
          let rBench: number | null = null;

          if (mode === 'sector_index' || !hasSectorPeers) {
            const idxMap = dataset.barBySecidDate.get(sectorIdxSecid);
            const b1 = idxMap?.get(dCur);
            const b0 = idxMap?.get(dPrev);
            if (b1?.isValid && b0?.isValid && b0.adjClose > 0) {
              rBench = b1.adjClose / b0.adjClose - 1;
            }
          } else {
            const aggregate = getH2BasketAggregate(inst.sector, dPrev, dCur);
            const ownWeight = mode === 'turnover_weighted_basket'
              ? Math.max(1, stockPrev.turnoverRub)
              : 1;
            const peerWeightSum = aggregate.weightSum - ownWeight;
            const peerWeightedReturnSum = aggregate.weightedReturnSum - ownWeight * rStock;
            if (peerWeightSum > 0) rBench = peerWeightedReturnSum / peerWeightSum;
          }
          // Missing benchmark observations are not zero returns: exclude the date.
          if (rBench === null || !Number.isFinite(rBench)) {
            if (stockRets.length > 0) temporalGapFilteredCount++;
            stockRets = [];
            benchRets = [];
            continue;
          }
          stockRets.push(rStock);
          benchRets.push(rBench);
        }

        const minBenchmarkObs = Math.max(15, Math.ceil(lookback * 0.8));
        if (benchRets.length < minBenchmarkObs) {
          modelDataFilteredCount++;
          continue;
        }

        const { beta, corr } = computeBetaAndCorr(benchRets, stockRets);
        const residuals = stockRets.map((r, i) => r - beta * benchRets[i]);
        const cumResiduals: number[] = [];
        for (let i = 2; i < residuals.length; i++) {
          cumResiduals.push(residuals[i] + residuals[i - 1] + residuals[i - 2]);
        }
        const latestCumRes = cumResiduals[cumResiduals.length - 1] ?? 0;
        const sd = stdDev(cumResiduals);
        const zScore = sd > 1e-6 ? (latestCumRes - mean(cumResiduals)) / sd : 0;

        zScoreEvaluatedCount++;
        diagnosticObservations.push({ strategyCode: 'H2', secid: inst.secid, pairSecid: mode === 'sector_index' ? sectorIdxSecid : `Корзина(${inst.sector})`, date: dateStr, metricName: 'Z-score остаточной доходности (3д)', value: zScore, transform: 'absolute' });

        if (Math.abs(zScore) >= zThresh) {

          thresholdPassedCount++;
          const direction: SignalDirection = zScore < 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          const strength = Math.min(99, Math.round(52 + (Math.abs(zScore) - zThresh) * 26));
          signals.push({
            secid: inst.secid,
            pairSecid: mode === 'sector_index' ? sectorIdxSecid : `Корзина(${inst.sector})`,
            strategyCode: 'H2',
            direction,
            signalDate: dateStr,
            signalStrength: strength,
            deviationMetricName: 'Z-score остаточной доходности (3д)',
            deviationValue: Number(zScore.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            atrPct,
            reasonSummary: `${inst.shortName} отклонилась от сектора «${inst.sector}» (beta=${beta.toFixed(2)}, corr=${corr.toFixed(2)}, 3д residual=${(latestCumRes * 100).toFixed(2)}%, Z=${zScore.toFixed(2)}).`,
            riskNotes: [
              `Остаточная дисперсия сектора (корр. ${corr.toFixed(2)})`,
              'Классификация сектора не Point-in-Time: исторические даты используют текущую метку сектора, возможен bias при переклассификации эмитента',
              mode === 'sector_index'
                ? 'Бенчмарк — текущий отраслевой индекс; историческая PIT-методика состава индекса отдельно не подтверждена'
                : 'Бенчмарк — равновзвешенная корзина доступных на дату бумаг; исторические веса по капитализации отсутствуют',
              direction === 'Short' ? 'Ограничения маржинального шорта и ставка РЕПО ЦБ РФ' : 'Риск корпоративных новостей по эмитенту',
              `Средний дневной оборот ${(avgTurn20 / 1e9).toFixed(2)} млрд ₽${atrPct ? ` · ATR(14): ${atrPct.toFixed(2)}%` : ''}`,
            ],
            paramsSnapshot: {
              lookbackDays: lookback,
              zScoreThreshold: zThresh,
              holdingDays,
              beta: Number(beta.toFixed(3)),
              corr: Number(corr.toFixed(3)),
              residual3dPct: Number((latestCumRes * 100).toFixed(2)),
              benchmarkMode: mode,
              sectorClassificationPIT: false,
              historicalMarketCapWeightsAvailable: false,
              ...(atrPct !== null ? { atrPct } : {}),
            },
          });
        }
      }

      // --- H3: Stock vs Commodity & FX Factors ---
      if (strategyCode === 'H3') {
        const factorSecid =
          params.factorCode && params.factorCode !== 'AUTO_EXPORT'
            ? params.factorCode
            : COMMODITY_FACTOR_MAP[inst.secid];
        if (!factorSecid) { modelDataFilteredCount++; continue; }

        const factorMap = dataset.barBySecidDate.get(factorSecid);
        const fxMap = dataset.barBySecidDate.get('USDRUB');
        if (!factorMap || !fxMap) { modelDataFilteredCount++; continue; }

        const alignedPoints: Array<{ date: string; stockAdj: number; factorClose: number; fxClose: number }> = [];
        const startIdx = Math.max(0, barIdx - lookback - 4);
        for (let k = startIdx; k <= barIdx; k++) {
          const stockPoint = stockBars[k];
          const dCur = stockPoint.tradeDate;
          const fCur = factorMap.get(dCur);
          const fxPoint = fxMap.get(dCur);
          if (!stockPoint?.isValid || !fCur?.isValid || fCur.close <= 0 || !fxPoint?.isValid || fxPoint.close <= 0 || stockPoint.adjClose <= 0) {
            if (alignedPoints.length > 0) temporalGapFilteredCount++;
            if (!fxPoint?.isValid && getFxCloseForDate(fxMap, dCur) !== null) staleFxObservationCount++;
            alignedPoints.length = 0;
            modelDataFilteredCount++;
            continue;
          }
          const previous = alignedPoints[alignedPoints.length - 1];
          if (previous && !areConsecutiveMarketSessions(dataset, previous.date, dCur)) {
            temporalGapFilteredCount++;
            alignedPoints.length = 0;
          }
          alignedPoints.push({
            date: dCur,
            stockAdj: stockPoint.adjClose,
            factorClose: fCur.close,
            fxClose: fxPoint.close,
          });
        }

        const sliceStart = Math.max(1, alignedPoints.length - lookback);
        const stockRets: number[] = [];
        const factorRubRets: number[] = [];
        for (let i = sliceStart; i < alignedPoints.length; i++) {
          const cur = alignedPoints[i];
          const prev = alignedPoints[i - 1];
          stockRets.push(cur.stockAdj / prev.stockAdj - 1);
          factorRubRets.push((cur.factorClose * cur.fxClose) / (prev.factorClose * prev.fxClose) - 1);
        }

        if (stockRets.length < Math.max(20, Math.ceil(lookback * 0.8))) { modelDataFilteredCount++; continue; }
        const { beta, corr } = computeBetaAndCorr(factorRubRets, stockRets);
        const residuals = stockRets.map((r, i) => r - beta * factorRubRets[i]);
        const cumRes3d: number[] = [];
        for (let i = 2; i < residuals.length; i++) {
          cumRes3d.push(residuals[i] + residuals[i - 1] + residuals[i - 2]);
        }
        const latest = cumRes3d[cumRes3d.length - 1] ?? 0;
        const sd = stdDev(cumRes3d);
        const zScore = sd > 1e-6 ? (latest - mean(cumRes3d)) / sd : 0;

        zScoreEvaluatedCount++;
        diagnosticObservations.push({ strategyCode: 'H3', secid: inst.secid, pairSecid: `${factorSecid}+USDRUB`, date: dateStr, metricName: `Z-score факторного спреда (${factorSecid}·RUB)`, value: zScore, transform: 'absolute' });

        if (Math.abs(zScore) >= zThresh) {

          thresholdPassedCount++;
          const direction: SignalDirection = zScore < 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          const strength = Math.min(98, Math.round(50 + (Math.abs(zScore) - zThresh) * 25));
          signals.push({
            secid: inst.secid,
            pairSecid: `${factorSecid}+USDRUB`,
            strategyCode: 'H3',
            direction,
            signalDate: dateStr,
            signalStrength: strength,
            deviationMetricName: `Z-score факторного спреда (${factorSecid}·RUB)`,
            deviationValue: Number(zScore.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            atrPct,
            reasonSummary: `Отставание/опережение ${inst.shortName} относительно рублевой цены ${factorSecid} (rolling beta=${beta.toFixed(2)}, corr=${corr.toFixed(2)}, Z=${zScore.toFixed(2)}).`,
            riskNotes: [
              'Различие торговых календарей ICE/LME и Московской биржи',
              'Лаг валютной переоценки и экспортных пошлин',
              `Корреляция на окне ${lookback}д: ${corr.toFixed(2)}${atrPct ? ` · ATR(14): ${atrPct.toFixed(2)}%` : ''}`,
            ],
            paramsSnapshot: {
              lookbackDays: lookback,
              zScoreThreshold: zThresh,
              holdingDays,
              factor: `${factorSecid}+USDRUB`,
              beta: Number(beta.toFixed(3)),
              corr: Number(corr.toFixed(3)),
              ...(atrPct !== null ? { atrPct } : {}),
            },
          });
        }
      }

      // --- H4: Stock vs Own Historical PIT Valuation ---
      if (strategyCode === 'H4') {
        // Smart-Lab does not expose revision-versioned historical snapshots. Without an
        // explicit research opt-in, H4 must not emit actionable/backtest signals from data
        // whose historical values may include later restatements.
        if (params.allowUnverifiedPitResearch !== true) {
          modelDataFilteredCount++;
          continue;
        }

        const availableSnapshots = (dataset.pitBySecid.get(inst.secid) ?? [])
          .filter((p) =>
            p.publicationDate <= dateStr &&
            p.effectiveTradeDate > p.publicationDate &&
            p.effectiveTradeDate <= dateStr
          );
        const snapshots = deduplicateH4PitSnapshots(availableSnapshots);
        if (snapshots.length < 2) { modelDataFilteredCount++; continue; }

        // The newest published report is authoritative: do not fall back to stale positive
        // earnings if that report is loss-making or lacks required H4 metrics.
        const latestPit = snapshots[snapshots.length - 1];
        if (
          !Number.isFinite(latestPit.pe) ||
          latestPit.pe <= 0 ||
          latestPit.evEbitda === null ||
          latestPit.fcfYield === null ||
          latestPit.debtEbitda === null
        ) { modelDataFilteredCount++; continue; }
        // Missing leverage / cash-flow coverage must never be interpreted as zero debt or high FCF yield.
        // Skip negative-EBITDA distressed issuers while keeping positive net-cash companies.
        if (latestPit.evEbitda < 0 && latestPit.debtEbitda > 0) { modelDataFilteredCount++; continue; }

        const pitAgeDays = Math.round(
          (Date.parse(`${dateStr}T00:00:00Z`) - Date.parse(`${latestPit.publicationDate}T00:00:00Z`)) /
            86400_000
        );
        if (pitAgeDays > 550) { modelDataFilteredCount++; continue; }

        let pubBar = dataset.barBySecidDate.get(inst.secid)?.get(latestPit.effectiveTradeDate);
        if (!pubBar) {
          for (let k = 0; k <= barIdx; k++) {
            const cand = stockBars[k];
            if (cand.tradeDate >= latestPit.effectiveTradeDate && cand.adjClose > 0) {
              pubBar = cand;
              break;
            }
          }
        }
        if (!pubBar || pubBar.adjClose <= 0) { modelDataFilteredCount++; continue; }

        const impliedPeToday = latestPit.pe * (barToday.adjClose / pubBar.adjClose);
        const latestFrequency = getH4PitPeriodFrequency(latestPit.reportPeriod);
        if (latestFrequency === 'unknown') { modelDataFilteredCount++; continue; }
        const histPeValues = snapshots
          .filter((snapshot) => getH4PitPeriodFrequency(snapshot.reportPeriod) === latestFrequency)
          .map((snapshot) => snapshot.pe)
          .filter((pe) => pe > 0);
        if (histPeValues.length < 2) { modelDataFilteredCount++; continue; }

        const meanPe = mean(histPeValues);
        const sdPe = Math.max(0.4, stdDev(histPeValues));
        const peZ = (impliedPeToday - meanPe) / sdPe;

        zScoreEvaluatedCount++;
        diagnosticObservations.push({ strategyCode: 'H4', secid: inst.secid, pairSecid: `PIT(${latestPit.reportPeriod})`, date: dateStr, metricName: 'Z-score P/E (Point-in-Time)', value: peZ, transform: 'lower_tail' });
        if (peZ <= -zThresh && latestPit.fcfYield > 5 && latestPit.debtEbitda < 2.8) {
          thresholdPassedCount++;
          const strength = Math.min(95, Math.round(48 + (Math.abs(peZ) - zThresh) * 22));
          const netCashNote =
            latestPit.evEbitda < 0 && latestPit.debtEbitda <= 0
              ? ` · Чистый кэш на балансе (Net Cash, EV/EBITDA: ${latestPit.evEbitda.toFixed(2)}x)`
              : '';
          signals.push({
            secid: inst.secid,
            pairSecid: `PIT(${latestPit.reportPeriod})`,
            strategyCode: 'H4',
            direction: 'Long',
            signalDate: dateStr,
            signalStrength: strength,
            deviationMetricName: 'Z-score P/E (Point-in-Time)',
            deviationValue: Number(peZ.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag: latestPit.isRestatement ? 'Data Warning' : dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            atrPct,
            reasonSummary: `Текущий PIT P/E=${impliedPeToday.toFixed(2)}x ниже исторического среднего ${meanPe.toFixed(2)}x (Z=${peZ.toFixed(2)}) по значениям Smart-Lab за период ${latestPit.reportPeriod} (дата строки отчёта ${latestPit.publicationDate}).`,
            riskNotes: [
              `Использована отчётность ${latestPit.standard} за ${latestPit.reportPeriod} (дата строки «Дата отчёта» в Smart-Lab: ${latestPit.publicationDate}; расчётная следующая сессия: ${latestPit.effectiveTradeDate})`,
              'Дата «Дата отчёта» не подтверждает момент публичного раскрытия; значения Smart-Lab не имеют доступной истории версий, поэтому возможны look-ahead и ретроспективные restatements. Это только исследовательская оценка, строгий PIT не подтверждён.',
              'Implied P/E пересчитывается пропорционально изменению цены при предположении неизменной EPS после отчёта; фактическая прибыль могла измениться',
              'Исторический P/E сравнивается только с отчётными периодами той же частоты; источники не предоставляют полную историю версий',
              'Фундаментальная недооценка может сохраняться дольше горизонта сделки',
              `FCF Yield: ${latestPit.fcfYield.toFixed(1)}%, Debt/EBITDA: ${latestPit.debtEbitda.toFixed(2)}x${netCashNote}`,
            ],
            paramsSnapshot: {
              pitPeriod: latestPit.reportPeriod,
              pitReportingFrequency: latestFrequency,
              pitSnapshotsAvailable: availableSnapshots.length,
              pitSnapshotsAfterDeduplication: snapshots.length,
              publicationDate: latestPit.publicationDate,
              pitDateSemantics: 'SMARTLAB_REPORT_DATE_UNVERIFIED',
              pitSourceVersioned: false,
              strictPitVerified: false,
              epsAssumedUnchangedSinceReport: true,
              impliedPe: Number(impliedPeToday.toFixed(2)),
              histMeanPe: Number(meanPe.toFixed(2)),
              fcfYield: latestPit.fcfYield,
              ...(atrPct !== null ? { atrPct } : {}),
            },
          });
        }
      }

      // --- H5: Bollinger Bands (Closed Hypothesis) ---
      if (strategyCode === 'H5') {
        const period = params.bbPeriod ?? 20;
        const stdMult = params.bbStdDev ?? 2.0;
        if (barIdx < period) continue;
        const windowCloses = stockBars.slice(barIdx - period + 1, barIdx + 1).map((b) => b.adjClose);
        const sma = mean(windowCloses);
        const sd = stdDev(windowCloses);
        if (sd <= 0) continue;
        const bbZ = (barToday.adjClose - sma) / sd;
        diagnosticObservations.push({ strategyCode: 'H5', secid: inst.secid, pairSecid: null, date: dateStr, metricName: `Bollinger Z (${period}д / ${stdMult}σ)`, value: bbZ, transform: 'absolute' });
        if (Math.abs(bbZ) >= stdMult) {
          const direction: SignalDirection = bbZ < 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          signals.push({
            secid: inst.secid,
            pairSecid: null,
            strategyCode: 'H5',
            direction,
            signalDate: dateStr,
            signalStrength: Math.min(90, Math.round(45 + Math.abs(bbZ) * 12)),
            deviationMetricName: `Bollinger Z (${period}д / ${stdMult}σ)`,
            deviationValue: Number(bbZ.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            atrPct,
            reasonSummary: `Закрытие за границей полосы Боллинджера (${period}/${stdMult}σ, Z=${bbZ.toFixed(2)}). Закрытая гипотеза.`,
            riskNotes: ['Закрытая исследовательская гипотеза: отрицательное матожидание после издержек'],
            paramsSnapshot: { bbPeriod: period, bbStdDev: stdMult, holdingDays },
          });
        }
      }

      // --- H6: Abnormal 40d Turnover (Closed Hypothesis) ---
      if (strategyCode === 'H6') {
        const ratioThresh = params.turnoverRatioThreshold ?? 1.5;
        const consecutiveDays = Math.max(1, Math.min(10, Math.round(params.consecutiveDays ?? 2)));
        if (barIdx < 40 + consecutiveDays - 1) continue;
        const consecutiveRatios = Array.from({ length: consecutiveDays }, (_, offset) =>
          getTurnoverRatio40d(stockBars, barIdx - offset)
        );
        if (Number.isFinite(turnoverRatio40d) && turnoverRatio40d > 0) {
          diagnosticObservations.push({ strategyCode: 'H6', secid: inst.secid, pairSecid: null, date: dateStr, metricName: 'Отношение оборота к 40д среднему', value: turnoverRatio40d, transform: 'distance_from_one' });
        }
        const hasConsecutiveTurnover = consecutiveRatios.every((ratio) =>
          Number.isFinite(ratio) && ratio >= ratioThresh
        );
        if (hasConsecutiveTurnover) {
          const priceChg = stockBars[barIdx].close / stockBars[barIdx - 1].close - 1;
          const direction: SignalDirection = priceChg >= 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          signals.push({
            secid: inst.secid,
            pairSecid: null,
            strategyCode: 'H6',
            direction,
            signalDate: dateStr,
            signalStrength: Math.min(85, Math.round(40 + turnoverRatio40d * 15)),
            deviationMetricName: 'Отношение оборота к 40д среднему',
            deviationValue: Number(turnoverRatio40d.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            atrPct,
            reasonSummary: `${consecutiveDays} дня подряд оборот выше ${ratioThresh}x среднего 40д (${turnoverRatio40d.toFixed(2)}x). Закрытая гипотеза.`,
            riskNotes: ['Используется только как описательный индикатор активности'],
            paramsSnapshot: { ratioThresh, consecutiveDays, holdingDays },
          });
        }
      }
    }
  }

  // --- H1: Stock vs Single-Stock Future (CBR Key Rate Carry-Adjusted, strict PIT turnover & roll isolation) ---
  if (strategyCode === 'H1') {
    const futures = Array.from(dataset.instrumentsBySecid.values()).filter(
      (i) =>
        i.assetType === 'future' &&
        i.underlyingSecid &&
        i.listingStartDate <= dateStr &&
        (!i.delistingDate || i.delistingDate >= dateStr)
    );
    candidateCount += futures.length;
    const keyRatePct = getKeyRateForDate(dataset, dateStr) ?? 16.0;
    const daysToExpiry = calcDaysToQuarterlyFortsExpiry(dateStr);
    const prevExpiryDate = getPrevQuarterlyFortsExpiry(dateStr);

    for (const fut of futures) {
      const spotSecid = fut.underlyingSecid!;
      const spotMeta = dataset.instrumentsBySecid.get(spotSecid);
      if (
        !spotMeta ||
        spotMeta.listingStartDate > dateStr ||
        (spotMeta.delistingDate && spotMeta.delistingDate < dateStr)
      ) {
        continue;
      }

      const nearExDate = hasUpcomingDividendCutoff(dataset, spotSecid, dateStr, skipDivDays + 1);
      if (nearExDate) {
        dividendFilteredCount++;
        continue;
      }

      const futBars = dataset.barsBySecid.get(fut.secid) ?? [];
      const fIdx = dataset.barIdxMapBySecid.get(fut.secid)?.get(dateStr) ?? -1;
      if (fIdx < lookback + 2) { insufficientHistoryCount++; continue; }

      const futBar = futBars[fIdx];
      const spotMap = dataset.barBySecidDate.get(spotSecid);
      const spotBar = spotMap?.get(dateStr);
      if (!spotBar || !futBar.isValid || !spotBar.isValid) { modelDataFilteredCount++; continue; }
      validDataCount++;
      // Skip limit-locked / halted futures sessions with zero intraday range
      if (futBar.high <= futBar.low && futBar.turnoverRub > 0) { modelDataFilteredCount++; continue; }

      const spotBars = dataset.barsBySecid.get(spotSecid) ?? [];
      const sIdx = dataset.barIdxMapBySecid.get(spotSecid)?.get(dateStr) ?? -1;
      if (sIdx < 0) { modelDataFilteredCount++; continue; }

      const atrPct = computeAtrPct(spotBars, sIdx, 14);
      if (maxAtrPct !== null && atrPct !== null && atrPct > maxAtrPct) {
        atrFilteredCount++;
        continue;
      }

      const avgFutTurn = getAvgTurnover(futBars, fIdx, 20);
      const spotTurn20 = getAvgTurnover(spotBars, sIdx, 20);
      if (avgFutTurn < minTurnover * 0.2 || spotTurn20 < minTurnover * 0.35) { liquidityFilteredCount++; continue; }

      const resolveH1FairBasisPct = (
        evalDate: string,
        spotPrice: number,
        annualRatePct: number,
        dExp: number
      ): { fairBasisPct: number; knownDividendCount: number; pvDividendPct: number } => {
        const nextExpiry = getNextQuarterlyFortsExpiry(evalDate);
        const { knownDividends } = getKnownForwardDividends(
          dataset,
          spotSecid,
          evalDate,
          nextExpiry,
          spotMeta.currency
        );
        if (knownDividends.length > 0 && dExp > 0 && spotPrice > 0) {
          const fv = calculateH1DividendAdjustedFairBasis({
            spotPrice,
            annualRatePct,
            daysToExpiry: dExp,
            dividends: knownDividends.map((ev) => ({
              amountPerShare: ev.valueNumeric,
              daysToExDate: Math.max(
                0,
                Math.round((Date.parse(`${ev.exDate}T00:00:00Z`) - Date.parse(`${evalDate}T00:00:00Z`)) / 86_400_000)
              ),
            })),
          });
          if (fv) {
            return {
              fairBasisPct: fv.dividendAdjustedFairBasisPct,
              knownDividendCount: knownDividends.length,
              pvDividendPct: fv.pvDividendPct,
            };
          }
        }
        return {
          fairBasisPct: annualRatePct * (dExp / 365),
          knownDividendCount: 0,
          pvDividendPct: 0,
        };
      };

      const windowPoints: Array<{
        date: string;
        rawBasisPct: number;
        pvDividendPct: number;
        excessBasisPct: number;
        contractSecid: string | null;
      }> = [];
      for (let k = fIdx - lookback + 1; k <= fIdx; k++) {
        const fb = futBars[k];
        if (!fb.isValid || (fb.high <= fb.low && fb.turnoverRub > 0)) continue;
        const d = fb.tradeDate;
        const sb = spotMap?.get(d);
        if (!sb || !sb.isValid || sb.adjClose <= 0) continue;
        const futUnit = fb.adjClose / fut.lotSize;
        const rawBasisPct = (futUnit / sb.adjClose - 1) * 100;
        const kr = getKeyRateForDate(dataset, d) ?? keyRatePct;
        const dExp = calcDaysToQuarterlyFortsExpiry(d);
        const { fairBasisPct: fairBasis, pvDividendPct } = resolveH1FairBasisPct(d, sb.adjClose, kr, dExp);
        windowPoints.push({
          date: d,
          rawBasisPct,
          pvDividendPct,
          excessBasisPct: rawBasisPct - fairBasis,
          contractSecid: fb.contractSecid ?? null,
        });
      }
      if (windowPoints.length < 15) { insufficientHistoryCount++; continue; }

      // H1 is tradable only when every observation has verified quarterly
      // contract provenance. Legacy stitched rows without IDs are research-only:
      // price-gap/expiry heuristics cannot prove that two bars are the same contract.
      if (windowPoints.some((point) => !point.contractSecid)) {
        insufficientHistoryCount++;
        contractProvenanceFilteredCount++;
        continue;
      }

      let activePoints = windowPoints;
      let rollSplitIdx = -1;
      for (let idx = 1; idx < windowPoints.length; idx++) {
        if (windowPoints[idx].contractSecid !== windowPoints[idx - 1].contractSecid) {
          rollSplitIdx = idx;
        }
      }
      if (rollSplitIdx >= 0) {
        const postRoll = windowPoints.slice(rollSplitIdx);
        if (postRoll.length < 10) {
          // Too few observations in the new quarterly contract cycle to compute reliable basis Z-score
          insufficientHistoryCount++;
          continue;
        }
        activePoints = postRoll;
      }

      // Isolate post-dividend-regime observations if a PIT dividend entry shifted PV(dividends) without matching raw basis move
      let divSplitIdx = -1;
      for (let idx = activePoints.length - 1; idx > 0; idx--) {
        const cur = activePoints[idx];
        const prev = activePoints[idx - 1];
        if (
          Math.abs(cur.pvDividendPct - prev.pvDividendPct) > 1.0 &&
          Math.abs(cur.excessBasisPct - prev.excessBasisPct) > 1.0
        ) {
          divSplitIdx = idx;
          break;
        }
      }
      if (divSplitIdx >= 0) {
        const postDiv = activePoints.slice(divSplitIdx);
        if (postDiv.length < 10) {
          insufficientHistoryCount++;
          continue;
        }
        activePoints = postDiv;
      }

      const excessBasisSeries = activePoints.map((p) => p.excessBasisPct);
      const latestBasisPct = activePoints[activePoints.length - 1].rawBasisPct;
      const latestExcessPct = excessBasisSeries[excessBasisSeries.length - 1];
      const currentFairBasis = resolveH1FairBasisPct(dateStr, spotBar.adjClose, keyRatePct, daysToExpiry);
      const fairBasisPct = currentFairBasis.fairBasisPct;
      const annualizedBasisPct = latestBasisPct * (365 / Math.max(1, daysToExpiry));
      const impliedCarrySpreadPct = annualizedBasisPct - keyRatePct;

      const m = mean(excessBasisSeries);
      const sd = Math.max(0.05, stdDev(excessBasisSeries));
      const zScore = (latestExcessPct - m) / sd;

      zScoreEvaluatedCount++;
      diagnosticObservations.push({ strategyCode: 'H1', secid: spotSecid, pairSecid: fut.secid, date: dateStr, metricName: 'Z-score избыточного базиса vs ЦБ', value: zScore, transform: 'absolute' });

      if (Math.abs(zScore) >= zThresh) {
        thresholdPassedCount++;
        if (!allowShort && zScore <= 0) continue;
        const strength = Math.min(97, Math.round(52 + (Math.abs(zScore) - zThresh) * 24));
        const futUnit = futBar.adjClose / fut.lotSize;
        const basisRub = futUnit - spotBar.adjClose;
        const turnoverRatio40d = getTurnoverRatio40d(spotBars, sIdx);
        const legDescription =
          zScore > 0
            ? 'Long акция + Short фьючерс (Cash & Carry, 0% РЕПО)'
            : 'Short акция + Long фьючерс (Reverse Cash & Carry, с учётом РЕПО)';

        signals.push({
          secid: spotSecid,
          pairSecid: fut.secid,
          strategyCode: 'H1',
          direction: 'Pair / Spread',
          signalDate: dateStr,
          signalStrength: strength,
          deviationMetricName: 'Z-score избыточного базиса vs ЦБ',
          deviationValue: Number(zScore.toFixed(2)),
          closePrice: spotBar.close,
          holdingDays,
          dataQualityFlag:
            futBar.qualityFlag === 'DATA_WARNING' || spotBar.qualityFlag === 'DATA_WARNING'
              ? 'Data Warning'
              : 'OK',
          turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
          avgTurnoverRub: Math.round(Math.min(avgFutTurn, spotTurn20)),
          atrPct,
          reasonSummary: `${zScore > 0 ? 'Расширение' : 'Сжатие'} базиса ${spotSecid}/${fut.secid}: ${basisRub.toFixed(2)} ₽ (${latestBasisPct.toFixed(2)}%, аннуализ. ${annualizedBasisPct.toFixed(1)}% vs ставка ЦБ ${keyRatePct.toFixed(2)}%, carry-спред ${impliedCarrySpreadPct >= 0 ? '+' : ''}${impliedCarrySpreadPct.toFixed(1)}%, Z=${zScore.toFixed(2)}). ${legDescription}.`,
          riskNotes: [
            currentFairBasis.knownDividendCount > 0
              ? `Fair basis с вычетом PV(${currentFairBasis.knownDividendCount} объявл. див., ${currentFairBasis.pvDividendPct.toFixed(2)}%) и ставкой ЦБ (${keyRatePct.toFixed(2)}%): ${fairBasisPct.toFixed(2)}% на ~${daysToExpiry}д`
              : `Теоретический carry по ставке ЦБ (${keyRatePct.toFixed(2)}%): ${fairBasisPct.toFixed(2)}% на ~${daysToExpiry}д до экспирации`,
            'Риск несинхронного исполнения двух ног и дивидендной отсечки',
            currentFairBasis.knownDividendCount > 0
              ? 'При расчёте справедливого базиса учтены только объявленные до даты сигнала дивиденды (PIT)'
              : 'На дату сигнала будущие объявленные дивиденды до экспирации отсутствуют в PIT-реестре (carry-only оценка)',
            `Оборот фьючерса: ${(avgFutTurn / 1e9).toFixed(2)} млрд ₽/день · Спот: ${(spotTurn20 / 1e9).toFixed(2)} млрд ₽/день`,
          ],
          paramsSnapshot: {
            basisPct: Number(latestBasisPct.toFixed(3)),
            fairBasisPct: Number(fairBasisPct.toFixed(3)),
            dividendAdjustedFairBasisPct: Number(fairBasisPct.toFixed(3)),
            knownForwardDividendsCount: currentFairBasis.knownDividendCount,
            pvDividendPct: Number(currentFairBasis.pvDividendPct.toFixed(3)),
            annualizedBasisPct: Number(annualizedBasisPct.toFixed(2)),
            keyRatePct: Number(keyRatePct.toFixed(2)),
            impliedCarrySpreadPct: Number(impliedCarrySpreadPct.toFixed(2)),
            basisRub: Number(basisRub.toFixed(2)),
            futLotSize: fut.lotSize,
            futContractNotionalRub: Number(futBar.adjClose.toFixed(2)),
            zScore: Number(zScore.toFixed(2)),
            allowShort,
            h1LegMode: zScore > 0 ? 'CashAndCarry_LongSpot_ShortFut' : 'ReverseCashAndCarry_ShortSpot_LongFut',
          },
        });
      }
    }
  }

  // --- H7: Statistical Pairs Trading (ао/ап & fundamental sector peers) ---
  if (strategyCode === 'H7') {
    const universeMode: PairUniverseMode = params.pairUniverse ?? 'all';
    const pairs = H7_PAIR_DEFINITIONS.filter((p) => universeMode === 'all' || p.kind === universeMode);
    candidateCount += pairs.length;

    for (const pair of pairs) {
      const metaA = dataset.instrumentsBySecid.get(pair.legA);
      const metaB = dataset.instrumentsBySecid.get(pair.legB);
      if (!metaA || !metaB) { modelDataFilteredCount++; continue; }
      if (metaA.listingStartDate > dateStr || metaB.listingStartDate > dateStr) continue;
      if ((metaA.delistingDate && dateStr > metaA.delistingDate) || (metaB.delistingDate && dateStr > metaB.delistingDate)) {
        continue;
      }

      const nearDivA = hasUpcomingDividendCutoff(dataset, pair.legA, dateStr, skipDivDays);
      const nearDivB = hasUpcomingDividendCutoff(dataset, pair.legB, dateStr, skipDivDays);
      if (nearDivA || nearDivB) {
        dividendFilteredCount++;
        continue;
      }

      const barsA = dataset.barsBySecid.get(pair.legA) ?? [];
      const barsB = dataset.barsBySecid.get(pair.legB) ?? [];
      const idxA = dataset.barIdxMapBySecid.get(pair.legA)?.get(dateStr) ?? -1;
      const idxB = dataset.barIdxMapBySecid.get(pair.legB)?.get(dateStr) ?? -1;
      if (idxA < Math.max(40, lookback) || idxB < Math.max(40, lookback)) { insufficientHistoryCount++; continue; }

      const barA = barsA[idxA];
      const barB = barsB[idxB];
      if (!barA?.isValid || !barB?.isValid || barA.adjClose <= 0 || barB.adjClose <= 0) { modelDataFilteredCount++; continue; }
      validDataCount++;

      const atrA = computeAtrPct(barsA, idxA, 14);
      const atrB = computeAtrPct(barsB, idxB, 14);
      const pairAtrPct = atrA !== null && atrB !== null ? Number(((atrA + atrB) / 2).toFixed(2)) : atrA ?? atrB;
      if (maxAtrPct !== null && pairAtrPct !== null && pairAtrPct > maxAtrPct) {
        atrFilteredCount++;
        continue;
      }

      const avgTurnA = getAvgTurnover(barsA, idxA, 20);
      const avgTurnB = getAvgTurnover(barsB, idxB, 20);
      const minLegTurn = Math.min(avgTurnA, avgTurnB);
      if (minLegTurn < minTurnover) { liquidityFilteredCount++; continue; }

      const mapB = dataset.barBySecidDate.get(pair.legB)!;
      const alignedA: number[] = [];
      const alignedB: number[] = [];
      const alignedDates: string[] = [];
      for (let k = idxA - lookback; k <= idxA; k++) {
        const ptA = barsA[k];
        const ptB = mapB.get(ptA.tradeDate);
        if (!ptA?.isValid || !ptB?.isValid || ptA.adjClose <= 0 || ptB.adjClose <= 0) {
          if (alignedA.length > 0) temporalGapFilteredCount++;
          alignedA.length = 0;
          alignedB.length = 0;
          alignedDates.length = 0;
          continue;
        }
        const previousDate = alignedDates[alignedDates.length - 1];
        if (previousDate && !areConsecutiveMarketSessions(dataset, previousDate, ptA.tradeDate)) {
          temporalGapFilteredCount++;
          alignedA.length = 0;
          alignedB.length = 0;
          alignedDates.length = 0;
        }
        alignedA.push(ptA.adjClose);
        alignedB.push(ptB.adjClose);
        alignedDates.push(ptA.tradeDate);
      }
      if (alignedA.length < Math.max(40, Math.floor(lookback * 0.7)) || alignedDates[alignedDates.length - 1] !== dateStr) {
        insufficientHistoryCount++;
        continue;
      }

      const retA: number[] = [];
      const retB: number[] = [];
      for (let i = 1; i < alignedA.length; i++) {
        retA.push(Math.log(alignedA[i] / alignedA[i - 1]));
        retB.push(Math.log(alignedB[i] / alignedB[i - 1]));
      }
      const { corr } = computeBetaAndCorr(retB, retA);
      const minCorr = pair.kind === 'ord_pref' ? 0.3 : 0.4;
      if (corr < minCorr) { correlationFilteredCount++; continue; }

      const logA = alignedA.map((price) => Math.log(price));
      const logB = alignedB.map((price) => Math.log(price));
      // Fit and validate on prior closes only; today's close is evaluated out-of-sample
      // against the frozen hedge ratio and spread distribution.
      const trainLogA = logA.slice(0, -1);
      const trainLogB = logB.slice(0, -1);
      const levelFit = fitLevelHedgeRatio(trainLogA, trainLogB);
      if (!levelFit || !(levelFit.beta > 0)) { modelDataFilteredCount++; continue; }
      const hedgeBounds = pair.kind === 'ord_pref' ? [0.55, 1.65] : [0.4, 2.2];
      if (levelFit.beta < hedgeBounds[0] || levelFit.beta > hedgeBounds[1]) {
        modelDataFilteredCount++;
        continue;
      }
      const cointegration = engleGrangerAdf(levelFit.residuals);
      if (!cointegration?.rejectsNoCointegrationAt5Pct) {
        correlationFilteredCount++;
        continue;
      }
      const hedgeRatio = levelFit.beta;
      const spreads = levelFit.residuals;
      const entryHalfLife = estimateOuHalfLife(spreads);
      const latestSpread = logA[logA.length - 1] - levelFit.intercept - hedgeRatio * logB[logB.length - 1];
      const sd = Math.max(0.002, stdDev(spreads));
      const zScore = (latestSpread - mean(spreads)) / sd;

      zScoreEvaluatedCount++;
      diagnosticObservations.push({ strategyCode: 'H7', secid: pair.legA, pairSecid: pair.legB, date: dateStr, metricName: `Z-score парного спреда (${pair.kind === 'ord_pref' ? 'ао/ап' : 'сектор'})`, value: zScore, transform: 'absolute' });

      if (Math.abs(zScore) >= zThresh) {

        thresholdPassedCount++;
        const strength = Math.min(98, Math.round(52 + (Math.abs(zScore) - zThresh) * 24));
        const turnoverRatio40d = getTurnoverRatio40d(barsA, idxA);
        const legActionText =
          zScore > 0 ? `Short ${pair.legA} + Long ${pair.legB}` : `Long ${pair.legA} + Short ${pair.legB}`;

        signals.push({
          secid: pair.legA,
          pairSecid: pair.legB,
          strategyCode: 'H7',
          direction: 'Pair / Spread',
          signalDate: dateStr,
          signalStrength: strength,
          deviationMetricName: `Z-score парного спреда (${pair.kind === 'ord_pref' ? 'ао/ап' : 'сектор'})`,
          deviationValue: Number(zScore.toFixed(2)),
          closePrice: barA.close,
          holdingDays,
          dataQualityFlag:
            barA.qualityFlag === 'DATA_WARNING' || barB.qualityFlag === 'DATA_WARNING'
              ? 'Data Warning'
              : 'OK',
          turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
          avgTurnoverRub: Math.round(minLegTurn),
          atrPct: pairAtrPct,
          hedgeRatio: Number(hedgeRatio.toFixed(3)),
          reasonSummary: `Расхождение пары ${pair.label} (${legActionText}): Z=${zScore.toFixed(2)}, β=${hedgeRatio.toFixed(2)}, corr=${corr.toFixed(2)}, цены ${barA.close.toFixed(2)} / ${barB.close.toFixed(2)} ₽.`,
          riskNotes: [
            `Отношение хеджирования β=${hedgeRatio.toFixed(2)}, корреляция на окне ${lookback}д: ${corr.toFixed(2)}`,
            'Короткая нога облагается ставкой РЕПО ЦБ РФ + спред брокера и двойной комиссией',
            'Коинтеграция проверяется Engle–Granger на уровне цен; результат чувствителен к длине выборки и структурным сдвигам',
            `Мин. ликвидность ноги: ${(minLegTurn / 1e9).toFixed(2)} млрд ₽/д`,
          ],
          paramsSnapshot: {
            pairKind: pair.kind,
            legAPrice: Number(barA.close.toFixed(2)),
            legBPrice: Number(barB.close.toFixed(2)),
            hedgeRatio: Number(hedgeRatio.toFixed(3)),
            hedgeRatioMethod: 'rolling_level_ols_with_engle_granger_adf',
            cointegrationValidated: true,
            ...(entryHalfLife.halfLifeSessions !== null
              ? { entryHalfLifeSessions: entryHalfLife.halfLifeSessions }
              : {}),
            cointegrationAdfStatistic: Number(cointegration.statistic.toFixed(4)),
            cointegrationCriticalValue5Pct: Number(cointegration.criticalValues.fivePct.toFixed(4)),
            corr: Number(corr.toFixed(3)),
            zScore: Number(zScore.toFixed(2)),
            ...(pairAtrPct !== null ? { atrPct: pairAtrPct } : {}),
          },
        });
      }
    }
  }

  return {
    signals,
    diagnosticObservations,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
    candidateCount,
    validDataCount,
    insufficientHistoryCount,
    contractProvenanceFilteredCount,
    liquidityFilteredCount,
    modelDataFilteredCount,
    correlationFilteredCount,
    zScoreEvaluatedCount,
    thresholdPassedCount,
    temporalGapFilteredCount,
    staleFxObservationCount,
  };
}

/** Упрощённая обёртка над `evaluateSignalsWithStats`, возвращающая только массив сигналов. */
export function evaluateSignalsForDate(
  dataset: MarketDataset,
  strategyCode: string,
  params: StrategyParamSchema,
  dateStr: string
): EvaluatedSignal[] {
  return evaluateSignalsWithStats(dataset, strategyCode, params, dateStr).signals;
}
