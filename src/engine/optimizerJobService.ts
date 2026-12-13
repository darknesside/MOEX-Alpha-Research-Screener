import crypto from 'node:crypto';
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
  generateRefinementCandidates,
  rankPortfolioTrainCandidates,
  scorePortfolioTrain,
  type OptimizerCandidate,
  type OptimizerCandidateScore,
} from './multidimensionalOptimizer.ts';
import type { BacktestRequest, BacktestOutput, PortfolioSimRequest } from '../types/quant.ts';

const ALGORITHM_VERSION = 'multidimensional-v1';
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
  const broad = input.broadCandidateCount ?? 10000;
  const refinement = input.refinementCandidateCount ?? 10000;
  const finalists = input.finalistCount ?? 25;
  if (!Number.isInteger(broad) || broad < 10 || broad > 25000 ||
      !Number.isInteger(refinement) || refinement < 0 || refinement > 25000 ||
      !Number.isInteger(finalists) || finalists < 1 || finalists > 100) {
    throw new Error('Лимиты: broad 10–25000, refinement 0–25000, finalists 1–100.');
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
    multipleTestingTrials: broad + refinement,
    marketImpactCoefficientBps: Number.isFinite(base.marketImpactCoefficientBps) ? Math.max(10, base.marketImpactCoefficientBps ?? 10) : 10,
  };
  return { baseRequest: fixedRequest, broadCandidateCount: broad, refinementCandidateCount: refinement, finalistCount: finalists };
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
  const score = scorePortfolioTrain({
    sharpeRatio: metrics.sharpeRatio,
    totalNetReturnPct: metrics.totalNetReturnPct,
    liquidationNetReturnPct: metrics.liquidationNetReturnPct,
    maxDrawdownPct: metrics.maxDrawdownPct,
  });
  return {
    score,
    sharpeRatio: metrics.sharpeRatio,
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

async function processPhase(runId: number, request: BacktestRequest, phase: 'BROAD' | 'REFINEMENT', dataset: Awaited<ReturnType<typeof loadMarketDataset>>) {
  const pending = await db.select().from(optimizerCandidates)
    .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, phase), eq(optimizerCandidates.status, 'PENDING')))
    .orderBy(asc(optimizerCandidates.ordinal));
  const scores: OptimizerCandidateScore[] = [];
  for (const row of pending) {
    const [currentRun] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!currentRun || currentRun.status === 'PAUSED' || currentRun.status === 'CANCELLED') break;
    const started = Date.now();
    const claimed = await db.transaction(async (tx) => {
      const [lockedRun] = await tx.select({ status: optimizerRuns.status }).from(optimizerRuns)
        .where(eq(optimizerRuns.id, runId)).for('update');
      if (!lockedRun || lockedRun.status !== 'RUNNING') return false;
      const [updated] = await tx.update(optimizerCandidates).set({ status: 'RUNNING', startedAt: new Date(), errorMessage: null })
        .where(and(eq(optimizerCandidates.id, row.id), eq(optimizerCandidates.status, 'PENDING'))).returning({ id: optimizerCandidates.id });
      if (updated) await tx.update(optimizerRuns).set({ currentPhase: phase, heartbeatAt: new Date(), updatedAt: new Date() }).where(eq(optimizerRuns.id, runId));
      return Boolean(updated);
    });
    if (!claimed) continue;
    try {
      // The search request ends at trainEndDate. The external TEST interval is not
      // present in this execution, so it cannot affect ranking or refinement.
      const trainOnly = buildOptimizerTrainRequest(request, row.paramsJson as BacktestRequest['params']);
      const output = runBacktestOnDataset(dataset, trainOnly);
      const metrics = candidateMetrics(output);
      const score = metrics.score;
      await db.update(optimizerCandidates).set({
        status: score.validFolds > 0 ? 'COMPLETED' : 'EXCLUDED',
        exclusionReason: score.validFolds > 0 ? null : 'NO_VALID_WALK_FORWARD_FOLDS',
        trainMetrics: metrics.train,
        walkForwardMetrics: metrics.walkForward,
        diagnostics: { ...metrics.diagnostics, score },
        elapsedMs: Date.now() - started,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, row.id));
      scores.push({ candidateKey: row.candidateKey, trainScore: score.trainScore, walkForwardScore: score.walkForwardScore });
    } catch (error) {
      await db.update(optimizerCandidates).set({
        status: 'FAILED',
        errorMessage: error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000),
        elapsedMs: Date.now() - started,
        completedAt: new Date(),
      }).where(eq(optimizerCandidates.id, row.id));
    }
    await updateRunProgress(runId, phase);
  }
  return scores;
}

export async function executeOptimizerRun(runId: number): Promise<void> {
  if (running.has(runId)) return;
  running.add(runId);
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
    const broad = generateBroadOptimizerCandidates(base.strategyCode, base.params, request.broadCandidateCount ?? 10000);
    await persistCandidates(runId, broad);
    await updateRunProgress(runId, 'BROAD');
    await processPhase(runId, base, 'BROAD', dataset);
    const [afterBroad] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!afterBroad || afterBroad.status !== 'RUNNING') return;

    const broadRows = await db.select().from(optimizerCandidates)
      .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, 'BROAD'), eq(optimizerCandidates.status, 'COMPLETED')))
      .orderBy(asc(optimizerCandidates.ordinal));
    const broadCandidates: OptimizerCandidate[] = broadRows.map((row) => ({
      candidateKey: row.candidateKey,
      ordinal: row.ordinal,
      phase: 'BROAD',
      params: row.paramsJson as BacktestRequest['params'],
    }));
    const savedScores: OptimizerCandidateScore[] = broadRows.map((row) => {
      const diagnostic = row.diagnostics as { score?: { trainScore?: number; walkForwardScore?: number } };
      return {
        candidateKey: row.candidateKey,
        trainScore: Number(diagnostic.score?.trainScore ?? (row.trainMetrics as { sharpeRatio?: number } | null)?.sharpeRatio ?? -10),
        walkForwardScore: Number(diagnostic.score?.walkForwardScore ?? -10),
      };
    });
    if ((request.refinementCandidateCount ?? 0) > 0) {
      // Refinement is deterministic from the complete persisted broad score set;
      // repeating this after interruption only inserts missing candidate keys.
      const refinement = generateRefinementCandidates(
        base.strategyCode, base.params, savedScores,
        broadCandidates, request.refinementCandidateCount ?? 500,
      );
      await persistCandidates(runId, refinement);
      await updateRunProgress(runId, 'REFINEMENT');
    }
    const refinementScores = await processPhase(runId, base, 'REFINEMENT', dataset);
    const completedRefinementRows = await db.select().from(optimizerCandidates)
      .where(and(eq(optimizerCandidates.runId, runId), eq(optimizerCandidates.phase, 'REFINEMENT'), eq(optimizerCandidates.status, 'COMPLETED')));
    const persistedRefinementScores: OptimizerCandidateScore[] = completedRefinementRows.map((row) => {
      const diagnostic = row.diagnostics as { score?: { trainScore?: number; walkForwardScore?: number } };
      return { candidateKey: row.candidateKey, trainScore: Number(diagnostic.score?.trainScore ?? (row.trainMetrics as { sharpeRatio?: number } | null)?.sharpeRatio ?? -10), walkForwardScore: Number(diagnostic.score?.walkForwardScore ?? -10) };
    });
    const [afterRefinement] = await db.select({ status: optimizerRuns.status }).from(optimizerRuns).where(eq(optimizerRuns.id, runId)).limit(1);
    if (!afterRefinement || afterRefinement.status !== 'RUNNING') return;
    const allScored = [...savedScores, ...persistedRefinementScores]
      .filter((score) => score.walkForwardScore > -9)
      .sort((a, b) => (b.walkForwardScore * 0.6 + b.trainScore * 0.4) - (a.walkForwardScore * 0.6 + a.trainScore * 0.4));

    // Expensive portfolio simulation is deliberately limited to a small shortlist,
    // never to all 20k broad/refinement candidates.
    const portfolioShortlistSize = Math.min(200, Math.max(50, (request.finalistCount ?? 25) * 4));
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
        try {
          portfolioTrain = evaluatePortfolioTrain(dataset, base, row.paramsJson as BacktestRequest['params']);
          await db.update(optimizerCandidates).set({
            diagnostics: { ...diagnostics, portfolioTrain, portfolioTrainError: null },
            elapsedMs: (row.elapsedMs ?? 0) + Date.now() - started,
            completedAt: new Date(),
          }).where(eq(optimizerCandidates.id, row.id));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // A single pathological candidate must not abort the complete optimizer run.
          // No successful metric is cached, so a resumed run can retry this candidate.
          await db.update(optimizerCandidates).set({
            diagnostics: { ...diagnostics, portfolioTrainError: message.slice(0, 2000) },
            elapsedMs: (row.elapsedMs ?? 0) + Date.now() - started,
            completedAt: new Date(),
          }).where(eq(optimizerCandidates.id, row.id));
        }
      }
      if (portfolioTrain) portfolioScores.set(candidate.candidateKey, portfolioTrain.score);
      portfolioOrdinal++;
      await updateRunProgress(runId, `PORTFOLIO_TRAIN ${portfolioOrdinal}/${portfolioShortlist.length}`);
    }

    const portfolioRanked = rankPortfolioTrainCandidates(portfolioShortlist
      .filter((candidate) => portfolioScores.has(candidate.candidateKey))
      .map((candidate) => ({
        ...candidate,
        portfolioScore: portfolioScores.get(candidate.candidateKey)!,
      })));
    const finalists = portfolioRanked.slice(0, request.finalistCount ?? 25);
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
  const finalTestCompleted = candidates.filter((candidate) => {
    const diagnostics = candidate.diagnostics as { finalTest?: unknown; finalTestFailed?: boolean };
    return Boolean(diagnostics.finalTest) || diagnostics.finalTestFailed === true;
  }).length;
  const recent = candidates.filter((candidate) => candidate.completedAt).slice(-30);
  const durations = recent.map((candidate) => candidate.elapsedMs ?? 0).filter((value) => value > 0);
  const throughput = durations.length ? 1000 / (durations.reduce((sum, value) => sum + value, 0) / durations.length) : 0;
  const remaining = Math.max(0, candidates.length - completed) + Math.max(0, finalTestTotal - finalTestCompleted);
  return {
    ...run,
    progress: {
      completed,
      total: candidates.length,
      pending,
      finalTestCompleted,
      finalTestTotal,
      percent: candidates.length ? Number((completed / candidates.length * 100).toFixed(1)) : 0,
      elapsedMs,
      candidatesPerSecond: Number(throughput.toFixed(3)),
      etaMs: throughput > 0 ? Math.round(remaining / throughput * 1000) : null,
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
