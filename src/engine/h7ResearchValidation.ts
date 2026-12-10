/**
 * @file Независимая исследовательская диагностика H7:
 * Engle–Granger/MacKinnon, устойчивость level-based hedge ratio,
 * OU half-life и walk-forward P&L после издержек.
 *
 * Результаты не участвуют в генерации сигналов и не меняют торговые правила H7.
 */
import { getKeyRateForDate, type MarketDataset, areConsecutiveMarketSessions } from './marketCache.ts';
import { isValidPersistedOhlc } from './dataValidator.ts';
import { H7_PAIR_DEFINITIONS, type PairDefinition } from './h7Pairs.ts';
import { engleGrangerAdf, fitLevelHedgeRatio, mean, ols, std } from './h7Statistics.ts';
import { computeSlippageBpsPerSide, resolveEffectiveFundingRatePct } from './backtestEngine.ts';

function estimateOuHalfLife(spread: number[]) {
  if (spread.length < 20) return { lambda: null, halfLifeSessions: null, status: 'insufficient_history' as const };
  const lagged = spread.slice(0, -1);
  const delta = spread.slice(1).map((value, i) => value - spread[i]);
  const regression = ols(delta, [Array(lagged.length).fill(1), lagged]);
  if (!regression) return { lambda: null, halfLifeSessions: null, status: 'singular' as const };
  const lambda = regression.coefficients[1];
  const arCoefficient = 1 + lambda;
  const halfLifeSessions = lambda < 0 && arCoefficient > 0 && arCoefficient < 1
    ? Math.log(0.5) / Math.log(arCoefficient)
    : null;
  return {
    lambda: Number(lambda.toFixed(6)),
    halfLifeSessions: halfLifeSessions === null ? null : Number(halfLifeSessions.toFixed(2)),
    status: halfLifeSessions === null ? 'not_mean_reverting' as const : 'estimated' as const,
  };
}

function rollingBetaStability(logA: number[], logB: number[], window = 60) {
  const betas: number[] = [];
  for (let end = window; end <= logA.length; end += Math.max(10, Math.floor(window / 4))) {
    const fit = fitLevelHedgeRatio(logA.slice(end - window, end), logB.slice(end - window, end));
    if (fit && Number.isFinite(fit.beta)) betas.push(fit.beta);
  }
  if (betas.length < 2) return { observations: betas.length, meanBeta: null, betaCvPct: null, minBeta: null, maxBeta: null };
  const avg = mean(betas);
  return {
    observations: betas.length,
    meanBeta: Number(avg.toFixed(4)),
    betaCvPct: Number((Math.abs(avg) > 1e-9 ? std(betas) / Math.abs(avg) * 100 : Infinity).toFixed(2)),
    minBeta: Number(Math.min(...betas).toFixed(4)),
    maxBeta: Number(Math.max(...betas).toFixed(4)),
  };
}


/** Summarizes fold-level robustness without allowing empty folds to dilute the positive-fold share. */
export function summarizeH7WalkForwardFolds(folds: Array<{ trades: number; meanNetPct: number }>) {
  const activeFolds = folds.filter((fold) => fold.trades > 0);
  const returns = activeFolds.map((fold) => fold.meanNetPct).sort((a, b) => a - b);
  const middle = Math.floor(returns.length / 2);
  const medianNetPct = returns.length === 0
    ? null
    : returns.length % 2 === 0
      ? (returns[middle - 1] + returns[middle]) / 2
      : returns[middle];
  return {
    foldsWithTrades: activeFolds.length,
    positiveFoldSharePct: activeFolds.length
      ? Number((activeFolds.filter((fold) => fold.meanNetPct > 0).length / activeFolds.length * 100).toFixed(1))
      : null,
    medianFoldNetPct: medianNetPct === null ? null : Number(medianNetPct.toFixed(4)),
    worstFoldNetPct: returns.length ? Number(returns[0].toFixed(4)) : null,
  };
}

function averageLegTurnover(points: AlignedPairPoint[], endIndex: number, leg: 'A' | 'B', window = 20): number {
  const start = Math.max(0, endIndex - window + 1);
  const values = points.slice(start, endIndex + 1).map((point) => leg === 'A' ? point.turnoverA : point.turnoverB);
  return values.length ? mean(values) : 0;
}

interface AlignedPairPoint {
  date: string;
  priceA: number;
  priceB: number;
  openA: number;
  openB: number;
  turnoverA: number;
  turnoverB: number;
}

function walkForwardPairBacktest(points: AlignedPairPoint[], dataset: MarketDataset, options: {
  trainWindow: number; testWindow: number; entryZ: number; maxHoldingDays: number;
}) {
  const trades: Array<{ netReturnPct: number; grossReturnPct: number; costBps: number; holdingSessions: number }> = [];
  const foldStats: Array<{ trainEndDate: string; testStartDate: string; testEndDate: string; trades: number; meanNetPct: number }> = [];
  let totalFolds = 0;
  let positiveFolds = 0;
  let fundingFallbackCalendarDays = 0;

  for (let testStart = options.trainWindow; testStart < points.length - 1; testStart += options.testWindow) {
    const train = points.slice(testStart - options.trainWindow, testStart);
    const fit = fitLevelHedgeRatio(train.map((p) => Math.log(p.priceA)), train.map((p) => Math.log(p.priceB)));
    if (!fit || !Number.isFinite(fit.beta) || fit.beta <= 0) continue;
    const trainSpread = fit.residuals;
    const spreadMean = mean(trainSpread);
    const spreadSd = std(trainSpread);
    if (!(spreadSd > 1e-8)) continue;
    const testEnd = Math.min(points.length - 1, testStart + options.testWindow - 1);
    const foldTradesStart = trades.length;
    let active: { entryIdx: number; direction: 1 | -1; days: number } | null = null;

    for (let i = testStart; i <= testEnd; i++) {
      const point = points[i];
      const spread = Math.log(point.priceA) - fit.intercept - fit.beta * Math.log(point.priceB);
      const z = (spread - spreadMean) / spreadSd;
      if (!active && Math.abs(z) >= options.entryZ && i < testEnd) {
        active = { entryIdx: i + 1, direction: z < 0 ? 1 : -1, days: 0 };
        continue;
      }
      if (!active) continue;
      active.days++;
      const shouldExit = Math.abs(z) <= 0.25 || active.days >= options.maxHoldingDays || i === testEnd;
      if (!shouldExit) continue;

      const entry = points[active.entryIdx];
      const exit = point;
      const returnA = exit.priceA / entry.openA - 1;
      const returnB = exit.priceB / entry.openB - 1;
      const grossRatio = active.direction * (returnA - fit.beta * returnB) / (1 + Math.abs(fit.beta));
      const grossPct = grossRatio * 100;
      const weightA = 1 / (1 + Math.abs(fit.beta));
      const weightB = Math.abs(fit.beta) / (1 + Math.abs(fit.beta));
      // Entry occurs at the next session open: only turnover through the signal close is observable.
      const entryLiquidityIndex = active.entryIdx - 1;
      const entrySlipA = computeSlippageBpsPerSide('liquidity', 3, averageLegTurnover(points, entryLiquidityIndex, 'A'));
      const entrySlipB = computeSlippageBpsPerSide('liquidity', 3, averageLegTurnover(points, entryLiquidityIndex, 'B'));
      // Exit occurs at the close, so the exit session's completed turnover is observable.
      const exitSlipA = computeSlippageBpsPerSide('liquidity', 3, averageLegTurnover(points, i, 'A'));
      const exitSlipB = computeSlippageBpsPerSide('liquidity', 3, averageLegTurnover(points, i, 'B'));
      const transactionCostBps =
        weightA * (3.45 + entrySlipA + 3.45 + exitSlipA) +
        weightB * (3.45 + entrySlipB + 3.45 + exitSlipB);
      const shortWeight = active.direction === 1 ? weightB : weightA;
      let fundingBps = 0;
      // Match canonical backtest/portfolio accrual: no funding on entry date;
      // each later observed session's rate applies to calendar days since the prior session.
      for (let day = active.entryIdx + 1; day <= i; day++) {
        const previousDate = points[day - 1].date;
        const currentDate = points[day].date;
        const deltaCalDays = Math.max(1, Math.round(
          (Date.parse(`${currentDate}T00:00:00Z`) - Date.parse(`${previousDate}T00:00:00Z`)) / 86400_000
        ));
        if (getKeyRateForDate(dataset, currentDate) === null) fundingFallbackCalendarDays += deltaCalDays;
        const dailyRate = resolveEffectiveFundingRatePct(dataset, currentDate, 'cbr_dynamic', 18, 2.5);
        fundingBps += dailyRate / 365 * 100 * deltaCalDays * shortWeight;
      }
      const costBps = transactionCostBps + fundingBps;
      const netPct = grossPct - costBps / 100;
      trades.push({ grossReturnPct: grossPct, netReturnPct: netPct, costBps, holdingSessions: active.days });
      active = null;
    }

    const foldTrades = trades.slice(foldTradesStart);
    const foldMean = foldTrades.length ? mean(foldTrades.map((trade) => trade.netReturnPct)) : 0;
    totalFolds++;
    if (foldTrades.length && foldMean > 0) positiveFolds++;
    foldStats.push({
      trainEndDate: train[train.length - 1].date,
      testStartDate: points[testStart].date,
      testEndDate: points[testEnd].date,
      trades: foldTrades.length,
      meanNetPct: Number(foldMean.toFixed(4)),
    });
  }

  const foldRobustness = summarizeH7WalkForwardFolds(foldStats);
  return {
    tradesCount: trades.length,
    ...foldRobustness,
    meanGrossReturnPct: trades.length ? Number(mean(trades.map((trade) => trade.grossReturnPct)).toFixed(4)) : null,
    meanNetReturnPct: trades.length ? Number(mean(trades.map((trade) => trade.netReturnPct)).toFixed(4)) : null,
    winRatePct: trades.length ? Number((trades.filter((trade) => trade.netReturnPct > 0).length / trades.length * 100).toFixed(1)) : null,
    totalCostBpsMean: trades.length ? Number(mean(trades.map((trade) => trade.costBps)).toFixed(2)) : null,
    meanHoldingSessions: trades.length ? Number(mean(trades.map((trade) => trade.holdingSessions)).toFixed(2)) : null,
    folds: totalFolds,
    positiveFolds,
    fundingFallbackCalendarDays,
    foldStats,
    assumptions: {
      trainWindowSessions: options.trainWindow,
      testWindowSessions: options.testWindow,
      entryZ: options.entryZ,
      exitAbsZ: 0.25,
      maxHoldingSessions: options.maxHoldingDays,
      commissionBpsPerSidePerLeg: 3.45,
      slippageModel: 'liquidity',
      slippageBaseBpsPerSidePerLeg: 3,
      slippageTurnoverWindowSessions: 20,
      entrySlippageUsesOnlyDataAvailableAtSignalClose: true,
      funding: 'calendar-day accrual using historical CBR key rate + 2.5% broker spread on short leg',
      execution: 'signal at close; enter next-session adjusted open; exit at adjusted close; equal gross capital split by hedge weights',
    },
  };
}

function collectAlignedPoints(dataset: MarketDataset, pair: PairDefinition, endDate: string): { points: AlignedPairPoint[]; temporalGapBreakCount: number } {
  const barsA = dataset.barsBySecid.get(pair.legA) ?? [];
  const barsB = dataset.barBySecidDate.get(pair.legB);
  if (!barsB) return { points: [], temporalGapBreakCount: 0 };
  let points: AlignedPairPoint[] = [];
  let temporalGapBreakCount = 0;
  for (const a of barsA) {
    if (a.tradeDate > endDate) break;
    const b = barsB.get(a.tradeDate);
    if (
      !a.isValid || !isValidPersistedOhlc(a) || !Number.isFinite(a.adjClose) || a.adjClose <= 0 ||
      !Number.isFinite(a.turnoverRub) || a.turnoverRub < 0 ||
      !b?.isValid || !isValidPersistedOhlc(b) || !Number.isFinite(b.adjClose) || b.adjClose <= 0 ||
      !Number.isFinite(b.turnoverRub) || b.turnoverRub < 0
    ) {
      if (points.length > 0) temporalGapBreakCount++;
      points = [];
      continue;
    }
    const previous = points[points.length - 1];
    if (previous && !areConsecutiveMarketSessions(dataset, previous.date, a.tradeDate)) {
      temporalGapBreakCount++;
      points = [];
    }
    points.push({
      date: a.tradeDate,
      priceA: a.adjClose,
      priceB: b.adjClose,
      openA: a.close > 0 ? a.open * a.adjClose / a.close : a.open,
      openB: b.close > 0 ? b.open * b.adjClose / b.close : b.open,
      turnoverA: a.turnoverRub,
      turnoverB: b.turnoverRub,
    });
  }
  return { points, temporalGapBreakCount };
}

/** Выполняет двухшаговый Engle–Granger test: log(A) ~ const + beta*log(B), затем residual ADF. */
export function runEngleGrangerTest(logA: number[], logB: number[]) {
  if (logA.length !== logB.length || logA.length < 40) return null;
  const fit = fitLevelHedgeRatio(logA, logB);
  if (!fit) return null;
  const adf = engleGrangerAdf(fit.residuals);
  return adf ? { beta: fit.beta, intercept: fit.intercept, ...adf } : null;
}

/** Рассчитывает независимую H7-валидацию для одной пары на заданную дату среза. */
export function validateH7PairResearch(dataset: MarketDataset, pair: PairDefinition, endDate: string) {
  const aligned = collectAlignedPoints(dataset, pair, endDate);
  const points = aligned.points;
  const sample = points.slice(-120);
  const logA = sample.map((point) => Math.log(point.priceA));
  const logB = sample.map((point) => Math.log(point.priceB));
  const fit = fitLevelHedgeRatio(logA, logB);
  if (!fit || sample.length < 40) {
    return {
      pair: pair.label, legA: pair.legA, legB: pair.legB, sampleSize: sample.length, temporalGapBreakCount: aligned.temporalGapBreakCount,
      status: 'insufficient_history', cointegration: null, halfLife: null, hedgeStability: null, walkForward: null,
    };
  }
  const cointegration = engleGrangerAdf(fit.residuals);
  const halfLife = estimateOuHalfLife(fit.residuals);
  const hedgeStability = rollingBetaStability(
    points.slice(-240).map((point) => Math.log(point.priceA)),
    points.slice(-240).map((point) => Math.log(point.priceB)),
    60
  );
  const walkForward = walkForwardPairBacktest(points, dataset, {
    trainWindow: 120, testWindow: 20, entryZ: 1.9, maxHoldingDays: 7,
  });
  const stable = hedgeStability.betaCvPct !== null && hedgeStability.betaCvPct <= 25;
  const cointegrated = cointegration?.rejectsNoCointegrationAt5Pct === true;
  const meanReverting = halfLife.status === 'estimated' && halfLife.halfLifeSessions !== null && halfLife.halfLifeSessions <= 20;
  const positiveNet = walkForward.tradesCount >= 20 && (walkForward.meanNetReturnPct ?? -Infinity) > 0;
  return {
    pair: pair.label,
    legA: pair.legA,
    legB: pair.legB,
    sampleSize: sample.length,
    temporalGapBreakCount: aligned.temporalGapBreakCount,
    levelHedgeRatio: Number(fit.beta.toFixed(4)),
    levelRegressionIntercept: Number(fit.intercept.toFixed(5)),
    cointegration,
    halfLife,
    hedgeStability,
    walkForward,
    researchFlags: { cointegratedAt5Pct: cointegrated, betaCvAtMost25Pct: stable, halfLifeAtMost20Sessions: meanReverting, positiveNetWithAtLeast20Trades: positiveNet },
    status: cointegrated && stable && meanReverting && positiveNet ? 'research_candidate' : 'not_validated',
  };
}

/** Валидирует все заданные H7-пары; результат только для исследовательской диагностики. */
export function validateH7ResearchUniverse(dataset: MarketDataset, endDate: string) {
  const pairs = H7_PAIR_DEFINITIONS.map((pair) => validateH7PairResearch(dataset, pair, endDate));
  return {
    methodology: 'level_OLS_Engle_Granger_MacKinnon_2010_OU_walk_forward',
    asOfDate: endDate,
    signalRulesChanged: false,
    multipleTesting: {
      testedPairCount: pairs.length,
      nominalPerPairAlphaPct: 5,
      familyWiseErrorUpperBoundPct: Math.min(100, pairs.length * 5),
      pValueAdjustmentApplied: false,
      warning: 'Порог 5% применяется отдельно к каждой паре. При расширенном пуле возрастает риск ложноположительных результатов; research_candidate не является торговой рекомендацией.',
    },
    pairs,
  };
}
