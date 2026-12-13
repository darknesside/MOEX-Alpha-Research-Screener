import crypto from 'node:crypto';
import { availableParallelism } from 'node:os';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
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
import type { BacktestRequest, BacktestOutput, BacktestMetrics } from '../types/quant.ts';
import { OptimizerWorkerPool } from './optimizerWorkerPool.ts';

const ALGORITHM_VERSION = 'staged-screen-wf-workers-v3';
const STALE_HEARTBEAT_MS = 90_000;
const running = new Set<number>();

export interface OptimizerRunRequest {
  baseRequest: BacktestRequest;
  broadCandidateCount?: number;
  refinementCandidateCount?: number;
  finalistCount?: number;
  workerCount?: number;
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
  const workerCount = input.workerCount ?? Math.min(8, Math.max(1, availableParallelism() - 2));
  if (!Number.isInteger(broad) || broad < 10 || broad > 500 ||
      refinement !== 0 ||
      !Number.isInteger(finalists) || finalists < 1 || finalists > 3 ||
      !Number.isInteger(workerCount) || workerCount < 1 || workerCount > 8) {
    throw new Error('Лимиты staged optimizer: broad 10–500, refinement 0, finalists 1–3, workers 1–8.');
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
  return { baseRequest: fixedRequest, broadCandidateCount: broad, refinementCandidateCount: 0, finalistCount: finalists, workerCount };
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

function screeningScore(train: BacktestMetrics) {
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

async function processScreeningPhase(
  runId: number,
  request: BacktestRequest,
  pool: OptimizerWorkerPool,
) {
  const pending = await db.select().from(optimizerCandidates)
    .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, 'BROAD'), eq(optimizerCandidates.status, 'PENDING')))
    .orderBy(asc(optimizerCandidates.ordinal));

  for (let offset = 0; offset < pending.length; offset += pool.size) {
    const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!currentRun || currentRun.status !== 'RUNNING') break;

    const claimedRows: typeof pending = [];
    for (const row of pending.slice(offset, offset + pool.size)) {
      const claimed = await db.transaction(async (tx) => {
        const [lockedRun] = await tx.select({ status: optimizerRuns.status }).from(optimizerRuns)
          .where(eq(optimizerRuns.id, runId)).for('update');
        if (!lockedRun || lockedRun.status !== 'RUNNING') return false;
        const [updated] = await tx.update(optimizerCandidates).set({ status: 'RUNNING', startedAt: new Date(), errorMessage: null })
          .where(and(eq(optimizerCandidates.id, row.id), eq(optimizerCandidates.status, 'PENDING')))
          .returning({ id: optimizerCandidates.id });
        return Boolean(updated);
      });
      if (claimed) claimedRows.push(row);
    }
    if (!claimedRows.length) continue;

    const outcomes = await Promise.all(claimedRows.map(async (row) => {
      const started = Date.now();
      try {
        const result = await pool.run<{
          instrumentsCount: number;
          tradesCount: number;
          trainMetrics: BacktestMetrics;
        }>('SCREEN', { request, params: row.paramsJson as BacktestRequest['params'] });
        return { row, result, elapsedMs: Date.now() - started, error: null as string | null };
      } catch (error) {
        return {
          row,
          result: null,
          elapsedMs: Date.now() - started,
          error: error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000),
        };
      }
    }));

    for (const outcome of outcomes) {
      if (outcome.error || !outcome.result) {
        await db.update(optimizerCandidates).set({
          status: 'FAILED',
          errorMessage: outcome.error ?? 'Worker returned no result.',
          elapsedMs: outcome.elapsedMs,
          completedAt: new Date(),
        }).where(eq(optimizerCandidates.id, outcome.row.id));
        continue;
      }
      const score = screeningScore(outcome.result.trainMetrics);
      const enoughTrades = outcome.result.trainMetrics.tradesCount >= 5;
      await db.update(optimizerCandidates).set({
        status: enoughTrades ? 'COMPLETED' : 'EXCLUDED',
        exclusionReason: enoughTrades ? null : 'INSUFFICIENT_TRAIN_TRADES_FOR_SCREEN',
        trainMetrics: outcome.result.trainMetrics,
        walkForwardMetrics: [],
        diagnostics: {
          instrumentsCount: outcome.result.instrumentsCount,
          tradesCount: outcome.result.tradesCount,
          score,
          screenScore: score.screenScore,
          screenCompleted: true,
        },
        elapsedMs: outcome.elapsedMs,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, outcome.row.id));
    }
    await updateRunProgress(runId, 'SCREEN');
  }
}

async function evaluateWalkForwardShortlist(
  runId: number,
  request: BacktestRequest,
  pool: OptimizerWorkerPool,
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

  for (const row of shortlist) {
    const diagnostics = (row.diagnostics ?? {}) as Record<string, unknown>;
    await db.update(optimizerCandidates).set({
      diagnostics: { ...diagnostics, walkForwardSelected: true },
    }).where(eq(optimizerCandidates.id, row.id));
  }

  for (let offset = 0; offset < shortlist.length; offset += pool.size) {
    const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!currentRun || currentRun.status !== 'RUNNING') break;
    const batch = shortlist.slice(offset, offset + pool.size);
    const tasks = batch.filter((row) => {
      const diagnostics = (row.diagnostics ?? {}) as Record<string, unknown>;
      if (diagnostics.walkForwardComplete === true) {
        const saved = diagnostics.score as ReturnType<typeof candidateScore> | undefined;
        if (saved && saved.validFolds > 0) scored.push({
          candidateKey: row.candidateKey,
          trainScore: saved.trainScore,
          walkForwardScore: saved.walkForwardScore,
        });
        return false;
      }
      return true;
    });

    await db.update(optimizerRuns).set({
      currentPhase: `WALK_FORWARD ${Math.min(offset + 1, shortlist.length)}/${shortlist.length}`,
      heartbeatAt: new Date(),
      updatedAt: new Date(),
    }).where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'RUNNING')));

    const outcomes = await Promise.all(tasks.map(async (row) => {
      const started = Date.now();
      try {
        const output = await pool.run<Partial<BacktestOutput>>('WALK_FORWARD', {
          request,
          params: row.paramsJson as BacktestRequest['params'],
        });
        const metrics = candidateMetrics(output as BacktestOutput);
        return { row, metrics, elapsedMs: Date.now() - started, error: null as string | null };
      } catch (error) {
        return {
          row,
          metrics: null,
          elapsedMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }));

    for (const outcome of outcomes) {
      if (outcome.error || !outcome.metrics) {
        await db.update(optimizerCandidates).set({
          status: 'FAILED',
          errorMessage: `Walk-Forward: ${outcome.error ?? 'Worker returned no result.'}`.slice(0, 2000),
          elapsedMs: (outcome.row.elapsedMs ?? 0) + outcome.elapsedMs,
          completedAt: new Date(),
        }).where(eq(optimizerCandidates.id, outcome.row.id));
        continue;
      }
      const metrics = outcome.metrics;
      const score = metrics.score;
      const diagnostics = (outcome.row.diagnostics ?? {}) as Record<string, unknown>;
      await db.update(optimizerCandidates).set({
        status: score.validFolds > 0 ? 'COMPLETED' : 'EXCLUDED',
        exclusionReason: score.validFolds > 0 ? null : 'NO_VALID_WALK_FORWARD_FOLDS',
        trainMetrics: metrics.train,
        walkForwardMetrics: metrics.walkForward,
        diagnostics: {
          ...metrics.diagnostics,
          screenScore: Number(diagnostics.screenScore ?? (diagnostics.score as { screenScore?: number } | undefined)?.screenScore ?? -100),
          score: { ...score, stage: 'WALK_FORWARD' },
          screenCompleted: true,
          walkForwardSelected: true,
          walkForwardComplete: true,
        },
        elapsedMs: (outcome.row.elapsedMs ?? 0) + outcome.elapsedMs,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, outcome.row.id));
      if (score.validFolds > 0) scored.push({
        candidateKey: outcome.row.candidateKey,
        trainScore: score.trainScore,
        walkForwardScore: score.walkForwardScore,
      });
    }
    await updateRunProgress(runId, `WALK_FORWARD ${Math.min(offset + batch.length, shortlist.length)}/${shortlist.length}`);
  }
  return scored;
}

export async function executeOptimizerRun(runId: number): Promise<void> {
  if (running.has(runId)) return;
  running.add(runId);
  let workerPool: OptimizerWorkerPool | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const [run] = await db.select().from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!run || ['CANCELLED', 'COMPLETED'].includes(run.status)) return;
    if (run.status === 'PAUSED') return;
    const request = run.requestJson as OptimizerRunRequest;
    const base = request.baseRequest;
    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    const [startedRun] = await db.update(optimizerRuns).set({ status: 'RUNNING', errorMessage: null, heartbeatAt: new Date(), updatedAt: new Date() })
      .where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'QUEUED')))
      .returning({ id: optimizerRuns.id });
    if (!startedRun) return;

    // Regenerate the deterministic broad set on every resume. Upsert-by-key fills
    // any batch that may have been interrupted without touching completed outcomes.
    workerPool = new OptimizerWorkerPool(dataset, request.workerCount ?? Math.min(8, Math.max(1, availableParallelism() - 2)));
    await workerPool.ready();
    heartbeatTimer = setInterval(() => {
      void db.update(optimizerRuns).set({ heartbeatAt: new Date(), updatedAt: new Date() })
        .where(and(eq(optimizerRuns.id, runId), eq(optimizerRuns.status, 'RUNNING')))
        .catch((error) => console.warn('Optimizer heartbeat update failed:', error));
    }, 30_000);
    heartbeatTimer.unref?.();

    const broad = generateBroadOptimizerCandidates(base.strategyCode, base.params, request.broadCandidateCount ?? 150);
    await persistCandidates(runId, broad);
    await updateRunProgress(runId, 'SCREEN');
    await processScreeningPhase(runId, base, workerPool);
    const [afterScreen] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!afterScreen || afterScreen.status !== 'RUNNING') return;

    const broadRows = await db.select().from(optimizerCandidates)
      .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, 'BROAD')))
      .orderBy(asc(optimizerCandidates.ordinal));
    const allScored = await evaluateWalkForwardShortlist(runId, base, workerPool, broadRows);
    const [afterWalkForward] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!afterWalkForward || afterWalkForward.status !== 'RUNNING') return;
    allScored.sort((a, b) => (b.walkForwardScore * 0.6 + b.trainScore * 0.4) - (a.walkForwardScore * 0.6 + a.trainScore * 0.4));

    // Portfolio simulations are limited to at most five TRAIN-only finalists.
    const portfolioShortlistSize = Math.min(5, Math.max(3, (request.finalistCount ?? 3) + 2));
    const portfolioShortlist = allScored.slice(0, portfolioShortlistSize);
    const portfolioScores = new Map<string, number>();
    const portfolioRows: Array<{ candidateKey: string; row: typeof optimizerCandidates.$inferSelect; diagnostics: Record<string, unknown> }> = [];
    for (const candidate of portfolioShortlist) {
      const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
      if (!currentRun || currentRun.status !== 'RUNNING') return;
      const [row] = await db.select().from(optimizerCandidates).where(and(
        eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.candidateKey, candidate.candidateKey),
      )).limit(1);
      if (!row) continue;
      const diagnostics = (row.diagnostics ?? {}) as Record<string, unknown>;
      const saved = diagnostics.portfolioTrain as { score?: number } | undefined;
      if (saved && Number.isFinite(saved.score)) portfolioScores.set(candidate.candidateKey, saved.score);
      else portfolioRows.push({ candidateKey: candidate.candidateKey, row, diagnostics });
    }

    const portfolioOutcomes = await Promise.all(portfolioRows.map(async (item) => {
      const started = Date.now();
      try {
        const result = await workerPool!.run<{ score: number }>('PORTFOLIO_TRAIN', {
          request: base,
          params: item.row.paramsJson as BacktestRequest['params'],
        });
        return { ...item, result, elapsedMs: Date.now() - started, error: null as string | null };
      } catch (error) {
        return {
          ...item,
          result: null,
          elapsedMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }));
    for (let index = 0; index < portfolioOutcomes.length; index++) {
      const outcome = portfolioOutcomes[index];
      if (outcome.error || !outcome.result) {
        await db.update(optimizerCandidates).set({
          errorMessage: `Portfolio TRAIN: ${outcome.error ?? 'Worker returned no result.'}`.slice(0, 2000),
        }).where(eq(optimizerCandidates.id, outcome.row.id));
      } else {
        await db.update(optimizerCandidates).set({
          diagnostics: { ...outcome.diagnostics, portfolioTrain: outcome.result },
          elapsedMs: (outcome.row.elapsedMs ?? 0) + outcome.elapsedMs,
          completedAt: new Date(),
        }).where(eq(optimizerCandidates.id, outcome.row.id));
        portfolioScores.set(outcome.candidateKey, outcome.result.score);
      }
      await updateRunProgress(runId, `PORTFOLIO_TRAIN ${index + 1}/${portfolioRows.length}`);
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
    const finalTestTasks: Array<{ finalist: typeof finalists[number]; row: typeof optimizerCandidates.$inferSelect }> = [];
    for (const finalist of finalists) {
      const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
      if (!currentRun || currentRun.status !== 'RUNNING') return;
      const [existing] = await db.select().from(optimizerCandidates).where(and(
        eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.candidateKey, finalist.candidateKey),
      )).limit(1);
      if (existing && existing.testMetrics === null) finalTestTasks.push({ finalist, row: existing });
    }

    const finalOutcomes = await Promise.all(finalTestTasks.map(async (item) => {
      const started = Date.now();
      try {
        const testOutput = await workerPool!.run<{
          testMetrics: BacktestOutput['testMetrics'];
          statisticalTests: BacktestOutput['statisticalTests'];
          confirmationChecklist: BacktestOutput['confirmationChecklist'];
          recommendedStatus: BacktestOutput['recommendedStatus'];
          isNegativeResult: boolean;
        }>('FINAL_TEST', {
          request: base,
          params: item.row.paramsJson as BacktestRequest['params'],
          multipleTestingTrials: actualTrials,
        });
        return { ...item, testOutput, elapsedMs: Date.now() - started, error: null as string | null };
      } catch (error) {
        return {
          ...item,
          testOutput: null,
          elapsedMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }));

    for (let index = 0; index < finalOutcomes.length; index++) {
      const outcome = finalOutcomes[index];
      if (outcome.error || !outcome.testOutput) {
        await db.update(optimizerCandidates).set({
          errorMessage: `Final TEST: ${outcome.error ?? 'Worker returned no result.'}`.slice(0, 2000),
          diagnostics: { ...(outcome.row.diagnostics as Record<string, unknown>), finalTestFailed: true },
          elapsedMs: (outcome.row.elapsedMs ?? 0) + outcome.elapsedMs,
        }).where(eq(optimizerCandidates.id, outcome.row.id));
      } else {
        const testOutput = outcome.testOutput;
        await db.update(optimizerCandidates).set({
          testMetrics: testOutput.testMetrics,
          errorMessage: null,
          diagnostics: {
            ...(outcome.row.diagnostics as Record<string, unknown>),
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
          elapsedMs: (outcome.row.elapsedMs ?? 0) + outcome.elapsedMs,
          completedAt: new Date(),
        }).where(eq(optimizerCandidates.id, outcome.row.id));
      }
      await updateRunProgress(runId, `FINAL_TEST ${index + 1}/${finalTestTasks.length}`);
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
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (workerPool) await workerPool.close();
    running.delete(runId);
    const [latest] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (latest?.status === 'QUEUED') void executeOptimizerRun(runId);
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
    .where(and(eq(optimizerRuns.status, 'RUNNING'), sql`heartbeat_at is null or heartbeat_at < ${staleBefore}`));
  for (const run of stale) {
    const recovered = await db.transaction(async (tx) => {
      const [updated] = await tx.update(optimizerRuns).set({ status: 'QUEUED', updatedAt: new Date() })
        .where(and(
          eq(optimizerRuns.id, run.id),
          eq(optimizerRuns.status, 'RUNNING'),
          sql`heartbeat_at is null or heartbeat_at < ${staleBefore}`,
        )).returning({ id: optimizerRuns.id });
      if (!updated) return false;
      await tx.update(optimizerCandidates).set({ status: 'PENDING', startedAt: null })
        .where(and(eq(optimizerCandidates.runId, run.id), eq(optimizerCandidates.status, 'RUNNING')));
      return true;
    });
    if (recovered) void executeOptimizerRun(run.id);
  }
  const queued = await db.select({ id: optimizerRuns.id }).from(optimizerRuns).where(eq(optimizerRuns.status, 'QUEUED'));
  for (const run of queued) void executeOptimizerRun(run.id);
}
