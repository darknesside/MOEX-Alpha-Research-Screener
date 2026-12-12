import { H7_PAIR_DEFINITIONS } from './h7Pairs.ts';
import { MarketDataset } from './marketCache.ts';
import { StrategyParamSchema } from '../types/quant.ts';

export type CoverageReasonCode =
  | 'NOT_APPLICABLE'
  | 'NOT_LISTED'
  | 'MISSING_UNDERLYING'
  | 'MISSING_FACTOR'
  | 'MISSING_PIT_HISTORY'
  | 'MISSING_HISTORY'
  | 'INSUFFICIENT_UNINTERRUPTED_HISTORY'
  | 'INVALID_OR_MISSING_BARS'
  | 'INSUFFICIENT_LIQUIDITY'
  | 'MISSING_SYNCHRONIZED_PAIR_DATA'
  | 'MISSING_CONTRACT_PROVENANCE';

export const COVERAGE_REASON_LABELS: Record<CoverageReasonCode, string> = {
  NOT_APPLICABLE: 'Тип инструмента не подходит для этой стратегии.',
  NOT_LISTED: 'Инструмент ещё не был допущен к торгам или уже выбыл на дату оценки.',
  MISSING_UNDERLYING: 'У фьючерса не найден подходящий базовый актив (акция/преф).',
  MISSING_FACTOR: 'Для инструмента не настроен или отсутствует требуемый фактор/валютный ряд.',
  MISSING_PIT_HISTORY: 'Нет достаточной Point-in-Time истории; H4 остаётся заблокированной без подтверждённой истории редакций.',
  MISSING_HISTORY: 'История инструмента отсутствует.',
  INSUFFICIENT_UNINTERRUPTED_HISTORY: 'Недостаточно непрерывных валидных торговых сессий для расчёта.',
  INVALID_OR_MISSING_BARS: 'На дату оценки отсутствует валидный бар или данные помечены как невалидные.',
  INSUFFICIENT_LIQUIDITY: 'Средний оборот ниже минимального порога стратегии.',
  MISSING_SYNCHRONIZED_PAIR_DATA: 'Нет достаточной синхронной непрерывной истории обеих ног пары.',
  MISSING_CONTRACT_PROVENANCE: 'Не подтверждена идентичность квартального фьючерсного контракта в истории.',
};

export interface InstrumentCoverageItem {
  key: string;
  secid: string;
  pairSecid: string | null;
  name: string;
  evaluated: boolean;
  reasonCode: CoverageReasonCode | null;
  reason: string | null;
}

export interface StrategyCoverage {
  strategyCode: string;
  universeCount: number;
  evaluatedCount: number;
  excludedCount: number;
  signalCount: number;
  exclusionReasonCounts: Partial<Record<CoverageReasonCode, number>>;
  exclusions: InstrumentCoverageItem[];
  countRule: 'one_primary_reason_per_universe_item';
}

const H3_FACTOR_BY_SECID: Record<string, string> = {
  LKOH: 'BRENT', ROSN: 'BRENT', TATN: 'BRENT', SNGS: 'BRENT', SNGSP: 'BRENT',
  BANE: 'BRENT', BANEP: 'BRENT', TRNFP: 'BRENT', GAZP: 'NATGAS', NVTK: 'NATGAS',
  PLZL: 'GOLD', POLY: 'GOLD', SELG: 'GOLD', UGLD: 'GOLD', GMKN: 'PALLADIUM',
  RUAL: 'ALUMINUM', ENPG: 'ALUMINUM', CHMF: 'COPPER', NLMK: 'COPPER',
  MAGN: 'COPPER', MTLR: 'COPPER', ALRS: 'GOLD',
};

function reasonItem(
  key: string, secid: string, pairSecid: string | null, name: string,
  reasonCode: CoverageReasonCode
): InstrumentCoverageItem {
  return { key, secid, pairSecid, name, evaluated: false, reasonCode, reason: COVERAGE_REASON_LABELS[reasonCode] };
}

function activeOnDate(meta: { listingStartDate: string; delistingDate: string | null }, date: string): boolean {
  return meta.listingStartDate <= date && (!meta.delistingDate || date <= meta.delistingDate);
}

function consecutiveValidCount(dataset: MarketDataset, secid: string, date: string): number {
  const bars = dataset.barsBySecid.get(secid) ?? [];
  const idx = dataset.barIdxMapBySecid.get(secid)?.get(date);
  if (idx === undefined) return 0;
  const calendar = dataset.moexDateToIndex ?? dataset.dateToIndex;
  let count = 0;
  for (let i = idx; i >= 0; i--) {
    const bar = bars[i];
    if (!bar?.isValid) break;
    count++;
    if (i > 0) {
      const prev = bars[i - 1];
      const a = calendar.get(prev.tradeDate);
      const b = calendar.get(bar.tradeDate);
      if (a === undefined || b !== a + 1) break;
    }
  }
  return count;
}

function classifyEquity(
  dataset: MarketDataset, code: string, secid: string, date: string, params: StrategyParamSchema
): CoverageReasonCode | null {
  const meta = dataset.instrumentsBySecid.get(secid)!;
  if (!activeOnDate(meta, date)) return 'NOT_LISTED';
  const today = dataset.barBySecidDate.get(secid)?.get(date);
  if (!today || !today.isValid || today.adjClose <= 0) return 'INVALID_OR_MISSING_BARS';

  const lookback = Math.max(
    Math.max(15, params.lookbackDays) + 3,
    code === 'H5' ? (params.bbPeriod ?? 20)
      : code === 'H6' ? 40 + Math.max(1, Math.min(10, Math.round(params.consecutiveDays ?? 2))) - 1
      : 0
  );
  const validRun = consecutiveValidCount(dataset, secid, date);
  if (validRun < lookback + 1) return dataset.barsBySecid.has(secid) ? 'INSUFFICIENT_UNINTERRUPTED_HISTORY' : 'MISSING_HISTORY';

  const bars = dataset.barsBySecid.get(secid) ?? [];
  const idx = dataset.barIdxMapBySecid.get(secid)?.get(date) ?? -1;
  const from = Math.max(0, idx - 19);
  const recent = bars.slice(from, idx + 1).filter(b => b.isValid && Number.isFinite(b.turnoverRub));
  const avgTurn = recent.length ? recent.reduce((sum,b)=>sum+b.turnoverRub,0)/recent.length : 0;
  if (avgTurn < params.minTurnoverRub) return 'INSUFFICIENT_LIQUIDITY';

  if (code === 'H2') {
    const peers = Array.from(dataset.instrumentsBySecid.values()).filter(
      item => item.secid !== secid && (item.assetType === 'stock' || item.assetType === 'pref') &&
        item.sector === meta.sector && activeOnDate(item, date)
    );
    const useIndex = params.benchmarkMode === 'sector_index' || peers.length === 0;
    if (useIndex) {
      const sectorIndexes: Record<string, string> = {
        'Финансы': 'MOEXFN', 'Нефть и газ': 'MOEXOG', 'Металлы и добыча': 'MOEXMM',
        'Ритейл': 'MOEXCN', 'ИТ и Телеком': 'MOEXINN', 'Электроэнергетика': 'MOEXEU',
        'Транспорт': 'MOEXTN', 'Химия': 'MOEXCH', 'Недвижимость': 'IMOEX',
      };
      const benchmark = dataset.barBySecidDate.get(sectorIndexes[meta.sector] ?? 'IMOEX');
      if (!benchmark?.get(date)?.isValid) return 'MISSING_FACTOR';
    }
  }
  if (code === 'H3') {
    const factor = params.factorCode && params.factorCode !== 'AUTO_EXPORT' ? params.factorCode : H3_FACTOR_BY_SECID[secid];
    const factorMap = factor ? dataset.barBySecidDate.get(factor) : undefined;
    const fxMap = dataset.barBySecidDate.get('USDRUB');
    if (!factorMap || !fxMap || !factorMap.get(date)?.isValid || !fxMap.get(date)?.isValid) return 'MISSING_FACTOR';
    let aligned = 0;
    const start = Math.max(0, idx - params.lookbackDays - 4);
    for (const bar of bars.slice(start, idx + 1)) {
      if (bar.isValid && factorMap.get(bar.tradeDate)?.isValid && fxMap.get(bar.tradeDate)?.isValid) aligned++;
      else aligned = 0;
    }
    if (aligned - 1 < Math.max(20, Math.ceil(params.lookbackDays * 0.8))) return 'MISSING_FACTOR';
  }
  if (code === 'H4') {
    if (params.allowUnverifiedPitResearch !== true) return 'MISSING_PIT_HISTORY';
    const pit = dataset.pitBySecid.get(secid) ?? [];
    const valid = pit.filter(p => p.publicationDate <= date && p.effectiveTradeDate > p.publicationDate && p.effectiveTradeDate <= date);
    if (valid.length < 2) return 'MISSING_PIT_HISTORY';
  }
  return null;
}

function buildOne(
  dataset: MarketDataset, code: string, date: string, params: StrategyParamSchema, signalCount: number
): StrategyCoverage {
  const exclusions: InstrumentCoverageItem[] = [];
  let universeCount = 0;
  let evaluatedCount = 0;
  const push = (item: InstrumentCoverageItem | null) => {
    universeCount++;
    if (item) exclusions.push(item);
    else evaluatedCount++;
  };

  if (code === 'H7') {
    const mode = params.pairUniverse ?? 'all';
    const pairs = H7_PAIR_DEFINITIONS.filter(p => mode === 'all' || p.kind === mode);
    for (const pair of pairs) {
      const a = dataset.instrumentsBySecid.get(pair.legA);
      const b = dataset.instrumentsBySecid.get(pair.legB);
      let reason: CoverageReasonCode | null = null;
      if (!a || !b) reason = 'MISSING_SYNCHRONIZED_PAIR_DATA';
      else if (!activeOnDate(a, date) || !activeOnDate(b, date)) reason = 'NOT_LISTED';
      else {
        const ia = dataset.barIdxMapBySecid.get(pair.legA)?.get(date);
        const ib = dataset.barIdxMapBySecid.get(pair.legB)?.get(date);
        if (ia === undefined || ib === undefined) reason = 'MISSING_HISTORY';
        else {
          const minRun = Math.max(40, params.lookbackDays);
          if (consecutiveValidCount(dataset, pair.legA, date) < minRun + 1 ||
              consecutiveValidCount(dataset, pair.legB, date) < minRun + 1) reason = 'MISSING_SYNCHRONIZED_PAIR_DATA';
          else {
            const mapB = dataset.barBySecidDate.get(pair.legB);
            const barsA = dataset.barsBySecid.get(pair.legA) ?? [];
            const from = Math.max(0, ia - params.lookbackDays);
            const aligned = barsA.slice(from, ia + 1).filter(x => x.isValid && mapB?.get(x.tradeDate)?.isValid);
            if (aligned.length < Math.max(40, Math.floor(params.lookbackDays * 0.7))) reason = 'MISSING_SYNCHRONIZED_PAIR_DATA';
            const barsB = dataset.barsBySecid.get(pair.legB) ?? [];
            const recentA = barsA.slice(Math.max(0, ia - 19), ia + 1).filter(x => x.isValid);
            const recentB = barsB.slice(Math.max(0, ib - 19), ib + 1).filter(x => x.isValid);
            const avgA = recentA.reduce((sum, bar) => sum + bar.turnoverRub, 0) / Math.max(1, recentA.length);
            const avgB = recentB.reduce((sum, bar) => sum + bar.turnoverRub, 0) / Math.max(1, recentB.length);
            if (!reason && Math.min(avgA, avgB) < params.minTurnoverRub) reason = 'INSUFFICIENT_LIQUIDITY';
          }
        }
      }
      push(reason ? reasonItem(`${pair.legA}/${pair.legB}`, pair.legA, pair.legB, `${a?.shortName ?? pair.legA} / ${b?.shortName ?? pair.legB}`, reason) : null);
    }
  } else {
    const applicableTypes = code === 'H1' ? ['future'] : ['stock', 'pref'];
    for (const meta of dataset.instrumentsBySecid.values()) {
      if (!applicableTypes.includes(meta.assetType)) {
        push(reasonItem(meta.secid, meta.secid, null, meta.shortName, 'NOT_APPLICABLE'));
        continue;
      }
      if (code === 'H1') {
        let reason: CoverageReasonCode | null = null;
        const spot = meta.underlyingSecid ? dataset.instrumentsBySecid.get(meta.underlyingSecid) : undefined;
        if (!spot || !['stock','pref'].includes(spot.assetType)) reason = 'MISSING_UNDERLYING';
        else if (!activeOnDate(meta, date) || !activeOnDate(spot, date)) reason = 'NOT_LISTED';
        else if (!dataset.barBySecidDate.get(meta.secid)?.get(date)?.isValid ||
                 !dataset.barBySecidDate.get(spot.secid)?.get(date)?.isValid) reason = 'INVALID_OR_MISSING_BARS';
        else {
          const bars = dataset.barsBySecid.get(meta.secid) ?? [];
          const idx = dataset.barIdxMapBySecid.get(meta.secid)?.get(date) ?? -1;
          const spotMap = dataset.barBySecidDate.get(spot.secid);
          const window = bars.slice(Math.max(0, idx - params.lookbackDays + 1), idx + 1).filter(bar => {
            const spotBar = spotMap?.get(bar.tradeDate);
            return bar.isValid && bar.adjClose > 0 && Boolean(spotBar?.isValid) &&
              (spotBar?.adjClose ?? 0) > 0 && !(bar.high <= bar.low && bar.turnoverRub > 0);
          });
          if (window.length < 15) reason = 'MISSING_SYNCHRONIZED_PAIR_DATA';
          else if (window.some(b => !b.contractSecid)) reason = 'MISSING_CONTRACT_PROVENANCE';
          else {
            const spotBars = dataset.barsBySecid.get(spot.secid) ?? [];
            const spotIdx = dataset.barIdxMapBySecid.get(spot.secid)?.get(date) ?? -1;
            const avgFut = bars.slice(Math.max(0, idx - 19), idx + 1).filter(b=>b.isValid).reduce((s,b)=>s+b.turnoverRub,0)/Math.max(1,bars.slice(Math.max(0,idx-19),idx+1).filter(b=>b.isValid).length);
            const spotWindow = spotBars.slice(Math.max(0,spotIdx-19),spotIdx+1).filter(b=>b.isValid);
            const avgSpot = spotWindow.reduce((s,b)=>s+b.turnoverRub,0)/Math.max(1,spotWindow.length);
            if (avgFut < params.minTurnoverRub * 0.2 || avgSpot < params.minTurnoverRub * 0.35) reason = 'INSUFFICIENT_LIQUIDITY';
          }
        }
        push(reason ? reasonItem(meta.secid, meta.secid, meta.underlyingSecid, meta.shortName, reason) : null);
      } else {
        const reason = classifyEquity(dataset, code, meta.secid, date, params);
        push(reason ? reasonItem(meta.secid, meta.secid, null, meta.shortName, reason) : null);
      }
    }
  }

  const exclusionReasonCounts: Partial<Record<CoverageReasonCode, number>> = {};
  for (const item of exclusions) exclusionReasonCounts[item.reasonCode!] = (exclusionReasonCounts[item.reasonCode!] ?? 0) + 1;
  return {
    strategyCode: code,
    universeCount,
    evaluatedCount,
    excludedCount: exclusions.length,
    signalCount,
    exclusionReasonCounts,
    exclusions,
    countRule: 'one_primary_reason_per_universe_item',
  };
}

export function buildInstrumentCoverageDiagnostics(
  dataset: MarketDataset, date: string,
  paramsByStrategy: Record<string, StrategyParamSchema>,
  signalCountsByStrategy: Record<string, number>
): StrategyCoverage[] {
  return ['H1','H2','H3','H4','H5','H6','H7'].map(code => buildOne(
    dataset, code, date, paramsByStrategy[code], signalCountsByStrategy[code] ?? 0
  ));
}
