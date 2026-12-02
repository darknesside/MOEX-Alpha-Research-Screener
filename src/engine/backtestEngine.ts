import crypto from 'node:crypto';
import {
  BacktestMetrics,
  BacktestOutput,
  BacktestRequest,
  BestTradeRemovalStat,
  ConfirmationChecklist,
  CostStressPoint,
  StrategyStatus,
  TickerStat,
  TradeRecord,
  YearlyStat,
} from '../types/quant.ts';
import { MarketDataset } from './marketCache.ts';
import { evaluateSignalsWithStats } from './signalEngine.ts';
import { BROKER_TARIFFS, calcBrokerRoundTripCommissionBps } from './brokerTariffs.ts';

export function computeSlippageBpsPerSide(
  model: 'fixed' | 'liquidity' | 'stress',
  baseBps: number,
  avgTurnoverRub: number
): number {
  if (model === 'fixed') return baseBps;
  if (model === 'stress') return baseBps * 2.0;
  // liquidity-adjusted: reference 3.0 млрд ₽ ADV
  const ratio = avgTurnoverRub > 0 ? 3e9 / avgTurnoverRub : 2.5;
  const mult = Math.max(0.75, Math.min(3.0, Math.sqrt(ratio)));
  return Number((baseBps * mult).toFixed(2));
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
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (clamped < pLow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - clamped));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

function computeStatisticalTests(
  testTrades: TradeRecord[],
  paramsHash: string,
  regimeFilteredCount: number,
  dividendFilteredCount: number,
  allTrades: TradeRecord[]
) {
  const returns = testTrades.map((t) => t.netReturnPct);
  const n = returns.length;
  const multipleTestingTrials = 6;
  const avgFundingCostBps =
    allTrades.length > 0
      ? Number((allTrades.reduce((s, t) => s + t.fundingCostBps, 0) / allTrades.length).toFixed(2))
      : 0;

  if (n < 5) {
    return {
      deflatedSharpeRatio: 0,
      permutationPValue: 1,
      multipleTestingTrials,
      regimeFilteredCount,
      dividendFilteredCount,
      avgFundingCostBps,
    };
  }

  const meanVal = returns.reduce((a, b) => a + b, 0) / n;
  const variance = returns.reduce((acc, r) => acc + (r - meanVal) ** 2, 0) / Math.max(1, n - 1);
  const sd = Math.sqrt(Math.max(1e-9, variance));
  const srTrade = meanVal / sd;

  let m3 = 0;
  let m4 = 0;
  for (const r of returns) {
    const z = (r - meanVal) / sd;
    m3 += z ** 3;
    m4 += z ** 4;
  }
  const skew = Math.max(-3, Math.min(3, m3 / n));
  const kurt = Math.max(1.5, Math.min(12, m4 / n));

  const gamma = 0.5772156649;
  const stdTrials = 0.12;
  const srZero =
    stdTrials *
    ((1 - gamma) * normalInv(1 - 1 / multipleTestingTrials) +
      gamma * normalInv(1 - 1 / (multipleTestingTrials * Math.E)));
  const srVarianceFactor = Math.max(
    1e-6,
    (1 - skew * srTrade + ((kurt - 1) / 4) * srTrade * srTrade) / Math.max(1, n - 1)
  );
  const dsrRaw = normalCdf((srTrade - srZero) / Math.sqrt(srVarianceFactor));

  // Deterministic sign-flip permutation test for H0: mean trade return <= 0
  let state = (parseInt(paramsHash.slice(0, 8), 16) || 1337) >>> 0;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const permutations = 250;
  let geCount = 0;
  for (let p = 0; p < permutations; p++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += nextRand() >= 0.5 ? returns[i] : -returns[i];
    }
    if (sum / n >= meanVal) geCount++;
  }
  const permutationPValue = Number(((geCount + 1) / (permutations + 1)).toFixed(4));

  return {
    deflatedSharpeRatio: Number(Math.max(0, Math.min(1, dsrRaw)).toFixed(3)),
    permutationPValue,
    multipleTestingTrials,
    regimeFilteredCount,
    dividendFilteredCount,
    avgFundingCostBps,
  };
}

function calcMetrics(trades: TradeRecord[], totalSessionCount: number): BacktestMetrics {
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

  // Compounded assuming 15% capital allocation per independent trade slot (realistic non-levered compounding)
  const slotWeight = 0.15;
  let grossEq = 1.0;
  let netEq = 1.0;
  let peak = 1.0;
  let maxDd = 0;

  const netRets = trades.map((t) => t.netReturnPct);

  let wins = 0;
  let sumWins = 0;
  let sumLosses = 0;
  let totalHoldDays = 0;

  for (const t of trades) {
    grossEq *= 1 + (t.grossReturnPct / 100) * slotWeight;
    netEq *= 1 + (t.netReturnPct / 100) * slotWeight;
    if (netEq > peak) peak = netEq;
    const dd = (netEq / peak - 1) * 100;
    if (dd < maxDd) maxDd = dd;

    if (t.netReturnPct > 0) {
      wins++;
      sumWins += t.netReturnPct;
    } else {
      sumLosses += Math.abs(t.netReturnPct);
    }
    totalHoldDays += t.holdingDays;
  }

  const sorted = [...netRets].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const meanNet = netRets.reduce((a, b) => a + b, 0) / netRets.length;

  const variance =
    netRets.length > 1
      ? netRets.reduce((acc, r) => acc + (r - meanNet) ** 2, 0) / (netRets.length - 1)
      : 0;
  const sd = Math.sqrt(variance);

  const downsideRets = netRets.filter((r) => r < 0);
  const downVar =
    downsideRets.length > 0
      ? downsideRets.reduce((acc, r) => acc + r * r, 0) / netRets.length
      : 0;
  const downSd = Math.sqrt(downVar);

  const avgHold = totalHoldDays / trades.length;
  const tradesPerYear = Math.min(80, Math.max(12, 252 / Math.max(1, avgHold)));
  const sharpe = sd > 1e-6 ? (meanNet / sd) * Math.sqrt(tradesPerYear) : 0;
  const sortino = downSd > 1e-6 ? (meanNet / downSd) * Math.sqrt(tradesPerYear) : sharpe;

  const grossTotal = (grossEq - 1) * 100;
  const netTotal = (netEq - 1) * 100;
  const turnoverPct = trades.length * 2 * slotWeight * 100;
  const exposurePct = Math.min(100, (totalHoldDays * slotWeight / Math.max(1, totalSessionCount)) * 100);

  return {
    totalReturnPct: Number(grossTotal.toFixed(2)),
    netReturnPct: Number(netTotal.toFixed(2)),
    meanTradeReturnPct: Number(meanNet.toFixed(3)),
    medianTradeReturnPct: Number(median.toFixed(3)),
    winRatePct: Number(((wins / trades.length) * 100).toFixed(1)),
    profitFactor: Number((sumLosses > 0 ? sumWins / sumLosses : sumWins > 0 ? 3.5 : 0).toFixed(2)),
    sharpeRatio: Number(sharpe.toFixed(2)),
    sortinoRatio: Number(sortino.toFixed(2)),
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    tradesCount: trades.length,
    turnoverPct: Number(turnoverPct.toFixed(0)),
    exposurePct: Number(exposurePct.toFixed(1)),
  };
}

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
    fundingRateAnnualPct: req.fundingRateAnnualPct ?? 18.0,
    slippageModel: req.slippageModel,
    slippageBps: req.slippageBps,
    runWalkForward: req.runWalkForward !== false,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 14);
}

export function runBacktestOnDataset(
  dataset: MarketDataset,
  req: BacktestRequest
): BacktestOutput {
  const stratMeta = dataset.strategiesList.find((s) => s.code === req.strategyCode);
  const strategyVersion = stratMeta?.version ?? 'v1.0';
  const holdingDays = Math.max(1, req.params.holdingDays);
  const fundingRateAnnualPct = Math.max(0, req.fundingRateAnnualPct ?? 18.0);
  const paramsHash = hashBacktestParams(req);

  const relevantDates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const trades: TradeRecord[] = [];
  // Track open position end index per secid to prevent overlapping trades on the same instrument
  const activeUntilIndex = new Map<string, number>();

  let regimeFilteredCount = 0;
  let dividendFilteredCount = 0;

  for (let i = 0; i < relevantDates.length - holdingDays - 1; i++) {
    const signalDate = relevantDates[i];
    const entryDate = relevantDates[i + 1];
    const exitDate = relevantDates[i + holdingDays];

    // Purge/Embargo rule (Section 7.2): never allow a TRAIN trade to exit inside TEST window
    if (signalDate <= req.trainEndDate && exitDate > req.trainEndDate) {
      continue;
    }

    const evalRes = evaluateSignalsWithStats(dataset, req.strategyCode, req.params, signalDate);
    regimeFilteredCount += evalRes.regimeFilteredCount;
    dividendFilteredCount += evalRes.dividendFilteredCount;

    for (const sig of evalRes.signals) {
      const busyUntil = activeUntilIndex.get(sig.secid) ?? -1;
      if (i <= busyUntil) continue;

      const spotMap = dataset.barBySecidDate.get(sig.secid);
      const entryBar = spotMap?.get(entryDate);
      const exitBar = spotMap?.get(exitDate);
      if (!entryBar || !exitBar || entryBar.open <= 0 || exitBar.close <= 0) continue;

      let grossReturnPct = 0;
      const entryPrice = entryBar.open;
      const exitPrice = exitBar.close;

      if (sig.direction === 'Pair / Spread' && sig.pairSecid) {
        const futMap = dataset.barBySecidDate.get(sig.pairSecid);
        const futMeta = dataset.instrumentsBySecid.get(sig.pairSecid);
        const futEntry = futMap?.get(entryDate);
        const futExit = futMap?.get(exitDate);
        if (!futEntry || !futExit || !futMeta || futEntry.open <= 0) continue;

        const basisEntryPct = ((futEntry.open / futMeta.lotSize) / entryBar.open - 1) * 100;
        const basisExitPct = ((futExit.close / futMeta.lotSize) / exitBar.close - 1) * 100;
        // If zScore > 0 (wide basis), Long Spot + Short Fut profits when basis shrinks
        const sign = sig.deviationValue > 0 ? 1 : -1;
        grossReturnPct = sign * (basisEntryPct - basisExitPct);
      } else if (sig.direction === 'Long') {
        grossReturnPct = (exitBar.close / entryBar.open - 1) * 100;
      } else if (sig.direction === 'Short') {
        grossReturnPct = (entryBar.open / exitBar.close - 1) * 100;
      } else {
        continue;
      }

      const legsMultiplier = sig.direction === 'Pair / Spread' ? 2 : 1;
      const entryCommissionBps = Number(
        (sig.direction === 'Short'
          ? req.commissionSellBps
          : sig.direction === 'Pair / Spread'
          ? req.commissionBuyBps + req.commissionSellBps
          : req.commissionBuyBps
        ).toFixed(2)
      );
      const exitCommissionBps = Number(
        (sig.direction === 'Short'
          ? req.commissionBuyBps
          : sig.direction === 'Pair / Spread'
          ? req.commissionBuyBps + req.commissionSellBps
          : req.commissionSellBps
        ).toFixed(2)
      );
      const futuresFeeBps =
        sig.direction === 'Pair / Spread'
          ? Number(((req.futuresContractFeeRub / 25000) * 10000).toFixed(2))
          : 0;
      const otherCostsBps = Number((req.exchangeFeeBps * 2 * legsMultiplier + futuresFeeBps).toFixed(2));
      const commPerRoundTripBps = entryCommissionBps + exitCommissionBps + otherCostsBps;

      // Short borrow / REPO overnight funding cost (only applies when spot leg is shorted)
      const calendarDays = Math.max(
        1,
        Math.round((Date.parse(`${exitDate}T00:00:00Z`) - Date.parse(`${entryDate}T00:00:00Z`)) / 86400_000)
      );
      const needsStockBorrow =
        sig.direction === 'Short' || (sig.direction === 'Pair / Spread' && sig.deviationValue < 0);
      const fundingCostBps = needsStockBorrow
        ? Number(((fundingRateAnnualPct / 365) * 100 * calendarDays).toFixed(2))
        : 0;

      const slipPerSide = computeSlippageBpsPerSide(
        req.slippageModel,
        req.slippageBps,
        sig.avgTurnoverRub
      );
      const entrySlippageBps = Number((slipPerSide * legsMultiplier).toFixed(2));
      const exitSlippageBps = Number((slipPerSide * legsMultiplier).toFixed(2));
      const slipTotalBps = entrySlippageBps + exitSlippageBps;
      const netReturnPct = grossReturnPct - (commPerRoundTripBps + slipTotalBps + fundingCostBps) / 100;

      trades.push({
        secid: sig.secid,
        pairSecid: sig.pairSecid,
        strategyCode: req.strategyCode,
        direction: sig.direction,
        signalDate,
        entryDate,
        exitDate,
        holdingDays,
        entryPrice: Number(entryPrice.toFixed(2)),
        exitPrice: Number(exitPrice.toFixed(2)),
        signalStrength: sig.signalStrength,
        deviationValue: sig.deviationValue,
        grossReturnPct: Number(grossReturnPct.toFixed(3)),
        entryCommissionBps,
        exitCommissionBps,
        entrySlippageBps,
        exitSlippageBps,
        fundingCostBps,
        otherCostsBps,
        commissionBpsTotal: Number(commPerRoundTripBps.toFixed(2)),
        slippageBpsTotal: Number(slipTotalBps.toFixed(2)),
        netReturnPct: Number(netReturnPct.toFixed(3)),
        split: signalDate <= req.trainEndDate ? 'TRAIN' : 'TEST',
      });

      activeUntilIndex.set(sig.secid, i + holdingDays);
    }
  }

  const trainTrades = trades.filter((t) => t.split === 'TRAIN');
  const testTrades = trades.filter((t) => t.split === 'TEST');

  const trainSessions = relevantDates.filter((d) => d <= req.trainEndDate).length;
  const testSessions = relevantDates.filter((d) => d > req.trainEndDate).length;

  const trainMetrics = calcMetrics(trainTrades, trainSessions);
  const testMetrics = calcMetrics(testTrades, testSessions);

  // Rolling Walk-Forward Validation (12m/250 sessions TRAIN -> 6m/125 sessions TEST)
  const walkForwardFolds: NonNullable<BacktestOutput['walkForwardFolds']> = [];
  if (req.runWalkForward !== false && relevantDates.length >= 310) {
    const trainWindow = 250;
    const testWindow = 125;
    const step = 125;
    let foldIdx = 1;
    for (let s = 0; s + trainWindow + 40 < relevantDates.length; s += step) {
      const trainStart = relevantDates[s];
      const trainEnd = relevantDates[s + trainWindow - 1];
      const testStart = relevantDates[s + trainWindow];
      const testEndIdx = Math.min(relevantDates.length - 1, s + trainWindow + testWindow - 1);
      const testEnd = relevantDates[testEndIdx];
      const foldTestSessions = testEndIdx - (s + trainWindow) + 1;

      const fTrain = trades.filter((t) => t.signalDate >= trainStart && t.exitDate <= trainEnd);
      const fTest = trades.filter((t) => t.signalDate >= testStart && t.exitDate <= testEnd);
      const mTrain = calcMetrics(fTrain, trainWindow);
      const mTest = calcMetrics(fTest, foldTestSessions);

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

  const statisticalTests = computeStatisticalTests(
    testTrades,
    paramsHash,
    regimeFilteredCount,
    dividendFilteredCount,
    trades
  );

  // Yearly breakdown
  const byYear = new Map<string, TradeRecord[]>();
  for (const t of trades) {
    const y = t.entryDate.slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y)!.push(t);
  }
  const yearlyBreakdown: YearlyStat[] = Array.from(byYear.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([year, list]) => {
      const m = calcMetrics(list, 250);
      return {
        year,
        tradesCount: list.length,
        grossReturnPct: m.totalReturnPct,
        netReturnPct: m.netReturnPct,
        winRatePct: m.winRatePct,
        sharpeRatio: m.sharpeRatio,
      };
    });

  // Ticker breakdown
  const byTicker = new Map<string, TradeRecord[]>();
  for (const t of trades) {
    if (!byTicker.has(t.secid)) byTicker.set(t.secid, []);
    byTicker.get(t.secid)!.push(t);
  }
  const tickerBreakdown: TickerStat[] = Array.from(byTicker.entries())
    .map(([secid, list]) => {
      const m = calcMetrics(list, relevantDates.length);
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
  const byDir = new Map<string, TradeRecord[]>();
  for (const t of trades) {
    if (!byDir.has(t.direction)) byDir.set(t.direction, []);
    byDir.get(t.direction)!.push(t);
  }
  const directionBreakdown = Array.from(byDir.entries()).map(([direction, list]) => {
    const m = calcMetrics(list, relevantDates.length);
    return {
      direction,
      tradesCount: list.length,
      netReturnPct: m.netReturnPct,
      winRatePct: m.winRatePct,
    };
  });

  // Cost sensitivity stress scenarios (3.45 / 5 / 10 / 15 bps per side)
  const stressScenarios = [
    { bps: 3.45, label: 'Базовая 3.45 б.п.' },
    { bps: 5, label: 'Стресс 5 б.п.' },
    { bps: 10, label: 'Стресс 10 б.п.' },
    { bps: 15, label: 'Стресс 15 б.п.' },
  ];
  const costSensitivity: CostStressPoint[] = stressScenarios.map((sc) => {
    const adjusted = trades.map((t) => {
      const legs = t.direction === 'Pair / Spread' ? 2 : 1;
      const newComm = sc.bps * 2 * legs;
      const newNet = t.grossReturnPct - (newComm + t.slippageBpsTotal + t.fundingCostBps) / 100;
      return { ...t, netReturnPct: newNet };
    });
    const m = calcMetrics(adjusted, relevantDates.length);
    return {
      commissionPerSideBps: sc.bps,
      label: sc.label,
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      sharpeRatio: m.sharpeRatio,
      profitable: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // Russian broker tariffs comparison (БКС, ВТБ, Т-Инвестиции, Финам + Эталон ТЗ)
  const hasPairTrades = trades.some((t) => t.direction === 'Pair / Spread');
  const brokerComparison = BROKER_TARIFFS.map((tariff) => {
    const adjusted = trades.map((t) => {
      const isPair = t.direction === 'Pair / Spread';
      const roundTripCommBps = calcBrokerRoundTripCommissionBps(tariff, isPair);
      const newNet = t.grossReturnPct - (roundTripCommBps + t.slippageBpsTotal + t.fundingCostBps) / 100;
      return { ...t, netReturnPct: newNet };
    });
    const m = calcMetrics(adjusted, relevantDates.length);
    return {
      tariffId: tariff.id,
      broker: tariff.broker,
      tariffName: tariff.tariffName,
      roundTripBps: calcBrokerRoundTripCommissionBps(tariff, hasPairTrades),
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
    const m = calcMetrics(trimmed, relevantDates.length);
    return {
      removedCount: k,
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      stillPositive: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // Equity curve
  let eqNet = 100;
  let eqGross = 100;
  const equityCurve: Array<{ date: string; netEquity: number; grossEquity: number; split: 'TRAIN' | 'TEST' }> = [
    { date: req.dateFrom, netEquity: 100, grossEquity: 100, split: 'TRAIN' },
  ];
  const tradesSortedByExit = [...trades].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  for (const t of tradesSortedByExit) {
    eqNet *= 1 + (t.netReturnPct / 100) * 0.15;
    eqGross *= 1 + (t.grossReturnPct / 100) * 0.15;
    equityCurve.push({
      date: t.exitDate,
      netEquity: Number(eqNet.toFixed(2)),
      grossEquity: Number(eqGross.toFixed(2)),
      split: t.split,
    });
  }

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

  // 8 Confirmation Checklist Criteria (Section 7.4)
  const totalNet = trainMetrics.netReturnPct + testMetrics.netReturnPct;
  const topTickerShare =
    tickerBreakdown.length > 0 && totalNet > 0
      ? tickerBreakdown[0].netReturnPct / Math.max(1, totalNet)
      : 1;
  const positiveYears = yearlyBreakdown.filter((y) => y.netReturnPct > 0).length;

  const confirmationChecklist: ConfirmationChecklist = {
    positiveNetExpectancy: trainMetrics.meanTradeReturnPct > 0 && testMetrics.meanTradeReturnPct > 0,
    sufficientTrades: trades.length >= 40 && testTrades.length >= 15,
    positiveOosResult: testMetrics.netReturnPct > 0 && testMetrics.sharpeRatio > 0.2,
    noSingleTickerDependency: tickerBreakdown.length >= 3 && topTickerShare < 0.55,
    noSingleYearDependency: yearlyBreakdown.length >= 2 && positiveYears >= Math.ceil(yearlyBreakdown.length * 0.6),
    survivesCostStress: costSensitivity[1]?.profitable ?? false,
    survivesBestTradeRemoval: withoutBestTrades[1]?.stillPositive ?? false,
    noOverfittingGap:
      trainMetrics.sharpeRatio > 0
        ? testMetrics.sharpeRatio >= trainMetrics.sharpeRatio * 0.45
        : testMetrics.sharpeRatio > 0,
  };

  let recommendedStatus: StrategyStatus = 'Research';
  if (stratMeta?.isClosed) {
    recommendedStatus = 'Archived';
  } else if (trades.length < 15) {
    recommendedStatus = 'Data Blocked';
  } else if (!confirmationChecklist.positiveNetExpectancy || !confirmationChecklist.positiveOosResult) {
    recommendedStatus = 'Failed';
  } else {
    const passedCount = Object.values(confirmationChecklist).filter(Boolean).length;
    if (passedCount >= 7) recommendedStatus = 'Promising';
    else if (passedCount >= 5) recommendedStatus = 'Research';
    else recommendedStatus = 'Failed';
  }

  const isNegativeResult =
    testMetrics.netReturnPct <= 0 || testMetrics.meanTradeReturnPct <= 0 || recommendedStatus === 'Failed' || recommendedStatus === 'Archived';

  const experimentCode = `EXP-${req.strategyCode}-${paramsHash.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`;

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
    tickerBreakdown,
    directionBreakdown,
    costSensitivity,
    brokerComparison,
    withoutBestTrades,
    walkForwardFolds,
    statisticalTests,
    confirmationChecklist,
    recommendedStatus,
    isNegativeResult,
    equityCurve,
    returnHistogram,
    sampleTrades: trades.slice(-40).reverse(),
  };
}
