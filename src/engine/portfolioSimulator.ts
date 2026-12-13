/**
 * @file Симулятор мультилинейного портфеля с календарным учётом доступного кэша, маржинальных
 * требований, лимитов на эмитента/стратегию/ликвидность ADV, ежедневным начислением РЕПО-фондирования,
 * раздельными комиссиями ног и оценкой ликвидационной стоимости открытых позиций.
 */
import {
  PortfolioSimOutput,
  PortfolioSimRequest,
  PortfolioTradeExitReason,
  PortfolioTradeRecord,
  SignalDirection,
  StopLossTakeProfitMode,
  StrategyParamSchema,
} from '../types/quant.ts';
import { getKeyRateForDate, MarketDataset } from './marketCache.ts';
import { getNextQuarterlyFortsExpiry } from './moexCalendar.ts';
import { buildH7SpreadHistory, updateH7HalfLifeExitState } from './h7Statistics.ts';
import { evaluateSignalsForDate } from './signalEngine.ts';
import { computeSlippageBpsPerSide, resolveEffectiveFundingRatePct } from './backtestEngine.ts';
import { getBrokerTariff } from './brokerTariffs.ts';
import {
  calcTradeExecutionCosts,
  computeTradeBorrowFraction,
  computeTradeGrossReturnRatio,
  resolveH1DiscreteExecution,
} from './tradeAccounting.ts';

interface OpenPosition {
  tradeId: number;
  secid: string;
  pairSecid: string | null;
  /** Exact quarterly contract entered for H1; prevents synthetic-series roll valuation. */
  pairContractSecid: string | null;
  strategyCode: string;
  direction: SignalDirection;
  signalDate: string;
  entryDate: string;
  lastFundingDate: string;
  entryBarIdx: number;
  exitDate: string;
  entryPrice: number;
  lastMarkPrice: number;
  lastMarkDate: string;
  pairEntryPrice: number | null;
  lastPairMarkPrice: number | null;
  lastPairMarkDate: string | null;
  hedgeRatio: number | null;
  entryHalfLifeSessions: number | null;
  h7DeteriorationCount: number;
  atrPctAtEntry: number | null;
  stopLossPct: number | null;
  takeProfitPct: number | null;
  notionalRub: number;
  stockQuantity: number | null;
  futuresContractsCount: number | null;
  futuresNotionalRub: number | null;
  hedgeMismatchPct: number | null;
  marginLockedRub: number;
  entryCommRub: number;
  entrySlipRub: number;
  entryCostRub: number;
  accruedFundingRub: number;
  deviationValue: number;
  signalStrength: number;
}

function resolveThresholdPct(
  mode: StopLossTakeProfitMode | undefined,
  value: number | undefined,
  atrPct: number | null
): number | null {
  if (!mode || mode === 'none' || !value || value <= 0) return null;
  if (mode === 'pct') return value;
  const baseAtr = atrPct && atrPct > 0 ? atrPct : 2.0;
  return Number((baseAtr * value).toFixed(3));
}

/** Calendar-day age of a carried-forward mark; zero means marked on the valuation date. */
export interface JensenAlphaMetrics {
  /** Annualized arithmetic Jensen alpha in percent; null when the sample is insufficient. */
  alphaPct: number | null;
  /** CAPM beta estimated from the same daily excess-return sample as alpha. */
  beta: number | null;
}

/**
 * Calculate annualized Jensen alpha and CAPM beta from aligned daily simple returns.
 * The risk-free input is the annual effective rate in percent observed at the start
 * of each return interval. Alpha is annualized arithmetically (daily alpha * 252).
 */
export function calculateJensenAlphaMetrics(
  portfolioDailyReturns: number[],
  benchmarkDailyReturns: number[],
  riskFreeAnnualRatesPct: number[]
): JensenAlphaMetrics {
  const count = portfolioDailyReturns.length;
  if (
    count < 2 ||
    benchmarkDailyReturns.length !== count ||
    riskFreeAnnualRatesPct.length !== count ||
    !portfolioDailyReturns.every(Number.isFinite) ||
    !benchmarkDailyReturns.every(Number.isFinite) ||
    !riskFreeAnnualRatesPct.every((rate) => Number.isFinite(rate) && rate > -100)
  ) {
    return { alphaPct: null, beta: null };
  }

  const riskFreeDaily = riskFreeAnnualRatesPct.map((rate) => Math.pow(1 + rate / 100, 1 / 252) - 1);
  const portfolioExcess = portfolioDailyReturns.map((value, index) => value - riskFreeDaily[index]);
  const benchmarkExcess = benchmarkDailyReturns.map((value, index) => value - riskFreeDaily[index]);
  const meanPortfolio = portfolioExcess.reduce((sum, value) => sum + value, 0) / count;
  const meanBenchmark = benchmarkExcess.reduce((sum, value) => sum + value, 0) / count;

  let covarianceNumerator = 0;
  let benchmarkVarianceNumerator = 0;
  for (let i = 0; i < count; i++) {
    const portfolioDelta = portfolioExcess[i] - meanPortfolio;
    const benchmarkDelta = benchmarkExcess[i] - meanBenchmark;
    covarianceNumerator += portfolioDelta * benchmarkDelta;
    benchmarkVarianceNumerator += benchmarkDelta * benchmarkDelta;
  }

  if (benchmarkVarianceNumerator <= 1e-12) return { alphaPct: null, beta: null };

  const beta = covarianceNumerator / benchmarkVarianceNumerator;
  const dailyAlpha = meanPortfolio - beta * meanBenchmark;
  const alphaPct = dailyAlpha * 252 * 100;
  if (!Number.isFinite(beta) || !Number.isFinite(alphaPct)) return { alphaPct: null, beta: null };
  return { alphaPct, beta };
}

/** Annualized Sharpe and Sortino ratios from aligned daily excess returns. */
export interface PortfolioRiskAdjustedMetrics {
  /** Sharpe: mean daily excess return / sample standard deviation, annualized by sqrt(252). */
  sharpeRatio: number | null;
  /** Sortino: mean daily excess return / downside deviation (target 0, all observations), annualized by sqrt(252). */
  sortinoRatio: number | null;
}

/**
 * Calculate portfolio risk-adjusted ratios from daily simple returns and the
 * annual effective CBR rate observed at the start of each return interval.
 * Sharpe uses sample standard deviation (n - 1); Sortino uses the root mean
 * square of negative excess returns over the full sample (n). Both use 252
 * sessions per year. Missing rates or fewer than two observations make both
 * metrics unavailable; zero volatility and no downside are handled separately.
 */
export function calculatePortfolioRiskAdjustedMetrics(
  portfolioDailyReturns: number[],
  riskFreeAnnualRatesPct: number[]
): PortfolioRiskAdjustedMetrics {
  const count = portfolioDailyReturns.length;
  if (
    count < 2 ||
    riskFreeAnnualRatesPct.length !== count ||
    !portfolioDailyReturns.every(Number.isFinite) ||
    !riskFreeAnnualRatesPct.every((rate) => Number.isFinite(rate) && rate > -100)
  ) {
    return { sharpeRatio: null, sortinoRatio: null };
  }

  const excessReturns = portfolioDailyReturns.map((value, index) => {
    const annualRate = riskFreeAnnualRatesPct[index];
    const dailyRiskFree = Math.pow(1 + annualRate / 100, 1 / 252) - 1;
    return value - dailyRiskFree;
  });
  if (!excessReturns.every(Number.isFinite)) {
    return { sharpeRatio: null, sortinoRatio: null };
  }
  const meanExcess = excessReturns.reduce((sum, value) => sum + value, 0) / count;
  const sampleVariance = excessReturns.reduce((sum, value) => sum + (value - meanExcess) ** 2, 0) / (count - 1);
  const downsideVariance = excessReturns.reduce((sum, value) => sum + Math.min(value, 0) ** 2, 0) / count;
  if (!Number.isFinite(meanExcess) || !Number.isFinite(sampleVariance) || !Number.isFinite(downsideVariance)) {
    return { sharpeRatio: null, sortinoRatio: null };
  }
  const annualization = Math.sqrt(252);

  const sharpeRatio = sampleVariance > 1e-12
    ? (meanExcess / Math.sqrt(sampleVariance)) * annualization
    : null;
  const sortinoRatio = downsideVariance > 1e-12
    ? (meanExcess / Math.sqrt(downsideVariance)) * annualization
    : null;

  return {
    sharpeRatio: sharpeRatio !== null && Number.isFinite(sharpeRatio) ? sharpeRatio : null,
    sortinoRatio: sortinoRatio !== null && Number.isFinite(sortinoRatio) ? sortinoRatio : null,
  };
}

export function getMarkAgeCalendarDays(markDate: string | null | undefined, valuationDate: string): number | null {
  if (!markDate) return null;
  const markMs = Date.parse(`${markDate}T00:00:00Z`);
  const valuationMs = Date.parse(`${valuationDate}T00:00:00Z`);
  if (!Number.isFinite(markMs) || !Number.isFinite(valuationMs) || markMs > valuationMs) return null;
  return Math.floor((valuationMs - markMs) / 86400_000);
}

/** Require fresh, valid prices for every leg before executing a scheduled portfolio exit. */
export function hasCompletePortfolioExitBars(
  dataset: MarketDataset,
  strategyCode: string,
  secid: string,
  pairSecid: string | null,
  date: string
): boolean {
  const spotBar = dataset.barBySecidDate.get(secid)?.get(date);
  if (!spotBar || !spotBar.isValid || !Number.isFinite(spotBar.adjClose) || spotBar.adjClose <= 0) return false;
  const isTwoLeg = (strategyCode === 'H1' || strategyCode === 'H7') && pairSecid !== null;
  if (!isTwoLeg) return true;
  const pairBar = dataset.barBySecidDate.get(pairSecid)?.get(date);
  return Boolean(pairBar && pairBar.isValid && Number.isFinite(pairBar.adjClose) && pairBar.adjClose > 0);
}

/**
 * Aggregate stock exposure by instrument, counting both legs of H7 pairs.
 * H1's pairSecid is a futures contract and is intentionally excluded.
 */
/** True only when portfolio equity can safely support positive position sizing. */
export function hasPositiveFiniteEquity(equityRub: number): boolean {
  return Number.isFinite(equityRub) && equityRub > 0;
}

/** Sum absolute gross notional across positions; H1 includes both stock and futures legs. */
export function getPortfolioGrossExposureRub(
  positions: Array<Pick<OpenPosition, 'notionalRub' | 'futuresNotionalRub'>>
): number {
  return positions.reduce((total, position) =>
    total + Math.max(0, position.notionalRub) + Math.max(0, position.futuresNotionalRub ?? 0), 0);
}

/** Sum all reserved capital, including 100% reserves for long stock positions. */
/** Merge global portfolio controls with strategy-specific overrides; security opt-outs always win. */
export function resolvePortfolioStrategyParams(
  baseParams: StrategyParamSchema,
  portfolioOverrides: Partial<StrategyParamSchema>,
  strategyOverrides: Partial<StrategyParamSchema> = {}
): StrategyParamSchema {
  return {
    ...baseParams,
    ...portfolioOverrides,
    ...strategyOverrides,
    // Portfolio simulation never permits the research-only unverified H4 PIT override.
    allowUnverifiedPitResearch: false,
  };
}

export function getPortfolioMarginUsedRub(positions: Array<{ marginLockedRub: number }>): number {
  return positions.reduce((total, position) => total + Math.max(0, position.marginLockedRub), 0);
}

/** Return one H7 leg's share of total pair notional using the same hedge weights as P&L. */
export function getH7LegNotionalRub(
  totalNotionalRub: number,
  hedgeRatio: number | null | undefined,
  leg: 'primary' | 'pair'
): number {
  const h = hedgeRatio && hedgeRatio > 0 ? hedgeRatio : 1;
  const primaryWeight = 1 / (1 + h);
  const pairWeight = h / (1 + h);
  return totalNotionalRub * (leg === 'primary' ? primaryWeight : pairWeight);
}

export function getPortfolioStockNotionalForSecid(
  positions: Array<Pick<OpenPosition, 'secid' | 'pairSecid' | 'strategyCode' | 'notionalRub' | 'hedgeRatio'>>,
  secid: string
): number {
  return positions.reduce((total, position) => {
    const primaryExposure = position.secid === secid
      ? position.strategyCode === 'H7'
        ? getH7LegNotionalRub(position.notionalRub, position.hedgeRatio, 'primary')
        : position.notionalRub
      : 0;
    const pairExposure =
      position.strategyCode === 'H7' && position.pairSecid === secid && position.secid !== secid
        ? getH7LegNotionalRub(position.notionalRub, position.hedgeRatio, 'pair')
        : 0;
    return total + primaryExposure + pairExposure;
  }, 0);
}

/** Average valid turnover over the trailing execution window ending on the supplied date. */
function averageValidTurnover(
  dataset: MarketDataset,
  secid: string,
  date: string,
  window = 20,
  excludeCurrentSession = false
): number {
  const bars = dataset.barsBySecid.get(secid) ?? [];
  const index = dataset.barIdxMapBySecid.get(secid)?.get(date) ?? -1;
  const endIndex = index - (excludeCurrentSession ? 1 : 0);
  if (endIndex < 0) return 0;
  const values = bars.slice(Math.max(0, endIndex - window + 1), endIndex + 1)
    .filter((bar) => bar.isValid)
    .map((bar) => bar.turnoverRub);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

/**
 * Portfolio execution uses the same liquidity impact curve as BacktestLab.
 * Exclude the current session for intraday exits: its final turnover is not known
 * when a stop, take-profit, or opening-gap exit is executed.
 */
export function resolvePortfolioSlippageBps(
  dataset: MarketDataset,
  strategyCode: string,
  secid: string,
  pairSecid: string | null,
  date: string,
  baseBps: number,
  excludeCurrentSession = false
): number {
  const primaryTurnover = averageValidTurnover(dataset, secid, date, 20, excludeCurrentSession);
  const isTwoLeg = (strategyCode === 'H1' || strategyCode === 'H7') && pairSecid !== null && dataset.barsBySecid.has(pairSecid);
  const pairTurnover = isTwoLeg
    ? averageValidTurnover(dataset, pairSecid!, date, 20, excludeCurrentSession)
    : primaryTurnover;
  const effectiveTurnover = isTwoLeg ? Math.min(primaryTurnover, pairTurnover) : primaryTurnover;
  return computeSlippageBpsPerSide('liquidity', baseBps, effectiveTurnover);
}

/**
 * Проводит пошаговую дневную симуляцию капитала по выбранным стратегиям `H1–H7`,
 * фиксируя отказы по ликвидности, кэшу и риск-лимитам и формируя кривую доходности,
 * атрибуцию по стратегиям, рыночную и ликвидационную оценки капитала и полный журнал сделок.
 */
export function runPortfolioSimulation(
  dataset: MarketDataset,
  req: PortfolioSimRequest
): PortfolioSimOutput {
  const dates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const buyBps = req.commissionBuyBps ?? req.commissionBps ?? 3.45;
  const sellBps = req.commissionSellBps ?? req.commissionBps ?? 3.45;
  const exchBps = req.exchangeFeeBps ?? 0;
  const futuresContractFeeRub =
    req.futuresContractFeeRub ??
    (req.brokerTariffId ? getBrokerTariff(req.brokerTariffId).futuresContractFeeRub : 0);
  const fundingMode = req.fundingMode ?? 'cbr_dynamic';
  const fixedFundingRatePct = Math.max(0, req.fundingRateAnnualPct ?? 18.0);
  const brokerBorrowSpreadPct = Math.max(0, req.brokerBorrowSpreadPct ?? 2.5);
  const skipDividendCutoffDays = req.skipDividendCutoffDays ?? 2;
  const useRegimeFilter = req.useRegimeFilter ?? false;
  const maxRviThreshold = req.maxRviThreshold ?? 40;
  const stopLossMode = req.stopLossMode ?? 'none';
  const stopLossValue = req.stopLossValue ?? 2.0;
  const takeProfitMode = req.takeProfitMode ?? 'none';
  const takeProfitValue = req.takeProfitValue ?? 3.0;
  const maxAtrPct = req.maxAtrPct && req.maxAtrPct > 0 ? req.maxAtrPct : undefined;
  const volatilitySizing = Boolean(req.volatilitySizing);
  const maxGrossExposurePct = req.maxGrossExposurePct ?? 100;
  if (!Number.isFinite(maxGrossExposurePct) || maxGrossExposurePct <= 0 || maxGrossExposurePct > 100) {
    throw new Error('maxGrossExposurePct должен быть больше 0 и не превышать 100%; плечо пока не поддерживается портфельным симулятором.');
  }

  let cashRub = req.initialCapitalRub;
  const openPositions: OpenPosition[] = [];
  const trades: PortfolioTradeRecord[] = [];

  let nextTradeId = 1;
  let skippedDueToLiquidity = 0;
  let skippedDueToCapital = 0;
  let skippedDueToRiskLimit = 0;
  let totalCommissionsRub = 0;
  let totalFundingRub = 0;
  let totalSlippageRub = 0;
  let maxMarginUsedPct = 0;
  let maxGrossExposureUsedPct = 0;

  const strategyStats = new Map<
    string,
    { tradesCount: number; netPnlRub: number; wins: number }
  >();
  for (const sc of req.strategyCodes) {
    strategyStats.set(sc, { tradesCount: 0, netPnlRub: 0, wins: 0 });
  }

  const equityCurve: PortfolioSimOutput['equityCurve'] = [];
  const dailyReturns: number[] = [];
  // CAPM metrics use only intervals with valid IMOEX closes on both endpoints.
  const riskPortfolioReturns: number[] = [];
  const riskBenchmarkReturns: number[] = [];
  const riskFreeAnnualRatesPct: number[] = [];
  const dailyRiskFreeAnnualRatesPct: number[] = [];
  let prevEquity = req.initialCapitalRub;
  let peakEquity = req.initialCapitalRub;
  let maxDrawdownPct = 0;
  let sumInvestedPct = 0;

  const imoexMap = dataset.barBySecidDate.get('IMOEX');
  let baseImoexClose: number | null = null;
  let lastImoexClose: number | null = null;
  for (const d of dates) {
    const b = imoexMap?.get(d);
    if (b && b.close > 0) {
      baseImoexClose = b.close;
      lastImoexClose = b.close;
      break;
    }
  }
  let prevBenchRub = req.initialCapitalRub;
  let previousSessionImoexClose: number | null = null;

  for (let i = 0; i < dates.length; i++) {
    const today = dates[i];

    // 0. Daily accrual of overnight REPO funding across all open positions (eliminates lump-sum exit jumps)
    const todayFundingRatePct = resolveEffectiveFundingRatePct(
      dataset,
      today,
      fundingMode,
      fixedFundingRatePct,
      brokerBorrowSpreadPct
    );
    for (const pos of openPositions) {
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
      const pairBar = pos.pairSecid ? dataset.barBySecidDate.get(pos.pairSecid)?.get(today) : undefined;
      const h1ContractBoundary = pos.strategyCode === 'H1' && Boolean(pos.pairSecid) &&
        (!spotBar || !spotBar.isValid || !Number.isFinite(spotBar.adjClose) || spotBar.adjClose <= 0 ||
          !pairBar || !pairBar.isValid || !Number.isFinite(pairBar.adjClose) || pairBar.adjClose <= 0 ||
          !pairBar.contractSecid || pairBar.contractSecid !== pos.pairContractSecid);
      // A roll/missing-leg exit is executed at the last jointly observed close.
      // Do not charge overnight funding after that close merely because the
      // boundary is discovered on a later session.
      const fundingAccrualDate = h1ContractBoundary ? pos.lastMarkDate : today;
      if (fundingAccrualDate > pos.lastFundingDate) {
        const fundingRatePct = fundingAccrualDate === today
          ? todayFundingRatePct
          : resolveEffectiveFundingRatePct(
            dataset,
            fundingAccrualDate,
            fundingMode,
            fixedFundingRatePct,
            brokerBorrowSpreadPct
          );
        const deltaCalDays = Math.max(
          1,
          Math.round(
            (Date.parse(`${fundingAccrualDate}T00:00:00Z`) - Date.parse(`${pos.lastFundingDate}T00:00:00Z`)) /
              86400_000
          )
        );
        const borrowFraction = computeTradeBorrowFraction(
          pos.strategyCode,
          pos.direction,
          pos.deviationValue,
          pos.hedgeRatio
        );
        if (borrowFraction > 0) {
          const dailyFundingRub =
            pos.notionalRub *
            (fundingRatePct / 100) *
            (deltaCalDays / 365) *
            borrowFraction;
          pos.accruedFundingRub += dailyFundingRub;
          cashRub -= dailyFundingRub;
          totalFundingRub += dailyFundingRub;
        }
        pos.lastFundingDate = fundingAccrualDate;
      }
    }

    // 1. Check exits (scheduled holding expiry OR intraday Stop-Loss / Take-Profit)
    for (let pIdx = openPositions.length - 1; pIdx >= 0; pIdx--) {
      const pos = openPositions[pIdx];
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
      const pairBar = pos.pairSecid ? dataset.barBySecidDate.get(pos.pairSecid)?.get(today) : undefined;
      const h1ContractBoundary = pos.strategyCode === 'H1' && Boolean(pos.pairSecid) &&
        (!spotBar || !spotBar.isValid || !Number.isFinite(spotBar.adjClose) || spotBar.adjClose <= 0 ||
          !pairBar || !pairBar.isValid || !Number.isFinite(pairBar.adjClose) || pairBar.adjClose <= 0 ||
          !pairBar.contractSecid || pairBar.contractSecid !== pos.pairContractSecid);
      // On a roll/missing-provenance day, use the last jointly observed close.
      // Never combine today's stock close with a different/unknown futures contract.
      if (!h1ContractBoundary) {
        if (spotBar?.isValid && Number.isFinite(spotBar.adjClose) && spotBar.adjClose > 0) {
          pos.lastMarkPrice = spotBar.adjClose;
          pos.lastMarkDate = today;
        }
        if (pairBar?.isValid && Number.isFinite(pairBar.adjClose) && pairBar.adjClose > 0) {
          pos.lastPairMarkPrice = pairBar.adjClose;
          pos.lastPairMarkDate = today;
        }
      }
      const isExpiry = today >= pos.exitDate;

      let shouldExit = h1ContractBoundary ||
        (isExpiry && hasCompletePortfolioExitBars(dataset, pos.strategyCode, pos.secid, pos.pairSecid, today));
      let fillExitPrice = h1ContractBoundary
        ? pos.lastMarkPrice
        : spotBar?.isValid && Number.isFinite(spotBar.adjClose) && spotBar.adjClose > 0 ? spotBar.adjClose : pos.lastMarkPrice;
      let fillPairExitPrice: number | null = h1ContractBoundary
        ? pos.lastPairMarkPrice
        : pairBar?.isValid && Number.isFinite(pairBar.adjClose) && pairBar.adjClose > 0 ? pairBar.adjClose : pos.lastPairMarkPrice;
      let grossReturnRatio: number | null = null;
      let exitReason: PortfolioTradeExitReason = h1ContractBoundary ? 'CONTRACT_ROLL' : 'HOLDING_EXPIRY';

      if (h1ContractBoundary && pos.pairEntryPrice && fillPairExitPrice && fillExitPrice > 0) {
        grossReturnRatio = computeTradeGrossReturnRatio({
          strategyCode: pos.strategyCode,
          direction: pos.direction,
          entryPrice: pos.entryPrice,
          exitPrice: fillExitPrice,
          pairEntryPrice: pos.pairEntryPrice,
          pairExitPrice: fillPairExitPrice,
          deviationValue: pos.deviationValue,
          hedgeRatio: pos.hedgeRatio,
          spotQuantity: pos.stockQuantity ?? undefined,
          futuresContractsCount: pos.futuresContractsCount ?? undefined,
          referenceNotionalRub: pos.notionalRub,
        });
      } else if (pos.direction === 'Pair / Spread' && pos.pairSecid) {
        const curPairPrice = pairBar?.isValid && Number.isFinite(pairBar.adjClose) && pairBar.adjClose > 0
          ? pairBar.adjClose
          : pos.lastPairMarkPrice ?? pos.pairEntryPrice ?? pos.entryPrice;
        fillPairExitPrice = curPairPrice;

        if (
          pos.pairEntryPrice &&
          pos.pairEntryPrice > 0 &&
          spotBar?.isValid &&
          Number.isFinite(spotBar.adjClose) &&
          spotBar.adjClose > 0 &&
          pairBar?.isValid &&
          Number.isFinite(pairBar.adjClose) &&
          pairBar.adjClose > 0
        ) {
          const stepRatio = computeTradeGrossReturnRatio({
            strategyCode: pos.strategyCode,
            direction: pos.direction,
            entryPrice: pos.entryPrice,
            exitPrice: fillExitPrice,
            pairEntryPrice: pos.pairEntryPrice,
            pairExitPrice: curPairPrice,
            deviationValue: pos.deviationValue,
            hedgeRatio: pos.hedgeRatio,
            spotQuantity: pos.stockQuantity ?? undefined,
            futuresContractsCount: pos.futuresContractsCount ?? undefined,
            referenceNotionalRub: pos.notionalRub,
          });
          if (pos.stopLossPct !== null && stepRatio * 100 <= -pos.stopLossPct) {
            shouldExit = true;
            grossReturnRatio = stepRatio;
            exitReason = 'STOP_LOSS';
          } else if (pos.takeProfitPct !== null && stepRatio * 100 >= pos.takeProfitPct) {
            shouldExit = true;
            grossReturnRatio = stepRatio;
            exitReason = 'TAKE_PROFIT';
          } else if (pos.strategyCode === 'H7' && pos.hedgeRatio !== null && pos.entryHalfLifeSessions !== null) {
            const spreadHistory = buildH7SpreadHistory(
              dataset.barBySecidDate,
              dataset.allDates,
              pos.secid,
              pos.pairSecid,
              today,
              pos.hedgeRatio
            );
            const monitor = updateH7HalfLifeExitState(
              spreadHistory,
              pos.entryHalfLifeSessions,
              pos.h7DeteriorationCount
            );
            pos.h7DeteriorationCount = monitor.consecutiveDeteriorationSessions;
            if (monitor.shouldExit) {
              shouldExit = true;
              grossReturnRatio = stepRatio;
              exitReason = 'MEAN_REVERSION_SLOWDOWN';
            } else if (isExpiry) {
              grossReturnRatio = stepRatio;
              exitReason = 'HOLDING_EXPIRY';
            }
          } else if (isExpiry) {
            grossReturnRatio = stepRatio;
            exitReason = 'HOLDING_EXPIRY';
          }
        } else if (isExpiry) {
          grossReturnRatio = 0;
          exitReason = 'HOLDING_EXPIRY';
        }
      } else if (
        (pos.direction === 'Long' || pos.direction === 'Short') &&
        spotBar?.isValid &&
        spotBar.close > 0 &&
        spotBar.open > 0
      ) {
        const isLong = pos.direction === 'Long';
        const adjF = spotBar.adjClose / spotBar.close;
        const barOpen = spotBar.open * adjF;
        const barHigh = spotBar.high * adjF;
        const barLow = spotBar.low * adjF;
        const barClose = spotBar.adjClose;

        const stopPrice =
          pos.stopLossPct !== null
            ? isLong
              ? pos.entryPrice * (1 - pos.stopLossPct / 100)
              : pos.entryPrice * (1 + pos.stopLossPct / 100)
            : null;
        const takePrice =
          pos.takeProfitPct !== null
            ? isLong
              ? pos.entryPrice * (1 + pos.takeProfitPct / 100)
              : pos.entryPrice * (1 - pos.takeProfitPct / 100)
            : null;

        let hitGap = false;
        if (today > pos.entryDate) {
          if (stopPrice !== null && (isLong ? barOpen <= stopPrice : barOpen >= stopPrice)) {
            shouldExit = true;
            fillExitPrice = barOpen;
            exitReason = 'GAP_STOP';
            hitGap = true;
          } else if (takePrice !== null && (isLong ? barOpen >= takePrice : barOpen <= takePrice)) {
            shouldExit = true;
            fillExitPrice = barOpen;
            exitReason = 'GAP_TAKE';
            hitGap = true;
          }
        }
        if (!hitGap && (!shouldExit || (isExpiry && fillExitPrice === barClose))) {
          if (stopPrice !== null && (isLong ? barLow <= stopPrice : barHigh >= stopPrice)) {
            shouldExit = true;
            fillExitPrice = stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (takePrice !== null && (isLong ? barHigh >= takePrice : barLow <= takePrice)) {
            shouldExit = true;
            fillExitPrice = takePrice;
            exitReason = 'TAKE_PROFIT';
          }
        }
        if (shouldExit) {
          grossReturnRatio = computeTradeGrossReturnRatio({
            strategyCode: pos.strategyCode,
            direction: pos.direction,
            entryPrice: pos.entryPrice,
            exitPrice: fillExitPrice,
          });
        }
      } else if (isExpiry && spotBar?.isValid && spotBar.adjClose > 0) {
        grossReturnRatio = computeTradeGrossReturnRatio({
          strategyCode: pos.strategyCode,
          direction: pos.direction,
          entryPrice: pos.entryPrice,
          exitPrice: fillExitPrice,
        });
        exitReason = 'HOLDING_EXPIRY';
      }

      if (shouldExit && grossReturnRatio !== null) {
        const recordedExitDate = h1ContractBoundary ? pos.lastMarkDate : today;
        const recordedExitIdx = Math.max(pos.entryBarIdx, dates.indexOf(recordedExitDate));
        const exitCosts = calcTradeExecutionCosts({
          strategyCode: pos.strategyCode,
          direction: pos.direction,
          deviationValue: pos.deviationValue,
          hedgeRatio: pos.hedgeRatio,
          contractNotionalRub: pos.pairEntryPrice,
          notionalRub: pos.notionalRub,
          spotNotionalRub: pos.stockQuantity ? pos.notionalRub : undefined,
          futuresNotionalRub: pos.futuresNotionalRub ?? undefined,
          futuresContractsCount: pos.futuresContractsCount ?? undefined,
          commissionBuyBps: buyBps,
          commissionSellBps: sellBps,
          exchangeFeeBps: exchBps,
          futuresContractFeeRub,
          slippageBpsPerSide: resolvePortfolioSlippageBps(
            dataset,
            pos.strategyCode,
            pos.secid,
            pos.pairSecid,
            recordedExitDate,
            req.slippageBps,
            true
          ),
        });

        const exitCommRub = pos.notionalRub * (exitCosts.exitAllCommissionBps / 10000);
        const exitSlipRub = pos.notionalRub * (exitCosts.exitSlippageBps / 10000);
        const fundingCostRub = pos.accruedFundingRub;

        totalCommissionsRub += exitCommRub;
        totalSlippageRub += exitSlipRub;

        const grossPnlRub = pos.notionalRub * grossReturnRatio;
        const netPnlRub = grossPnlRub - pos.entryCostRub - exitCommRub - exitSlipRub - fundingCostRub;
        const totalCommTrade = pos.entryCommRub + exitCommRub;
        const totalSlipTrade = pos.entrySlipRub + exitSlipRub;

        // Accrued daily funding was already deducted from cashRub day-by-day
        cashRub += pos.marginLockedRub + grossPnlRub - exitCommRub - exitSlipRub;

        const st = strategyStats.get(pos.strategyCode);
        if (st) {
          st.tradesCount++;
          st.netPnlRub += netPnlRub;
          if (netPnlRub > 0) st.wins++;
        }

        trades.push({
          id: pos.tradeId,
          strategyCode: pos.strategyCode,
          secid: pos.secid,
          pairSecid: pos.pairSecid,
          direction: pos.direction,
          signalDate: pos.signalDate,
          entryDate: pos.entryDate,
          exitDate: recordedExitDate,
          holdingDays: Math.max(1, recordedExitIdx - pos.entryBarIdx + 1),
          entryPrice: Number(pos.entryPrice.toFixed(2)),
          exitPrice: Number(fillExitPrice.toFixed(2)),
          pairEntryPrice: pos.pairEntryPrice !== null ? Number(pos.pairEntryPrice.toFixed(2)) : null,
          pairExitPrice: fillPairExitPrice !== null ? Number(fillPairExitPrice.toFixed(2)) : null,
          notionalRub: Math.round(pos.notionalRub),
          stockQuantity: pos.stockQuantity,
          futuresContractsCount: pos.futuresContractsCount,
          futuresNotionalRub: pos.futuresNotionalRub !== null ? Math.round(pos.futuresNotionalRub) : null,
          hedgeMismatchPct: pos.hedgeMismatchPct !== null ? Number(pos.hedgeMismatchPct.toFixed(3)) : null,
          grossPnlRub: Math.round(grossPnlRub),
          commissionRub: Math.round(totalCommTrade),
          slippageRub: Math.round(totalSlipTrade),
          fundingCostRub: Math.round(fundingCostRub),
          netPnlRub: Math.round(netPnlRub),
          netReturnPct: Number(((netPnlRub / Math.max(1, pos.notionalRub)) * 100).toFixed(2)),
          deviationValue: Number(pos.deviationValue.toFixed(2)),
          signalStrength: Math.round(pos.signalStrength),
          exitReason,
          status: 'CLOSED',
        });

        openPositions.splice(pIdx, 1);
      }
    }

    // 2. Mark-to-market open positions and calculate total portfolio equity
    let openValueRub = 0;
    let marginUsedRub = 0;
    for (const pos of openPositions) {
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
      const curPrice = spotBar?.isValid && Number.isFinite(spotBar.adjClose) && spotBar.adjClose > 0 ? spotBar.adjClose : pos.lastMarkPrice;
      const pairBar = pos.pairSecid ? dataset.barBySecidDate.get(pos.pairSecid)?.get(today) : undefined;
      const curPairPrice = pairBar?.isValid && Number.isFinite(pairBar.adjClose) && pairBar.adjClose > 0
        ? pairBar.adjClose
        : pos.lastPairMarkPrice ?? pos.pairEntryPrice;

      const grossRatio = computeTradeGrossReturnRatio({
        strategyCode: pos.strategyCode,
        direction: pos.direction,
        entryPrice: pos.entryPrice,
        exitPrice: curPrice,
        pairEntryPrice: pos.pairEntryPrice,
        pairExitPrice: curPairPrice,
        deviationValue: pos.deviationValue,
        hedgeRatio: pos.hedgeRatio,
        spotQuantity: pos.stockQuantity ?? undefined,
        futuresContractsCount: pos.futuresContractsCount ?? undefined,
        referenceNotionalRub: pos.notionalRub,
      });
      const unrealizedPnl = pos.notionalRub * grossRatio;

      openValueRub += pos.marginLockedRub + unrealizedPnl;
    }

    marginUsedRub = getPortfolioMarginUsedRub(openPositions);

    const totalEquity = cashRub + openValueRub;
    const grossExposureRub = getPortfolioGrossExposureRub(openPositions);
    if (totalEquity > peakEquity) peakEquity = totalEquity;
    const ddPct = (totalEquity / peakEquity - 1) * 100;
    if (ddPct < maxDrawdownPct) maxDrawdownPct = ddPct;

    const investedPct = totalEquity > 0 ? (openValueRub / totalEquity) * 100 : 0;
    sumInvestedPct += investedPct;
    const marginPct = totalEquity > 0 ? (marginUsedRub / totalEquity) * 100 : 0;
    if (marginPct > maxMarginUsedPct) maxMarginUsedPct = marginPct;
    const grossExposurePct = totalEquity > 0 ? (grossExposureRub / totalEquity) * 100 : 0;
    if (grossExposurePct > maxGrossExposureUsedPct) maxGrossExposureUsedPct = grossExposurePct;

    const imoexBar = imoexMap?.get(today);
    const hasValidImoexBar = Boolean(
      imoexBar && Number.isFinite(imoexBar.close) && imoexBar.close > 0
    );
    if (hasValidImoexBar) {
      lastImoexClose = imoexBar!.close;
    }
    const benchRub =
      baseImoexClose && lastImoexClose
        ? req.initialCapitalRub * (lastImoexClose / baseImoexClose)
        : req.initialCapitalRub;

    if (i > 0 && prevEquity > 0) {
      const portfolioReturn = totalEquity / prevEquity - 1;
      dailyReturns.push(portfolioReturn);
      const intervalRiskFreeRatePct = getKeyRateForDate(dataset, dates[i - 1]) ?? Number.NaN;
      dailyRiskFreeAnnualRatesPct.push(intervalRiskFreeRatePct);
      // Do not turn missing IMOEX bars into zero-return observations or mix
      // multi-session benchmark moves with one-session portfolio returns.
      if (previousSessionImoexClose !== null && hasValidImoexBar) {
        riskPortfolioReturns.push(portfolioReturn);
        riskBenchmarkReturns.push(imoexBar!.close / previousSessionImoexClose - 1);
        riskFreeAnnualRatesPct.push(intervalRiskFreeRatePct);
      }
    }
    previousSessionImoexClose = hasValidImoexBar ? imoexBar!.close : null;
    prevEquity = totalEquity;
    prevBenchRub = benchRub;

    if (i % 3 === 0 || i === dates.length - 1) {
      equityCurve.push({
        date: today,
        equityRub: Math.round(totalEquity),
        benchmarkRub: Math.round(benchRub),
        cashRub: Math.round(cashRub),
        investedPct: Number(investedPct.toFixed(1)),
        grossExposurePct: Number(grossExposurePct.toFixed(1)),
        drawdownPct: Number(ddPct.toFixed(2)),
      });
    }

    // 3. Evaluate new signals at today's close and queue entries for nextSession open
    if (i >= dates.length - 1) continue;
    const nextSession = dates[i + 1];

    const candidateSignals: ReturnType<typeof evaluateSignalsForDate> = [];
    for (const stratCode of req.strategyCodes) {
      const stratMeta = dataset.strategiesList.find((s) => s.code === stratCode);
      if (!stratMeta || stratMeta.isClosed) continue;
      const baseParams = stratMeta.defaultParams as StrategyParamSchema;
      const strategyOverrides = req.strategyParams?.[stratCode] ?? {};
      const mergedParams = resolvePortfolioStrategyParams(
        baseParams,
        {
          skipDividendCutoffDays,
          useRegimeFilter,
          maxRviThreshold,
          ...(maxAtrPct ? { maxAtrPct } : {}),
        },
        strategyOverrides,
      );
      const found = evaluateSignalsForDate(dataset, stratCode, mergedParams, today);
      candidateSignals.push(...found);
    }

    // Prioritize by signalStrength descending
    candidateSignals.sort((a, b) => b.signalStrength - a.signalStrength);

    for (const sig of candidateSignals) {
      if (openPositions.length >= req.maxConcurrentPositions) {
        skippedDueToRiskLimit++;
        continue;
      }

      if (!hasPositiveFiniteEquity(totalEquity)) {
        skippedDueToCapital++;
        continue;
      }

      let targetNotional = totalEquity * (req.positionSizePct / 100);
      if (volatilitySizing && sig.atrPct && sig.atrPct > 0) {
        const volFactor = Math.max(0.45, Math.min(1.5, 2.2 / Math.max(0.8, sig.atrPct)));
        targetNotional *= volFactor;
      }
      if (!Number.isFinite(targetNotional) || targetNotional <= 0) {
        skippedDueToCapital++;
        continue;
      }

      const maxStockNotional = totalEquity * (req.maxSingleStockPct / 100);
      const candidatePrimaryStockNotional = sig.strategyCode === 'H7'
        ? getH7LegNotionalRub(targetNotional, sig.hedgeRatio, 'primary')
        : targetNotional;
      const currentStockNotional = getPortfolioStockNotionalForSecid(openPositions, sig.secid);
      if (currentStockNotional + candidatePrimaryStockNotional > maxStockNotional) {
        skippedDueToRiskLimit++;
        continue;
      }
      // H7 trades two stocks: apply the same per-leg hedge weights used by P&L and costs.
      const candidatePairStockNotional = getH7LegNotionalRub(targetNotional, sig.hedgeRatio, 'pair');
      if (
        sig.strategyCode === 'H7' &&
        sig.pairSecid &&
        sig.pairSecid !== sig.secid &&
        getPortfolioStockNotionalForSecid(openPositions, sig.pairSecid) + candidatePairStockNotional > maxStockNotional
      ) {
        skippedDueToRiskLimit++;
        continue;
      }

      const currentStratNotional = openPositions
        .filter((p) => p.strategyCode === sig.strategyCode)
        .reduce((s, p) => s + p.notionalRub, 0);
      if (currentStratNotional + targetNotional > totalEquity * (req.maxStrategyPct / 100)) {
        skippedDueToRiskLimit++;
        continue;
      }

      const maxLiquidNotional = sig.avgTurnoverRub * (req.maxAdvParticipationPct / 100);
      if (targetNotional > maxLiquidNotional) {
        skippedDueToLiquidity++;
        continue;
      }

      const entryBar = dataset.barBySecidDate.get(sig.secid)?.get(nextSession);
      if (!entryBar || !entryBar.isValid || entryBar.open <= 0) continue;

      let pairEntryPrice: number | null = null;
      let pairEntryBar: typeof entryBar | undefined;
      if (sig.direction === 'Pair / Spread' && sig.pairSecid) {
        const pairMap = dataset.barBySecidDate.get(sig.pairSecid);
        const pairBar = pairMap?.get(nextSession);
        pairEntryBar = pairBar;
        if (!pairBar || !pairBar.isValid || pairBar.open <= 0) continue;
        if (sig.strategyCode === 'H1') {
          const signalContract = pairMap?.get(today)?.contractSecid ?? null;
          const entryContract = pairBar.contractSecid ?? null;
          if (!signalContract || !entryContract || signalContract !== entryContract) continue;
        }
        const pAdj = pairBar.close > 0 ? pairBar.adjClose / pairBar.close : 1;
        pairEntryPrice = pairBar.open * pAdj;
      }

      const entryAdj = entryBar.close > 0 ? entryBar.adjClose / entryBar.close : 1;
      const entryPrice = entryBar.open * entryAdj;
      let h1Execution: ReturnType<typeof resolveH1DiscreteExecution> = null;
      if (sig.strategyCode === 'H1' && sig.direction === 'Pair / Spread' && pairEntryBar && pairEntryPrice) {
        const stockMeta = dataset.instrumentsBySecid.get(sig.secid);
        const futuresMeta = sig.pairSecid ? dataset.instrumentsBySecid.get(sig.pairSecid) : undefined;
        if (!stockMeta || !futuresMeta) continue;
        h1Execution = resolveH1DiscreteExecution(targetNotional, entryPrice, pairEntryPrice, stockMeta.lotSize, futuresMeta.lotSize);
        if (!h1Execution) continue;
      }
      const positionNotionalRub = h1Execution?.stockNotionalRub ?? targetNotional;
      const candidateGrossExposureRub = positionNotionalRub + (h1Execution?.futuresNotionalRub ?? 0);
      const currentGrossExposureRub = getPortfolioGrossExposureRub(openPositions);
      const maxGrossExposureRub = totalEquity * (maxGrossExposurePct / 100);
      if (currentGrossExposureRub + candidateGrossExposureRub > maxGrossExposureRub) {
        skippedDueToRiskLimit++;
        continue;
      }
      const marginBasisRub = h1Execution ? Math.max(h1Execution.stockNotionalRub, h1Execution.futuresNotionalRub) : targetNotional;
      const marginRequired =
        sig.direction === 'Pair / Spread'
          ? sig.strategyCode === 'H7'
            ? targetNotional * 0.65
            : marginBasisRub * 0.35
          : targetNotional;

      const entryCosts = calcTradeExecutionCosts({
        strategyCode: sig.strategyCode,
        direction: sig.direction,
        deviationValue: sig.deviationValue,
        hedgeRatio: sig.hedgeRatio ?? null,
        contractNotionalRub: pairEntryPrice,
        notionalRub: positionNotionalRub,
        spotNotionalRub: h1Execution?.stockNotionalRub,
        futuresNotionalRub: h1Execution?.futuresNotionalRub,
        futuresContractsCount: h1Execution?.futuresContracts,
        commissionBuyBps: buyBps,
        commissionSellBps: sellBps,
        exchangeFeeBps: exchBps,
        futuresContractFeeRub,
        slippageBpsPerSide: resolvePortfolioSlippageBps(dataset, sig.strategyCode, sig.secid, sig.pairSecid, today, req.slippageBps),
      });

      const entryCommRub = positionNotionalRub * (entryCosts.entryAllCommissionBps / 10000);
      const entrySlipRub = positionNotionalRub * (entryCosts.entrySlippageBps / 10000);

      if (cashRub < marginRequired + entryCommRub + entrySlipRub) {
        skippedDueToCapital++;
        continue;
      }

      // Signal is generated at close i; entry is session i+1, so N holding sessions end at i+N.
      const plannedExitIdx = i + sig.holdingDays;
      let exitIdx: number | null = plannedExitIdx < dates.length ? plannedExitIdx : null;
      if (sig.strategyCode === 'H1') {
        const nextFortsExp = getNextQuarterlyFortsExpiry(nextSession);
        if (nextSession < nextFortsExp) {
          const boundedIdx = exitIdx !== null ? exitIdx : dates.length - 1;
          if (dates[boundedIdx] >= nextFortsExp) {
            let capped = boundedIdx;
            while (capped > i + 1 && dates[capped] >= nextFortsExp) {
              capped--;
            }
            if (dates[capped] >= nextFortsExp || capped <= i + 1) {
              continue;
            }
            exitIdx = capped;
          }
        } else {
          continue;
        }
      }
      const exitDate = exitIdx !== null ? dates[exitIdx] : '9999-12-31';

      cashRub -= marginRequired + entryCommRub + entrySlipRub;
      totalCommissionsRub += entryCommRub;
      totalSlippageRub += entrySlipRub;

      openPositions.push({
        tradeId: nextTradeId++,
        secid: sig.secid,
        pairSecid: sig.pairSecid,
        pairContractSecid: sig.strategyCode === 'H1' ? pairEntryBar?.contractSecid ?? null : null,
        strategyCode: sig.strategyCode,
        direction: sig.direction,
        signalDate: today,
        entryDate: nextSession,
        lastFundingDate: nextSession,
        entryBarIdx: i + 1,
        exitDate,
        entryPrice,
        lastMarkPrice: entryPrice,
        lastMarkDate: nextSession,
        pairEntryPrice,
        lastPairMarkPrice: pairEntryPrice,
        lastPairMarkDate: pairEntryPrice !== null ? nextSession : null,
        hedgeRatio: sig.hedgeRatio ?? null,
        entryHalfLifeSessions: typeof sig.paramsSnapshot.entryHalfLifeSessions === 'number'
          ? sig.paramsSnapshot.entryHalfLifeSessions
          : null,
        h7DeteriorationCount: 0,
        atrPctAtEntry: sig.atrPct,
        stopLossPct: resolveThresholdPct(
          req.strategyParams?.[sig.strategyCode]?.stopLossMode ?? stopLossMode,
          req.strategyParams?.[sig.strategyCode]?.stopLossValue ?? stopLossValue,
          sig.atrPct
        ),
        takeProfitPct: resolveThresholdPct(
          req.strategyParams?.[sig.strategyCode]?.takeProfitMode ?? takeProfitMode,
          req.strategyParams?.[sig.strategyCode]?.takeProfitValue ?? takeProfitValue,
          sig.atrPct
        ),
        notionalRub: positionNotionalRub,
        stockQuantity: h1Execution?.stockShares ?? null,
        futuresContractsCount: h1Execution?.futuresContracts ?? null,
        futuresNotionalRub: h1Execution?.futuresNotionalRub ?? null,
        hedgeMismatchPct: h1Execution?.hedgeMismatchPct ?? null,
        marginLockedRub: marginRequired,
        entryCommRub,
        entrySlipRub,
        entryCostRub: entryCommRub + entrySlipRub,
        accruedFundingRub: 0,
        deviationValue: sig.deviationValue,
        signalStrength: sig.signalStrength,
      });
    }
  }

  // Record positions still open on the final bar with accumulated funding & liquidation cost estimate
  const openTradesCount = openPositions.length;
  let totalEstimatedLiquidationCostRub = 0;

  if (dates.length > 0 && openPositions.length > 0) {
    const lastIdx = dates.length - 1;
    const lastDate = dates[lastIdx];
    for (const pos of openPositions) {
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(lastDate);
      const curPrice = spotBar?.isValid && Number.isFinite(spotBar.adjClose) && spotBar.adjClose > 0 ? spotBar.adjClose : pos.lastMarkPrice;
      const pairBar = pos.pairSecid ? dataset.barBySecidDate.get(pos.pairSecid)?.get(lastDate) : undefined;
      const curPairPrice = pairBar?.isValid && Number.isFinite(pairBar.adjClose) && pairBar.adjClose > 0
        ? pairBar.adjClose
        : pos.lastPairMarkPrice ?? pos.pairEntryPrice;

      const grossRatio = computeTradeGrossReturnRatio({
        strategyCode: pos.strategyCode,
        direction: pos.direction,
        entryPrice: pos.entryPrice,
        exitPrice: curPrice,
        pairEntryPrice: pos.pairEntryPrice,
        pairExitPrice: curPairPrice,
        deviationValue: pos.deviationValue,
        hedgeRatio: pos.hedgeRatio,
        spotQuantity: pos.stockQuantity ?? undefined,
        futuresContractsCount: pos.futuresContractsCount ?? undefined,
        referenceNotionalRub: pos.notionalRub,
      });
      const unrealizedPnl = pos.notionalRub * grossRatio;

      const estExitCosts = calcTradeExecutionCosts({
        strategyCode: pos.strategyCode,
        direction: pos.direction,
        deviationValue: pos.deviationValue,
        hedgeRatio: pos.hedgeRatio,
        contractNotionalRub: pos.pairEntryPrice,
        notionalRub: pos.notionalRub,
        spotNotionalRub: pos.stockQuantity ? pos.notionalRub : undefined,
        futuresNotionalRub: pos.futuresNotionalRub ?? undefined,
        futuresContractsCount: pos.futuresContractsCount ?? undefined,
        commissionBuyBps: buyBps,
        commissionSellBps: sellBps,
        exchangeFeeBps: exchBps,
        futuresContractFeeRub,
        slippageBpsPerSide: resolvePortfolioSlippageBps(dataset, pos.strategyCode, pos.secid, pos.pairSecid, lastDate, req.slippageBps),
      });
      const estExitCommRub = pos.notionalRub * (estExitCosts.exitAllCommissionBps / 10000);
      const estExitSlipRub = pos.notionalRub * (estExitCosts.exitSlippageBps / 10000);
      totalEstimatedLiquidationCostRub += estExitCommRub + estExitSlipRub;

      const netOpenPnlRub = unrealizedPnl - pos.entryCostRub - pos.accruedFundingRub;
      const st = strategyStats.get(pos.strategyCode);
      if (st) {
        st.tradesCount++;
        st.netPnlRub += netOpenPnlRub;
        if (netOpenPnlRub > 0) st.wins++;
      }

      trades.push({
        id: pos.tradeId,
        strategyCode: pos.strategyCode,
        secid: pos.secid,
        pairSecid: pos.pairSecid,
        direction: pos.direction,
        signalDate: pos.signalDate,
        entryDate: pos.entryDate,
        exitDate: lastDate,
        holdingDays: Math.max(1, lastIdx - pos.entryBarIdx + 1),
        entryPrice: Number(pos.entryPrice.toFixed(2)),
        exitPrice: Number(curPrice.toFixed(2)),
        pairEntryPrice: pos.pairEntryPrice !== null ? Number(pos.pairEntryPrice.toFixed(2)) : null,
        pairExitPrice: curPairPrice !== null ? Number(curPairPrice.toFixed(2)) : null,
        notionalRub: Math.round(pos.notionalRub),
        stockQuantity: pos.stockQuantity,
        futuresContractsCount: pos.futuresContractsCount,
        futuresNotionalRub: pos.futuresNotionalRub !== null ? Math.round(pos.futuresNotionalRub) : null,
        hedgeMismatchPct: pos.hedgeMismatchPct !== null ? Number(pos.hedgeMismatchPct.toFixed(3)) : null,
        grossPnlRub: Math.round(unrealizedPnl),
        commissionRub: Math.round(pos.entryCommRub),
        slippageRub: Math.round(pos.entrySlipRub),
        fundingCostRub: Math.round(pos.accruedFundingRub),
        netPnlRub: Math.round(netOpenPnlRub),
        netReturnPct: Number(((netOpenPnlRub / Math.max(1, pos.notionalRub)) * 100).toFixed(2)),
        deviationValue: Number(pos.deviationValue.toFixed(2)),
        signalStrength: Math.round(pos.signalStrength),
        exitReason: 'OPEN_AT_END',
        status: 'OPEN',
        staleMarkAgeDays: getMarkAgeCalendarDays(pos.lastMarkDate, lastDate),
        pairStaleMarkAgeDays: getMarkAgeCalendarDays(pos.lastPairMarkDate, lastDate),
      });
    }
  }

  trades.sort((a, b) => a.id - b.id);
  const executedTradesCount = trades.length;

  const finalCapitalRub = equityCurve[equityCurve.length - 1]?.equityRub ?? req.initialCapitalRub;
  const totalNetReturnPct = (finalCapitalRub / req.initialCapitalRub - 1) * 100;
  const liquidationCapitalRub = Math.max(
    0,
    Math.round(finalCapitalRub - totalEstimatedLiquidationCostRub)
  );
  const liquidationNetReturnPct = (liquidationCapitalRub / req.initialCapitalRub - 1) * 100;

  const years = Math.max(0.25, dates.length / 252);
  const cagrPct = (Math.pow(Math.max(0.01, finalCapitalRub / req.initialCapitalRub), 1 / years) - 1) * 100;

  const finalBenchRub = equityCurve[equityCurve.length - 1]?.benchmarkRub ?? req.initialCapitalRub;
  const benchmarkReturnPct = (finalBenchRub / req.initialCapitalRub - 1) * 100;
  const { sharpeRatio, sortinoRatio } = calculatePortfolioRiskAdjustedMetrics(
    dailyReturns,
    dailyRiskFreeAnnualRatesPct
  );

  const { alphaPct, beta } = calculateJensenAlphaMetrics(
    riskPortfolioReturns,
    riskBenchmarkReturns,
    riskFreeAnnualRatesPct
  );

  const strategyAttribution = Array.from(strategyStats.entries()).map(([strategyCode, s]) => ({
    strategyCode,
    tradesCount: s.tradesCount,
    netPnlRub: Math.round(s.netPnlRub),
    contributionPct: Number(((s.netPnlRub / req.initialCapitalRub) * 100).toFixed(2)),
    winRatePct: s.tradesCount > 0 ? Number(((s.wins / s.tradesCount) * 100).toFixed(1)) : 0,
  }));

  return {
    name: req.name,
    config: req,
    summaryMetrics: {
      finalCapitalRub: Math.round(finalCapitalRub),
      totalNetReturnPct: Number(totalNetReturnPct.toFixed(2)),
      liquidationCapitalRub,
      liquidationNetReturnPct: Number(liquidationNetReturnPct.toFixed(2)),
      estimatedLiquidationCostRub: Math.round(totalEstimatedLiquidationCostRub),
      cagrPct: Number(cagrPct.toFixed(2)),
      benchmarkReturnPct: Number(benchmarkReturnPct.toFixed(2)),
      alphaPct: alphaPct === null ? null : Number(alphaPct.toFixed(2)),
      beta: beta === null ? null : Number(beta.toFixed(2)),
      alphaMethod: alphaPct === null ? undefined : 'jensen_capm_daily_annualized',
      sharpeRatio: sharpeRatio === null ? null : Number(sharpeRatio.toFixed(2)),
      sortinoRatio: sortinoRatio === null ? null : Number(sortinoRatio.toFixed(2)),
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
      avgCapitalUtilizationPct: Number((sumInvestedPct / Math.max(1, dates.length)).toFixed(1)),
      maxMarginUsedPct: Number(maxMarginUsedPct.toFixed(1)),
      maxGrossExposurePct: Number(maxGrossExposureUsedPct.toFixed(1)),
      totalCommissionsRub: Math.round(totalCommissionsRub),
      totalFundingRub: Math.round(totalFundingRub),
      totalSlippageRub: Math.round(totalSlippageRub),
    },
    executedTradesCount,
    openTradesCount,
    skippedDueToLiquidity,
    skippedDueToCapital,
    skippedDueToRiskLimit,
    equityCurve,
    strategyAttribution,
    trades,
  };
}
