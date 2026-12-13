import type { BacktestRequest, StrategyParamSchema } from '../types/quant.ts';

export type OptimizerParamKey =
  | 'lookbackDays' | 'zScoreThreshold' | 'holdingDays' | 'minTurnoverRub'
  | 'allowShort' | 'skipDividendCutoffDays' | 'useRegimeFilter' | 'maxRviThreshold'
  | 'maxAtrPct' | 'stopLossMode' | 'stopLossValue' | 'takeProfitMode' | 'takeProfitValue'
  | 'volatilitySizing' | 'minDaysBetweenSignals' | 'benchmarkMode' | 'factorCode'
  | 'bbPeriod' | 'bbStdDev' | 'turnoverRatioThreshold' | 'consecutiveDays' | 'pairUniverse';

export type OptimizerDimension =
  | { key: OptimizerParamKey; kind: 'number'; min: number; max: number; step?: number; scale?: 'linear' | 'log' }
  | { key: OptimizerParamKey; kind: 'category'; values: readonly (string | number)[] }
  | { key: OptimizerParamKey; kind: 'boolean' };

const COMMON_DIMENSIONS: readonly OptimizerDimension[] = [
  { key: 'lookbackDays', kind: 'number', min: 15, max: 120, step: 5 },
  { key: 'holdingDays', kind: 'number', min: 1, max: 20, step: 1 },
  { key: 'minTurnoverRub', kind: 'number', min: 50_000_000, max: 2_000_000_000, scale: 'log' },
  { key: 'allowShort', kind: 'boolean' },
  { key: 'skipDividendCutoffDays', kind: 'number', min: 0, max: 10, step: 1 },
  { key: 'useRegimeFilter', kind: 'boolean' },
  { key: 'maxRviThreshold', kind: 'number', min: 20, max: 60, step: 1 },
  { key: 'maxAtrPct', kind: 'number', min: 0, max: 15, step: 0.5 },
  { key: 'stopLossMode', kind: 'category', values: ['none', 'atr', 'pct'] },
  { key: 'stopLossValue', kind: 'number', min: 0.5, max: 5, step: 0.25 },
  { key: 'takeProfitMode', kind: 'category', values: ['none', 'atr', 'pct'] },
  { key: 'takeProfitValue', kind: 'number', min: 0.5, max: 10, step: 0.25 },
  { key: 'volatilitySizing', kind: 'boolean' },
  { key: 'minDaysBetweenSignals', kind: 'number', min: 0, max: 10, step: 1 },
];

const STRATEGY_DIMENSIONS: Record<string, readonly OptimizerDimension[]> = {
  H1: [{ key: 'zScoreThreshold', kind: 'number', min: 0.8, max: 3.5, step: 0.05 }],
  H2: [
    { key: 'zScoreThreshold', kind: 'number', min: 0.8, max: 3.5, step: 0.05 },
    { key: 'benchmarkMode', kind: 'category', values: ['sector_index', 'equal_weight_basket', 'turnover_weighted_basket'] },
  ],
  H3: [
    { key: 'zScoreThreshold', kind: 'number', min: 0.8, max: 3.5, step: 0.05 },
    { key: 'factorCode', kind: 'category', values: ['AUTO_EXPORT', 'BRENT', 'NATGAS', 'GOLD', 'PALLADIUM', 'ALUMINUM', 'COPPER'] },
  ],
  H4: [{ key: 'zScoreThreshold', kind: 'number', min: 0.8, max: 3.5, step: 0.05 }],
  H5: [
    { key: 'bbPeriod', kind: 'number', min: 8, max: 60, step: 2 },
    { key: 'bbStdDev', kind: 'number', min: 1, max: 3.5, step: 0.1 },
  ],
  H6: [
    { key: 'turnoverRatioThreshold', kind: 'number', min: 1.05, max: 4, step: 0.05 },
    { key: 'consecutiveDays', kind: 'number', min: 1, max: 10, step: 1 },
  ],
  H7: [
    { key: 'zScoreThreshold', kind: 'number', min: 0.8, max: 3.5, step: 0.05 },
    { key: 'pairUniverse', kind: 'category', values: ['ord_pref', 'sector_peers', 'all'] },
  ],
};

const HALTON_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79];

export interface OptimizerCandidate {
  candidateKey: string;
  ordinal: number;
  phase: 'BROAD' | 'REFINEMENT';
  params: StrategyParamSchema;
}

export interface OptimizerCandidateScore {
  candidateKey: string;
  /** Composite score calculated only from TRAIN and TRAIN-contained Walk-Forward folds. */
  trainScore: number;
  walkForwardScore: number;
}

function radicalInverse(index: number, base: number): number {
  let n = index;
  let fraction = 1 / base;
  let result = 0;
  while (n > 0) {
    result += (n % base) * fraction;
    n = Math.floor(n / base);
    fraction /= base;
  }
  return result;
}

function stableValue(value: unknown): string {
  if (typeof value === 'number') return Number(value.toPrecision(12)).toString();
  return String(value);
}

export function getOptimizerDimensions(strategyCode: string): OptimizerDimension[] {
  const specific = STRATEGY_DIMENSIONS[strategyCode];
  if (!specific) throw new Error(`Многомерный оптимизатор не поддерживает стратегию ${strategyCode}.`);
  const dimensions = [...COMMON_DIMENSIONS, ...specific];
  // H7 currently evaluates paired-leg risk exits from synchronized closes only;
  // do not optimize stop/target thresholds until conservative joint OHLC execution exists.
  const eligible = strategyCode === 'H7'
    ? dimensions.filter((dimension) => !['stopLossMode', 'stopLossValue', 'takeProfitMode', 'takeProfitValue'].includes(dimension.key))
    : dimensions;
  return eligible.map((dimension) => ({ ...dimension } as OptimizerDimension));
}

function sampleDimension(dimension: OptimizerDimension, unit: number): unknown {
  if (dimension.kind === 'boolean') return unit >= 0.5;
  if (dimension.kind === 'category') {
    const index = Math.min(dimension.values.length - 1, Math.floor(unit * dimension.values.length));
    return dimension.values[index];
  }
  const min = dimension.min;
  const max = dimension.max;
  const raw = dimension.scale === 'log'
    ? Math.exp(Math.log(min) + unit * (Math.log(max) - Math.log(min)))
    : min + unit * (max - min);
  const step = dimension.step ?? 0;
  const rounded = step > 0 ? min + Math.round((raw - min) / step) * step : raw;
  return Number(Math.max(min, Math.min(max, rounded)).toPrecision(10));
}

function normalizeInactiveRiskParameters(params: StrategyParamSchema, base: StrategyParamSchema): StrategyParamSchema {
  const normalized = { ...params };
  if (normalized.stopLossMode === 'none') normalized.stopLossValue = base.stopLossValue ?? 2;
  if (normalized.takeProfitMode === 'none') normalized.takeProfitValue = base.takeProfitValue ?? 3;
  if (!normalized.useRegimeFilter) normalized.maxRviThreshold = base.maxRviThreshold ?? 40;
  return normalized;
}

function candidateKey(params: StrategyParamSchema): string {
  const sorted = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  return sorted.map(([key, value]) => `${key}=${stableValue(value)}`).join('|');
}

/** Deterministic broad stratified coverage across all strategy-consumed dimensions. */
export function generateBroadOptimizerCandidates(
  strategyCode: string,
  baseParams: StrategyParamSchema,
  count: number,
  seed = 1
): OptimizerCandidate[] {
  if (!Number.isInteger(count) || count < 1 || count > 25_000) {
    throw new Error('Размер широкого поиска должен быть от 1 до 25 000 кандидатов.');
  }
  const dimensions = getOptimizerDimensions(strategyCode);
  if (dimensions.length > HALTON_PRIMES.length) throw new Error('Недостаточно баз для генератора последовательности.');
  const seen = new Set<string>();
  const candidates: OptimizerCandidate[] = [];
  let ordinal = 0;
  let attempts = 0;
  while (candidates.length < count && attempts < count * 30) {
    const index = Math.max(1, seed + attempts + 1);
    const params = { ...baseParams } as StrategyParamSchema;
    dimensions.forEach((dimension, dimensionIndex) => {
      const value = sampleDimension(dimension, radicalInverse(index, HALTON_PRIMES[dimensionIndex]));
      (params as unknown as Record<string, unknown>)[dimension.key] = value;
    });
    if (strategyCode === 'H4') params.allowUnverifiedPitResearch = true;
    const effectiveParams = normalizeInactiveRiskParameters(params, baseParams);
    const key = candidateKey(effectiveParams);
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ candidateKey: key, ordinal: ordinal++, phase: 'BROAD', params: effectiveParams });
    }
    attempts++;
  }
  return candidates;
}

/**
 * Refines several distinct high-quality TRAIN/WF regions. No TEST metric is accepted by
 * this API, making holdout leakage structurally harder than a caller-side convention.
 */
export function generateRefinementCandidates(
  strategyCode: string,
  baseParams: StrategyParamSchema,
  scores: OptimizerCandidateScore[],
  broadCandidates: OptimizerCandidate[],
  count: number,
  seed = 10_001
): OptimizerCandidate[] {
  if (!Number.isInteger(count) || count < 1 || count > 10_000) {
    throw new Error('Размер уточняющего поиска должен быть от 1 до 10 000 кандидатов.');
  }
  const dimensions = getOptimizerDimensions(strategyCode);
  const byKey = new Map(broadCandidates.map((candidate) => [candidate.candidateKey, candidate]));
  const ranked = scores
    .filter((score) => Number.isFinite(score.trainScore) && Number.isFinite(score.walkForwardScore) && score.walkForwardScore > -9)
    .map((score) => ({ score, candidate: byKey.get(score.candidateKey) }))
    .filter((item): item is { score: OptimizerCandidateScore; candidate: OptimizerCandidate } => Boolean(item.candidate))
    .sort((a, b) => (b.score.walkForwardScore * 0.6 + b.score.trainScore * 0.4) - (a.score.walkForwardScore * 0.6 + a.score.trainScore * 0.4));
  const centers: StrategyParamSchema[] = [];
  for (const item of ranked) {
    const candidate = item.candidate.params;
    const requiredDifferences = Math.max(1, Math.ceil(dimensions.length * 0.25));
    const distinct = centers.every((center) => dimensions.filter((dimension) =>
      stableValue((center as unknown as Record<string, unknown>)[dimension.key]) !== stableValue((candidate as unknown as Record<string, unknown>)[dimension.key])
    ).length >= requiredDifferences);
    if (distinct) centers.push(candidate);
    if (centers.length >= Math.min(12, Math.max(3, Math.ceil(Math.sqrt(count))))) break;
  }
  if (centers.length === 0) return [];

  const seen = new Set(broadCandidates.map((candidate) => candidate.candidateKey));
  const results: OptimizerCandidate[] = [];
  let attempts = 0;
  while (results.length < count && attempts < count * 40) {
    const center = centers[attempts % centers.length];
    const params = { ...baseParams, ...center } as StrategyParamSchema;
    const index = Math.max(1, seed + attempts + 1);
    dimensions.forEach((dimension, dimensionIndex) => {
      if (dimension.kind !== 'number') return;
      const centerValue = Number((center as unknown as Record<string, unknown>)[dimension.key]);
      const radius = (dimension.max - dimension.min) * 0.2;
      const low = Math.max(dimension.min, centerValue - radius);
      const high = Math.min(dimension.max, centerValue + radius);
      const unit = radicalInverse(index, HALTON_PRIMES[dimensionIndex]);
      const raw = dimension.scale === 'log' && low > 0
        ? Math.exp(Math.log(low) + unit * (Math.log(high) - Math.log(low)))
        : low + unit * (high - low);
      const step = dimension.step ?? 0;
      const value = step > 0 ? dimension.min + Math.round((raw - dimension.min) / step) * step : raw;
      (params as unknown as Record<string, unknown>)[dimension.key] = Number(Math.max(low, Math.min(high, value)).toPrecision(10));
    });
    if (strategyCode === 'H4') params.allowUnverifiedPitResearch = true;
    const effectiveParams = normalizeInactiveRiskParameters(params, baseParams);
    const key = candidateKey(effectiveParams);
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ candidateKey: key, ordinal: results.length, phase: 'REFINEMENT', params: effectiveParams });
    }
    attempts++;
  }
  return results;
}

/** Build a search request whose complete data window ends at the TRAIN boundary. */
export function buildOptimizerTrainRequest(baseRequest: BacktestRequest, params: StrategyParamSchema): BacktestRequest {
  return {
    ...baseRequest,
    params,
    dateTo: baseRequest.trainEndDate,
    trainEndDate: baseRequest.trainEndDate,
    runWalkForward: true,
  };
}


export interface PortfolioTrainScoreInput {
  sharpeRatio: number | null;
  totalNetReturnPct: number;
  liquidationNetReturnPct?: number | null;
  maxDrawdownPct: number;
}

/** Bounded portfolio score; invalid metrics receive a deliberately poor score. */
export function scorePortfolioTrain(input: PortfolioTrainScoreInput): number {
  const sharpe = input.sharpeRatio;
  const returnPct = input.liquidationNetReturnPct ?? input.totalNetReturnPct;
  const drawdownPct = Math.abs(input.maxDrawdownPct);
  if (!Number.isFinite(returnPct) || !Number.isFinite(drawdownPct)) return -100;
  const score =
    0.55 * (sharpe !== null && Number.isFinite(sharpe) ? sharpe : -10) +
    0.25 * Math.max(-10, Math.min(10, returnPct / 5)) -
    0.20 * Math.min(10, drawdownPct / 5);
  return Number.isFinite(score) ? score : -100;
}

export interface PortfolioRankCandidate extends OptimizerCandidateScore {
  portfolioScore: number;
}

/** Final TRAIN-only ranking. No TEST metric is part of this input contract. */
export function rankPortfolioTrainCandidates<T extends PortfolioRankCandidate>(candidates: T[]): T[] {
  return [...candidates].sort((a, b) => {
    const scoreA = 0.50 * a.walkForwardScore + 0.20 * a.trainScore + 0.30 * a.portfolioScore;
    const scoreB = 0.50 * b.walkForwardScore + 0.20 * b.trainScore + 0.30 * b.portfolioScore;
    return scoreB - scoreA;
  });
}
