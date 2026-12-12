import { resolveH1UnitExecution } from './tradeAccounting.ts';

export interface RiskPlanBar {
  high: number;
  low: number;
  close: number;
  adjClose: number;
  isValid: boolean;
}

export interface RiskPlanInstrument {
  secid: string;
  assetType: string;
  lotSize: number;
}

export interface SignalRiskPlanInput {
  strategyCode: string;
  direction: string;
  deviationValue: number;
  closePrice: number;
  expectedCostBps: number;
  holdingDays: number;
  paramsSnapshot: Record<string, unknown>;
  primary: RiskPlanInstrument | null;
  pair: RiskPlanInstrument | null;
  primaryBars: RiskPlanBar[];
  pairBars: RiskPlanBar[];
  referenceNotionalRub?: number;
}

export interface SignalRiskPlan {
  status: 'READY' | 'UNAVAILABLE';
  reason: string | null;
  referenceNotionalRub: number;
  riskBaseRub: number | null;
  grossExposureRub: number | null;
  primaryQuantity: number | null;
  pairQuantity: number | null;
  primaryDirection: 'Long' | 'Short' | null;
  pairDirection: 'Long' | 'Short' | null;
  primaryNotionalRub: number | null;
  pairNotionalRub: number | null;
  stopLossPct: number | null;
  takeProfitPct: number | null;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
  maxLossRub: number | null;
  grossRewardRub: number | null;
  estimatedCostsRub: number | null;
  netRewardRub: number | null;
  riskReward: number | null;
  holdingDays: number;
  exitRule: string;
  pricingNote: string;
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Mirrors the signal engine's 14-session adjusted true-range calculation. */
export function calculateRiskPlanAtrPct(bars: RiskPlanBar[]): number | null {
  if (bars.length < 15) return null;
  const window = bars.slice(-15);
  let total = 0;
  let count = 0;
  for (let i = 1; i < window.length; i++) {
    const current = window[i];
    const previous = window[i - 1];
    if (!current?.isValid || !previous?.isValid || current.close <= 0 || previous.close <= 0) continue;
    const adjustment = current.adjClose / current.close;
    const high = current.high * adjustment;
    const low = current.low * adjustment;
    const previousClose = previous.adjClose;
    const trueRange = Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
    if (Number.isFinite(trueRange) && trueRange >= 0) {
      total += trueRange;
      count++;
    }
  }
  const lastClose = window[window.length - 1]?.adjClose ?? 0;
  return count > 0 && lastClose > 0 ? (total / count / lastClose) * 100 : null;
}

function resolveRiskPct(
  mode: unknown,
  value: unknown,
  atrPct: number | null
): number | null {
  if (mode !== 'atr' && mode !== 'pct') return null;
  if (!finitePositive(value)) return null;
  const base = mode === 'pct' ? value : atrPct;
  return finitePositive(base) ? Number((base * (mode === 'atr' ? value : 1)).toFixed(3)) : null;
}

function unavailable(reason: string, input: SignalRiskPlanInput, referenceNotionalRub: number): SignalRiskPlan {
  return {
    status: 'UNAVAILABLE',
    reason,
    referenceNotionalRub,
    riskBaseRub: null,
    grossExposureRub: null,
    primaryQuantity: null,
    pairQuantity: null,
    primaryDirection: null,
    pairDirection: null,
    primaryNotionalRub: null,
    pairNotionalRub: null,
    stopLossPct: null,
    takeProfitPct: null,
    stopLossPrice: null,
    takeProfitPrice: null,
    maxLossRub: null,
    grossRewardRub: null,
    estimatedCostsRub: null,
    netRewardRub: null,
    riskReward: null,
    holdingDays: input.holdingDays,
    exitRule: 'Выход по правилу стратегии или по времени удержания',
    pricingNote: 'Фактическая цена входа заранее неизвестна.',
  };
}

/**
 * Builds a transparent reference-size scenario. It does not choose personal capital
 * or risk tolerance: the default 500k RUB is an illustrative notional, not a recommendation.
 */
export function buildSignalRiskPlan(input: SignalRiskPlanInput): SignalRiskPlan {
  const referenceNotionalRub = finitePositive(input.referenceNotionalRub)
    ? input.referenceNotionalRub
    : 500_000;
  const params = input.paramsSnapshot;
  const primaryAtrPct = calculateRiskPlanAtrPct(input.primaryBars);
  const pairAtrPct = input.strategyCode === 'H7'
    ? calculateRiskPlanAtrPct(input.pairBars)
    : null;
  const atrPct = primaryAtrPct !== null && pairAtrPct !== null
    ? (primaryAtrPct + pairAtrPct) / 2
    : primaryAtrPct ?? pairAtrPct;
  const stopLossPct = resolveRiskPct(params.stopLossMode, params.stopLossValue, atrPct);
  const takeProfitPct = resolveRiskPct(params.takeProfitMode, params.takeProfitValue, atrPct);

  if (input.direction !== 'Long' && input.direction !== 'Short' && input.direction !== 'Pair / Spread') {
    return unavailable('Для нейтрального направления торговый план не рассчитывается.', input, referenceNotionalRub);
  }
  if (stopLossPct === null || takeProfitPct === null) {
    return unavailable('В сохранённых параметрах сигнала нет действующих Stop-Loss и Take-Profit либо недостаточно данных для ATR.', input, referenceNotionalRub);
  }
  if (!input.primary || !finitePositive(input.closePrice) || !Number.isInteger(input.primary.lotSize) || input.primary.lotSize <= 0) {
    return unavailable('Нет корректной цены или размера лота основного инструмента.', input, referenceNotionalRub);
  }

  let primaryQuantity: number;
  let pairQuantity: number | null = null;
  let primaryDirection: 'Long' | 'Short' | null = null;
  let pairDirection: 'Long' | 'Short' | null = null;
  let primaryNotionalRub: number;
  let pairNotionalRub: number | null = null;
  let riskBaseRub: number;
  let grossExposureRub: number;

  if (input.strategyCode === 'H1' && input.direction === 'Pair / Spread') {
    if (!input.pair || input.pair.assetType !== 'future') {
      return unavailable('Не найдены данные фьючерса для расчёта двух ног H1.', input, referenceNotionalRub);
    }
    const contractNotional = params.futContractNotionalRub;
    const underlyingUnits = params.futLotSize;
    if (!finitePositive(contractNotional) || !finitePositive(underlyingUnits) || !Number.isInteger(underlyingUnits)) {
      return unavailable('В снимке H1 нет фактического номинала контракта или количества базовых единиц.', input, referenceNotionalRub);
    }
    const unit = resolveH1UnitExecution(input.closePrice, contractNotional, input.primary.lotSize, underlyingUnits);
    if (!unit || unit.stockNotionalRub <= 0) {
      return unavailable('Не удалось согласовать лот акции и фьючерсный контракт H1.', input, referenceNotionalRub);
    }
    const contracts = Math.floor(referenceNotionalRub / unit.stockNotionalRub);
    if (contracts < 1) {
      return unavailable('Условного объёма недостаточно даже для одного согласованного контракта H1.', input, referenceNotionalRub);
    }
    pairQuantity = contracts;
    primaryQuantity = unit.stockShares * contracts;
    primaryDirection = input.deviationValue > 0 ? 'Long' : 'Short';
    pairDirection = input.deviationValue > 0 ? 'Short' : 'Long';
    primaryNotionalRub = unit.stockNotionalRub * contracts;
    pairNotionalRub = unit.futuresNotionalRub * contracts;
    riskBaseRub = primaryNotionalRub;
    grossExposureRub = primaryNotionalRub + pairNotionalRub;
  } else if (input.strategyCode === 'H7' && input.direction === 'Pair / Spread') {
    const hedgeRatioValue = params.hedgeRatio;
    if (!input.pair || !finitePositive(hedgeRatioValue) || !finitePositive(params.legBPrice ?? params.legAPrice)) {
      return unavailable('Для H7 не хватает второй ноги или коэффициента хеджирования.', input, referenceNotionalRub);
    }
    const pairClose = finitePositive(params.legBPrice)
      ? params.legBPrice
      : input.pairBars[input.pairBars.length - 1]?.adjClose;
    if (!finitePositive(pairClose)) {
      return unavailable('Нет актуальной цены второй ноги H7.', input, referenceNotionalRub);
    }
    const hedgeRatio = hedgeRatioValue;
    const primaryWeight = 1 / (1 + hedgeRatio);
    const pairWeight = hedgeRatio / (1 + hedgeRatio);
    primaryQuantity = Math.floor((referenceNotionalRub * primaryWeight / input.closePrice) / input.primary.lotSize) * input.primary.lotSize;
    primaryDirection = input.deviationValue > 0 ? 'Short' : 'Long';
    pairDirection = input.deviationValue > 0 ? 'Long' : 'Short';
    pairQuantity = Math.floor((referenceNotionalRub * pairWeight / pairClose) / input.pair.lotSize) * input.pair.lotSize;
    if (primaryQuantity < input.primary.lotSize || pairQuantity < input.pair.lotSize) {
      return unavailable('Условного объёма недостаточно для минимального лота одной из ног H7.', input, referenceNotionalRub);
    }
    primaryNotionalRub = primaryQuantity * input.closePrice;
    pairNotionalRub = pairQuantity * pairClose;
    riskBaseRub = referenceNotionalRub;
    grossExposureRub = primaryNotionalRub + pairNotionalRub;
  } else {
    if (input.direction === 'Pair / Spread') {
      return unavailable('Парная конструкция не поддерживается для этой стратегии.', input, referenceNotionalRub);
    }
    primaryQuantity = Math.floor((referenceNotionalRub / input.closePrice) / input.primary.lotSize) * input.primary.lotSize;
    if (primaryQuantity < input.primary.lotSize) {
      return unavailable('Условного объёма недостаточно для минимального лота инструмента.', input, referenceNotionalRub);
    }
    primaryNotionalRub = primaryQuantity * input.closePrice;
    primaryDirection = input.direction === 'Long' ? 'Long' : 'Short';
    riskBaseRub = primaryNotionalRub;
    grossExposureRub = primaryNotionalRub;
  }

  const grossStopLossRub = riskBaseRub * stopLossPct / 100;
  const grossRewardRub = riskBaseRub * takeProfitPct / 100;
  const estimatedCostsRub = riskBaseRub * Math.max(0, input.expectedCostBps) / 10_000;
  const maxLossRub = grossStopLossRub + estimatedCostsRub;
  const netRewardRub = grossRewardRub - estimatedCostsRub;
  const stopLossPrice = input.direction === 'Long'
    ? input.closePrice * (1 - stopLossPct / 100)
    : input.direction === 'Short'
      ? input.closePrice * (1 + stopLossPct / 100)
      : null;
  const takeProfitPrice = input.direction === 'Long'
    ? input.closePrice * (1 + takeProfitPct / 100)
    : input.direction === 'Short'
      ? input.closePrice * (1 - takeProfitPct / 100)
      : null;

  return {
    status: 'READY',
    reason: null,
    referenceNotionalRub,
    riskBaseRub,
    grossExposureRub,
    primaryQuantity,
    pairQuantity,
    primaryDirection,
    pairDirection,
    primaryNotionalRub,
    pairNotionalRub,
    stopLossPct,
    takeProfitPct,
    stopLossPrice,
    takeProfitPrice,
    maxLossRub,
    grossRewardRub,
    estimatedCostsRub,
    netRewardRub,
    riskReward: maxLossRub > 0 ? netRewardRub / maxLossRub : null,
    holdingDays: input.holdingDays,
    exitRule: `Stop-Loss / Take-Profit либо выход через ${input.holdingDays} торговых сессий; для H1 дополнительно действует экспирация контракта.`,
    pricingNote: input.direction === 'Pair / Spread'
      ? 'Для пары SL/TP заданы по доходности всей конструкции, а не как отдельные цены каждой ноги.'
      : 'Цены SL/TP ориентировочные от последнего закрытия. Фактический вход будет по доступной цене следующей сессии.',
  };
}
