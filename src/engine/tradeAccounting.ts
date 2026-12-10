/**
 * @file Единый модуль торговой бухгалтерии и расчёта P&L/издержек для Backtest Engine,
 * Portfolio Simulator, Screener Service и журнала бумажных сделок.
 * Гарантирует 100% математическую согласованность направления позиций H1/H7,
 * линейного расчёта доходности Short от начального номинала и раздельных комиссий ног.
 */
import type { SignalDirection } from '../types/quant.ts';

/** Класс торговой конструкции для раздельного учёта комиссий и сборов. */
export type InstrumentTradeClass = 'SINGLE' | 'H7_PAIR' | 'H1_FUT_SPREAD';

/** Определяет класс торговой конструкции по коду стратегии и направлению. */
export function resolveTradeClass(
  strategyCode: string,
  direction: SignalDirection | string
): InstrumentTradeClass {
  if (direction === 'Pair / Spread') {
    if (strategyCode !== 'H1' && strategyCode !== 'H7') return 'SINGLE';
    if (strategyCode === 'H1') return 'H1_FUT_SPREAD';
    return 'H7_PAIR';
  }
  return 'SINGLE';
}

/** Returns the direction of the primary leg in an H1/H7 pair. */
export function getPairPrimaryLegDirection(strategyCode: string, deviationValue: number): 'Long' | 'Short' {
  if (strategyCode === 'H1') return getH1LegDirections(deviationValue).spotDirection;
  return deviationValue > 0 ? 'Short' : 'Long';
}

/** Validates the minimum actual inputs required to open a new pair trade. */
export function validatePairTradeEntry(params: {
  strategyCode: string;
  direction: SignalDirection | string;
  pairSecid?: string | null;
  pairEntryPrice?: number | null;
  plannedPairEntryPrice?: number | null;
  deviationValue?: number | null;
  hedgeRatio?: number | null;
  primaryQuantity?: number | null;
  pairQuantity?: number | null;
}): string | null {
  if (params.direction !== 'Pair / Spread') return null;
  if (params.strategyCode !== 'H1' && params.strategyCode !== 'H7') {
    return 'Парные сделки поддерживаются только для H1 и H7.';
  }
  if (!params.pairSecid) return 'Для парной сделки не указан инструмент второй ноги.';
  if (!Number.isFinite(params.pairEntryPrice) || (params.pairEntryPrice ?? 0) <= 0) {
    return 'Для новой парной сделки обязательна фактическая цена входа второй ноги.';
  }
  if (!Number.isFinite(params.plannedPairEntryPrice) || (params.plannedPairEntryPrice ?? 0) <= 0) {
    return 'Для расчёта проскальзывания укажите плановую цену входа второй ноги.';
  }
  if (!Number.isFinite(params.deviationValue)) {
    return 'Для новой парной сделки обязательно исходное отклонение сигнала.';
  }
  if (!Number.isInteger(params.primaryQuantity) || (params.primaryQuantity ?? 0) <= 0 ||
    !Number.isInteger(params.pairQuantity) || (params.pairQuantity ?? 0) <= 0) {
    return 'Для точного PnL укажите фактическое целое количество обеих ног.';
  }
  if (params.strategyCode === 'H7' &&
    (!Number.isFinite(params.hedgeRatio) || (params.hedgeRatio ?? 0) <= 0)) {
    return 'Для H7 обязателен положительный hedge ratio.';
  }
  return null;
}

/**
 * Единое правило направления ног для базисного арбитража H1:
 * - Z > 0 (фьючерс дорогой относительно spot+carry): Long акция + Short фьючерс (`sign = +1`);
 * - Z <= 0 (фьючерс дешёвый относительно spot+carry): Short акция + Long фьючерс (`sign = -1`).
 */
export function getH1LegDirections(deviationValue: number): {
  sign: 1 | -1;
  spotDirection: 'Long' | 'Short';
  futuresDirection: 'Long' | 'Short';
} {
  if (deviationValue > 0) {
    return {
      sign: 1,
      spotDirection: 'Long',
      futuresDirection: 'Short',
    };
  }
  return {
    sign: -1,
    spotDirection: 'Short',
    futuresDirection: 'Long',
  };
}

/**
 * Единая формула валовой доходности позиции (в долях от начального номинала, 0.05 = +5%):
 * - Long: (exit - entry) / entry
 * - Short: (entry - exit) / entry (линейный P&L от начального номинала, без 1/x искажения)
 * - H1 (Spot + FORTS): sign * ((spotExit/spotEntry - 1) - (futExit/futEntry - 1))
 * - H7 (Pair Stock + Stock): sign * (wA * (legAExit/legAEntry - 1) - wB * (legBExit/legBEntry - 1))
 */
export function computeTradeGrossReturnRatio(params: {
  strategyCode: string;
  direction: SignalDirection | string;
  entryPrice: number;
  exitPrice: number;
  pairEntryPrice?: number | null;
  pairExitPrice?: number | null;
  deviationValue?: number;
  hedgeRatio?: number | null;
  /** Actual executed units for both legs; required for exact journal P&L. */
  primaryQuantity?: number;
  pairQuantity?: number;
  /** Actual H1 quantities; retained for discrete H1 accounting compatibility. */
  spotQuantity?: number;
  futuresContractsCount?: number;
  referenceNotionalRub?: number;
}): number {
  const {
    strategyCode,
    direction,
    entryPrice,
    exitPrice,
    pairEntryPrice,
    pairExitPrice,
    deviationValue = 0,
    hedgeRatio = 1,
    spotQuantity,
    futuresContractsCount,
    referenceNotionalRub,
    primaryQuantity,
    pairQuantity,
  } = params;

  if (direction === 'Pair / Spread' && strategyCode !== 'H1' && strategyCode !== 'H7') return 0;

  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(exitPrice) || exitPrice <= 0) {
    return 0;
  }

  if (direction === 'Long') {
    return (exitPrice - entryPrice) / entryPrice;
  }

  if (direction === 'Short') {
    return (entryPrice - exitPrice) / entryPrice;
  }

  if (direction === 'Pair / Spread') {
    if (
      pairEntryPrice === null ||
      pairEntryPrice === undefined ||
      pairExitPrice === null ||
      pairExitPrice === undefined ||
      pairEntryPrice <= 0 ||
      pairExitPrice <= 0
    ) {
      return 0;
    }

    const rSpot = exitPrice / entryPrice - 1;
    const rPair = pairExitPrice / pairEntryPrice - 1;

    if (strategyCode === 'H7') {
      if (
        Number.isInteger(primaryQuantity) && primaryQuantity! > 0 &&
        Number.isInteger(pairQuantity) && pairQuantity! > 0 &&
        Number.isFinite(referenceNotionalRub) && referenceNotionalRub! > 0
      ) {
        const sign = deviationValue > 0 ? -1 : 1;
        const primaryPnlRub = primaryQuantity! * (exitPrice - entryPrice);
        const pairPnlRub = pairQuantity! * (pairExitPrice - pairEntryPrice);
        return (sign * (primaryPnlRub - pairPnlRub)) / referenceNotionalRub!;
      }
      const h = hedgeRatio && hedgeRatio > 0 ? hedgeRatio : 1;
      const wA = 1 / (1 + h);
      const wB = h / (1 + h);
      const sign = deviationValue > 0 ? -1 : 1;
      return sign * (wA * rSpot - wB * rPair);
    }

    // H1 discrete execution: use actual stock shares and whole FORTS contracts.
    const actualSpotQuantity = primaryQuantity ?? spotQuantity;
    const actualFuturesContracts = pairQuantity ?? futuresContractsCount;
    if (
      strategyCode === 'H1' &&
      Number.isInteger(actualSpotQuantity) && actualSpotQuantity! > 0 &&
      Number.isInteger(actualFuturesContracts) && actualFuturesContracts! > 0 &&
      Number.isFinite(referenceNotionalRub) && referenceNotionalRub! > 0
    ) {
      const { sign } = getH1LegDirections(deviationValue);
      const stockPnlRub = actualSpotQuantity! * (exitPrice - entryPrice);
      const futuresPnlRub = actualFuturesContracts! * (pairEntryPrice - pairExitPrice);
      return (sign * (stockPnlRub + futuresPnlRub)) / referenceNotionalRub!;
    }

    // Legacy normalized H1 return for signal-level research without execution quantities.
    const { sign } = getH1LegDirections(deviationValue);
    return sign * (rSpot - rPair);
  }

  return 0;
}


/** Rejects incomplete or invalid H1 spot/futures price observations before marking journal PnL exact. */
export function validateH1PairPriceMovement(params: {
  strategyCode: string;
  direction: SignalDirection | string;
  entryPrice: number;
  exitPrice: number;
  pairEntryPrice?: number | null;
  pairExitPrice?: number | null;
}): boolean {
  if (params.strategyCode !== 'H1' || params.direction !== 'Pair / Spread') return false;
  return ![
    params.entryPrice,
    params.exitPrice,
    params.pairEntryPrice,
    params.pairExitPrice,
  ].every((price) => typeof price === 'number' && Number.isFinite(price) && price > 0);
}

/** Quality gate for realized journal PnL: pair trades require actual fills for both legs. */
export type TradePnlQuality = 'EXACT' | 'INCOMPLETE';

export function resolveTradePnlQuality(params: {
  strategyCode: string;
  direction: SignalDirection | string;
  pairEntryPrice?: number | null;
  plannedPairEntryPrice?: number | null;
  pairExitPrice?: number | null;
  deviationValue?: number | null;
  hedgeRatio?: number | null;
  primaryQuantity?: number | null;
  pairQuantity?: number | null;
  referenceNotionalRub?: number | null;
}): TradePnlQuality {
  if (params.direction !== 'Pair / Spread') return 'EXACT';
  if (params.strategyCode !== 'H1' && params.strategyCode !== 'H7') return 'INCOMPLETE';
  if (!Number.isFinite(params.pairEntryPrice) || (params.pairEntryPrice ?? 0) <= 0) return 'INCOMPLETE';
  if (!Number.isFinite(params.plannedPairEntryPrice) || (params.plannedPairEntryPrice ?? 0) <= 0) return 'INCOMPLETE';
  if (!Number.isFinite(params.pairExitPrice) || (params.pairExitPrice ?? 0) <= 0) return 'INCOMPLETE';
  if (!Number.isFinite(params.deviationValue)) return 'INCOMPLETE';
  if (!Number.isInteger(params.primaryQuantity) || (params.primaryQuantity ?? 0) <= 0) return 'INCOMPLETE';
  if (!Number.isInteger(params.pairQuantity) || (params.pairQuantity ?? 0) <= 0) return 'INCOMPLETE';
  if (!Number.isFinite(params.referenceNotionalRub) || (params.referenceNotionalRub ?? 0) <= 0) return 'INCOMPLETE';
  if (params.strategyCode === 'H7' &&
    (!Number.isFinite(params.hedgeRatio) || (params.hedgeRatio ?? 0) <= 0)) return 'INCOMPLETE';
  return 'EXACT';
}

/**
 * Доля номинала позиции, подлежащая фондированию по ставке овернайт РЕПО:
 * - Short акции: 1.0 (100% номинала)
 * - H7 (две акции): доля короткой ноги `wA` или `wB`
 * - H1 (акция + фьючерс): 1.0 только при `Short акция + Long фьючерс` (`Z <= 0`);
 *   при `Long акция + Short фьючерс` (`Z > 0`) заимствование акций не требуется (0).
 */
export function computeTradeBorrowFraction(
  strategyCode: string,
  direction: SignalDirection | string,
  deviationValue: number,
  hedgeRatio?: number | null,
  actualLegNotionals?: {
    primaryLegNotionalRub: number;
    pairLegNotionalRub: number;
    referenceNotionalRub: number;
  }
): number {
  if (direction === 'Short') return 1.0;
  if (direction === 'Pair / Spread') {
    const hasActualNotionals = actualLegNotionals &&
      Number.isFinite(actualLegNotionals.primaryLegNotionalRub) && actualLegNotionals.primaryLegNotionalRub > 0 &&
      Number.isFinite(actualLegNotionals.pairLegNotionalRub) && actualLegNotionals.pairLegNotionalRub > 0 &&
      Number.isFinite(actualLegNotionals.referenceNotionalRub) && actualLegNotionals.referenceNotionalRub > 0;
    if (strategyCode === 'H7') {
      if (hasActualNotionals) {
        const shortLegNotional = deviationValue > 0
          ? actualLegNotionals!.primaryLegNotionalRub
          : actualLegNotionals!.pairLegNotionalRub;
        return shortLegNotional / actualLegNotionals!.referenceNotionalRub;
      }
      const h = hedgeRatio && hedgeRatio > 0 ? hedgeRatio : 1;
      return deviationValue > 0 ? 1 / (1 + h) : h / (1 + h);
    }
    if (strategyCode === 'H1') {
      if (getH1LegDirections(deviationValue).spotDirection !== 'Short') return 0;
      return hasActualNotionals
        ? actualLegNotionals!.primaryLegNotionalRub / actualLegNotionals!.referenceNotionalRub
        : 1.0;
    }
  }
  return 0;
}

/** Quantize an H1 stock/futures pair to exchange-tradable lots. */
export interface H1DiscreteExecution {
  futuresContracts: number;
  stockShares: number;
  stockNotionalRub: number;
  futuresNotionalRub: number;
  hedgeMismatchPct: number;
}

export function resolveH1DiscreteExecution(
  targetNotionalRub: number,
  stockPriceRub: number,
  futuresContractPriceRub: number,
  stockLotSize: number,
  futuresUnderlyingUnits: number
): H1DiscreteExecution | null {
  if (
    !Number.isFinite(targetNotionalRub) || targetNotionalRub <= 0 ||
    !Number.isFinite(stockPriceRub) || stockPriceRub <= 0 ||
    !Number.isFinite(futuresContractPriceRub) || futuresContractPriceRub <= 0 ||
    !Number.isInteger(stockLotSize) || stockLotSize <= 0 ||
    !Number.isInteger(futuresUnderlyingUnits) || futuresUnderlyingUnits <= 0
  ) return null;

  const maxContracts = Math.floor(targetNotionalRub / futuresContractPriceRub);
  for (let futuresContracts = maxContracts; futuresContracts >= 1; futuresContracts--) {
    const stockShares = Math.round((futuresContracts * futuresUnderlyingUnits) / stockLotSize) * stockLotSize;
    if (stockShares <= 0) continue;
    const stockNotionalRub = stockShares * stockPriceRub;
    const futuresNotionalRub = futuresContracts * futuresContractPriceRub;
    if (stockNotionalRub > targetNotionalRub + 1e-8) continue;
    const hedgeMismatchPct = Math.abs(stockNotionalRub - futuresNotionalRub) /
      Math.max(stockNotionalRub, futuresNotionalRub) * 100;
    return {
      futuresContracts,
      stockShares,
      stockNotionalRub,
      futuresNotionalRub,
      hedgeMismatchPct,
    };
  }
  return null;
}

/**
 * Build a normalized one-contract H1 execution independent of portfolio capital.
 * The stock leg is rounded to a tradable lot exactly as in portfolio execution.
 */
export function resolveH1UnitExecution(
  stockPriceRub: number,
  futuresContractPriceRub: number,
  stockLotSize: number,
  futuresUnderlyingUnits: number
): H1DiscreteExecution | null {
  if (
    !Number.isFinite(stockPriceRub) || stockPriceRub <= 0 ||
    !Number.isFinite(futuresContractPriceRub) || futuresContractPriceRub <= 0 ||
    !Number.isInteger(stockLotSize) || stockLotSize <= 0 ||
    !Number.isInteger(futuresUnderlyingUnits) || futuresUnderlyingUnits <= 0
  ) return null;

  const stockShares = Math.round(futuresUnderlyingUnits / stockLotSize) * stockLotSize;
  if (stockShares <= 0) return null;
  const stockNotionalRub = stockShares * stockPriceRub;
  const futuresNotionalRub = futuresContractPriceRub;
  const hedgeMismatchPct = Math.abs(stockNotionalRub - futuresNotionalRub) /
    Math.max(stockNotionalRub, futuresNotionalRub) * 100;
  return {
    futuresContracts: 1,
    stockShares,
    stockNotionalRub,
    futuresNotionalRub,
    hedgeMismatchPct,
  };
}

export interface ExecutionCostInput {
  strategyCode: string;
  direction: SignalDirection | string;
  deviationValue?: number;
  hedgeRatio?: number | null;
  /** Реальный номинал контракта FORTS в ₽ (для H1 — `futPrice`, уже отражает `spot * lotSize`). */
  contractNotionalRub?: number | null;
  commissionBuyBps: number;
  commissionSellBps: number;
  exchangeFeeBps: number;
  futuresContractFeeRub: number;
  slippageBpsPerSide?: number;
  /** Separate exit-side estimate; defaults to the entry estimate for legacy callers. */
  exitSlippageBpsPerSide?: number;
  notionalRub?: number;
  /** Actual H1 leg notionals for discrete portfolio execution. */
  spotNotionalRub?: number;
  futuresNotionalRub?: number;
  futuresContractsCount?: number;
  /** Actual H7 leg notionals for execution-weighted commissions and slippage. */
  primaryLegNotionalRub?: number;
  pairLegNotionalRub?: number;
}

export interface ExecutionCostBreakdown {
  tradeClass: InstrumentTradeClass;
  entryCommissionBps: number;
  exitCommissionBps: number;
  entryExchangeBps: number;
  exitExchangeBps: number;
  entryFuturesFeeBps: number;
  exitFuturesFeeBps: number;
  entryOtherBps: number;
  exitOtherBps: number;
  otherCostsBps: number;
  /** Суммарная комиссия входа в б.п. (брокер + биржа + FORTS). */
  entryAllCommissionBps: number;
  /** Суммарная комиссия выхода в б.п. (брокер + биржа + FORTS). */
  exitAllCommissionBps: number;
  /** Полный round-trip комиссий и сборов в б.п. */
  commissionBpsTotal: number;
  slippageLegsMultiplier: number;
  entrySlippageBps: number;
  exitSlippageBps: number;
  slippageBpsTotal: number;
  futuresContractsCount: number;
  contractNotionalRubUsed: number | null;
}

const DEFAULT_FALLBACK_CONTRACT_NOTIONAL_RUB = 25000;

/**
 * Рассчитывает транзакционные издержки по каждой ноге раздельно:
 * - `SINGLE`: 1 нога акций (покупка/продажа по направлению + биржевой сбор, без FORTS);
 * - `H7_PAIR`: 2 взвешенные ноги акций (`wA + wB = 1.0`, без фьючерсного сбора FORTS);
 * - `H1_FUT_SPREAD`: 1 нога акций (комиссия/сбор TQBR) + 1 нога FORTS (фикс. сбор в ₽ за контракт
 *   от фактического номинала контракта `contractNotionalRub`, без двойной фондовой комиссии).
 */
export function calcTradeExecutionCosts(input: ExecutionCostInput): ExecutionCostBreakdown {
  const tradeClass = resolveTradeClass(input.strategyCode, input.direction);
  const deviationValue = input.deviationValue ?? 0;
  const slippagePerSide = input.slippageBpsPerSide ?? 0;
  const exitSlippagePerSide = input.exitSlippageBpsPerSide ?? slippagePerSide;
  const buyBps = Math.max(0, input.commissionBuyBps);
  const sellBps = Math.max(0, input.commissionSellBps);
  const exchBps = Math.max(0, input.exchangeFeeBps);
  const futFeeRub = Math.max(0, input.futuresContractFeeRub);

  let entryCommissionBps = 0;
  let exitCommissionBps = 0;
  let entryExchangeBps = 0;
  let exitExchangeBps = 0;
  let entryFuturesFeeBps = 0;
  let exitFuturesFeeBps = 0;
  let slippageLegsMultiplier = 1;
  let contractNotionalRubUsed: number | null = null;
  let futuresContractsCount = 0;

  if (tradeClass === 'SINGLE') {
    const isShort = input.direction === 'Short';
    entryCommissionBps = isShort ? sellBps : buyBps;
    exitCommissionBps = isShort ? buyBps : sellBps;
    entryExchangeBps = exchBps;
    exitExchangeBps = exchBps;
    slippageLegsMultiplier = 1;
  } else if (tradeClass === 'H7_PAIR') {
    const hasActualH7Notionals =
      Number.isFinite(input.primaryLegNotionalRub) && (input.primaryLegNotionalRub ?? 0) > 0 &&
      Number.isFinite(input.pairLegNotionalRub) && (input.pairLegNotionalRub ?? 0) > 0 &&
      Number.isFinite(input.notionalRub) && (input.notionalRub ?? 0) > 0;

    if (hasActualH7Notionals) {
      const primaryNotional = input.primaryLegNotionalRub!;
      const pairNotional = input.pairLegNotionalRub!;
      const baseNotional = input.notionalRub!;
      const primaryWeight = primaryNotional / baseNotional;
      const pairWeight = pairNotional / baseNotional;
      const primaryIsLong = deviationValue <= 0;
      const wLong = primaryIsLong ? primaryWeight : pairWeight;
      const wShort = primaryIsLong ? pairWeight : primaryWeight;
      entryCommissionBps = wLong * buyBps + wShort * sellBps;
      exitCommissionBps = wLong * sellBps + wShort * buyBps;
      entryExchangeBps = exchBps * (primaryWeight + pairWeight);
      exitExchangeBps = entryExchangeBps;
      slippageLegsMultiplier = primaryWeight + pairWeight;
    } else {
      const h = input.hedgeRatio && input.hedgeRatio > 0 ? input.hedgeRatio : 1;
      const wA = 1 / (1 + h);
      const wB = h / (1 + h);
      const wLong = deviationValue > 0 ? wB : wA;
      const wShort = deviationValue > 0 ? wA : wB;
      entryCommissionBps = wLong * buyBps + wShort * sellBps;
      exitCommissionBps = wLong * sellBps + wShort * buyBps;
      entryExchangeBps = exchBps * (wLong + wShort);
      exitExchangeBps = exchBps * (wLong + wShort);
      slippageLegsMultiplier = 1;
    }
  } else {
    // H1_FUT_SPREAD: use actual leg notionals and whole-contract counts when supplied.
    const { spotDirection } = getH1LegDirections(deviationValue);
    const isSpotLong = spotDirection === 'Long';
    entryCommissionBps = isSpotLong ? buyBps : sellBps;
    exitCommissionBps = isSpotLong ? sellBps : buyBps;
    contractNotionalRubUsed =
      input.contractNotionalRub && input.contractNotionalRub > 0
        ? input.contractNotionalRub
        : DEFAULT_FALLBACK_CONTRACT_NOTIONAL_RUB;

    const hasDiscreteH1Legs =
      Number.isFinite(input.spotNotionalRub) && (input.spotNotionalRub ?? 0) > 0 &&
      Number.isFinite(input.futuresNotionalRub) && (input.futuresNotionalRub ?? 0) > 0 &&
      Number.isInteger(input.futuresContractsCount) && (input.futuresContractsCount ?? 0) > 0 &&
      Number.isFinite(input.notionalRub) && (input.notionalRub ?? 0) > 0;

    if (hasDiscreteH1Legs) {
      const baseNotional = input.notionalRub!;
      const spotNotional = input.spotNotionalRub!;
      const futuresNotional = input.futuresNotionalRub!;
      const contracts = input.futuresContractsCount!;
      const entrySpotBps = (isSpotLong ? buyBps : sellBps) * spotNotional / baseNotional;
      const exitSpotBps = (isSpotLong ? sellBps : buyBps) * spotNotional / baseNotional;
      entryCommissionBps = entrySpotBps;
      exitCommissionBps = exitSpotBps;
      // The configured exchange bps applies to the stock leg; FORTS uses its per-contract fee.
      entryExchangeBps = exchBps * spotNotional / baseNotional;
      exitExchangeBps = entryExchangeBps;
      entryFuturesFeeBps = (futFeeRub * contracts / baseNotional) * 10000;
      exitFuturesFeeBps = entryFuturesFeeBps;
      futuresContractsCount = contracts;
      slippageLegsMultiplier = (spotNotional + futuresNotional) / baseNotional;
    } else {
      entryCommissionBps = isSpotLong ? buyBps : sellBps;
      exitCommissionBps = isSpotLong ? sellBps : buyBps;
      entryExchangeBps = exchBps;
      exitExchangeBps = exchBps;
      const futSideBps = (futFeeRub / contractNotionalRubUsed) * 10000;
      entryFuturesFeeBps = futSideBps;
      exitFuturesFeeBps = futSideBps;
      slippageLegsMultiplier = 2;
      if (input.notionalRub && input.notionalRub > 0) {
        futuresContractsCount = input.notionalRub / contractNotionalRubUsed;
      }
    }
  }

  const r2 = (v: number) => Number(v.toFixed(2));
  const eComm = r2(entryCommissionBps);
  const xComm = r2(exitCommissionBps);
  const eExch = r2(entryExchangeBps);
  const xExch = r2(exitExchangeBps);
  const eFut = r2(entryFuturesFeeBps);
  const xFut = r2(exitFuturesFeeBps);
  const entryOtherBps = r2(eExch + eFut);
  const exitOtherBps = r2(xExch + xFut);
  const otherCostsBps = r2(entryOtherBps + exitOtherBps);
  const entryAllCommissionBps = r2(eComm + entryOtherBps);
  const exitAllCommissionBps = r2(xComm + exitOtherBps);
  const commissionBpsTotal = r2(entryAllCommissionBps + exitAllCommissionBps);
  const entrySlippageBps = r2(slippagePerSide * slippageLegsMultiplier);
  const exitSlippageBps = r2(exitSlippagePerSide * slippageLegsMultiplier);
  const slippageBpsTotal = r2(entrySlippageBps + exitSlippageBps);

  return {
    tradeClass,
    entryCommissionBps: eComm,
    exitCommissionBps: xComm,
    entryExchangeBps: eExch,
    exitExchangeBps: xExch,
    entryFuturesFeeBps: eFut,
    exitFuturesFeeBps: xFut,
    entryOtherBps,
    exitOtherBps,
    otherCostsBps,
    entryAllCommissionBps,
    exitAllCommissionBps,
    commissionBpsTotal,
    slippageLegsMultiplier,
    entrySlippageBps,
    exitSlippageBps,
    slippageBpsTotal,
    futuresContractsCount,
    contractNotionalRubUsed,
  };
}
