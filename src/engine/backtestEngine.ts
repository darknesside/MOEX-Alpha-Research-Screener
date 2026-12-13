/**
 * @file Движок исторического бэктестинга (Out-of-Sample, Purge/Embargo, Walk-Forward),
 * расчёт статистических тестов на дневном ряду доходностей (блочный bootstrap/permutation,
 * Deflated Sharpe Ratio с поправкой на автокорреляцию), стресс-сценарии издержек и 2D Grid-Search.
 */
import crypto from 'node:crypto';
import {
  BacktestMetrics,
  BacktestOutput,
  BacktestRequest,
  BestTradeRemovalStat,
  ConfirmationChecklist,
  CostStressPoint,
  ExitReason,
  GridSearchAxisKey,
  GridSearchCell,
  GridSearchOutput,
  GridSearchRequest,
  StrategyParamSchema,
  StrategyStatus,
  TickerStat,
  TradeRecord,
  YearlyStat,
} from '../types/quant.ts';
import { MarketDataset, getKeyRateForDate } from './marketCache.ts';
import { getNextQuarterlyFortsExpiry } from './moexCalendar.ts';
import { buildH7SpreadHistory, updateH7HalfLifeExitState } from './h7Statistics.ts';
import { evaluateSignalsWithStats } from './signalEngine.ts';
import { BROKER_TARIFFS, calcBrokerRoundTripCommissionBps } from './brokerTariffs.ts';
import {
  calcTradeExecutionCosts,
  computeTradeBorrowFraction,
  computeTradeGrossReturnRatio,
  resolveH1UnitExecution,
  resolveTradeClass,
} from './tradeAccounting.ts';

interface InternalTrade extends TradeRecord {
  slotWeight: number;
  entryBarIdx: number;
  exitBarIdx: number;
  /** Накопленная валовая доходность (%) на каждом торговом дне жизни сделки [0..exit-entry]. */
  dailyGrossPct: number[];
  /** Накопленная плата за РЕПО-фондирование (б.п.) по каждому дню удержания [0..exit-entry]. */
  dailyCumFundingBps: number[];
  entryAllCommissionBps: number;
  exitAllCommissionBps: number;
  avgDailyTurnoverRub: number;
  /** Exact H1 execution legs retained for tariff and cost-sensitivity recalculation. */
  h1SpotNotionalRub?: number;
  h1FuturesNotionalRub?: number;
  h1FuturesContractsCount?: number;
}

/** Рассчитывает проскальзывание на одну сторону сделки (б.п.) по модели (`fixed`, `liquidity`, `stress`). */
export function computeSlippageBpsPerSide(
  model: 'fixed' | 'liquidity' | 'stress',
  baseBps: number,
  avgTurnoverRub: number
): number {
  if (model === 'fixed') return baseBps;
  if (model === 'stress') return baseBps * 2.0;
  const ratio = avgTurnoverRub > 0 ? 3e9 / avgTurnoverRub : 2.5;
  const mult = Math.max(0.75, Math.min(3.0, Math.sqrt(ratio)));
  return Number((baseBps * mult).toFixed(2));
}

/**
 * Estimate exit slippage from the 20 completed sessions preceding the exit.
 * The exit session itself is excluded because its final turnover is not known
 * when a stop, take-profit, or closing fill is executed.
 */
export function resolveBacktestExitSlippageBps(
  dataset: MarketDataset,
  strategyCode: string,
  secid: string,
  pairSecid: string | null,
  exitDate: string,
  model: 'fixed' | 'liquidity' | 'stress',
  baseBps: number
): number {
  const averageTurnover = (instrumentSecid: string): number => {
    const bars = dataset.barsBySecid.get(instrumentSecid) ?? [];
    const index = dataset.barIdxMapBySecid.get(instrumentSecid)?.get(exitDate) ?? -1;
    const endIndex = index - 1;
    if (endIndex < 0) return 0;
    const values = bars.slice(Math.max(0, endIndex - 19), endIndex + 1)
      .filter((bar) => bar.isValid)
      .map((bar) => bar.turnoverRub);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  };

  const primaryTurnover = averageTurnover(secid);
  const isTwoLeg = (strategyCode === 'H1' || strategyCode === 'H7') &&
    pairSecid !== null && dataset.barsBySecid.has(pairSecid);
  const pairTurnover = isTwoLeg ? averageTurnover(pairSecid!) : primaryTurnover;
  return computeSlippageBpsPerSide(model, baseBps, isTwoLeg
    ? Math.min(primaryTurnover, pairTurnover)
    : primaryTurnover);
}

/**
 * Определяет годовую ставку фондирования (РЕПО для шортов/короткой ноги) на дату `dateStr`:
 * в режиме `cbr_dynamic` складывает историческую ключевую ставку ЦБ РФ и спред брокера.
 */
export function resolveEffectiveFundingRatePct(
  dataset: MarketDataset,
  dateStr: string,
  fundingMode: BacktestRequest['fundingMode'],
  fixedRateAnnualPct: number,
  brokerBorrowSpreadPct: number
): number {
  if (fundingMode === 'fixed') {
    return Math.max(0, fixedRateAnnualPct);
  }
  const keyRate = getKeyRateForDate(dataset, dateStr);
  if (keyRate === null) return Math.max(0, fixedRateAnnualPct);
  return Math.max(0, Number((keyRate + brokerBorrowSpreadPct).toFixed(2)));
}

function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

function normalInv(p: number): number {
  const clamped = Math.max(1e-6, Math.min(1 - 1e-6, p));
  const a = [
    -39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269,
    -30.6647980661472, 2.50662827745924,
  ];
  const b = [
    -54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197,
    -13.2806815528857,
  ];
  const c = [
    -0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373,
    4.37466414146497, 2.93816398269878,
  ];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (clamped < pLow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - clamped));
  return (
    -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}


/** Expected maximum of N standard-normal trials; one trial has no selection premium. */
export function expectedMaxSharpeZ(trials: number): number {
  const n = Number.isFinite(trials) ? Math.max(1, Math.floor(trials)) : 1;
  if (n === 1) return 0;
  const gamma = 0.5772156649;
  return (1 - gamma) * normalInv(1 - 1 / n) +
    gamma * normalInv(1 - 1 / (n * Math.E));
}

/** Bailey–López de Prado DSR with expected maximum and Sharpe uncertainty on the same scale. */
export function calculateDeflatedSharpeRatio(
  observedSharpe: number, skew: number, kurtosis: number, effectiveSampleSize: number, trials: number
): number {
  const nEff = Math.max(2, Number.isFinite(effectiveSampleSize) ? effectiveSampleSize : 2);
  const nTrials = Math.max(1, Number.isFinite(trials) ? Math.floor(trials) : 1);
  const varianceNumerator =
    1 - skew * observedSharpe + ((kurtosis - 1) / 4) * observedSharpe * observedSharpe;
  if (!Number.isFinite(varianceNumerator) || varianceNumerator <= 0) return 0;
  const sharpeStdError = Math.sqrt(varianceNumerator / (nEff - 1));
  if (!Number.isFinite(sharpeStdError) || sharpeStdError <= 0) return 0;
  const expectedMaxSharpe = sharpeStdError * expectedMaxSharpeZ(nTrials);
  return Math.max(0, Math.min(1, normalCdf((observedSharpe - expectedMaxSharpe) / sharpeStdError)));
}


/**
 * Estimate effective daily observations with a Bartlett/Newey–West long-run
 * variance inflation factor. Zero-return calendar sessions remain observations.
 * Negative autocorrelation is not used to increase the effective sample size.
 */
export function estimateEffectiveSampleSize(dailyReturns: number[], requestedMaxLag: number): number {
  const n = dailyReturns.length;
  if (n === 0 || dailyReturns.some((value) => !Number.isFinite(value))) return 0;
  if (n < 4) return n;
  const mean = dailyReturns.reduce((sum, value) => sum + value, 0) / n;
  const variance = dailyReturns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  if (variance <= 1e-12) return n;

  const maxLag = Math.min(Math.max(0, Math.floor(requestedMaxLag)), Math.floor(n / 4));
  let varianceInflation = 1;
  for (let lag = 1; lag <= maxLag; lag++) {
    let covarianceSum = 0;
    for (let t = lag; t < n; t++) {
      covarianceSum += (dailyReturns[t] - mean) * (dailyReturns[t - lag] - mean);
    }
    const rho = covarianceSum / ((n - 1) * variance);
    const bartlettWeight = 1 - lag / (maxLag + 1);
    // Conservative truncation: negative serial correlation does not inflate N_eff above N.
    varianceInflation += 2 * bartlettWeight * Math.max(0, rho);
  }
  const safeInflation = Math.max(1, varianceInflation);
  return Math.max(4, Math.min(n, Math.round(n / safeInflation)));
}

/** One-sided circular block sign-flip randomization test; assumes block-level sign symmetry. */
export function computeBlockSignFlipPValue(
  returns: number[], blockSize: number, seed: number, permutations = 999
): number {
  const n = returns.length;
  if (n < 2 || returns.some((value) => !Number.isFinite(value))) return 1;
  const mean = returns.reduce((sum, value) => sum + value, 0) / n;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, n - 1);
  const observedSharpe = mean / Math.sqrt(Math.max(1e-12, variance));
  const size = Math.max(1, Math.min(n, Math.floor(blockSize) || 1));
  const reps = Math.max(1, Math.floor(permutations));
  let state = (seed >>> 0) || 1337;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let exceedances = 0;
  for (let p = 0; p < reps; p++) {
    const offset = Math.floor(nextRand() * n);
    let sum = 0;
    let sumSq = 0;
    let pos = 0;
    while (pos < n) {
      const sign = nextRand() >= 0.5 ? 1 : -1;
      const end = Math.min(n, pos + size);
      for (let k = pos; k < end; k++) {
        const value = sign * returns[(offset + k) % n];
        sum += value;
        sumSq += value * value;
      }
      pos = end;
    }
    const permMean = sum / n;
    const permVariance = Math.max(1e-12, (sumSq - n * permMean * permMean) / Math.max(1, n - 1));
    if (permMean / Math.sqrt(permVariance) >= observedSharpe) exceedances++;
  }
  return Number(((exceedances + 1) / (reps + 1)).toFixed(4));
}

/**
 * Строит дневной ряд MTM-доходностей портфеля (валовой и чистой, в долях 0.01 = 1%)
 * на заданном срезе торговых сессий `[startIdx..endIdx]` массива `relevantDates`.
 */
function buildDailyWindowSeries(
  trades: InternalTrade[],
  relevantDatesCount: number,
  startIdx: number,
  endIdx: number
): { dailyGross: number[]; dailyNet: number[] } {
  const len = Math.max(0, endIdx - startIdx + 1);
  const dailyGross = new Array<number>(len).fill(0);
  const dailyNet = new Array<number>(len).fill(0);
  if (len === 0 || trades.length === 0 || relevantDatesCount === 0) {
    return { dailyGross, dailyNet };
  }

  for (const t of trades) {
    if (t.exitBarIdx < startIdx || t.entryBarIdx > endIdx) continue;
    const w = t.slotWeight ?? 0.15;
    const days = t.dailyGrossPct.length;
    if (days === 0) continue;

    let prevGross = 0;
    let prevNet = 0;

    for (let k = 0; k < days; k++) {
      const barIdx = t.entryBarIdx + k;
      const gCum = t.dailyGrossPct[k];
      const fCum = t.dailyCumFundingBps[k] ?? 0;
      const entryCostPct = (t.entryAllCommissionBps + t.entrySlippageBps) / 100;
      const exitCostPct =
        k === days - 1 ? (t.exitAllCommissionBps + t.exitSlippageBps) / 100 : 0;
      const nCum = gCum - entryCostPct - exitCostPct - fCum / 100;

      const dGross = ((gCum - prevGross) / 100) * w;
      const dNet = ((nCum - prevNet) / 100) * w;

      if (barIdx >= startIdx && barIdx <= endIdx) {
        const localIdx = barIdx - startIdx;
        dailyGross[localIdx] += dGross;
        dailyNet[localIdx] += dNet;
      }
      prevGross = gCum;
      prevNet = nCum;
    }
  }

  return { dailyGross, dailyNet };
}

/**
 * Статистические тесты устойчивости на OOS:
 * - Блочный круговой permutation test на дневном ряду доходностей TEST (учитывает пересекающиеся позиции);
 * - Deflated Sharpe Ratio с поправкой на эффективный размер независимой выборки (Newey-West).
 */
function computeStatisticalTests(
  dailyTestNetReturns: number[],
  testTrades: InternalTrade[],
  paramsHash: string,
  regimeFilteredCount: number,
  dividendFilteredCount: number,
  atrFilteredCount: number,
  contractProvenanceFilteredCount: number,
  contractRollExitCount: number,
  allTrades: InternalTrade[],
  fundingMode: BacktestRequest['fundingMode'],
  latestKeyRatePct: number | null,
  trialsCount?: number
) {
  const nTrades = testTrades.length;
  const hasExplicitTrialCount = Number.isFinite(trialsCount) && (trialsCount as number) >= 1;
  const multipleTestingTrials = Math.max(1, Math.floor(hasExplicitTrialCount ? (trialsCount as number) : 1));
  const avgFundingCostBps =
    allTrades.length > 0
      ? Number((allTrades.reduce((s, t) => s + t.fundingCostBps, 0) / allTrades.length).toFixed(2))
      : 0;

  const borrowedTrades = allTrades.filter(
    (t) => (t.appliedFundingRatePct ?? 0) > 0 && t.fundingCostBps > 0
  );
  const avgAppliedFundingRatePct =
    borrowedTrades.length > 0
      ? Number(
          (
            borrowedTrades.reduce((s, t) => s + (t.appliedFundingRatePct ?? 0), 0) /
            borrowedTrades.length
          ).toFixed(2)
        )
      : 0;

  const stopLossExits = allTrades.filter(
    (t) => t.exitReason === 'STOP_LOSS' || t.exitReason === 'GAP_STOP'
  ).length;
  const takeProfitExits = allTrades.filter(
    (t) => t.exitReason === 'TAKE_PROFIT' || t.exitReason === 'GAP_TAKE'
  ).length;

  const T = dailyTestNetReturns.length;
  if (nTrades < 5 || T < 10) {
    return {
      deflatedSharpeRatio: 0,
      permutationPValue: 1,
      multipleTestingTrials,
      multipleTestingTrialsSource: hasExplicitTrialCount ? 'explicit' as const : 'default_single_trial' as const,
      effectiveSampleSize: nTrades,
      effectiveSampleSizeMethod: 'insufficient_sample' as const,
      bootstrapBlockSizeDays: 1,
      regimeFilteredCount,
      dividendFilteredCount,
      atrFilteredCount,
      contractProvenanceFilteredCount,
      contractRollExitCount,
      stopLossExits,
      takeProfitExits,
      avgFundingCostBps,
      avgAppliedFundingRatePct,
      fundingMode: fundingMode ?? 'cbr_dynamic',
      latestKeyRatePct,
    };
  }

  const avgHold = Math.max(
    1,
    testTrades.reduce((s, t) => s + t.holdingDays, 0) / nTrades
  );
  const blockSize = Math.max(2, Math.min(10, Math.round(avgHold)));

  const meanDaily = dailyTestNetReturns.reduce((a, b) => a + b, 0) / T;
  const varDaily =
    dailyTestNetReturns.reduce((acc, r) => acc + (r - meanDaily) ** 2, 0) / Math.max(1, T - 1);
  const sdDaily = Math.sqrt(Math.max(1e-12, varDaily));
  const srDaily = meanDaily / sdDaily;

  // Calendar-session returns (including valid zero-exposure days) feed the HAC effective sample size.
  const effectiveSampleSize = estimateEffectiveSampleSize(dailyTestNetReturns, blockSize);

  let m3 = 0;
  let m4 = 0;
  for (const r of dailyTestNetReturns) {
    const z = (r - meanDaily) / sdDaily;
    m3 += z ** 3;
    m4 += z ** 4;
  }
  const skew = Math.max(-3, Math.min(3, m3 / T));
  const kurt = Math.max(1.5, Math.min(12, m4 / T));

  const dsrRaw = calculateDeflatedSharpeRatio(
    srDaily, skew, kurt, effectiveSampleSize, multipleTestingTrials
  );

  // Exploratory one-sided circular block sign-flip test; assumes block-level sign symmetry.
  const permutationPValue = computeBlockSignFlipPValue(
    dailyTestNetReturns, blockSize, parseInt(paramsHash.slice(0, 8), 16) || 1337, 999
  );

  return {
    deflatedSharpeRatio: Number(Math.max(0, Math.min(1, dsrRaw)).toFixed(3)),
    permutationPValue,
    multipleTestingTrials,
    multipleTestingTrialsSource: hasExplicitTrialCount ? 'explicit' as const : 'default_single_trial' as const,
    effectiveSampleSize,
    effectiveSampleSizeMethod: 'daily_hac_bartlett' as const,
    bootstrapBlockSizeDays: blockSize,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
    contractProvenanceFilteredCount,
    contractRollExitCount,
    stopLossExits,
    takeProfitExits,
    avgFundingCostBps,
    avgAppliedFundingRatePct,
    fundingMode: fundingMode ?? 'cbr_dynamic',
    latestKeyRatePct,
  };
}

function calcMetrics(
  trades: InternalTrade[],
  relevantDatesCount: number,
  windowStartIdx: number,
  windowEndIdx: number
): BacktestMetrics {
  if (trades.length === 0) {
    return {
      totalReturnPct: 0,
      netReturnPct: 0,
      meanTradeReturnPct: 0,
      medianTradeReturnPct: 0,
      winRatePct: 0,
      profitFactor: 0,
      sharpeRatio: 0,
      sortinoRatio: 0,
      maxDrawdownPct: 0,
      tradesCount: 0,
      turnoverPct: 0,
      exposurePct: 0,
    };
  }

  const netRets = trades.map((t) => t.netReturnPct);
  let wins = 0;
  let sumWins = 0;
  let sumLosses = 0;
  let sumWeights = 0;
  let weightedHold = 0;

  for (const t of trades) {
    const w = t.slotWeight ?? 0.15;
    if (t.netReturnPct > 0) {
      wins++;
      sumWins += t.netReturnPct;
    } else {
      sumLosses += Math.abs(t.netReturnPct);
    }
    sumWeights += w;
    weightedHold += t.holdingDays * w;
  }

  const sorted = [...netRets].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const meanNet = netRets.reduce((a, b) => a + b, 0) / netRets.length;

  // Daily mark-to-market equity curve over all trading sessions in [windowStartIdx..windowEndIdx]
  const { dailyGross, dailyNet } = buildDailyWindowSeries(
    trades,
    relevantDatesCount,
    windowStartIdx,
    windowEndIdx
  );

  let grossEq = 1.0;
  let netEq = 1.0;
  let peak = 1.0;
  let maxDd = 0;

  for (let d = 0; d < dailyNet.length; d++) {
    const dg = dailyGross[d];
    const dn = dailyNet[d];
    grossEq *= Math.max(0.01, 1 + dg);
    netEq *= Math.max(0.01, 1 + dn);
    if (netEq > peak) peak = netEq;
    const dd = (netEq / peak - 1) * 100;
    if (dd < maxDd) maxDd = dd;
  }

  const totalSessions = Math.max(1, dailyNet.length);
  const meanDaily = dailyNet.reduce((a, b) => a + b, 0) / totalSessions;
  const varDaily =
    dailyNet.length > 1
      ? dailyNet.reduce((acc, r) => acc + (r - meanDaily) ** 2, 0) / (dailyNet.length - 1)
      : 0;
  const sdDaily = Math.sqrt(varDaily);
  const downDaily = dailyNet.filter((r) => r < 0);
  const downVarDaily =
    downDaily.length > 0
      ? downDaily.reduce((acc, r) => acc + r * r, 0) / dailyNet.length
      : 0;
  const downSdDaily = Math.sqrt(downVarDaily);

  const sharpe = sdDaily > 1e-9 ? (meanDaily / sdDaily) * Math.sqrt(252) : 0;
  const sortino =
    downSdDaily > 1e-9 ? (meanDaily / downSdDaily) * Math.sqrt(252) : sharpe;

  const grossTotal = (grossEq - 1) * 100;
  const netTotal = (netEq - 1) * 100;
  const turnoverPct = sumWeights * 2 * 100;
  // Time-weighted average capital allocation; non-zero P&L days are not a proxy for exposure.
  const exposurePct = Math.min(100, (weightedHold / totalSessions) * 100);

  return {
    totalReturnPct: Number(grossTotal.toFixed(2)),
    netReturnPct: Number(netTotal.toFixed(2)),
    meanTradeReturnPct: Number(meanNet.toFixed(3)),
    medianTradeReturnPct: Number(median.toFixed(3)),
    winRatePct: Number(((wins / trades.length) * 100).toFixed(1)),
    profitFactor: sumLosses > 0 ? Number((sumWins / sumLosses).toFixed(2)) : sumWins > 0 ? null : 0,
    sharpeRatio: Number(sharpe.toFixed(2)),
    sortinoRatio: Number(sortino.toFixed(2)),
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    tradesCount: trades.length,
    turnoverPct: Number(turnoverPct.toFixed(0)),
    exposurePct: Number(exposurePct.toFixed(1)),
  };
}

/** Legacy hash used by experiments saved before request/result hashes were separated. */
export function hashBacktestParamsLegacy(req: BacktestRequest): string {
  const canonical = JSON.stringify({
    strategyCode: req.strategyCode,
    params: req.params,
    dateFrom: req.dateFrom,
    dateTo: req.dateTo,
    trainEndDate: req.trainEndDate,
    commissionBuyBps: req.commissionBuyBps,
    commissionSellBps: req.commissionSellBps,
    exchangeFeeBps: req.exchangeFeeBps,
    futuresContractFeeRub: req.futuresContractFeeRub,
    fundingMode: req.fundingMode ?? 'cbr_dynamic',
    fundingRateAnnualPct: req.fundingRateAnnualPct ?? 18.0,
    brokerBorrowSpreadPct: req.brokerBorrowSpreadPct ?? 2.5,
    slippageModel: req.slippageModel,
    slippageBps: req.slippageBps,
    runWalkForward: req.runWalkForward !== false,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 14);
}

/** Computes the reproducible hash of the actual backtest result configuration. */
export function hashBacktestParams(req: BacktestRequest): string {
  const canonical = JSON.stringify({
    strategyCode: req.strategyCode,
    params: req.params,
    dateFrom: req.dateFrom,
    dateTo: req.dateTo,
    trainEndDate: req.trainEndDate,
    commissionBuyBps: req.commissionBuyBps,
    commissionSellBps: req.commissionSellBps,
    exchangeFeeBps: req.exchangeFeeBps,
    futuresContractFeeRub: req.futuresContractFeeRub,
    fundingMode: req.fundingMode ?? 'cbr_dynamic',
    fundingRateAnnualPct: req.fundingRateAnnualPct ?? 18.0,
    brokerBorrowSpreadPct: req.brokerBorrowSpreadPct ?? 2.5,
    slippageModel: req.slippageModel,
    slippageBps: req.slippageBps,
    runWalkForward: req.runWalkForward !== false,
    // These options change persisted diagnostics or statistical evidence and
    // must participate in duplicate-experiment identity.
    multipleTestingTrials:
      Number.isFinite(req.multipleTestingTrials) && (req.multipleTestingTrials ?? 0) >= 1
        ? Math.floor(req.multipleTestingTrials ?? 1)
        : 1,
    commissionStressMaxBps: Math.max(0, Math.min(100, req.commissionStressMaxBps ?? 15)),
    commissionStressStepBps: Math.max(0.25, Math.min(25, req.commissionStressStepBps ?? 2.5)),
    initialCapitalRub:
      Number.isFinite(req.initialCapitalRub) && (req.initialCapitalRub ?? 0) > 0
        ? req.initialCapitalRub
        : null,
    marketImpactCoefficientBps: Math.max(0, Math.min(100, req.marketImpactCoefficientBps ?? 10)),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 14);
}

function resolveThresholdPct(
  mode: StrategyParamSchema['stopLossMode'],
  value: number | undefined,
  atrPct: number | null
): number | null {
  if (!mode || mode === 'none' || !value || value <= 0) return null;
  if (mode === 'pct') return value;
  const baseAtr = atrPct && atrPct > 0 ? atrPct : 2.0;
  return Number((baseAtr * value).toFixed(3));
}

function recomputeTradeWithAdjustedCosts(
  trade: InternalTrade,
  commissionBuyBps: number,
  commissionSellBps: number,
  exchangeFeeBps: number,
  futuresContractFeeRub: number
): InternalTrade {
  const costs = calcTradeExecutionCosts({
    strategyCode: trade.strategyCode,
    direction: trade.direction,
    deviationValue: trade.deviationValue,
    hedgeRatio: trade.hedgeRatio,
    contractNotionalRub: trade.pairEntryPrice,
    commissionBuyBps,
    commissionSellBps,
    exchangeFeeBps,
    futuresContractFeeRub,
    notionalRub: trade.h1SpotNotionalRub,
    spotNotionalRub: trade.h1SpotNotionalRub,
    futuresNotionalRub: trade.h1FuturesNotionalRub,
    futuresContractsCount: trade.h1FuturesContractsCount,
    slippageBpsPerSide: 0,
  });
  const newNet =
    trade.grossReturnPct -
    (costs.commissionBpsTotal + trade.slippageBpsTotal + trade.fundingCostBps) / 100;

  return {
    ...trade,
    entryCommissionBps: costs.entryCommissionBps,
    exitCommissionBps: costs.exitCommissionBps,
    otherCostsBps: costs.otherCostsBps,
    entryAllCommissionBps: costs.entryAllCommissionBps,
    exitAllCommissionBps: costs.exitAllCommissionBps,
    commissionBpsTotal: costs.commissionBpsTotal,
    netReturnPct: Number(newNet.toFixed(3)),
  };
}

/**
 * Reserve every traded instrument for the lifetime of a backtest position.
 * H7 is a two-stock spread, so both legs must be locked independently.
 */
export function getBacktestTradeLockKeys(
  strategyCode: string,
  secid: string,
  pairSecid: string | null
): string[] {
  if (strategyCode === 'H7' && pairSecid && pairSecid !== secid) {
    return [secid, pairSecid];
  }
  return [secid];
}

function executeTradeCore(
  dataset: MarketDataset,
  req: BacktestRequest,
  relevantDates: string[]
): {
  trades: InternalTrade[];
  regimeFilteredCount: number;
  dividendFilteredCount: number;
  atrFilteredCount: number;
  contractProvenanceFilteredCount: number;
  contractRollExitCount: number;
  signalCountsByYear: Record<string, number>;
  testSignalCountsByYear: Record<string, number>;
} {
  const holdingDays = Math.max(1, req.params.holdingDays);
  const fixedRateAnnualPct = Math.max(0, req.fundingRateAnnualPct ?? 18.0);
  const fundingMode = req.fundingMode ?? 'cbr_dynamic';
  const brokerBorrowSpreadPct = Math.max(0, req.brokerBorrowSpreadPct ?? 2.5);

  const trades: InternalTrade[] = [];
  const activeUntilIndex = new Map<string, number>();
  const lastAcceptedSignalIndex = new Map<string, number>();
  const signalCountsByYear: Record<string, number> = {};
  const testSignalCountsByYear: Record<string, number> = {};
  const minDaysBetweenSignals = Math.max(0, Math.floor(req.params.minDaysBetweenSignals ?? 0));

  let regimeFilteredCount = 0;
  let dividendFilteredCount = 0;
  let atrFilteredCount = 0;
  let contractProvenanceFilteredCount = 0;
  let contractRollExitCount = 0;

  // Include the final signal whose holding window exits on the last available session.
  for (let i = 0; i < relevantDates.length - holdingDays; i++) {
    const signalDate = relevantDates[i];
    const entryDate = relevantDates[i + 1];
    const maxExitIdx = i + holdingDays;
    const maxExitDate = relevantDates[maxExitIdx];

    // Purge/Embargo rule: never allow a TRAIN trade to exit inside TEST window
    if (signalDate <= req.trainEndDate && maxExitDate > req.trainEndDate) {
      continue;
    }

    const evalRes = evaluateSignalsWithStats(dataset, req.strategyCode, req.params, signalDate);
    regimeFilteredCount += evalRes.regimeFilteredCount;
    dividendFilteredCount += evalRes.dividendFilteredCount;
    atrFilteredCount += evalRes.atrFilteredCount;
    contractProvenanceFilteredCount += evalRes.contractProvenanceFilteredCount;

    for (const sig of evalRes.signals) {
      const signalYear = signalDate.slice(0, 4);
      signalCountsByYear[signalYear] = (signalCountsByYear[signalYear] ?? 0) + 1;
      if (signalDate > req.trainEndDate) {
        testSignalCountsByYear[signalYear] = (testSignalCountsByYear[signalYear] ?? 0) + 1;
      }
      const lockKeys = getBacktestTradeLockKeys(req.strategyCode, sig.secid, sig.pairSecid);
      const hasBusyLeg = lockKeys.some((key) => i <= (activeUntilIndex.get(key) ?? -1));
      const isCoolingDown = minDaysBetweenSignals > 0 && lockKeys.some((key) => {
        const lastSignalIndex = lastAcceptedSignalIndex.get(key);
        return lastSignalIndex !== undefined && i - lastSignalIndex < minDaysBetweenSignals;
      });
      if (hasBusyLeg || isCoolingDown) continue;

      const spotMap = dataset.barBySecidDate.get(sig.secid);
      const entryBar = spotMap?.get(entryDate);
      if (!entryBar || !entryBar.isValid || entryBar.open <= 0) continue;

      const entryAdjFactor = entryBar.close > 0 ? entryBar.adjClose / entryBar.close : 1;
      const entryPrice = entryBar.open * entryAdjFactor;
      if (entryPrice <= 0) continue;

      const stopPct = resolveThresholdPct(req.params.stopLossMode, req.params.stopLossValue, sig.atrPct);
      const takePct = resolveThresholdPct(req.params.takeProfitMode, req.params.takeProfitValue, sig.atrPct);

      // For H1 futures carry, force exit strictly before the FORTS 3rd-Thursday expiry
      let effectiveMaxExitIdx = maxExitIdx;
      if (req.strategyCode === 'H1') {
        const nextFortsExp = getNextQuarterlyFortsExpiry(entryDate);
        if (entryDate < nextFortsExp) {
          while (effectiveMaxExitIdx > i + 1 && relevantDates[effectiveMaxExitIdx] >= nextFortsExp) {
            effectiveMaxExitIdx--;
          }
          if (relevantDates[effectiveMaxExitIdx] >= nextFortsExp || effectiveMaxExitIdx <= i + 1) {
            continue;
          }
        } else {
          continue;
        }
      }

      let actualExitIdx = effectiveMaxExitIdx;
      let exitDate = relevantDates[effectiveMaxExitIdx];
      let exitReason: ExitReason = 'HOLDING_EXPIRY';
      let grossReturnPct = 0;
      let exitPrice = entryPrice;
      let pairEntryPrice: number | null = null;
      let pairExitPrice: number | null = null;
      let h1Execution: ReturnType<typeof resolveH1UnitExecution> = null;
      const hedgeRatio = sig.hedgeRatio ?? null;
      const dailyGrossPct: number[] = [];

      if (sig.direction === 'Pair / Spread' && sig.pairSecid) {
        const pairMap = dataset.barBySecidDate.get(sig.pairSecid);
        const pairMeta = dataset.instrumentsBySecid.get(sig.pairSecid);
        const pairEntryBar = pairMap?.get(entryDate);
        if (!pairEntryBar || !pairMeta || !pairEntryBar.isValid || pairEntryBar.open <= 0) continue;

        // H1 positions must stay in the exact quarterly contract used by the
        // signal. Never price a held contract with the next contract's stitched
        // continuous-series bars.
        let stoppedAtContractBoundary = false;
        if (req.strategyCode === 'H1') {
          const signalFutureBar = pairMap?.get(signalDate);
          const signalContract = signalFutureBar?.contractSecid ?? null;
          const entryContract = pairEntryBar.contractSecid ?? null;
          // Without provenance we cannot prove that continuous-series prices
          // belong to the same tradable quarterly contract. Exclude the trade.
          if (!signalContract || !entryContract || signalContract !== entryContract) {
            contractProvenanceFilteredCount++;
            continue;
          }

          for (let dIdx = i + 2; dIdx <= effectiveMaxExitIdx; dIdx++) {
            const boundaryDate = relevantDates[dIdx];
            const heldBar = pairMap?.get(boundaryDate);
            const heldSpotBar = spotMap?.get(boundaryDate);
            if (
              !heldBar || !heldBar.isValid || heldBar.close <= 0 ||
              !heldBar.contractSecid || heldBar.contractSecid !== entryContract ||
              !heldSpotBar || !heldSpotBar.isValid || heldSpotBar.close <= 0
            ) {
              // Walk back to the last jointly valid spot/futures close in the
              // entered contract; the immediately preceding calendar session
              // may itself have a data gap.
              let lastSafeIdx = dIdx - 1;
              while (lastSafeIdx >= i + 1) {
                const closeDate = relevantDates[lastSafeIdx];
                const safeSpot = spotMap?.get(closeDate);
                const safeFuture = pairMap?.get(closeDate);
                if (
                  safeSpot?.isValid && safeSpot.close > 0 &&
                  safeFuture?.isValid && safeFuture.close > 0 &&
                  safeFuture.contractSecid === entryContract
                ) break;
                lastSafeIdx--;
              }
              effectiveMaxExitIdx = lastSafeIdx;
              stoppedAtContractBoundary = true;
              break;
            }
          }
          if (effectiveMaxExitIdx < i + 1) continue;
          actualExitIdx = effectiveMaxExitIdx;
          exitDate = relevantDates[effectiveMaxExitIdx];
        }

        const pairInAdj = pairEntryBar.close > 0 ? pairEntryBar.adjClose / pairEntryBar.close : 1;
        pairEntryPrice = pairEntryBar.open * pairInAdj;
        if (pairEntryPrice <= 0) continue;

        if (req.strategyCode === 'H1') {
          const spotMeta = dataset.instrumentsBySecid.get(sig.secid);
          if (!spotMeta) continue;
          h1Execution = resolveH1UnitExecution(
            entryPrice,
            pairEntryPrice,
            spotMeta.lotSize,
            pairMeta.lotSize
          );
          if (!h1Execution) continue;
        }

        let resolved = false;
        let lastKnownGross = 0;
        let h7DeteriorationCount = 0;
        const entryHalfLifeSessions = typeof sig.paramsSnapshot.entryHalfLifeSessions === 'number'
          ? sig.paramsSnapshot.entryHalfLifeSessions
          : null;
        // H7 portfolio positions remain open after their scheduled expiry when either
        // leg has no executable close. Keep searching within the requested data window
        // so BacktestLab closes on the same first jointly valid session as the portfolio.
        const pairExitSearchEndIdx =
          req.strategyCode === 'H7' ? relevantDates.length - 1 : effectiveMaxExitIdx;
        for (let dIdx = i + 1; dIdx <= pairExitSearchEndIdx; dIdx++) {
          const curDate = relevantDates[dIdx];
          const sBar = spotMap?.get(curDate);
          const pBar = pairMap?.get(curDate);
          if (!sBar || !pBar || !sBar.isValid || !pBar.isValid || sBar.close <= 0 || pBar.close <= 0) {
            dailyGrossPct.push(lastKnownGross);
            continue;
          }

          const sPrice = sBar.adjClose;
          const pPrice = pBar.adjClose;
          const stepGross =
            computeTradeGrossReturnRatio({
              strategyCode: req.strategyCode,
              direction: sig.direction,
              entryPrice,
              exitPrice: sPrice,
              pairEntryPrice,
              pairExitPrice: pPrice,
              deviationValue: sig.deviationValue,
              hedgeRatio,
              primaryQuantity: h1Execution?.stockShares,
              pairQuantity: h1Execution?.futuresContracts,
              referenceNotionalRub: h1Execution?.stockNotionalRub,
            }) * 100;

          lastKnownGross = stepGross;
          dailyGrossPct.push(stepGross);

          if (stopPct !== null && stepGross <= -stopPct) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = sPrice;
            pairExitPrice = pPrice;
            grossReturnPct = stepGross;
            exitReason = 'STOP_LOSS';
            resolved = true;
            break;
          }
          if (takePct !== null && stepGross >= takePct) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = sPrice;
            pairExitPrice = pPrice;
            grossReturnPct = stepGross;
            exitReason = 'TAKE_PROFIT';
            resolved = true;
            break;
          }
          if (req.strategyCode === 'H7' && hedgeRatio !== null && entryHalfLifeSessions !== null) {
            const spreadHistory = buildH7SpreadHistory(
              dataset.barBySecidDate,
              dataset.allDates,
              sig.secid,
              sig.pairSecid!,
              curDate,
              hedgeRatio
            );
            const monitor = updateH7HalfLifeExitState(
              spreadHistory,
              entryHalfLifeSessions,
              h7DeteriorationCount
            );
            h7DeteriorationCount = monitor.consecutiveDeteriorationSessions;
            if (monitor.shouldExit) {
              actualExitIdx = dIdx;
              exitDate = curDate;
              exitPrice = sPrice;
              pairExitPrice = pPrice;
              grossReturnPct = stepGross;
              exitReason = 'MEAN_REVERSION_SLOWDOWN';
              resolved = true;
              break;
            }
          }
          if (dIdx >= effectiveMaxExitIdx) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = sPrice;
            pairExitPrice = pPrice;
            grossReturnPct = stepGross;
            exitReason = stoppedAtContractBoundary ? 'CONTRACT_ROLL' : 'HOLDING_EXPIRY';
            resolved = true;
            // Exit on the first jointly valid session at or after scheduled expiry.
            // Continuing the loop would overwrite the scheduled exit with a later close.
            break;
          }
        }
        if (!resolved) continue;
        if (exitReason === 'CONTRACT_ROLL') contractRollExitCount++;
      } else if (sig.direction === 'Long' || sig.direction === 'Short') {
        const isLong = sig.direction === 'Long';
        const stopPrice =
          stopPct !== null
            ? isLong
              ? entryPrice * (1 - stopPct / 100)
              : entryPrice * (1 + stopPct / 100)
            : null;
        const takePrice =
          takePct !== null
            ? isLong
              ? entryPrice * (1 + takePct / 100)
              : entryPrice * (1 - takePct / 100)
            : null;

        let resolved = false;
        let lastKnownGross = 0;
        for (let dIdx = i + 1; dIdx <= effectiveMaxExitIdx; dIdx++) {
          const curDate = relevantDates[dIdx];
          const curBar = spotMap?.get(curDate);
          if (!curBar || !curBar.isValid || curBar.close <= 0 || curBar.open <= 0) {
            dailyGrossPct.push(lastKnownGross);
            continue;
          }

          const adjF = curBar.adjClose / curBar.close;
          const barOpen = curBar.open * adjF;
          const barHigh = curBar.high * adjF;
          const barLow = curBar.low * adjF;
          const barClose = curBar.adjClose;

          // Gap protection on days after entry
          if (dIdx > i + 1) {
            if (stopPrice !== null && (isLong ? barOpen <= stopPrice : barOpen >= stopPrice)) {
              actualExitIdx = dIdx;
              exitDate = curDate;
              exitPrice = barOpen;
              exitReason = 'GAP_STOP';
              dailyGrossPct.push(
                computeTradeGrossReturnRatio({
                  strategyCode: req.strategyCode,
                  direction: sig.direction,
                  entryPrice,
                  exitPrice: barOpen,
                }) * 100
              );
              resolved = true;
              break;
            }
            if (takePrice !== null && (isLong ? barOpen >= takePrice : barOpen <= takePrice)) {
              actualExitIdx = dIdx;
              exitDate = curDate;
              exitPrice = barOpen;
              exitReason = 'GAP_TAKE';
              dailyGrossPct.push(
                computeTradeGrossReturnRatio({
                  strategyCode: req.strategyCode,
                  direction: sig.direction,
                  entryPrice,
                  exitPrice: barOpen,
                }) * 100
              );
              resolved = true;
              break;
            }
          }

          // Conservative intraday OHLC check: Stop-Loss checked BEFORE Take-Profit
          if (stopPrice !== null && (isLong ? barLow <= stopPrice : barHigh >= stopPrice)) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = stopPrice;
            exitReason = 'STOP_LOSS';
            dailyGrossPct.push(
              computeTradeGrossReturnRatio({
                strategyCode: req.strategyCode,
                direction: sig.direction,
                entryPrice,
                exitPrice: stopPrice,
              }) * 100
            );
            resolved = true;
            break;
          }
          if (takePrice !== null && (isLong ? barHigh >= takePrice : barLow <= takePrice)) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = takePrice;
            exitReason = 'TAKE_PROFIT';
            dailyGrossPct.push(
              computeTradeGrossReturnRatio({
                strategyCode: req.strategyCode,
                direction: sig.direction,
                entryPrice,
                exitPrice: takePrice,
              }) * 100
            );
            resolved = true;
            break;
          }

          const stepCloseGross =
            computeTradeGrossReturnRatio({
              strategyCode: req.strategyCode,
              direction: sig.direction,
              entryPrice,
              exitPrice: barClose,
            }) * 100;
          lastKnownGross = stepCloseGross;
          dailyGrossPct.push(stepCloseGross);

          if (dIdx === effectiveMaxExitIdx) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = barClose;
            exitReason = 'HOLDING_EXPIRY';
            resolved = true;
          }
        }
        if (!resolved || exitPrice <= 0) continue;

        grossReturnPct =
          computeTradeGrossReturnRatio({
            strategyCode: req.strategyCode,
            direction: sig.direction,
            entryPrice,
            exitPrice,
          }) * 100;
      } else {
        continue;
      }

      // A delayed TRAIN exit must not leak into TEST. Purge it using the
      // actual executable exit date, not only the originally scheduled horizon.
      if (signalDate <= req.trainEndDate && exitDate > req.trainEndDate) continue;

      const slipPerSide = computeSlippageBpsPerSide(
        req.slippageModel,
        req.slippageBps,
        sig.avgTurnoverRub
      );
      const exitSlipPerSide = resolveBacktestExitSlippageBps(
        dataset,
        req.strategyCode,
        sig.secid,
        sig.pairSecid,
        exitDate,
        req.slippageModel,
        req.slippageBps
      );

      const costs = calcTradeExecutionCosts({
        strategyCode: req.strategyCode,
        direction: sig.direction,
        deviationValue: sig.deviationValue,
        hedgeRatio,
        contractNotionalRub: pairEntryPrice,
        commissionBuyBps: req.commissionBuyBps,
        commissionSellBps: req.commissionSellBps,
        exchangeFeeBps: req.exchangeFeeBps,
        futuresContractFeeRub: req.futuresContractFeeRub,
        notionalRub: h1Execution?.stockNotionalRub,
        spotNotionalRub: h1Execution?.stockNotionalRub,
        futuresNotionalRub: h1Execution?.futuresNotionalRub,
        futuresContractsCount: h1Execution?.futuresContracts,
        slippageBpsPerSide: slipPerSide,
        exitSlippageBpsPerSide: exitSlipPerSide,
      });

      // Daily overnight REPO funding accrual matching calendar days and daily CBR Key Rate
      const borrowFraction = computeTradeBorrowFraction(
        req.strategyCode,
        sig.direction,
        sig.deviationValue,
        hedgeRatio
      );
      const dailyCumFundingBps: number[] = [];
      let cumFundingBps = 0;
      let fundingRateSum = 0;
      let fundingDaysCount = 0;

      for (let dIdx = i + 1; dIdx <= actualExitIdx; dIdx++) {
        if (dIdx > i + 1 && borrowFraction > 0) {
          const prevDate = relevantDates[dIdx - 1];
          const curDate = relevantDates[dIdx];
          const deltaCalDays = Math.max(
            1,
            Math.round((Date.parse(`${curDate}T00:00:00Z`) - Date.parse(`${prevDate}T00:00:00Z`)) / 86400_000)
          );
          const dailyRatePct = resolveEffectiveFundingRatePct(
            dataset,
            curDate,
            fundingMode,
            fixedRateAnnualPct,
            brokerBorrowSpreadPct
          );
          cumFundingBps += (dailyRatePct / 365) * 100 * deltaCalDays * borrowFraction;
          fundingRateSum += dailyRatePct;
          fundingDaysCount++;
        }
        dailyCumFundingBps.push(cumFundingBps);
      }

      const fundingCostBps = Number(cumFundingBps.toFixed(2));
      const appliedFundingRatePct =
        fundingDaysCount > 0
          ? Number((fundingRateSum / fundingDaysCount).toFixed(2))
          : 0;

      const netReturnPct =
        grossReturnPct -
        (costs.commissionBpsTotal + costs.slippageBpsTotal + fundingCostBps) / 100;

      let slotWeight = 0.15;
      if (req.params.volatilitySizing && sig.atrPct && sig.atrPct > 0) {
        slotWeight = Math.max(0.07, Math.min(0.25, 0.15 * (2.2 / Math.max(0.8, sig.atrPct))));
      }

      const actualHoldingDays = Math.max(1, actualExitIdx - (i + 1) + 1);

      trades.push({
        secid: sig.secid,
        pairSecid: sig.pairSecid,
        strategyCode: req.strategyCode,
        direction: sig.direction,
        signalDate,
        entryDate,
        exitDate,
        holdingDays: actualHoldingDays,
        entryPrice: Number(entryPrice.toFixed(2)),
        exitPrice: Number(exitPrice.toFixed(2)),
        pairEntryPrice: pairEntryPrice !== null ? Number(pairEntryPrice.toFixed(2)) : null,
        pairExitPrice: pairExitPrice !== null ? Number(pairExitPrice.toFixed(2)) : null,
        hedgeRatio,
        exitReason,
        atrPctAtEntry: sig.atrPct,
        appliedFundingRatePct,
        signalStrength: sig.signalStrength,
        deviationValue: sig.deviationValue,
        grossReturnPct: Number(grossReturnPct.toFixed(3)),
        entryCommissionBps: costs.entryCommissionBps,
        exitCommissionBps: costs.exitCommissionBps,
        entrySlippageBps: costs.entrySlippageBps,
        exitSlippageBps: costs.exitSlippageBps,
        fundingCostBps,
        otherCostsBps: costs.otherCostsBps,
        commissionBpsTotal: costs.commissionBpsTotal,
        slippageBpsTotal: costs.slippageBpsTotal,
        netReturnPct: Number(netReturnPct.toFixed(3)),
        split: signalDate <= req.trainEndDate ? 'TRAIN' : 'TEST',
        slotWeight,
        entryBarIdx: i + 1,
        exitBarIdx: actualExitIdx,
        dailyGrossPct,
        dailyCumFundingBps,
        entryAllCommissionBps: costs.entryAllCommissionBps,
        exitAllCommissionBps: costs.exitAllCommissionBps,
        avgDailyTurnoverRub: Math.max(0, sig.avgTurnoverRub ?? 0),
        h1SpotNotionalRub: h1Execution?.stockNotionalRub,
        h1FuturesNotionalRub: h1Execution?.futuresNotionalRub,
        h1FuturesContractsCount: h1Execution?.futuresContracts,
      });

      for (const key of lockKeys) {
        activeUntilIndex.set(key, actualExitIdx);
        lastAcceptedSignalIndex.set(key, i);
      }
    }
  }

  return {
    trades,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
    contractProvenanceFilteredCount,
    contractRollExitCount,
    signalCountsByYear,
    testSignalCountsByYear,
  };
}

function stripInternalFields(t: InternalTrade): TradeRecord {
  const {
    slotWeight: _w,
    entryBarIdx: _eb,
    exitBarIdx: _xb,
    dailyGrossPct: _dg,
    dailyCumFundingBps: _df,
    entryAllCommissionBps: _eac,
    exitAllCommissionBps: _xac,
    avgDailyTurnoverRub: _turnover,
    h1SpotNotionalRub: _h1SpotNotional,
    h1FuturesNotionalRub: _h1FuturesNotional,
    h1FuturesContractsCount: _h1FuturesContracts,
    ...rest
  } = t;
  return rest;
}

/**
 * Возвращает полный список сделок канонического движка бэктеста для заданного запроса
 * (используется в детальной карточке сигнала, чтобы аналогичные сделки 1:1 совпадали с Бэктест-лабораторией).
 */
export function runCanonicalBacktestTrades(
  dataset: MarketDataset,
  req: BacktestRequest
): TradeRecord[] {
  const relevantDates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const { trades } = executeTradeCore(dataset, req, relevantDates);
  return trades.map(stripInternalFields);
}

/**
 * Выполняет полный исторический бэктест стратегии на загруженном датасете:
 * разделение TRAIN/TEST с правилом Purge/Embargo, контроль Stop-Loss/Take-Profit, расчёт всех метрик и чеклиста подтверждения.
 */
/**
 * Converts the backtest checklist into a recommendation.
 * Sufficient sample size is a hard gate for Promising, not one of seven interchangeable votes.
 */
export function recommendBacktestStatus(
  _isClosed: boolean,
  totalTrades: number,
  checklist: ConfirmationChecklist
): StrategyStatus {
  // Archived is a historical lifecycle decision, not an outcome of the current experiment.
  // New runs must be evaluated on their own evidence while the approved strategy status remains unchanged.
  if (totalTrades < 15) return 'Data Blocked';
  if (!checklist.positiveNetExpectancy || !checklist.positiveOosResult) return 'Failed';

  const passedCount = Object.values(checklist).filter(Boolean).length;
  if (checklist.sufficientTrades && passedCount >= 7) return 'Promising';
  if (passedCount >= 5) return 'Research';
  return 'Failed';
}

export function runBacktestOnDataset(
  dataset: MarketDataset,
  req: BacktestRequest
): BacktestOutput {
  const stratMeta = dataset.strategiesList.find((s) => s.code === req.strategyCode);
  const strategyVersion = stratMeta?.version ?? 'v1.0';
  const paramsHash = hashBacktestParams(req);

  const relevantDates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const { trades, regimeFilteredCount, dividendFilteredCount, atrFilteredCount, contractProvenanceFilteredCount, contractRollExitCount, signalCountsByYear, testSignalCountsByYear } = executeTradeCore(
    dataset,
    req,
    relevantDates
  );

  const totalDates = relevantDates.length;
  let trainEndIdx = -1;
  for (let idx = 0; idx < totalDates; idx++) {
    if (relevantDates[idx] <= req.trainEndDate) trainEndIdx = idx;
    else break;
  }
  const testStartIdx = Math.max(0, trainEndIdx + 1);
  const lastDateIdx = Math.max(0, totalDates - 1);

  const trainTrades = trades.filter((t) => t.split === 'TRAIN');
  const testTrades = trades.filter((t) => t.split === 'TEST');

  const trainMetrics =
    trainEndIdx >= 0
      ? calcMetrics(trainTrades, totalDates, 0, trainEndIdx)
      : calcMetrics([], totalDates, 0, 0);
  const testMetrics =
    testStartIdx < totalDates
      ? calcMetrics(testTrades, totalDates, testStartIdx, lastDateIdx)
      : calcMetrics([], totalDates, 0, 0);

  // Rolling fixed-parameter evaluation. Each fold is simulated independently so
  // positions and instrument locks from other folds cannot leak into this fold.
  const walkForwardFolds: NonNullable<BacktestOutput['walkForwardFolds']> = [];
  if (req.runWalkForward !== false && totalDates >= 310) {
    const trainWindow = 250;
    const testWindow = 125;
    const step = 125;
    const holdingDays = Math.max(1, req.params.holdingDays);
    let foldIdx = 1;
    for (let s = 0; s + trainWindow + 40 < totalDates; s += step) {
      const trStartIdx = s;
      const trEndIdx = s + trainWindow - 1;
      const tsStartIdx = s + trainWindow;
      const tsEndIdx = Math.min(totalDates - 1, s + trainWindow + testWindow - 1);

      const trainStart = relevantDates[trStartIdx];
      const trainEnd = relevantDates[trEndIdx];
      const testStart = relevantDates[tsStartIdx];
      const testEnd = relevantDates[tsEndIdx];

      // Include enough trailing bars to resolve trades signalled through testEnd.
      // Metrics below still exclude every trade whose exit occurs after testEnd.
      const executionEndIdx = Math.min(totalDates - 1, tsEndIdx + holdingDays + 1);
      const foldDates = relevantDates.slice(trStartIdx, executionEndIdx + 1);
      const foldReq: BacktestRequest = {
        ...req,
        dateFrom: trainStart,
        dateTo: foldDates[foldDates.length - 1],
        trainEndDate: trainEnd,
        runWalkForward: false,
      };
      const foldExecution = executeTradeCore(dataset, foldReq, foldDates);
      const foldTrainEndIdx = trEndIdx - trStartIdx;
      const foldTestStartIdx = tsStartIdx - trStartIdx;
      const foldTestEndIdx = tsEndIdx - trStartIdx;

      // TRAIN trades are purged at the boundary by executeTradeCore. TEST starts
      // with a clean state because no TRAIN position is allowed to remain open.
      const fTrain = foldExecution.trades.filter(
        (t) => t.signalDate >= trainStart && t.signalDate <= trainEnd && t.exitDate <= trainEnd
      );
      const fTest = foldExecution.trades.filter(
        (t) => t.signalDate >= testStart && t.signalDate <= testEnd && t.exitDate <= testEnd
      );
      const mTrain = calcMetrics(fTrain, foldDates.length, 0, foldTrainEndIdx);
      const mTest = calcMetrics(
        fTest,
        foldDates.length,
        foldTestStartIdx,
        foldTestEndIdx
      );

      walkForwardFolds.push({
        foldIndex: foldIdx++,
        trainPeriod: `${trainStart} — ${trainEnd}`,
        testPeriod: `${testStart} — ${testEnd}`,
        trainSharpe: mTrain.sharpeRatio,
        testSharpe: mTest.sharpeRatio,
        testNetReturnPct: mTest.netReturnPct,
        tradesCount: fTest.length,
      });
    }
  }

  const latestKeyRate =
    dataset.keyRateSeries.length > 0
      ? dataset.keyRateSeries[dataset.keyRateSeries.length - 1].ratePct
      : null;

  const { dailyNet: dailyTestNetReturns } =
    testStartIdx < totalDates
      ? buildDailyWindowSeries(testTrades, totalDates, testStartIdx, lastDateIdx)
      : { dailyNet: [] as number[] };

  const statisticalTests = computeStatisticalTests(
    dailyTestNetReturns,
    testTrades,
    paramsHash,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
    contractProvenanceFilteredCount,
    contractRollExitCount,
    trades,
    req.fundingMode ?? 'cbr_dynamic',
    latestKeyRate,
    req.multipleTestingTrials
  );

  // Annual returns use every position marked-to-market during the calendar year,
  // including positions opened in the prior year. Signal and trade counts are attributed
  // to their signal/entry year respectively.
  const years = Array.from(new Set(relevantDates.map((date) => date.slice(0, 4)))).sort();
  const buildYearlyStats = (sourceTrades: InternalTrade[], signalCounts: Record<string, number>, startFloor: number): YearlyStat[] =>
    years.filter((year) => relevantDates.some((date) => date.startsWith(year) && relevantDates.indexOf(date) >= startFloor))
      .map((year) => {
        let yearStartIdx = -1;
        let yearEndIdx = -1;
        for (let idx = Math.max(0, startFloor); idx < totalDates; idx++) {
          if (relevantDates[idx].startsWith(year)) {
            if (yearStartIdx < 0) yearStartIdx = idx;
            yearEndIdx = idx;
          }
        }
        const entryYearTrades = sourceTrades.filter((trade) => trade.entryDate.startsWith(year));
        const overlappingTrades = sourceTrades.filter((trade) => {
          const entryIdx = relevantDates.indexOf(trade.entryDate);
          const exitIdx = relevantDates.indexOf(trade.exitDate);
          return entryIdx <= yearEndIdx && exitIdx >= yearStartIdx;
        });
        const metrics = yearStartIdx >= 0
          ? calcMetrics(overlappingTrades, totalDates, yearStartIdx, yearEndIdx)
          : calcMetrics([], totalDates, 0, 0);
        const signalsCount = signalCounts[year] ?? 0;
        const monthsObserved = new Set(relevantDates.slice(yearStartIdx, yearEndIdx + 1).map((date) => date.slice(0, 7))).size;
        return {
          year,
          signalsCount,
          signalsPerMonth: Number((signalsCount / Math.max(1, monthsObserved)).toFixed(1)),
          tradesCount: entryYearTrades.length,
          estimatedProfitRub: req.initialCapitalRub && req.initialCapitalRub > 0
            ? Number((req.initialCapitalRub * metrics.netReturnPct / 100).toFixed(0))
            : undefined,
          grossReturnPct: metrics.totalReturnPct,
          netReturnPct: metrics.netReturnPct,
          winRatePct: entryYearTrades.length > 0
            ? Number((entryYearTrades.filter((trade) => trade.netReturnPct > 0).length / entryYearTrades.length * 100).toFixed(1))
            : 0,
          sharpeRatio: metrics.sharpeRatio,
        };
      });

  const yearlyBreakdown = buildYearlyStats(trades, signalCountsByYear, 0);
  // TEST-only annual statistics; include only TEST trades and signals, but preserve MTM
  // for every TEST position overlapping the calendar year.
  const testYearlyBreakdown = buildYearlyStats(testTrades, testSignalCountsByYear, testStartIdx);

  // Ticker breakdown
  const byTicker = new Map<string, InternalTrade[]>();
  for (const t of trades) {
    const key = t.strategyCode === 'H7' && t.pairSecid ? `${t.secid}/${t.pairSecid}` : t.secid;
    if (!byTicker.has(key)) byTicker.set(key, []);
    byTicker.get(key)!.push(t);
  }
  const tickerBreakdown: TickerStat[] = Array.from(byTicker.entries())
    .map(([secid, list]) => {
      const m = calcMetrics(list, totalDates, 0, lastDateIdx);
      return {
        secid,
        tradesCount: list.length,
        netReturnPct: m.netReturnPct,
        meanTradeReturnPct: m.meanTradeReturnPct,
        winRatePct: m.winRatePct,
      };
    })
    .sort((a, b) => b.netReturnPct - a.netReturnPct);

  // OOS ticker breakdown: only TEST trades may support instrument-level verification.
  const oosTickerTrades = trades.filter((t) => t.split === 'TEST');
  const byTestTicker = new Map<string, InternalTrade[]>();
  for (const t of oosTickerTrades) {
    const key = t.strategyCode === 'H7' && t.pairSecid ? `${t.secid}/${t.pairSecid}` : t.secid;
    if (!byTestTicker.has(key)) byTestTicker.set(key, []);
    byTestTicker.get(key)!.push(t);
  }
  const testTickerBreakdown: TickerStat[] = Array.from(byTestTicker.entries())
    .map(([secid, list]) => {
      const m = calcMetrics(list, totalDates, testStartIdx, lastDateIdx);
      return {
        secid,
        tradesCount: list.length,
        netReturnPct: m.netReturnPct,
        meanTradeReturnPct: m.meanTradeReturnPct,
        winRatePct: m.winRatePct,
      };
    })
    .sort((a, b) => b.netReturnPct - a.netReturnPct);

  // Direction breakdown
  const byDir = new Map<string, InternalTrade[]>();
  for (const t of trades) {
    if (!byDir.has(t.direction)) byDir.set(t.direction, []);
    byDir.get(t.direction)!.push(t);
  }
  const directionBreakdown = Array.from(byDir.entries()).map(([direction, list]) => {
    const m = calcMetrics(list, totalDates, 0, lastDateIdx);
    return {
      direction,
      tradesCount: list.length,
      netReturnPct: m.netReturnPct,
      winRatePct: m.winRatePct,
    };
  });

  // Cost sensitivity stress scenarios (using leg-aware cost model)
  const stressMax = Math.max(0, Math.min(100, req.commissionStressMaxBps ?? 15));
  const stressStep = Math.max(0.25, Math.min(25, req.commissionStressStepBps ?? 2.5));
  const stressBpsValues: number[] = [];
  for (let bps = 0; bps <= stressMax + 1e-8; bps += stressStep) {
    stressBpsValues.push(Number(bps.toFixed(2)));
  }
  if (stressBpsValues.length === 0 || stressBpsValues[stressBpsValues.length - 1] < stressMax - 1e-8) {
    stressBpsValues.push(Number(stressMax.toFixed(2)));
  }
  const stressScenarios = stressBpsValues.map((bps) => ({
    bps,
    label: `${bps.toFixed(2)} б.п./сторону`,
  }));
  const costSensitivity: CostStressPoint[] = stressScenarios.map((sc) => {
    const adjusted = trades.map((t) =>
      recomputeTradeWithAdjustedCosts(t, sc.bps, sc.bps, req.exchangeFeeBps, req.futuresContractFeeRub)
    );
    const m = calcMetrics(adjusted, totalDates, 0, lastDateIdx);
    return {
      commissionPerSideBps: sc.bps,
      label: sc.label,
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      sharpeRatio: m.sharpeRatio,
      profitable: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // OOS-only commission stress: TRAIN trades must not contribute to confirmation.
  const testCostSensitivity: CostStressPoint[] = stressScenarios.map((scenario) => {
    const adjusted = testTrades.map((trade) =>
      recomputeTradeWithAdjustedCosts(trade, scenario.bps, scenario.bps, req.exchangeFeeBps, req.futuresContractFeeRub)
    );
    const metrics = calcMetrics(adjusted, totalDates, testStartIdx, lastDateIdx);
    return {
      commissionPerSideBps: scenario.bps,
      label: scenario.label,
      netReturnPct: metrics.netReturnPct,
      meanTradeReturnPct: metrics.meanTradeReturnPct,
      sharpeRatio: metrics.sharpeRatio,
      profitable: metrics.netReturnPct > 0 && metrics.meanTradeReturnPct > 0,
    };
  });

  const buildCapacityScenarios = (sample: InternalTrade[], windowStartIdx: number, windowEndIdx: number) => {
    const coefficient = Math.max(0, Math.min(100, req.marketImpactCoefficientBps ?? 10));
    return [1, 3, 5, 10].map((participationPct) => {
      const eligibleTrades = sample.filter((trade) => trade.avgDailyTurnoverRub > 0 && trade.slotWeight > 0);
      const capitalLimits = eligibleTrades
        .map((trade) => trade.avgDailyTurnoverRub * participationPct / 100 / trade.slotWeight)
        .filter((value) => Number.isFinite(value) && value > 0)
        .sort((a, b) => a - b);
      if (capitalLimits.length === 0) {
        return {
          participationPct,
          estimatedCapitalRub: null,
          minimumCapitalRub: null,
          medianCapitalRub: null,
          estimatedImpactBps: null,
          capacityAdjustedNetReturnPct: null,
          capacityAdjustedSharpeRatio: null,
          sampleTrades: 0,
        };
      }
      const p10 = capitalLimits[Math.floor((capitalLimits.length - 1) * 0.1)];
      const median = capitalLimits[Math.floor((capitalLimits.length - 1) * 0.5)];
      const impactByTrade = eligibleTrades.map((trade) => {
        const actualParticipationPct = p10 * trade.slotWeight / trade.avgDailyTurnoverRub * 100;
        return coefficient * Math.sqrt(Math.max(0, actualParticipationPct));
      });
      const averageImpactBps = impactByTrade.reduce((sum, value) => sum + value, 0) / impactByTrade.length;
      const impactAdjustedTrades = eligibleTrades.map((trade, index) => {
        const impactBps = impactByTrade[index];
        return {
          ...trade,
          entrySlippageBps: trade.entrySlippageBps + impactBps,
          exitSlippageBps: trade.exitSlippageBps + impactBps,
          slippageBpsTotal: trade.slippageBpsTotal + impactBps * 2,
          netReturnPct: trade.netReturnPct - impactBps * 2 / 100,
        };
      });
      const impactAdjustedMetrics = calcMetrics(
        impactAdjustedTrades,
        totalDates,
        windowStartIdx,
        windowEndIdx
      );
      return {
        participationPct,
        estimatedCapitalRub: Number(p10.toFixed(0)),
        minimumCapitalRub: Number(capitalLimits[0].toFixed(0)),
        medianCapitalRub: Number(median.toFixed(0)),
        estimatedImpactBps: Number(averageImpactBps.toFixed(2)),
        capacityAdjustedNetReturnPct: impactAdjustedMetrics.netReturnPct,
        capacityAdjustedSharpeRatio: impactAdjustedMetrics.sharpeRatio,
        sampleTrades: capitalLimits.length,
      };
    });
  };
  const capacityScenarios = buildCapacityScenarios(trades, 0, lastDateIdx);
  const testCapacityScenarios = buildCapacityScenarios(testTrades, testStartIdx, lastDateIdx);
  const breakEvenCommissionBps = (() => {
    for (let i = 1; i < testCostSensitivity.length; i++) {
      const previous = testCostSensitivity[i - 1];
      const current = testCostSensitivity[i];
      if (previous.netReturnPct >= 0 && current.netReturnPct <= 0) {
        const span = current.commissionPerSideBps - previous.commissionPerSideBps;
        if (span <= 0) return previous.commissionPerSideBps;
        const fraction = previous.netReturnPct / (previous.netReturnPct - current.netReturnPct);
        return Number((previous.commissionPerSideBps + span * fraction).toFixed(2));
      }
    }
    return null;
  })();

  const avgH1ContractNotional = (() => {
    const h1Contracts = trades
      .filter((t) => t.strategyCode === 'H1' && t.pairEntryPrice && t.pairEntryPrice > 0)
      .map((t) => t.pairEntryPrice as number);
    if (h1Contracts.length === 0) return null;
    return h1Contracts.reduce((a, b) => a + b, 0) / h1Contracts.length;
  })();
  const sampleTradeForClass = trades[0];
  const displayClass = sampleTradeForClass
    ? resolveTradeClass(sampleTradeForClass.strategyCode, sampleTradeForClass.direction)
    : req.strategyCode === 'H1'
    ? 'H1_FUT_SPREAD'
    : req.strategyCode === 'H7'
    ? 'H7_PAIR'
    : 'SINGLE';

  const brokerComparison = BROKER_TARIFFS.map((tariff) => {
    const adjusted = trades.map((t) =>
      recomputeTradeWithAdjustedCosts(
        t,
        tariff.commissionBuyBps,
        tariff.commissionSellBps,
        tariff.exchangeFeeBps,
        tariff.futuresContractFeeRub
      )
    );
    const m = calcMetrics(adjusted, totalDates, 0, lastDateIdx);
    return {
      tariffId: tariff.id,
      broker: tariff.broker,
      tariffName: tariff.tariffName,
      roundTripBps: calcBrokerRoundTripCommissionBps(tariff, displayClass, {
        contractNotionalRub: avgH1ContractNotional,
      }),
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      sharpeRatio: m.sharpeRatio,
      profitable: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // Without Best 1, 3, 5 trades
  const sortedByNetDesc = [...trades].sort((a, b) => b.netReturnPct - a.netReturnPct);
  const withoutBestTrades: BestTradeRemovalStat[] = [1, 3, 5].map((k) => {
    const trimmed = sortedByNetDesc.slice(k);
    const m = calcMetrics(trimmed, totalDates, 0, lastDateIdx);
    return {
      removedCount: k,
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      stillPositive: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // OOS-only best-trade removal; all-history diagnostics remain available above.
  const testSortedByNetDesc = [...testTrades].sort((a, b) => b.netReturnPct - a.netReturnPct);
  const testWithoutBestTrades: BestTradeRemovalStat[] = [1, 3, 5].map((k) => {
    const trimmed = testSortedByNetDesc.slice(k);
    const metrics = calcMetrics(trimmed, totalDates, testStartIdx, lastDateIdx);
    return {
      removedCount: k,
      netReturnPct: metrics.netReturnPct,
      meanTradeReturnPct: metrics.meanTradeReturnPct,
      stillPositive: metrics.netReturnPct > 0 && metrics.meanTradeReturnPct > 0,
    };
  });

  // Daily MTM equity curve across TRAIN & TEST
  const { dailyGross: allDailyGross, dailyNet: allDailyNet } =
    totalDates > 0
      ? buildDailyWindowSeries(trades, totalDates, 0, lastDateIdx)
      : { dailyGross: [], dailyNet: [] };

  let eqNet = 100;
  let eqGross = 100;
  const fullEquityCurve: Array<{
    date: string;
    netEquity: number;
    grossEquity: number;
    split: 'TRAIN' | 'TEST';
  }> = [];

  for (let idx = 0; idx < totalDates; idx++) {
    eqNet *= Math.max(0.01, 1 + allDailyNet[idx]);
    eqGross *= Math.max(0.01, 1 + allDailyGross[idx]);
    fullEquityCurve.push({
      date: relevantDates[idx],
      netEquity: Number(eqNet.toFixed(2)),
      grossEquity: Number(eqGross.toFixed(2)),
      split: relevantDates[idx] <= req.trainEndDate ? 'TRAIN' : 'TEST',
    });
  }

  const stride = fullEquityCurve.length > 350 ? 2 : 1;
  const equityCurve =
    fullEquityCurve.length === 0
      ? [{ date: req.dateFrom, netEquity: 100, grossEquity: 100, split: 'TRAIN' as const }]
      : fullEquityCurve.filter(
          (pt, idx) =>
            idx === 0 ||
            idx === fullEquityCurve.length - 1 ||
            idx === trainEndIdx ||
            idx === testStartIdx ||
            idx % stride === 0 ||
            (idx > 0 && fullEquityCurve[idx - 1].split !== pt.split)
        );

  // Return distribution histogram
  const buckets = [
    { label: '< -3%', min: -Infinity, max: -3 },
    { label: '-3..-1%', min: -3, max: -1 },
    { label: '-1..0%', min: -1, max: 0 },
    { label: '0..1%', min: 0, max: 1 },
    { label: '1..3%', min: 1, max: 3 },
    { label: '> 3%', min: 3, max: Infinity },
  ];
  const returnHistogram = buckets.map((b) => ({
    bucket: b.label,
    count: trades.filter((t) => t.netReturnPct >= b.min && t.netReturnPct < b.max).length,
  }));

  // Confirmation criteria: robustness evidence is calculated strictly on TEST.
  const positiveTestTickerReturns = testTickerBreakdown.map((ticker) => Math.max(0, ticker.netReturnPct));
  const positiveTickerReturnTotal = positiveTestTickerReturns.reduce((sum, value) => sum + value, 0);
  const topTestTickerShare = positiveTickerReturnTotal > 0
    ? Math.max(...positiveTestTickerReturns) / positiveTickerReturnTotal
    : 1;
  const positiveTestYears = testYearlyBreakdown.filter((year) => year.netReturnPct > 0).length;
  const fiveBpsStressPoint = testCostSensitivity.find((point) => point.commissionPerSideBps >= 5);

  const confirmationChecklist: ConfirmationChecklist = {
    positiveNetExpectancy: trainMetrics.meanTradeReturnPct > 0 && testMetrics.meanTradeReturnPct > 0,
    sufficientTrades: trades.length >= 40 && testTrades.length >= 15,
    positiveOosResult: testMetrics.netReturnPct > 0 && testMetrics.sharpeRatio > 0.2,
    noSingleTickerDependency:
      testTickerBreakdown.length >= 3 && positiveTickerReturnTotal > 0 && topTestTickerShare < 0.55,
    noSingleYearDependency:
      testYearlyBreakdown.length >= 2 &&
      positiveTestYears >= Math.ceil(testYearlyBreakdown.length * 0.6),
    survivesCostStress: fiveBpsStressPoint?.profitable ?? false,
    survivesBestTradeRemoval: testWithoutBestTrades[1]?.stillPositive ?? false,
    noOverfittingGap:
      trainMetrics.sharpeRatio > 0
        ? testMetrics.sharpeRatio >= trainMetrics.sharpeRatio * 0.45
        : testMetrics.sharpeRatio > 0,
  };

  const recommendedStatus = recommendBacktestStatus(
    Boolean(stratMeta?.isClosed),
    trades.length,
    confirmationChecklist
  );

  const isNegativeResult =
    testMetrics.netReturnPct <= 0 ||
    testMetrics.meanTradeReturnPct <= 0 ||
    recommendedStatus === 'Failed' ||
    recommendedStatus === 'Archived';

  const experimentCode = `EXP-${req.strategyCode}-${paramsHash.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`;

  const cleanedTrades: TradeRecord[] = trades.slice(-40).reverse().map(stripInternalFields);

  return {
    experimentCode,
    strategyCode: req.strategyCode,
    strategyVersion,
    params: req.params,
    paramsHash,
    dateFrom: req.dateFrom,
    dateTo: req.dateTo,
    trainEndDate: req.trainEndDate,
    instrumentsCount: new Set(trades.map((t) => t.secid)).size,
    tradesCount: trades.length,
    trainMetrics,
    testMetrics,
    yearlyBreakdown,
    testYearlyBreakdown,
    tickerBreakdown,
    testTickerBreakdown,
    directionBreakdown,
    costSensitivity,
    testCostSensitivity,
    breakEvenCommissionBps,
    capacityScenarios,
    testCapacityScenarios,
    rawSignalsCount: Object.values(signalCountsByYear).reduce((sum, count) => sum + count, 0),
    testRawSignalsCount: Object.values(testSignalCountsByYear).reduce((sum, count) => sum + count, 0),
    brokerComparison,
    withoutBestTrades,
    testWithoutBestTrades,
    walkForwardFolds,
    statisticalTests,
    confirmationChecklist,
    recommendedStatus,
    isNegativeResult,
    equityCurve,
    returnHistogram,
    sampleTrades: cleanedTrades,
  };
}

const AXIS_LABELS: Record<GridSearchAxisKey, string> = {
  zScoreThreshold: 'Порог Z-score',
  lookbackDays: 'Окно расчёта (дней)',
  holdingDays: 'Удержание (сессий)',
  stopLossValue: 'Stop-Loss (ATR)',
  takeProfitValue: 'Take-Profit (ATR)',
  bbPeriod: 'Период Bollinger',
  bbStdDev: 'Множитель Bollinger',
  turnoverRatioThreshold: 'Порог аномального оборота',
  consecutiveDays: 'Дней подряд с аномальным оборотом',
};

function applyAxisValue(params: StrategyParamSchema, key: GridSearchAxisKey, val: number): StrategyParamSchema {
  const next = { ...params };
  if (key === 'zScoreThreshold') next.zScoreThreshold = Number(val.toFixed(2));
  else if (key === 'lookbackDays') next.lookbackDays = Math.max(15, Math.round(val));
  else if (key === 'holdingDays') next.holdingDays = Math.max(1, Math.round(val));
  else if (key === 'bbPeriod') next.bbPeriod = Math.max(5, Math.round(val));
  else if (key === 'bbStdDev') next.bbStdDev = Number(val.toFixed(2));
  else if (key === 'turnoverRatioThreshold') next.turnoverRatioThreshold = Number(val.toFixed(2));
  else if (key === 'consecutiveDays') next.consecutiveDays = Math.max(1, Math.min(10, Math.round(val)));
  else if (key === 'stopLossValue') {
    next.stopLossValue = Number(val.toFixed(2));
    // A numeric sweep must activate the exit rule; otherwise it would be an inert parameter.
    next.stopLossMode = 'atr';
  } else if (key === 'takeProfitValue') {
    next.takeProfitValue = Number(val.toFixed(2));
    next.takeProfitMode = 'atr';
  }
  return next;
}

/**
 * Выбирает параметры только по TRAIN. TEST-поля намеренно не читаются здесь:
 * они остаются независимой holdout-оценкой и диагностикой после выбора.
 */
function scoreGridSearchCell(c: GridSearchCell): number {
  const returnBonus = 0.015 * Math.min(40, Math.max(-20, c.trainNetReturnPct));
  const sampleBonus = 0.25 * Math.min(1, c.trainTradesCount / 30);
  return c.trainSharpe + returnBonus + sampleBonus;
}

/**
 * TRAIN-only selection contract:
 * - primary pool: >=12 TRAIN trades and positive TRAIN net return;
 * - fallback pool: >=5 TRAIN trades;
 * - below 5 TRAIN trades no candidate is selected;
 * - TEST metrics, OOS ratio and overfit diagnostics never affect selection.
 */
export function selectBestGridSearchCell(cells: GridSearchCell[]): GridSearchCell | null {
  for (const cell of cells) cell.isBest = false;

  const eligible = cells.filter(
    (c) => c.trainTradesCount >= 12 && c.trainNetReturnPct > 0
  );
  const pool = eligible.length > 0 ? eligible : cells.filter((c) => c.trainTradesCount >= 5);

  let bestCell: GridSearchCell | null = null;
  let bestScore = -Infinity;
  for (const cell of pool) {
    const score = scoreGridSearchCell(cell);
    if (!bestCell || score > bestScore) {
      bestCell = cell;
      bestScore = score;
    }
  }
  if (bestCell) bestCell.isBest = true;
  return bestCell;
}

/**
 * Запускает двухмерный Grid-Search оптимизатор по двум параметрам (до 6x6 = 36 ячеек),
 * оценивает дневной OOS Sharpe / MaxDD / Нетто, выявляет переобучение и выбирает лучшую устойчивую ячейку.
 */
export function runGridSearchOptimization(
  dataset: MarketDataset,
  req: GridSearchRequest
): GridSearchOutput {
  const startMs = Date.now();
  const xValues = req.xAxis.values.slice(0, 6);
  const yValues = req.yAxis.values.slice(0, 6);
  const relevantDates = dataset.allDates.filter(
    (d) => d >= req.baseRequest.dateFrom && d <= req.baseRequest.dateTo
  );
  const totalDates = relevantDates.length;
  let trainEndIdx = -1;
  for (let idx = 0; idx < totalDates; idx++) {
    if (relevantDates[idx] <= req.baseRequest.trainEndDate) trainEndIdx = idx;
    else break;
  }
  const testStartIdx = Math.max(0, trainEndIdx + 1);
  const lastDateIdx = Math.max(0, totalDates - 1);

  const cells: GridSearchCell[] = [];

  for (const yVal of yValues) {
    for (const xVal of xValues) {
      let cellParams = applyAxisValue(req.baseRequest.params, req.xAxis.key, xVal);
      cellParams = applyAxisValue(cellParams, req.yAxis.key, yVal);

      const cellReq: BacktestRequest = {
        ...req.baseRequest,
        params: cellParams,
        runWalkForward: false,
      };

      const { trades } = executeTradeCore(dataset, cellReq, relevantDates);
      const trainTrades = trades.filter((t) => t.split === 'TRAIN');
      const testTrades = trades.filter((t) => t.split === 'TEST');

      const mTrain =
        trainEndIdx >= 0
          ? calcMetrics(trainTrades, totalDates, 0, trainEndIdx)
          : calcMetrics([], totalDates, 0, 0);
      const mTest =
        testStartIdx < totalDates
          ? calcMetrics(testTrades, totalDates, testStartIdx, lastDateIdx)
          : calcMetrics([], totalDates, 0, 0);

      const oosRatio =
        mTrain.sharpeRatio > 0.05
          ? Number((mTest.sharpeRatio / mTrain.sharpeRatio).toFixed(2))
          : mTest.sharpeRatio > 0
          ? 1.0
          : 0;

      const isOverfit =
        (mTrain.sharpeRatio > 0.4 &&
          (mTest.sharpeRatio < mTrain.sharpeRatio * 0.4 || mTest.netReturnPct <= 0)) ||
        mTest.tradesCount < 8;

      cells.push({
        xVal,
        yVal,
        trainSharpe: mTrain.sharpeRatio,
        testSharpe: mTest.sharpeRatio,
        trainNetReturnPct: mTrain.netReturnPct,
        testNetReturnPct: mTest.netReturnPct,
        trainTradesCount: trainTrades.length,
        testTradesCount: testTrades.length,
        totalTradesCount: trades.length,
        trainStopLossExits: trainTrades.filter((t) => t.exitReason === 'STOP_LOSS' || t.exitReason === 'GAP_STOP').length,
        trainTakeProfitExits: trainTrades.filter((t) => t.exitReason === 'TAKE_PROFIT' || t.exitReason === 'GAP_TAKE').length,
        testStopLossExits: testTrades.filter((t) => t.exitReason === 'STOP_LOSS' || t.exitReason === 'GAP_STOP').length,
        testTakeProfitExits: testTrades.filter((t) => t.exitReason === 'TAKE_PROFIT' || t.exitReason === 'GAP_TAKE').length,
        testWinRatePct: mTest.winRatePct,
        testMaxDrawdownPct: mTest.maxDrawdownPct,
        oosRatio,
        isOverfit,
        isBest: false,
        params: cellParams,
      });
    }
  }

  // Parameters are selected on TRAIN only. TEST remains a holdout diagnostic.
  const bestCell = selectBestGridSearchCell(cells);

  return {
    strategyCode: req.baseRequest.strategyCode,
    xAxis: {
      key: req.xAxis.key,
      label: AXIS_LABELS[req.xAxis.key],
      values: xValues,
    },
    yAxis: {
      key: req.yAxis.key,
      label: AXIS_LABELS[req.yAxis.key],
      values: yValues,
    },
    cells,
    bestCell,
    elapsedMs: Date.now() - startMs,
    cacheHit: dataset.cacheHit,
    cacheVersion: dataset.version,
  };
}
