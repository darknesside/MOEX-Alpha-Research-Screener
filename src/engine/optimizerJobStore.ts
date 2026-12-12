/**
 * Durable PostgreSQL storage for resumable multidimensional optimizer jobs.
 * Candidate execution is deliberately kept outside this module; this layer owns
 * idempotent enqueueing, leases, heartbeats, and recovery after process restarts.
 */
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { optimizerCandidates, optimizerRuns } from '../db/schema.ts';
import type { OptimizerCandidate } from './multidimensionalOptimizer.ts';

export interface CreateOptimizerRunInput {
  runCode: string;
  strategyCode: string;
  algorithmVersion: string;
  request: Record<string, unknown>;
  userUid: string;
  candidates: OptimizerCandidate[];
}

export interface OptimizerCandidateResult {
  status: 'COMPLETED' | 'EXCLUDED' | 'FAILED';
  trainMetrics?: Record<string, unknown> | null;
  walkForwardMetrics?: Record<string, unknown> | null;
  testMetrics?: Record<string, unknown> | null;
  diagnostics?: Record<string, unknown>;
  exclusionReason?: string | null;
  errorMessage?: string | null;
  elapsedMs?: number | null;
}

/** Creates a run and its initial candidate journal in one transaction. */
export async function createOptimizerRun(input: CreateOptimizerRunInput) {
  if (!input.candidates.length) throw new Error('Нельзя создать пустое задание оптимизатора.');
  if (input.candidates.length > 10_000) throw new Error('Слишком много кандидатов в одном задании.');

  return db.transaction(async (tx) => {
    const [run] = await tx.insert(optimizerRuns).values({
      runCode: input.runCode,
      strategyCode: input.strategyCode,
      status: 'QUEUED',
      algorithmVersion: input.algorithmVersion,
      requestJson: input.request,
      totalCandidates: input.candidates.length,
      completedCandidates: 0,
      currentPhase: input.candidates[0]?.phase ?? 'QUEUED',
      userUid: input.userUid,
      updatedAt: new Date(),
    }).returning();

    // Batches keep SQL statements below PostgreSQL's parameter limit.
    for (let offset = 0; offset < input.candidates.length; offset += 250) {
      const batch = input.candidates.slice(offset, offset + 250);
      await tx.insert(optimizerCandidates).values(batch.map((candidate) => ({
        runId: run.id,
        candidateKey: candidate.candidateKey,
        ordinal: candidate.ordinal + offset,
        phase: candidate.phase,
        status: 'PENDING',
        paramsJson: candidate.params,
        diagnostics: {},
      })));
    }
    return run;
  });
}

/** Claims one pending candidate with SKIP LOCKED, safe across multiple workers. */
export async function claimNextOptimizerCandidate(runId: number) {
  return db.transaction(async (tx) => {
    const [run] = await tx.select({ status: optimizerRuns.status })
      .from(optimizerRuns)
      .where(eq(optimizerRuns.id, runId))
      .for('update');
    if (!run || !['QUEUED', 'RUNNING'].includes(run.status)) return null;

    const [candidate] = await tx.select()
      .from(optimizerCandidates)
      .where(and(
        eq(optimizerCandidates.runId, runId),
        eq(optimizerCandidates.status, 'PENDING'),
      ))
      .orderBy(asc(optimizerCandidates.ordinal))
      .limit(1)
      .for('update', { skipLocked: true });

    if (!candidate) return null;
    const now = new Date();
    const [claimed] = await tx.update(optimizerCandidates)
      .set({ status: 'RUNNING', startedAt: now, completedAt: null, errorMessage: null })
      .where(eq(optimizerCandidates.id, candidate.id))
      .returning();

    await tx.update(optimizerRuns).set({
      status: 'RUNNING',
      currentPhase: candidate.phase,
      heartbeatAt: now,
      updatedAt: now,
      errorMessage: null,
    }).where(and(
      eq(optimizerRuns.id, runId),
      sql`${optimizerRuns.status} NOT IN ('CANCELLED', 'COMPLETED', 'FAILED')`,
    ));
    return claimed ?? null;
  });
}

/** Persists every outcome, including losses, exclusions, and execution failures. */
export async function finishOptimizerCandidate(
  candidateId: number,
  result: OptimizerCandidateResult,
) {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [candidate] = await tx.update(optimizerCandidates).set({
      status: result.status,
      trainMetrics: result.trainMetrics ?? null,
      walkForwardMetrics: result.walkForwardMetrics ?? null,
      testMetrics: result.testMetrics ?? null,
      diagnostics: result.diagnostics ?? {},
      exclusionReason: result.exclusionReason ?? null,
      errorMessage: result.errorMessage ?? null,
      elapsedMs: result.elapsedMs ?? null,
      completedAt: now,
    }).where(and(
      eq(optimizerCandidates.id, candidateId),
      eq(optimizerCandidates.status, 'RUNNING'),
    )).returning({ runId: optimizerCandidates.runId });

    if (!candidate) return false;
    await tx.update(optimizerRuns).set({
      completedCandidates: sql`${optimizerRuns.completedCandidates} + 1`,
      heartbeatAt: now,
      updatedAt: now,
    }).where(eq(optimizerRuns.id, candidate.runId));
    return true;
  });
}

/** A crashed worker's lease is returned to PENDING; completed work is untouched. */
export async function recoverStaleOptimizerRuns(staleAfterMs = 90_000) {
  const cutoff = new Date(Date.now() - Math.max(10_000, staleAfterMs));
  return db.transaction(async (tx) => {
    const staleRuns = await tx.select({ id: optimizerRuns.id })
      .from(optimizerRuns)
      .where(and(
        eq(optimizerRuns.status, 'RUNNING'),
        lt(optimizerRuns.heartbeatAt, cutoff),
      ));

    if (!staleRuns.length) return 0;
    const ids = staleRuns.map((run) => run.id);
    for (const id of ids) {
      await tx.update(optimizerCandidates).set({
        status: 'PENDING',
        startedAt: null,
        errorMessage: null,
      }).where(and(
        eq(optimizerCandidates.runId, id),
        eq(optimizerCandidates.status, 'RUNNING'),
      ));
      await tx.update(optimizerRuns).set({
        status: 'PAUSED',
        currentPhase: 'PAUSED',
        heartbeatAt: null,
        updatedAt: new Date(),
        errorMessage: 'Рабочий процесс прерван; незавершённые кандидаты возвращены в очередь.',
      }).where(eq(optimizerRuns.id, id));
    }
    return ids.length;
  });
}

/** Resuming is idempotent and never resets completed candidate results. */
export async function resumeOptimizerRun(runId: number, userUid: string) {
  const [run] = await db.update(optimizerRuns).set({
    status: 'QUEUED',
    currentPhase: 'QUEUED',
    heartbeatAt: new Date(),
    updatedAt: new Date(),
    errorMessage: null,
    finishedAt: null,
  }).where(and(
    eq(optimizerRuns.id, runId),
    eq(optimizerRuns.userUid, userUid),
    eq(optimizerRuns.status, 'PAUSED'),
  )).returning();
  return run ?? null;
}

export async function setOptimizerRunStatus(
  runId: number,
  userUid: string,
  status: 'PAUSED' | 'CANCELLED',
) {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [run] = await tx.update(optimizerRuns).set({
      status,
      currentPhase: status,
      heartbeatAt: now,
      updatedAt: now,
      ...(status === 'CANCELLED' ? { finishedAt: now } : {}),
    }).where(and(
      eq(optimizerRuns.id, runId),
      eq(optimizerRuns.userUid, userUid),
      sql`${optimizerRuns.status} IN ('QUEUED', 'RUNNING', 'PAUSED')`,
    )).returning();

    if (!run) return null;
    if (status === 'PAUSED') {
      // A paused job must not strand an in-flight lease; it will be reclaimed on resume.
      await tx.update(optimizerCandidates).set({
        status: 'PENDING',
        startedAt: null,
        errorMessage: null,
      }).where(and(
        eq(optimizerCandidates.runId, runId),
        eq(optimizerCandidates.status, 'RUNNING'),
      ));
    }
    return run;
  });
}

/** Recomputes terminal state from durable candidate rows after the final candidate. */
export async function finalizeOptimizerRun(runId: number) {
  const [pending] = await db.select({ count: sql<number>`count(*)::int` })
    .from(optimizerCandidates)
    .where(and(
      eq(optimizerCandidates.runId, runId),
      sql`${optimizerCandidates.status} IN ('PENDING', 'RUNNING')`,
    ));
  if ((pending?.count ?? 0) > 0) return false;

  const [failed] = await db.select({ count: sql<number>`count(*)::int` })
    .from(optimizerCandidates)
    .where(and(
      eq(optimizerCandidates.runId, runId),
      eq(optimizerCandidates.status, 'FAILED'),
    ));
  const now = new Date();
  await db.update(optimizerRuns).set({
    status: 'COMPLETED',
    currentPhase: 'DONE',
    heartbeatAt: now,
    updatedAt: now,
    finishedAt: now,
  }).where(and(
    eq(optimizerRuns.id, runId),
    sql`${optimizerRuns.status} NOT IN ('CANCELLED', 'PAUSED')`,
  ));
  return true;
}
