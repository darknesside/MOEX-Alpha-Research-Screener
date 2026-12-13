import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { optimizerCandidates, optimizerRuns } from '../db/schema.ts';
import { loadMarketDataset } from './marketCache.ts';
import { ensureMarketRepositorySeeded } from './dataCollector.ts';
import { runBacktestOnDataset } from './backtestEngine.ts';
import { runPortfolioSimulation } from './portfolioSimulator.ts';
import {
  buildOptimizerTrainRequest,
  generateBroadOptimizerCandidates,
  type OptimizerCandidate,
} from './multidimensionalOptimizer.ts';
import type { BacktestRequest, BacktestOutput, PortfolioSimRequest } from '../types/quant.ts';

const ALGORITHM_VERSION = 'staged-screen-wf-v2';
const STALE_HEARTBEAT_MS = 90_000;
const running = new Set<number>();

export interface OptimizerRunRequest {
  baseRequest: BacktestRequest;
  broadCandidateCount?: number;
  refinementCandidateCount?: number;
  finalistCount?: number;
}

function normalizeRequest(input: OptimizerRunRequest): OptimizerRunRequest {
  const base = input?.baseRequest;
  if (!base || !/^H[1-7]$/.test(base.strategyCode) || !base.params ||
      !/^\d{4}-\d{2}-\d{2}$/.test(base.dateFrom) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(base.dateTo) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(base.trainEndDate) ||
      base.dateFrom >= base.trainEndDate || base.trainEndDate >= base.dateTo) {
    throw new Error('Некорректный запрос: укажите H1–H7 и корректные периоды TRAIN/TEST.');
  }
  const broad = input.broadCandidateCount ?? 150;
  const refinement = input.refinementCandidateCount ?? 0;
  const finalists = input.finalistCount ?? 3;
  if (!Number.isInteger(broad) || broad < 10 || broad > 500 ||
      refinement !== 0 ||
      !Number.isInteger(finalists) || finalists < 1 || finalists > 3) {
    throw new Error('Лимиты staged optimizer: broad 10–500, refinement строго 0, finalists 1–3.');
  }

  // Identical conservative cost assumptions are fingerprinted into every run.
  const fixedRequest: BacktestRequest = {
    ...base,
    commissionBuyBps: 3.45,
    commissionSellBps: 3.45,
    exchangeFeeBps: Number.isFinite(base.exchangeFeeBps) ? Math.max(0, base.exchangeFeeBps ?? 0) : 0,
    futuresContractFeeRub: 1.5,
    fundingMode: 'cbr_dynamic',
    brokerBorrowSpreadPct: 2.5,
    slippageModel: 'fixed',
    slippageBps: 3,
    runWalkForward: true,
    multipleTestingTrials: broad,
    marketImpactCoefficientBps: Number.isFinite(base.marketImpactCoefficientBps) ? Math.max(10, base.marketImpactCoefficientBps ?? 10) : 10,
  };
  return { baseRequest: fixedRequest, broadCandidateCount: broad, refinementCandidateCount: 0, finalistCount: finalists };
}

function candidateScore(output: BacktestOutput) {
  const folds = output.walkForwardFolds ?? [];
  const validFolds = folds.filter((fold) => fold.tradesCount > 0);
  const wfSharpe = validFolds.length
    ? validFolds.reduce((sum, fold) => sum + fold.testSharpe, 0) / validFolds.length
    : -10;
  const wfReturn = validFolds.length
    ? validFolds.reduce((sum, fold) => sum + fold.testNetReturnPct, 0) / validFolds.length
    : -100;
  const train = output.trainMetrics;
  const score = 0.45 * train.sharpeRatio + 0.45 * wfSharpe +
    0.10 * Math.max(-10, Math.min(10, wfReturn / 5));
  return {
    trainScore: Number.isFinite(train.sharpeRatio) ? train.sharpeRatio : -10,
    walkForwardScore: Number.isFinite(wfSharpe) ? wfSharpe : -10,
    compositeScore: Number.isFinite(score) ? score : -100,
    folds: folds.length,
    validFolds: validFolds.length,
    wfMeanNetReturnPct: wfReturn,
    trainTrades: train.tradesCount,
  };
}

function screeningScore(output: BacktestOutput) {
  const train = output.trainMetrics;
  const sharpe = Number.isFinite(train.sharpeRatio) ? train.sharpeRatio : -10;
  const netReturn = Number.isFinite(train.netReturnPct) ? train.netReturnPct : -100;
  const drawdown = Math.abs(Number.isFinite(train.maxDrawdownPct) ? train.maxDrawdownPct : 100);
  const tradeCount = train.tradesCount;
  const score = 0.45 * sharpe +
    0.30 * Math.max(-10, Math.min(10, netReturn / 5)) -
    0.20 * Math.min(10, drawdown / 5) +
    0.05 * Math.min(5, tradeCount / 20);
  return {
    stage: 'SCREEN',
    screenScore: Number.isFinite(score) ? score : -100,
    trainScore: sharpe,
    walkForwardScore: -10,
    trainTrades: tradeCount,
    trainNetReturnPct: netReturn,
    trainMaxDrawdownPct: drawdown,
  };
}

function candidateMetrics(output: BacktestOutput) {
  return {
    train: output.trainMetrics,
    walkForward: output.walkForwardFolds ?? [],
    score: candidateScore(output),
    diagnostics: {
      instrumentsCount: output.instrumentsCount,
      tradesCount: output.tradesCount,
      statisticalTests: output.statisticalTests,
      confirmationChecklist: output.confirmationChecklist,
      recommendedStatus: output.recommendedStatus,
      isNegativeResult: output.isNegativeResult,
    },
  };
}

/**
 * Portfolio-level TRAIN validation for a bounded shortlist. Uses fixed, conservative
 * sizing so candidates are compared on equal capital/risk assumptions. TEST is never
 * passed to this function.
 */
function evaluatePortfolioTrain(
  dataset: Awaited<ReturnType<typeof loadMarketDataset>>,
  base: BacktestRequest,
  params: BacktestRequest['params'],
) {
  const request: PortfolioSimRequest = {
    name: `Optimizer TRAIN ${base.strategyCode}`,
    initialCapitalRub: base.initialCapitalRub && base.initialCapitalRub > 0 ? base.initialCapitalRub : 1_000_000,
    positionSizePct: 10,
    maxSingleStockPct: 20,
    maxStrategyPct: 100,
    maxConcurrentPositions: 10,
    maxAdvParticipationPct: 1,
    maxGrossExposurePct: 100,
    commissionBps: 3.45,
    commissionBuyBps: 3.45,
    commissionSellBps: 3.45,
    exchangeFeeBps: base.exchangeFeeBps,
    futuresContractFeeRub: 1.5,
    fundingMode: 'cbr_dynamic',
    brokerBorrowSpreadPct: 2.5,
    skipDividendCutoffDays: params.skipDividendCutoffDays ?? 2,
    useRegimeFilter: params.useRegimeFilter ?? false,
    maxRviThreshold: params.maxRviThreshold ?? 40,
    maxAtrPct: params.maxAtrPct,
    slippageBps: 3,
    strategyCodes: [base.strategyCode],
    strategyParams: { [base.strategyCode]: params },
    dateFrom: base.dateFrom,
    dateTo: base.trainEndDate,
  };
  const output = runPortfolioSimulation(dataset, request);
  const metrics = output.summaryMetrics;
  const sharpe = metrics.sharpeRatio;
  const returnPct = metrics.liquidationNetReturnPct ?? metrics.totalNetReturnPct;
  const drawdownPct = Math.abs(metrics.maxDrawdownPct);
  const score =
    0.55 * (sharpe !== null && Number.isFinite(sharpe) ? sharpe : -10) +
    0.25 * Math.max(-10, Math.min(10, returnPct / 5)) -
    0.20 * Math.min(10, drawdownPct / 5);
  return {
    score: Number.isFinite(score) ? score : -100,
    sharpeRatio: sharpe,
    totalNetReturnPct: metrics.totalNetReturnPct,
    liquidationNetReturnPct: metrics.liquidationNetReturnPct ?? null,
    maxDrawdownPct: metrics.maxDrawdownPct,
    maxGrossExposurePct: metrics.maxGrossExposurePct ?? null,
    maxMarginUsedPct: metrics.maxMarginUsedPct,
    executedTradesCount: output.executedTradesCount,
    skippedDueToRiskLimit: output.skippedDueToRiskLimit,
    skippedDueToCapital: output.skippedDueToCapital,
    skippedDueToLiquidity: output.skippedDueToLiquidity,
    fixedPositionSizePct: request.positionSizePct,
    initialCapitalRub: request.initialCapitalRub,
  };
}

async function updateRunProgress(runId: number, phase: string) {
  const [counts] = await db.select({
    total: sql<number>`count(*)::int`,
    completed: sql<number>`count(*) filter (where status in ('COMPLETED','EXCLUDED','FAILED'))::int`,
  }).from(optimizerCandidates).where(eq(optimizerCandidates.runId, runId));
  await db.update(optimizerRuns).set({
    totalCandidates: counts?.total ?? 0,
    completedCandidates: counts?.completed ?? 0,
    currentPhase: phase,
    heartbeatAt: new Date(),
    updatedAt: new Date(),
  }).where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'RUNNING')));
}

async function persistCandidates(runId: number, candidates: OptimizerCandidate[]) {
  if (!candidates.length) return;
  for (let offset = 0; offset < candidates.length; offset += 250) {
    const batch = candidates.slice(offset, offset + 250);
    await db.insert(optimizerCandidates).values(batch.map((candidate) => ({
      runId,
      candidateKey: candidate.candidateKey,
      ordinal: candidate.ordinal,
      phase: candidate.phase,
      status: 'PENDING',
      paramsJson: candidate.params,
    }))).onConflictDoNothing();
  }
}

async function processScreeningPhase(runId: number, request: BacktestRequest, dataset: Awaited<ReturnType<typeof loadMarketDataset>>) {
  const pending = await db.select().from(optimizerCandidates)
    .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, 'BROAD'), eq(optimizerCandidates.status, 'PENDING')))
    .orderBy(asc(optimizerCandidates.ordinal));
  for (const row of pending) {
    const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!currentRun || currentRun.status !== 'RUNNING') break;
    const started = Date.now();
    const claimed = await db.transaction(async (tx) => {
      const [lockedRun] = await tx.select({ status: optimizerRuns.status }).from(optimizerRuns)
        .where(eq(optimizerRuns.id, runId)).for('update');
      if (!lockedRun || lockedRun.status !== 'RUNNING') return false;
      const [updated] = await tx.update(optimizerCandidates).set({ status: 'RUNNING', startedAt: new Date(), errorMessage: null })
        .where(and(eq(optimizerCandidates.id, row.id), eq(optimizerCandidates.status, 'PENDING'))).returning({ id: optimizerCandidates.id });
      if (updated) await tx.update(optimizerRuns).set({ currentPhase: 'SCREEN', heartbeatAt: new Date(), updatedAt: new Date() }).where(eq(optimizerRuns.id, runId));
      return Boolean(updated);
    });
    if (!claimed) continue;
    try {
      // Cheap pass: one TRAIN simulation only. Walk-Forward is reserved for the shortlist.
      const trainOnly = buildOptimizerTrainRequest(request, row.paramsJson as BacktestRequest['params'], false);
      const output = runBacktestOnDataset(dataset, trainOnly);
      const score = screeningScore(output);
      const enoughTrades = output.trainMetrics.tradesCount >= 5;
      await db.update(optimizerCandidates).set({
        status: enoughTrades ? 'COMPLETED' : 'EXCLUDED',
        exclusionReason: enoughTrades ? null : 'INSUFFICIENT_TRAIN_TRADES_FOR_SCREEN',
        trainMetrics: output.trainMetrics,
        walkForwardMetrics: [],
        diagnostics: {
          instrumentsCount: output.instrumentsCount,
          tradesCount: output.tradesCount,
          score,
          screenScore: score.screenScore,
          screenCompleted: true,
        },
        elapsedMs: Date.now() - started,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, row.id));
    } catch (error) {
      await db.update(optimizerCandidates).set({
        status: 'FAILED',
        errorMessage: error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000),
        elapsedMs: Date.now() - started,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, row.id));
    }
    await updateRunProgress(runId, 'SCREEN');
  }
}

async function evaluateWalkForwardShortlist(
  runId: number,
  request: BacktestRequest,
  dataset: Awaited<ReturnType<typeof loadMarketDataset>>,
  broadRows: Array<typeof optimizerCandidates.$inferSelect>,
) {
  const eligible = broadRows
    .filter((row) => row.status === 'COMPLETED')
    .sort((a, b) => {
      const aDiagnostics = a.diagnostics as { screenScore?: number; score?: { screenScore?: number } };
      const bDiagnostics = b.diagnostics as { screenScore?: number; score?: { screenScore?: number } };
      const aScore = Number(aDiagnostics.screenScore ?? aDiagnostics.score?.screenScore ?? -100);
      const bScore = Number(bDiagnostics.screenScore ?? bDiagnostics.score?.screenScore ?? -100);
      return bScore - aScore;
    });
  const shortlistSize = Math.min(20, eligible.length, Math.max(10, Math.ceil((broadRows.length * 0.1))));
  const shortlist = eligible.slice(0, shortlistSize);
  const scored: Array<{ candidateKey: string; trainScore: number; walkForwardScore: number }> = [];

  // Persist the entire shortlist before evaluation so the UI can show a stable denominator.
  for (const row of shortlist) {
    const diagnostics = (row.diagnostics ?? {}) as Record<string, unknown>;
    await db.update(optimizerCandidates).set({
      diagnostics: { ...diagnostics, walkForwardSelected: true },
    }).where(eq(optimizerCandidates.id, row.id));
  }

  for (let index = 0; index < shortlist.length; index++) {
    const row = shortlist[index];
    const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!currentRun || currentRun.status !== 'RUNNING') break;

    const diagnostics = (row.diagnostics ?? {}) as Record<string, unknown>;
    if (diagnostics.walkForwardComplete === true) {
      const saved = diagnostics.score as ReturnType<typeof candidateScore> | undefined;
      if (saved && saved.validFolds > 0) scored.push({
        candidateKey: row.candidateKey,
        trainScore: saved.trainScore,
        walkForwardScore: saved.walkForwardScore,
      });
      continue;
    }

    await db.update(optimizerRuns).set({
      currentPhase: `WALK_FORWARD ${index + 1}/${shortlist.length}`,
      heartbeatAt: new Date(),
      updatedAt: new Date(),
    }).where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'RUNNING')));

    const started = Date.now();
    try {
      // Same TRAIN-only date range; only the expensive rolling folds are enabled here.
      const wfRequest = buildOptimizerTrainRequest(request, row.paramsJson as BacktestRequest['params'], true);
      const output = runBacktestOnDataset(dataset, wfRequest);
      const metrics = candidateMetrics(output);
      const score = metrics.score;
      await db.update(optimizerCandidates).set({
        status: score.validFolds > 0 ? 'COMPLETED' : 'EXCLUDED',
        exclusionReason: score.validFolds > 0 ? null : 'NO_VALID_WALK_FORWARD_FOLDS',
        trainMetrics: metrics.train,
        walkForwardMetrics: metrics.walkForward,
        diagnostics: {
          ...metrics.diagnostics,
          // Preserve the cheap-screen score: resume must reconstruct the same shortlist.
          screenScore: Number(diagnostics.screenScore ?? (diagnostics.score as { screenScore?: number } | undefined)?.screenScore ?? -100),
          score: { ...score, stage: 'WALK_FORWARD' },
          screenCompleted: true,
          walkForwardSelected: true,
          walkForwardComplete: true,
        },
        elapsedMs: (row.elapsedMs ?? 0) + Date.now() - started,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, row.id));
      if (score.validFolds > 0) scored.push({
        candidateKey: row.candidateKey,
        trainScore: score.trainScore,
        walkForwardScore: score.walkForwardScore,
      });
    } catch (error) {
      await db.update(optimizerCandidates).set({
        status: 'FAILED',
        errorMessage: `Walk-Forward: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000),
        elapsedMs: (row.elapsedMs ?? 0) + Date.now() - started,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, row.id));
    }
    await updateRunProgress(runId, `WALK_FORWARD ${index + 1}/${shortlist.length}`);
  }
  return scored;
}

export async function executeOptimizerRun(runId: number): Promise<void> {
  if (running.has(runId)) return;
  running.add(runId);
  try {
    // Atomically claim the job before loading the large market dataset.
    const [run] = await db.update(optimizerRuns).set({
      status: 'RUNNING',
      errorMessage: null,
      heartbeatAt: new Date(),
      updatedAt: new Date(),
    }).where(and(
      eq(optimizerRuns.id, runId),
      eq(optimizerRuns.status, 'QUEUED'),
      isNull(optimizerRuns.finishedAt),
    )).returning();
    if (!run) return;

    const request = run.requestJson as OptimizerRunRequest;
    const base = request.baseRequest;
    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();

    // Regenerate the deterministic broad set on every resume. Upsert-by-key fills
    // any batch that may have been interrupted without touching completed outcomes.
    const broad = generateBroadOptimizerCandidates(base.strategyCode, base.params, request.broadCandidateCount ?? 150);
    await persistCandidates(runId, broad);
    await updateRunProgress(runId, 'SCREEN');
    await processScreeningPhase(runId, base, dataset);
    const [afterScreen] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!afterScreen || afterScreen.status !== 'RUNNING') return;

    const broadRows = await db.select().from(optimizerCandidates)
      .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, 'BROAD')))
      .orderBy(asc(optimizerCandidates.ordinal));
    const allScored = await evaluateWalkForwardShortlist(runId, base, dataset, broadRows);
    const [afterWalkForward] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!afterWalkForward || afterWalkForward.status !== 'RUNNING') return;
    allScored.sort((a, b) => (b.walkForwardScore * 0.6 + b.trainScore * 0.4) - (a.walkForwardScore * 0.6 + a.trainScore * 0.4));

    // Portfolio simulations are limited to at most five TRAIN-only finalists.
    const portfolioShortlistSize = Math.min(5, Math.max(3, (request.finalistCount ?? 3) + 2));
    const portfolioShortlist = allScored.slice(0, portfolioShortlistSize);
    const portfolioScores = new Map<string, number>();
    let portfolioOrdinal = 0;
    for (const candidate of portfolioShortlist) {
      const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
      if (!currentRun || currentRun.status !== 'RUNNING') return;
      const [row] = await db.select().from(optimizerCandidates).where(and(
        eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.candidateKey, candidate.candidateKey),
      )).limit(1);
      if (!row) continue;
      const diagnostics = (row.diagnostics ?? {}) as Record<string, unknown>;
      let portfolioTrain = diagnostics.portfolioTrain as ReturnType<typeof evaluatePortfolioTrain> | undefined;
      if (!portfolioTrain) {
        const started = Date.now();
        portfolioTrain = evaluatePortfolioTrain(dataset, base, row.paramsJson as BacktestRequest['params']);
        await db.update(optimizerCandidates).set({
          diagnostics: { ...diagnostics, portfolioTrain },
          elapsedMs: (row.elapsedMs ?? 0) + Date.now() - started,
          completedAt: new Date(),
        }).where(eq(optimizerCandidates.id, row.id));
      }
      portfolioScores.set(candidate.candidateKey, portfolioTrain.score);
      portfolioOrdinal++;
      await updateRunProgress(runId, `PORTFOLIO_TRAIN ${portfolioOrdinal}/${portfolioShortlist.length}`);
    }

    const portfolioRanked = portfolioShortlist
      .map((candidate) => ({
        ...candidate,
        portfolioScore: portfolioScores.get(candidate.candidateKey) ?? -100,
      }))
      .sort((a, b) => {
        const scoreA = 0.50 * a.walkForwardScore + 0.20 * a.trainScore + 0.30 * a.portfolioScore;
        const scoreB = 0.50 * b.walkForwardScore + 0.20 * b.trainScore + 0.30 * b.portfolioScore;
        return scoreB - scoreA;
      });
    const finalists = portfolioRanked.slice(0, Math.min(3, request.finalistCount ?? 3));
    for (const finalist of finalists) {
      const [row] = await db.select().from(optimizerCandidates).where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.candidateKey, finalist.candidateKey))).limit(1);
      if (row) await db.update(optimizerCandidates).set({ diagnostics: { ...(row.diagnostics as Record<string, unknown>), finalistSelected: true } }).where(eq(optimizerCandidates.id, row.id));
    }
    const [finalTestPhase] = await db.update(optimizerRuns).set({ currentPhase: 'FINAL_TEST', heartbeatAt: new Date(), updatedAt: new Date() })
      .where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'RUNNING'))).returning({ id: optimizerRuns.id });
    if (!finalTestPhase) return;

    const [trialCountRow] = await db.select({ value: sql<number>`count(*)::int` }).from(optimizerCandidates).where(eq(optimizerCandidates.runId, runId));
    const actualTrials = Math.max(1, trialCountRow?.value ?? 1);
    let finalOrdinal = 0;
    for (const finalist of finalists) {
      const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
      if (!currentRun || currentRun.status !== 'RUNNING') return;
      const [existing] = await db.select().from(optimizerCandidates).where(and(
        eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.candidateKey, finalist.candidateKey),
      )).limit(1);
      if (!existing || existing.testMetrics !== null) continue;
      const started = Date.now();
      try {
        const testOutput = runBacktestOnDataset(dataset, {
          ...base,
          params: existing.paramsJson as BacktestRequest['params'],
          runWalkForward: false,
          multipleTestingTrials: actualTrials,
        });
        await db.update(optimizerCandidates).set({
          testMetrics: testOutput.testMetrics,
          errorMessage: null,
          diagnostics: {
            ...(existing.diagnostics as Record<string, unknown>),
            // Final TEST is authoritative for selected finalists. Mirror its
            // decision fields at top level for existing API/UI consumers.
            statisticalTests: testOutput.statisticalTests,
            confirmationChecklist: testOutput.confirmationChecklist,
            recommendedStatus: testOutput.recommendedStatus,
            isNegativeResult: testOutput.isNegativeResult,
            finalTestFailed: false,
            finalTest: {
              testTrades: testOutput.testMetrics.tradesCount,
              testNetReturnPct: testOutput.testMetrics.netReturnPct,
              testSharpe: testOutput.testMetrics.sharpeRatio,
              statisticalTests: testOutput.statisticalTests,
              confirmationChecklist: testOutput.confirmationChecklist,
              recommendedStatus: testOutput.recommendedStatus,
              researchOnly: base.strategyCode === 'H4',
              activationAllowed: false,
            },
          },
          elapsedMs: (existing.elapsedMs ?? 0) + Date.now() - started,
          completedAt: new Date(),
        }).where(eq(optimizerCandidates.id, existing.id));
      } catch (error) {
        await db.update(optimizerCandidates).set({
          errorMessage: `Final TEST: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000),
          diagnostics: { ...(existing.diagnostics as Record<string, unknown>), finalTestFailed: true },
        }).where(eq(optimizerCandidates.id, existing.id));
      }
      finalOrdinal++;
      await updateRunProgress(runId, `FINAL_TEST ${finalOrdinal}/${finalists.length}`);
    }

    const [beforeFinish] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!beforeFinish || beforeFinish.status !== 'RUNNING') return;
    await db.update(optimizerRuns).set({
      status: 'COMPLETED',
      currentPhase: 'COMPLETED',
      heartbeatAt: new Date(),
      updatedAt: new Date(),
      finishedAt: new Date(),
    }).where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'RUNNING')));
  } catch (error) {
    await db.update(optimizerRuns).set({
      status: 'FAILED',
      errorMessage: error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000),
      heartbeatAt: new Date(),
      updatedAt: new Date(),
    }).where(and(eq(optimizerRuns.id, runId), inArray(optimizerRuns.status, ['QUEUED', 'RUNNING'])));
  } finally {
    running.delete(runId);
    const [latest] = await db.select({ id: optimizerRuns.id })
      .from(optimizerRuns)
      .where(and(
        eq(optimizerRuns.id, runId),
        eq(optimizerRuns.status, 'QUEUED'),
        isNull(optimizerRuns.finishedAt),
      ))
      .limit(1);

    if (latest) void executeOptimizerRun(runId);
  }
}

export async function createOptimizerRun(input: OptimizerRunRequest, userUid: string) {
  const request = normalizeRequest(input);
  const runCode = `OPT-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const [run] = await db.insert(optimizerRuns).values({
    runCode,
    strategyCode: request.baseRequest.strategyCode,
    status: 'QUEUED',
    algorithmVersion: ALGORITHM_VERSION,
    requestJson: request,
    userUid,
  }).returning();
  void executeOptimizerRun(run.id);
  return run;
}

export async function resumeOptimizerRun(runId: number, userUid: string) {
  const resumed = await db.transaction(async (tx) => {
    const [run] = await tx.update(optimizerRuns).set({
      status: 'QUEUED', errorMessage: null, finishedAt: null, updatedAt: new Date(),
    }).where(and(
      eq(optimizerRuns.id, runId),
      eq(optimizerRuns.userUid, userUid),
      inArray(optimizerRuns.status, ['PAUSED', 'FAILED']),
    )).returning();
    if (!run) return null;
    await tx.update(optimizerCandidates).set({ status: 'PENDING', startedAt: null })
      .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.status, 'RUNNING')));
    return run;
  });
  if (resumed) void executeOptimizerRun(runId);
  return resumed;
}

export async function pauseOptimizerRun(runId: number, userUid: string) {
  const [run] = await db.update(optimizerRuns).set({ status: 'PAUSED', updatedAt: new Date() })
    .where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.userUid, userUid), inArray(optimizerRuns.status, ['QUEUED', 'RUNNING'])))
    .returning();
  return run ?? null;
}

export async function cancelOptimizerRun(runId: number, userUid: string) {
  const [run] = await db.update(optimizerRuns).set({ status: 'CANCELLED', finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.userUid, userUid), inArray(optimizerRuns.status, ['QUEUED', 'RUNNING', 'PAUSED'])))
    .returning();
  return run ?? null;
}

export async function getOptimizerRun(runId: number, userUid: string) {
  const [run] = await db.select().from(optimizerRuns)
    .where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.userUid, userUid))).limit(1);
  if (!run) return null;
  const candidates = await db.select().from(optimizerCandidates)
    .where(eq(optimizerCandidates.runId, runId))
    .orderBy(asc(optimizerCandidates.phase), asc(optimizerCandidates.ordinal));
  const now = Date.now();
  const elapsedMs = Math.max(0, now - run.createdAt.getTime());
  const completed = candidates.filter((candidate) => ['COMPLETED', 'EXCLUDED', 'FAILED'].includes(candidate.status)).length;
  const pending = candidates.filter((candidate) => candidate.status === 'PENDING').length;
  const request = run.requestJson as OptimizerRunRequest;
  const finalTestTotal = candidates.filter((candidate) => Boolean((candidate.diagnostics as { finalistSelected?: boolean }).finalistSelected)).length;
  const walkForwardSelected = candidates.filter((candidate) => Boolean((candidate.diagnostics as { walkForwardSelected?: boolean }).walkForwardSelected));
  const walkForwardCompleted = walkForwardSelected.filter((candidate) => Boolean((candidate.diagnostics as { walkForwardComplete?: boolean }).walkForwardComplete)).length;
  const finalTestCompleted = candidates.filter((candidate) => {
    const diagnostics = candidate.diagnostics as { finalTest?: unknown; finalTestFailed?: boolean };
    return Boolean(diagnostics.finalTest) || diagnostics.finalTestFailed === true;
  }).length;
  const recent = candidates.filter((candidate) => candidate.completedAt).slice(-30);
  const durations = recent.map((candidate) => candidate.elapsedMs ?? 0).filter((value) => value > 0);
  const throughput = durations.length ? 1000 / (durations.reduce((sum, value) => sum + value, 0) / durations.length) : 0;
  const screenRemaining = Math.max(0, candidates.length - completed);
  return {
    ...run,
    progress: {
      completed,
      total: candidates.length,
      pending,
      finalTestCompleted,
      finalTestTotal,
      walkForwardCompleted,
      walkForwardTotal: walkForwardSelected.length,
      screenCompleted: candidates.filter((candidate) => Boolean((candidate.diagnostics as { screenCompleted?: boolean }).screenCompleted)).length,
      percent: candidates.length ? Number((completed / candidates.length * 100).toFixed(1)) : 0,
      elapsedMs,
      candidatesPerSecond: Number(throughput.toFixed(3)),
      etaMs: run.currentPhase === 'SCREEN' && throughput > 0 ? Math.round(screenRemaining / throughput * 1000) : null,
    },
    candidates,
  };
}

export async function recoverOptimizerRuns() {
  const staleBefore = new Date(Date.now() - STALE_HEARTBEAT_MS);
  const stale = await db.select({ id: optimizerRuns.id }).from(optimizerRuns)
    .where(and(
      eq(optimizerRuns.status, 'RUNNING'),
      isNull(optimizerRuns.finishedAt),
      sql`(heartbeat_at is null or heartbeat_at < ${staleBefore})`,
    ));
  for (const run of stale) {
    const recovered = await db.transaction(async (tx) => {
      const [updated] = await tx.update(optimizerRuns).set({ status: 'QUEUED', updatedAt: new Date() })
        .where(and(
          eq(optimizerRuns.id, run.id),
          eq(optimizerRuns.status, 'RUNNING'),
          isNull(optimizerRuns.finishedAt),
          sql`(heartbeat_at is null or heartbeat_at < ${staleBefore})`,
        )).returning({ id: optimizerRuns.id });
      if (!updated) return false;
      await tx.update(optimizerCandidates).set({ status: 'PENDING', startedAt: null })
        .where(and(eq(optimizerCandidates.runId, run.id), eq(optimizerCandidates.status, 'RUNNING')));
      return true;
    });
    if (recovered) void executeOptimizerRun(run.id);
  }
  const queued = await db.select({ id: optimizerRuns.id }).from(optimizerRuns)
    .where(and(eq(optimizerRuns.status, 'QUEUED'), isNull(optimizerRuns.finishedAt)));
  for (const run of queued) void executeOptimizerRun(run.id);
}
