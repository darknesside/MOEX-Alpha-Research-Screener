/**
 * @file HTTP-╤Б╨╡╤А╨▓╨╡╤А Express + Vite SSR/SPA ╨╜╨░ ╨┐╨╛╤А╤В╤Г 3000:
 * REST API ╤Б╨║╤А╨╕╨╜╨╡╤А╨░, ╨▒╤Н╨║╤В╨╡╤Б╤В╨╛╨▓, 2D Grid-Search ╨╛╨┐╤В╨╕╨╝╨╕╨╖╨░╤В╨╛╤А╨░, ╨┐╨╛╤А╤В╤Д╨╡╨╗╤М╨╜╨╛╨│╨╛ ╤Б╨╕╨╝╤Г╨╗╤П╤В╨╛╤А╨░,
 * ╨╢╤Г╤А╨╜╨░╨╗╨░ ╨▒╤Г╨╝╨░╨╢╨╜╤Л╤Е ╤Б╨┤╨╡╨╗╨╛╨║, ╨░╤Г╨┤╨╕╤В╨░ ╨┤╨░╨╜╨╜╤Л╤Е, ╨║╤Н╤И╨░ ╨▓ ╨┐╨░╨╝╤П╤В╨╕, ╨┐╨╗╨░╨╜╨╕╤А╨╛╨▓╤Й╨╕╨║╨░ EOD ╨╕ Telegram-╤Г╨▓╨╡╨┤╨╛╨╝╨╗╨╡╨╜╨╕╨╣.
 */
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, count, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import { runDatabaseMigrations } from './src/db/migrate.ts';
import {
  alertSettings,
  corporateEvents,
  dataSources,
  ingestionLogs,
  instruments,
  marketBars,
  paperTrades,
  pitFinancials,
  portfolioSimulations,
  researchExperiments,
  screenerSignals,
  strategies,
  strategyStatusHistory,
} from './src/db/schema.ts';
import { WorkspaceRequest, attachWorkspace } from './src/middleware/workspace.ts';
import {
  ensureMarketRepositorySeeded,
  runFullDataQualityAudit,
  syncFullHistoricalDataFromMoex,
  syncLatestFromMoexIss,
} from './src/engine/dataCollector.ts';
import {
  calcTradeExecutionCosts,
  computeTradeBorrowFraction,
  computeTradeGrossReturnRatio,
  getPairPrimaryLegDirection,
  validatePairTradeEntry,
  resolveTradePnlQuality,
  validateH1PairPriceMovement,
} from './src/engine/tradeAccounting.ts';
import {
  getKeyRateForDate,
  getMarketCacheStatus,
  loadMarketDataset,
  updateCachedStrategyLifecycle,
} from './src/engine/marketCache.ts';
import {
  hashBacktestParams,
  runBacktestOnDataset,
  runGridSearchOptimization,
} from './src/engine/backtestEngine.ts';
import { runPortfolioSimulation } from './src/engine/portfolioSimulator.ts';
import { hasCompleteOosEvidence } from './src/engine/oosEvidence.ts';
import {
  buildTelegramDigestText,
  canTransitionStrategyStatus,
  getSignalDetailPayload,
  refreshDailyScreener,
} from './src/engine/screenerService.ts';
import {
  getSchedulerStatus,
  runSchedulerCycleNow,
  startDailyScheduler,
  updateSchedulerConfig,
} from './src/engine/schedulerService.ts';
import { getBrokerTariff } from './src/engine/brokerTariffs.ts';
import { nextMoexTradingDay } from './src/engine/moexCalendar.ts';
import { fetchAllowlistedText } from './src/engine/moexClient.ts';
import { BacktestRequest, GridSearchRequest, PortfolioSimRequest } from './src/types/quant.ts';
import { getAutoDataSyncStatus, runAutoDataSyncCheck, startAutoDataSync } from './src/engine/dataSyncService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

// ╨Я╤А╨╛╨▓╨╡╤А╨║╨░ ╨┤╨╛╤Б╤В╤Г╨┐╨╜╨╛╤Б╤В╨╕ ╤Б╨╡╤А╨▓╨╕╤Б╨░ (health check)
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'moex-alpha-research' });
});

let bootstrapLock: Promise<void> | null = null;

/** ╨Ш╨┤╨╡╨╝╨┐╨╛╤В╨╡╨╜╤В╨╜╨░╤П ╨┐╨╡╤А╨▓╨╕╤З╨╜╨░╤П ╨╕╨╜╨╕╤Ж╨╕╨░╨╗╨╕╨╖╨░╤Ж╨╕╤П ╤А╨╡╨┐╨╛╨╖╨╕╤В╨╛╤А╨╕╤П ╨┤╨░╨╜╨╜╤Л╤Е ╨╕ ╤Н╤В╨░╨╗╨╛╨╜╨╜╨╛╨│╨╛ ╤Б╨║╤А╨╕╨╜╨╡╤А╨░/╤Н╨║╤Б╨┐╨╡╤А╨╕╨╝╨╡╨╜╤В╨╛╨▓. */
async function bootstrapIfNeeded() {
  if (bootstrapLock) return bootstrapLock;
  bootstrapLock = (async () => {
    await ensureMarketRepositorySeeded();
    const [{ value: expCount }] = await db
      .select({ value: count() })
      .from(researchExperiments)
      .where(eq(researchExperiments.userUid, 'system-seed'));
    const [latestFunnel] = await db
      .select({ details: ingestionLogs.errorDetails })
      .from(ingestionLogs)
      .where(and(eq(ingestionLogs.sourceCode, 'screener'), eq(ingestionLogs.runType, 'signal-funnel')))
      .orderBy(desc(ingestionLogs.id))
      .limit(1);
    const latestDetails = Array.isArray(latestFunnel?.details) ? latestFunnel.details[0] : null;
    const hasH7ResearchValidation =
      latestDetails !== null &&
      typeof latestDetails === 'object' &&
      'h7ResearchValidation' in latestDetails &&
      'h1DividendFairBasis' in latestDetails &&
      'h4EarningsSensitivity' in latestDetails;

    // Existing installations may have older diagnostics without the H7/H1/H4 research validation payloads.
    // Run one refresh on first workspace load after this upgrade; subsequent opens do not rerun it.
    if (expCount < 7 || !hasH7ResearchValidation) {
      const dataset = await loadMarketDataset();
      await refreshDailyScreener(dataset);
    }
  })();
  try {
    await bootstrapLock;
  } finally {
    bootstrapLock = null;
  }
}

// Authenticated user & workspace readiness
app.get('/api/me', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    await bootstrapIfNeeded();
    res.json({
      uid: req.user?.uid,
      email: req.user?.email,
      name: req.user?.name ?? req.user?.email,
    });
  } catch (error) {
    console.error('Error in /api/me:', error);
    res.status(500).json({ error: '╨Э╨╡ ╤Г╨┤╨░╨╗╨╛╤Б╤М ╨╕╨╜╨╕╤Ж╨╕╨░╨╗╨╕╨╖╨╕╤А╨╛╨▓╨░╤В╤М ╤А╨░╨▒╨╛╤З╨╡╨╡ ╨┐╤А╨╛╤Б╤В╤А╨░╨╜╤Б╤В╨▓╨╛.' });
  }
});

// Screener signals
app.get('/api/screener/signals', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await bootstrapIfNeeded();
    const [signals, instRows, stratRows, dataset] = await Promise.all([
      db
        .select()
        .from(screenerSignals)
        .where(eq(screenerSignals.isActive, true))
        .orderBy(desc(screenerSignals.signalStrength)),
      db.select().from(instruments),
      db.select().from(strategies),
      loadMarketDataset(),
    ]);

    const instMap = new Map(instRows.map((i) => [i.secid, i]));
    const stratMap = new Map(stratRows.map((s) => [s.code, s]));

    const enriched = signals.map((sig) => {
      const inst = instMap.get(sig.secid);
      const strat = stratMap.get(sig.strategyCode);
      return {
        ...sig,
        instrumentName: inst?.shortName ?? sig.secid,
        sector: inst?.sector ?? '╨Я╤А╨╛╤З╨╡╨╡',
        avgDailyTurnoverRub: inst?.avgDailyTurnoverRub ?? 0,
        strategyName: strat?.name ?? sig.strategyCode,
      };
    });

    const latestDatasetDate = dataset.allDates[dataset.allDates.length - 1] ?? null;
    const signalDate = signals[0]?.signalDate ?? latestDatasetDate;
    const plannedEntryDate =
      signals[0]?.plannedEntryDate ??
      (signalDate ? nextMoexTradingDay(signalDate) : null);

    res.json({
      signals: enriched,
      strategies: stratRows,
      signalDate,
      plannedEntryDate,
    });
  } catch (error) {
    console.error('Failed to fetch screener signals:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╤Б╨╕╨│╨╜╨░╨╗╨╛╨▓ ╤Б╨║╤А╨╕╨╜╨╡╤А╨░.' });
  }
});

app.get('/api/screener/diagnostics', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    const [latest] = await db
      .select({ summary: ingestionLogs.summary, details: ingestionLogs.errorDetails, startedAt: ingestionLogs.startedAt })
      .from(ingestionLogs)
      .where(and(eq(ingestionLogs.sourceCode, 'screener'), eq(ingestionLogs.runType, 'signal-funnel')))
      .orderBy(desc(ingestionLogs.id))
      .limit(1);
    const payload = Array.isArray(latest?.details) ? latest.details[0] : null;
    res.json({ diagnostics: payload, summary: latest?.summary ?? null, generatedAt: latest?.startedAt ?? null });
  } catch (error) {
    console.error('Failed to fetch screener diagnostics:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╨┤╨╕╨░╨│╨╜╨╛╤Б╤В╨╕╨║╨╕ ╤Б╨╕╨│╨╜╨░╨╗╨╛╨▓.' });
  }
});

app.post('/api/screener/refresh', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    const result = await refreshDailyScreener(dataset);
    res.json(result);
  } catch (error) {
    console.error('Failed to refresh screener:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨┐╨╡╤А╨╡╤Б╤З╤С╤В╨░ ╨╡╨╢╨╡╨┤╨╜╨╡╨▓╨╜╤Л╤Е ╤Б╨╕╨│╨╜╨░╨╗╨╛╨▓.' });
  }
});

app.get('/api/screener/signals/:id', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ ╨╕╨┤╨╡╨╜╤В╨╕╤Д╨╕╨║╨░╤В╨╛╤А ╤Б╨╕╨│╨╜╨░╨╗╨░.' });
    }
    const dataset = await loadMarketDataset();
    const detail = await getSignalDetailPayload(dataset, id);
    if (!detail) {
      return res.status(404).json({ error: '╨б╨╕╨│╨╜╨░╨╗ ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜.' });
    }
    res.json(detail);
  } catch (error) {
    console.error('Failed to fetch signal detail:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╨║╨░╤А╤В╨╛╤З╨║╨╕ ╤Б╨╕╨│╨╜╨░╨╗╨░.' });
  }
});

// Strategies
app.get('/api/strategies', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await bootstrapIfNeeded();
    const rows = await db.select().from(strategies);
    res.json(rows);
  } catch (error) {
    console.error('Failed to fetch strategies:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╤Б╨┐╨╕╤Б╨║╨░ ╨│╨╕╨┐╨╛╤В╨╡╨╖.' });
  }
});

app.patch('/api/strategies/:code/status', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const allowed = ['Research', 'Data Blocked', 'Failed', 'Promising', 'OOS Confirmed', 'Monitoring', 'Archived'];
    const status = String(req.body?.status ?? '');
    const note = String(req.body?.note ?? '').trim();
    const experimentCode = String(req.body?.experimentCode ?? '').trim() || null;
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: '╨Э╨╡╨┤╨╛╨┐╤Г╤Б╤В╨╕╨╝╤Л╨╣ ╤Б╤В╨░╤В╤Г╤Б ╤Б╤В╤А╨░╤В╨╡╨│╨╕╨╕.' });
    }
    if (!note) {
      return res.status(400).json({ error: '╨Ф╨╗╤П ╨░╤Г╨┤╨╕╤В╨░ ╤А╨╡╤И╨╡╨╜╨╕╤П ╤Г╨║╨░╨╢╨╕╤В╨╡ ╨┐╨╛╤П╤Б╨╜╨╡╨╜╨╕╨╡ (note).' });
    }

    const result = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(strategies).where(eq(strategies.code, code)).limit(1);
      if (!current) return { kind: 'not_found' as const };
      if (!canTransitionStrategyStatus(current.status, current.isClosed, status)) return { kind: 'closed' as const };

      if (status === 'OOS Confirmed') {
        if (!experimentCode) return { kind: 'missing_evidence' as const };
        const [experiment] = await tx
          .select()
          .from(researchExperiments)
          .where(and(
            eq(researchExperiments.strategyCode, code),
            eq(researchExperiments.experimentCode, experimentCode),
            or(
              eq(researchExperiments.userUid, req.user!.uid),
              eq(researchExperiments.userUid, 'default-workspace'),
              eq(researchExperiments.userUid, 'system-seed')
            )
          ))
          .limit(1);
        if (!experiment) return { kind: 'evidence_not_found' as const };
        const checklist = experiment.confirmationChecklist as Record<string, unknown> | null;
        const requiredChecks = [
          'positiveNetExpectancy',
          'sufficientTrades',
          'positiveOosResult',
          'noSingleTickerDependency',
          'noSingleYearDependency',
          'survivesCostStress',
          'survivesBestTradeRemoval',
          'noOverfittingGap',
        ];
        if (!checklist || !requiredChecks.every((key) => checklist[key] === true)) {
          return { kind: 'evidence_incomplete' as const };
        }
        const trainMetrics = experiment.trainMetrics as { meanTradeReturnPct?: number } | null;
        const testMetrics = experiment.testMetrics as {
          netReturnPct?: number;
          meanTradeReturnPct?: number;
          sharpeRatio?: number;
          tradesCount?: number;
        } | null;
        if (!hasCompleteOosEvidence({
          totalTrades: experiment.tradesCount,
          trainMeanTradeReturnPct: trainMetrics?.meanTradeReturnPct,
          testNetReturnPct: testMetrics?.netReturnPct,
          testMeanTradeReturnPct: testMetrics?.meanTradeReturnPct,
          testSharpeRatio: testMetrics?.sharpeRatio,
          testTrades: testMetrics?.tradesCount,
        })) {
          return { kind: 'evidence_incomplete' as const };
        }
      }

      const [updated] = await tx
        .update(strategies)
        .set({
          status,
          statusEvidenceExperimentCode: status === 'OOS Confirmed' ? experimentCode : null,
          updatedAt: new Date(),
        })
        .where(eq(strategies.code, code))
        .returning();
      await tx.insert(strategyStatusHistory).values({
        strategyCode: code,
        previousStatus: current.status,
        newStatus: status,
        recommendedStatus: current.recommendedStatus,
        experimentCode: status === 'OOS Confirmed' ? experimentCode : null,
        note,
        userUid: req.user!.uid,
      });
      return { kind: 'updated' as const, updated };
    });

    if (result.kind === 'not_found') return res.status(404).json({ error: '╨б╤В╤А╨░╤В╨╡╨│╨╕╤П ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜╨░.' });
    if (result.kind === 'closed') return res.status(409).json({ error: '╨Ч╨░╨║╤А╤Л╤В╤Г╤О ╨│╨╕╨┐╨╛╤В╨╡╨╖╤Г ╨╜╨╡╨╗╤М╨╖╤П ╨▓╨╡╤А╨╜╤Г╤В╤М ╨▓ ╨░╨║╤В╨╕╨▓╨╜╤Л╨╣ ╤Б╤В╨░╤В╤Г╤Б ╨▒╨╡╨╖ ╨╛╤В╨┤╨╡╨╗╤М╨╜╨╛╨│╨╛ ╨┐╤А╨╛╤Ж╨╡╤Б╤Б╨░ ╨┐╨╛╨▓╤В╨╛╤А╨╜╨╛╨│╨╛ ╨╛╤В╨║╤А╤Л╤В╨╕╤П.' });
    if (result.kind === 'missing_evidence') {
      return res.status(400).json({ error: '╨Ф╨╗╤П OOS Confirmed ╨╜╨╡╨╛╨▒╤Е╨╛╨┤╨╕╨╝╨╛ ╤Г╨║╨░╨╖╨░╤В╤М experimentCode ╤Б╨╛╤Е╤А╨░╨╜╤С╨╜╨╜╨╛╨│╨╛ ╤Н╨║╤Б╨┐╨╡╤А╨╕╨╝╨╡╨╜╤В╨░.' });
    }
    if (result.kind === 'evidence_not_found') {
      return res.status(404).json({ error: '╨н╨║╤Б╨┐╨╡╤А╨╕╨╝╨╡╨╜╤В ╨┤╨╗╤П ╨┐╨╛╨┤╤В╨▓╨╡╤А╨╢╨┤╨╡╨╜╨╕╤П ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜ ╨▓ ╨┤╨╛╤Б╤В╤Г╨┐╨╜╨╛╨╝ ╤А╨╡╨╡╤Б╤В╤А╨╡ ╤Н╤В╨╛╨╣ ╤Б╤В╤А╨░╤В╨╡╨│╨╕╨╕.' });
    }
    if (result.kind === 'evidence_incomplete') {
      return res.status(422).json({ error: 'TEST-╨┤╨╛╨║╨░╨╖╨░╤В╨╡╨╗╤М╤Б╤В╨▓╨░ ╤Н╨║╤Б╨┐╨╡╤А╨╕╨╝╨╡╨╜╤В╨░ ╨╜╨╡ ╨┐╤А╨╛╤Е╨╛╨┤╤П╤В ╨┤╨╡╨╣╤Б╤В╨▓╤Г╤О╤Й╨╕╨╣ ╤З╨╡╨║-╨╗╨╕╤Б╤В ╨┐╨╛╨┤╤В╨▓╨╡╤А╨╢╨┤╨╡╨╜╨╕╤П. ╨б╤В╨░╤В╤Г╤Б OOS Confirmed ╨╜╨╡ ╨╕╨╖╨╝╨╡╨╜╤С╨╜.' });
    }
    updateCachedStrategyLifecycle(code, {
      status: result.updated.status,
      recommendedStatus: result.updated.recommendedStatus,
      statusEvidenceExperimentCode: result.updated.statusEvidenceExperimentCode,
    });
    res.json(result.updated);
  } catch (error) {
    console.error('Failed to update strategy status:', error);
    res.status(500).json({ error: '╨Э╨╡ ╤Г╨┤╨░╨╗╨╛╤Б╤М ╨╛╨▒╨╜╨╛╨▓╨╕╤В╤М ╤Б╤В╨░╤В╤Г╤Б ╤Б╤В╤А╨░╤В╨╡╨│╨╕╨╕.' });
  }
});

app.get('/api/strategies/:code/status-history', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const history = await db
      .select()
      .from(strategyStatusHistory)
      .where(eq(strategyStatusHistory.strategyCode, code))
      .orderBy(desc(strategyStatusHistory.createdAt));
    res.json(history);
  } catch (error) {
    console.error('Failed to fetch strategy status history:', error);
    res.status(500).json({ error: '╨Э╨╡ ╤Г╨┤╨░╨╗╨╛╤Б╤М ╨╖╨░╨│╤А╤Г╨╖╨╕╤В╤М ╨╕╤Б╤В╨╛╤А╨╕╤О ╤Б╤В╨░╤В╤Г╤Б╨╛╨▓ ╤Б╤В╤А╨░╤В╨╡╨│╨╕╨╕.' });
  }
});

// Backtest Engine
app.post('/api/backtest/run', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const body = req.body as BacktestRequest;
    if (!body?.strategyCode || !body?.params || !body?.dateFrom || !body?.dateTo || !body?.trainEndDate) {
      return res.status(400).json({ error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╤Б╤В╤А╨░╤В╨╡╨│╨╕╤О, ╨┐╨░╤А╨░╨╝╨╡╤В╤А╤Л ╨╕ ╨┐╨╡╤А╨╕╨╛╨┤ TRAIN/TEST.' });
    }
    if (body.trainEndDate <= body.dateFrom || body.trainEndDate >= body.dateTo) {
      return res.status(400).json({ error: '╨У╤А╨░╨╜╨╕╤Ж╨░ TRAIN/TEST ╨┤╨╛╨╗╨╢╨╜╨░ ╨╜╨░╤Е╨╛╨┤╨╕╤В╤М╤Б╤П ╤Б╤В╤А╨╛╨│╨╛ ╨▓╨╜╤Г╤В╤А╨╕ ╨┐╨╡╤А╨╕╨╛╨┤╨░ ╨╕╤Б╤Б╨╗╨╡╨┤╨╛╨▓╨░╨╜╨╕╤П.' });
    }
    if (
      body.multipleTestingTrials !== undefined &&
      (!Number.isInteger(body.multipleTestingTrials) || body.multipleTestingTrials < 1 || body.multipleTestingTrials > 10000)
    ) {
      return res.status(400).json({ error: '╨з╨╕╤Б╨╗╨╛ ╨╕╤Б╨┐╤Л╤В╨░╨╜╨╕╨╣ ╨┤╨╛╨╗╨╢╨╜╨╛ ╨▒╤Л╤В╤М ╤Ж╨╡╨╗╤Л╨╝ ╤З╨╕╤Б╨╗╨╛╨╝ ╨╛╤В 1 ╨┤╨╛ 10000.' });
    }

    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    const strat = dataset.strategiesList.find((s) => s.code === body.strategyCode);
    if (!strat) {
      return res.status(404).json({ error: '╨Т╤Л╨▒╤А╨░╨╜╨╜╨░╤П ╤Б╤В╤А╨░╤В╨╡╨│╨╕╤П ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜╨░.' });
    }

    const paramsHash = hashBacktestParams(body);
    const prevMatches = await db
      .select()
      .from(researchExperiments)
      .where(and(
        eq(researchExperiments.paramsHash, paramsHash),
        or(eq(researchExperiments.userUid, req.user!.uid), eq(researchExperiments.userUid, 'default-workspace'), eq(researchExperiments.userUid, 'system-seed'))
      ))
      .orderBy(desc(researchExperiments.createdAt))
      .limit(1);

    const existingForStrat =
      prevMatches[0] ??
      (strat.isClosed
        ? (
            await db
              .select()
              .from(researchExperiments)
              .where(and(
                eq(researchExperiments.strategyCode, body.strategyCode),
                or(eq(researchExperiments.userUid, req.user!.uid), eq(researchExperiments.userUid, 'default-workspace'), eq(researchExperiments.userUid, 'system-seed'))
              ))
              .orderBy(desc(researchExperiments.createdAt))
              .limit(1)
          )[0]
        : undefined);

    // Archived strategies remain available for new research runs. Only an identical
    // parameter/date configuration requires explicit confirmation to avoid accidental duplicates.
    if (prevMatches.length > 0 && !body.forceRerunClosed) {
      return res.status(409).json({
        warningType: 'DUPLICATE_EXPERIMENT',
        message: `Аналогичная конфигурация (${prevMatches[0].experimentCode}, статус ${prevMatches[0].status}) уже сохранена. Подтвердите повторный запуск, чтобы сохранить новый эксперимент отдельно.`,
        previousExperiment: existingForStrat ?? null,
      });
    }
    const [{ value: trialsCount }] = await db
      .select({ value: count() })
      .from(researchExperiments)
      .where(and(
        eq(researchExperiments.strategyCode, body.strategyCode),
        or(eq(researchExperiments.userUid, req.user!.uid), eq(researchExperiments.userUid, 'default-workspace'), eq(researchExperiments.userUid, 'system-seed'))
      ));

    const result = runBacktestOnDataset(dataset, {
      ...body,
      // A grid-selected run contributes the actual grid size; prior saved experiments are cumulative.
      multipleTestingTrials: Math.max(1, trialsCount + (body.multipleTestingTrials ?? 1)),
    });
    if (existingForStrat) {
      result.duplicateWarning = {
        exists: true,
        previousCode: existingForStrat.experimentCode,
        previousDate: existingForStrat.createdAt.toISOString().slice(0, 10),
        previousStatus: existingForStrat.status,
        isNegative: existingForStrat.isNegativeResult,
      };
    }

    const tariff = body.brokerTariffId ? getBrokerTariff(body.brokerTariffId) : null;
    const effectivePerSideBps = Number(
      (((body.commissionBuyBps + body.commissionSellBps) / 2) + (body.exchangeFeeBps ?? 0)).toFixed(2)
    );

    await db.insert(researchExperiments).values({
      experimentCode: result.experimentCode,
      strategyCode: result.strategyCode,
      strategyVersion: result.strategyVersion,
      paramsJson: result.params,
      paramsHash: result.paramsHash,
      dateFrom: result.dateFrom,
      dateTo: result.dateTo,
      trainEndDate: result.trainEndDate,
      instrumentsCount: result.instrumentsCount,
      tradesCount: result.tradesCount,
      commissionBps: effectivePerSideBps,
      slippageModel: body.slippageModel,
      slippageBps: body.slippageBps,
      trainMetrics: result.trainMetrics,
      testMetrics: result.testMetrics,
      yearlyBreakdown: result.yearlyBreakdown,
      tickerBreakdown: result.tickerBreakdown,
      costSensitivity: result.costSensitivity,
      researchDiagnostics: {
        rawSignalsCount: result.rawSignalsCount ?? 0,
        testRawSignalsCount: result.testRawSignalsCount ?? 0,
        universeDiagnostics: result.researchDiagnostics ?? null,
        testYearlyBreakdown: result.testYearlyBreakdown ?? [],
        testCostSensitivity: result.testCostSensitivity ?? [],
        breakEvenCommissionBps: result.breakEvenCommissionBps ?? null,
        capacityScenarios: result.capacityScenarios ?? [],
        testCapacityScenarios: result.testCapacityScenarios ?? [],
        initialCapitalRub: body.initialCapitalRub ?? null,
        marketImpactCoefficientBps: body.marketImpactCoefficientBps ?? 10,
        fundingMode: body.fundingMode,
        fundingRateAnnualPct: body.fundingRateAnnualPct,
        brokerBorrowSpreadPct: body.brokerBorrowSpreadPct,
        commissionBuyBps: body.commissionBuyBps,
        commissionSellBps: body.commissionSellBps,
        exchangeFeeBps: body.exchangeFeeBps ?? 0,
        futuresContractFeeRub: body.futuresContractFeeRub ?? 0,
      },
      withoutBestTrades: result.withoutBestTrades,
      status: result.recommendedStatus,
      confirmationChecklist: result.confirmationChecklist,
      isNegativeResult: result.isNegativeResult,
      notes:
        body.notes?.trim() ||
        `╨С╤Н╨║╤В╨╡╤Б╤В ${result.strategyCode} (${result.strategyVersion}): ${result.tradesCount} ╤Б╨┤╨╡╨╗╨╛╨║, ╤В╨░╤А╨╕╤Д ${tariff ? tariff.label : `${effectivePerSideBps} ╨▒.╨┐./╤Б╤В╨╛╤А.`}, ╨┐╤А╨╛╤Б╨║╨░╨╗╤М╨╖╤Л╨▓╨░╨╜╨╕╨╡ ${body.slippageModel} (${body.slippageBps} ╨▒.╨┐.).`,
      userUid: req.user!.uid,
    });

    res.json(result);
  } catch (error) {
    console.error('Backtest error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨▓╤Л╨┐╨╛╨╗╨╜╨╡╨╜╨╕╤П ╨╕╤Б╤В╨╛╤А╨╕╤З╨╡╤Б╨║╨╛╨│╨╛ ╤В╨╡╤Б╤В╨╕╤А╨╛╨▓╨░╨╜╨╕╤П.' });
  }
});

// 2D Grid-Search Parameter Optimizer (OOS Heatmap)
app.post('/api/backtest/grid-search', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const body = req.body as GridSearchRequest;
    const base = body?.baseRequest;
    if (
      !base?.strategyCode ||
      !base?.params ||
      !base?.dateFrom ||
      !base?.dateTo ||
      !base?.trainEndDate ||
      !body?.xAxis?.key ||
      !body?.yAxis?.key
    ) {
      return res.status(400).json({ error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╨┐╨░╤А╨░╨╝╨╡╤В╤А╤Л ╤Б╤В╤А╨░╤В╨╡╨│╨╕╨╕ ╨╕ ╨┤╨▓╨╡ ╨╛╤Б╨╕ ╨╛╨┐╤В╨╕╨╝╨╕╨╖╨░╤Ж╨╕╨╕.' });
    }
    if (base.trainEndDate <= base.dateFrom || base.trainEndDate >= base.dateTo) {
      return res.status(400).json({ error: '╨У╤А╨░╨╜╨╕╤Ж╨░ TRAIN/TEST ╨┤╨╛╨╗╨╢╨╜╨░ ╨╜╨░╤Е╨╛╨┤╨╕╤В╤М╤Б╤П ╨▓╨╜╤Г╤В╤А╨╕ ╨┐╨╡╤А╨╕╨╛╨┤╨░ ╨╕╤Б╤Б╨╗╨╡╨┤╨╛╨▓╨░╨╜╨╕╤П.' });
    }
    if (body.xAxis.key === body.yAxis.key) {
      return res.status(400).json({ error: '╨Т╤Л╨▒╨╡╤А╨╕╤В╨╡ ╨┤╨▓╨░ ╤А╨░╨╖╨╜╤Л╤Е ╨┐╨░╤А╨░╨╝╨╡╤В╤А╨░ ╨┤╨╗╤П ╨╛╤Б╨╡╨╣ X ╨╕ Y.' });
    }

    const xVals = Array.isArray(body.xAxis.values) ? body.xAxis.values.filter((v) => Number.isFinite(v)) : [];
    const yVals = Array.isArray(body.yAxis.values) ? body.yAxis.values.filter((v) => Number.isFinite(v)) : [];
    if (xVals.length < 2 || yVals.length < 2 || xVals.length > 6 || yVals.length > 6) {
      return res.status(400).json({ error: '╨Ъ╨░╨╢╨┤╨░╤П ╨╛╤Б╤М ╤Б╨╡╤В╨║╨╕ ╨┤╨╛╨╗╨╢╨╜╨░ ╤Б╨╛╨┤╨╡╤А╨╢╨░╤В╤М ╨╛╤В 2 ╨┤╨╛ 6 ╨╖╨╜╨░╤З╨╡╨╜╨╕╨╣ (╨╝╨░╨║╤Б╨╕╨╝╤Г╨╝ 36 ╨║╨╛╨╝╨▒╨╕╨╜╨░╤Ж╨╕╨╣).' });
    }

    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    const strat = dataset.strategiesList.find((s) => s.code === base.strategyCode);
    if (!strat) {
      return res.status(404).json({ error: '╨Т╤Л╨▒╤А╨░╨╜╨╜╨░╤П ╤Б╤В╤А╨░╤В╨╡╨│╨╕╤П ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜╨░.' });
    }

    const result = runGridSearchOptimization(dataset, {
      baseRequest: base,
      xAxis: { key: body.xAxis.key, values: xVals },
      yAxis: { key: body.yAxis.key, values: yVals },
    });
    res.json(result);
  } catch (error) {
    console.error('Grid search error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨▓╤Л╨┐╨╛╨╗╨╜╨╡╨╜╨╕╤П 2D Grid-Search ╨╛╨┐╤В╨╕╨╝╨╕╨╖╨░╤Ж╨╕╨╕.' });
  }
});

// Research Registry
app.get('/api/research/experiments', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    await bootstrapIfNeeded();
    const rows = await db
      .select()
      .from(researchExperiments)
      .where(or(eq(researchExperiments.userUid, req.user!.uid), eq(researchExperiments.userUid, 'default-workspace'), eq(researchExperiments.userUid, 'system-seed')))
      .orderBy(desc(researchExperiments.createdAt));
    res.json(rows);
  } catch (error) {
    console.error('Failed to fetch experiments:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╤А╨╡╨╡╤Б╤В╤А╨░ ╨╕╤Б╤Б╨╗╨╡╨┤╨╛╨▓╨░╨╜╨╕╨╣.' });
  }
});

// Portfolio Simulator
app.post('/api/portfolio/simulate', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const body = req.body as PortfolioSimRequest;
    if (
      !body ||
      !Number.isFinite(Number(body.initialCapitalRub)) ||
      Number(body.initialCapitalRub) < 10_000 ||
      !Array.isArray(body.strategyCodes) ||
      body.strategyCodes.length === 0 ||
      !body.dateFrom ||
      !body.dateTo ||
      body.dateFrom >= body.dateTo
    ) {
      return res.status(400).json({ error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ ╨║╨░╨┐╨╕╤В╨░╨╗ (тЙе 10 000 тВ╜), ╨┐╨╡╤А╨╕╨╛╨┤ ╨╕ ╤Е╨╛╤В╤П ╨▒╤Л ╨╛╨┤╨╜╤Г ╤Б╤В╤А╨░╤В╨╡╨│╨╕╤О.' });
    }
    const posPct = Number(body.positionSizePct);
    const maxConc = Number(body.maxConcurrentPositions);
    if (!Number.isFinite(posPct) || posPct <= 0 || posPct > 100 || !Number.isInteger(maxConc) || maxConc < 1 || maxConc > 50) {
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ ╤А╨░╨╖╨╝╨╡╤А ╨┐╨╛╨╖╨╕╤Ж╨╕╨╕ ╨╕╨╗╨╕ ╨╗╨╕╨╝╨╕╤В ╨╛╨┤╨╜╨╛╨▓╤А╨╡╨╝╨╡╨╜╨╜╤Л╤Е ╨┐╨╛╨╖╨╕╤Ж╨╕╨╣.' });
    }

    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    const simResult = runPortfolioSimulation(dataset, body);

    const effectivePortfolioCommBps = Number(
      (
        ((body.commissionBuyBps ?? body.commissionBps) + (body.commissionSellBps ?? body.commissionBps)) /
          2 +
        (body.exchangeFeeBps ?? 0)
      ).toFixed(2)
    );

    const [saved] = await db
      .insert(portfolioSimulations)
      .values({
        name: String(body.name || `╨Я╨╛╤А╤В╤Д╨╡╨╗╤М ${body.strategyCodes.join('+')}`).slice(0, 120),
        initialCapitalRub: body.initialCapitalRub,
        positionSizePct: body.positionSizePct,
        maxSingleStockPct: body.maxSingleStockPct,
        maxStrategyPct: body.maxStrategyPct,
        maxConcurrentPositions: body.maxConcurrentPositions,
        commissionBps: effectivePortfolioCommBps,
        slippageBps: body.slippageBps,
        strategyCodes: body.strategyCodes,
        dateFrom: body.dateFrom,
        dateTo: body.dateTo,
        summaryMetrics: simResult.summaryMetrics,
        equityCurve: simResult.equityCurve,
        strategyAttribution: simResult.strategyAttribution,
        configJson: body,
        tradesJson: simResult.trades,
        executedTradesCount: simResult.executedTradesCount,
        skippedDueToLiquidity: simResult.skippedDueToLiquidity,
        skippedDueToCapital: simResult.skippedDueToCapital,
        userUid: req.user!.uid,
      })
      .returning();

    res.json({ ...simResult, id: saved.id });
  } catch (error) {
    console.error('Portfolio simulation error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╝╨╛╨┤╨╡╨╗╨╕╤А╨╛╨▓╨░╨╜╨╕╤П ╨┐╨╛╤А╤В╤Д╨╡╨╗╤П.' });
  }
});

app.get('/api/portfolio/simulations', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const rows = await db
      .select()
      .from(portfolioSimulations)
      .where(or(eq(portfolioSimulations.userUid, req.user!.uid), eq(portfolioSimulations.userUid, 'default-workspace')))
      .orderBy(desc(portfolioSimulations.createdAt))
      .limit(15);
    res.json(rows);
  } catch (error) {
    console.error('Failed to fetch portfolio simulations:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╤Б╨╕╨╝╤Г╨╗╤П╤Ж╨╕╨╣ ╨┐╨╛╤А╤В╤Д╨╡╨╗╤П.' });
  }
});

app.delete('/api/portfolio/simulations/:id', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const simId = Number(req.params.id);
    if (!Number.isInteger(simId) || simId <= 0) {
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ ╨╕╨┤╨╡╨╜╤В╨╕╤Д╨╕╨║╨░╤В╨╛╤А ╤Б╨╕╨╝╤Г╨╗╤П╤Ж╨╕╨╕.' });
    }
    const deleted = await db
      .delete(portfolioSimulations)
      .where(and(eq(portfolioSimulations.id, simId), or(eq(portfolioSimulations.userUid, req.user!.uid), eq(portfolioSimulations.userUid, 'default-workspace'))))
      .returning();
    if (!deleted.length) {
      return res.status(404).json({ error: '╨б╨╕╨╝╤Г╨╗╤П╤Ж╨╕╤П ╨┐╨╛╤А╤В╤Д╨╡╨╗╤П ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜╨░.' });
    }
    res.json({ ok: true, id: simId });
  } catch (error) {
    console.error('Failed to delete portfolio simulation:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╤Г╨┤╨░╨╗╨╡╨╜╨╕╤П ╤Б╨╕╨╝╤Г╨╗╤П╤Ж╨╕╨╕ ╨┐╨╛╤А╤В╤Д╨╡╨╗╤П.' });
  }
});

// Data Quality, Sources, Corporate Events, PIT Financials
app.get('/api/data/overview', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    // This is a read-only dashboard endpoint. Do not block it on research bootstrap
    // or a potentially long historical backfill; startup handles repository seeding.
    const [sources, instRows, events, pitRows, logs, barStats] = await Promise.all([
      db.select().from(dataSources),
      db.select().from(instruments),
      db.select().from(corporateEvents).orderBy(desc(corporateEvents.exDate)),
      db.select().from(pitFinancials).orderBy(desc(pitFinancials.effectiveTradeDate)).limit(500),
      db.select().from(ingestionLogs).orderBy(desc(ingestionLogs.startedAt)).limit(20),
      db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE timeframe = '1d')::int AS total_bars,
          COUNT(*) FILTER (WHERE timeframe = '1h')::int AS hourly_bars,
          COUNT(*) FILTER (WHERE timeframe = '1d' AND quality_flag = 'OK')::int AS ok_bars,
          COUNT(*) FILTER (WHERE timeframe = '1d' AND quality_flag = 'DATA_WARNING')::int AS warning_bars,
          COUNT(*) FILTER (WHERE timeframe = '1d' AND quality_flag = 'EXCLUDED')::int AS excluded_bars,
          MIN(trade_date) FILTER (WHERE timeframe = '1d') AS min_date,
          MAX(trade_date) FILTER (WHERE timeframe = '1d') AS max_date
        FROM market_bars
      `),
    ]);

    res.json({
      sources,
      instruments: instRows,
      corporateEvents: events,
      pitFinancials: pitRows,
      ingestionLogs: logs,
      qualitySummary: barStats.rows[0] ?? {
        total_bars: 0,
        hourly_bars: 0,
        ok_bars: 0,
        warning_bars: 0,
        excluded_bars: 0,
        min_date: null,
        max_date: null,
      },
    });
  } catch (error) {
    console.error('Data overview error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╨╝╨╡╤В╨░╨┤╨░╨╜╨╜╤Л╤Е ╨╕ ╨║╨╛╨╜╤В╤А╨╛╨╗╤П ╨║╨░╤З╨╡╤Б╤В╨▓╨░.' });
  }
});

app.post('/api/data/sync-moex', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const syncRes = await syncLatestFromMoexIss();
    const dataset = await loadMarketDataset(true);
    await refreshDailyScreener(dataset);
    res.json(syncRes);
  } catch (error) {
    console.error('MOEX sync error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╤Б╨╕╨╜╤Е╤А╨╛╨╜╨╕╨╖╨░╤Ж╨╕╨╕ ╤Б MOEX ISS.' });
  }
});

app.post('/api/data/sync-moex-full', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    const syncRes = await syncFullHistoricalDataFromMoex({ purgeExisting: true });
    const dataset = await loadMarketDataset(true);
    const screenerRes = await refreshDailyScreener(dataset);
    res.json({ ...syncRes, ...screenerRes });
  } catch (error) {
    console.error('MOEX full historical sync error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨┐╨╛╨╗╨╜╨╛╨╣ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╨╕╤Б╤В╨╛╤А╨╕╤З╨╡╤Б╨║╨╕╤Е ╨┤╨░╨╜╨╜╤Л╤Е MOEX ISS.' });
  }
});

app.post('/api/data/audit', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const report = await runFullDataQualityAudit();
    res.json(report);
  } catch (error) {
    console.error('Data audit error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨▓╤Л╨┐╨╛╨╗╨╜╨╡╨╜╨╕╤П ╨░╤Г╨┤╨╕╤В╨░ ╨║╨░╤З╨╡╤Б╤В╨▓╨░ ╨┤╨░╨╜╨╜╤Л╤Е.' });
  }
});

// In-Memory Cache & Daily Scheduler Endpoints
app.get('/api/data/auto-sync-status', attachWorkspace, (_req: WorkspaceRequest, res) => {
  res.json(getAutoDataSyncStatus());
});

app.post('/api/data/auto-sync-run', attachWorkspace, (_req: WorkspaceRequest, res) => {
  void runAutoDataSyncCheck(true);
  res.json(getAutoDataSyncStatus());
});

app.get('/api/data/cache-status', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    res.json(getMarketCacheStatus());
  } catch (error) {
    console.error('Cache status error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╤З╤В╨╡╨╜╨╕╤П ╤Б╨╛╤Б╤В╨╛╤П╨╜╨╕╤П ╨║╤Н╤И╨░.' });
  }
});

app.post('/api/data/cache-refresh', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    await loadMarketDataset(true);
    res.json(getMarketCacheStatus());
  } catch (error) {
    console.error('Cache refresh error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╛╨▒╨╜╨╛╨▓╨╗╨╡╨╜╨╕╤П ╨║╤Н╤И╨░ ╨▓ ╨┐╨░╨╝╤П╤В╨╕.' });
  }
});

app.get('/api/scheduler/status', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    const status = await getSchedulerStatus();
    res.json(status);
  } catch (error) {
    console.error('Scheduler status error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╤Б╤В╨░╤В╤Г╤Б╨░ ╨┐╨╗╨░╨╜╨╕╤А╨╛╨▓╤Й╨╕╨║╨░.' });
  }
});

app.post('/api/scheduler/config', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    const runTimeMsk = String(req.body?.runTimeMsk ?? '19:05').trim();
    if (!/^\d{2}:\d{2}$/.test(runTimeMsk)) {
      return res.status(400).json({ error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╨▓╤А╨╡╨╝╤П ╨╖╨░╨┐╤Г╤Б╨║╨░ ╨▓ ╤Д╨╛╤А╨╝╨░╤В╨╡ ╨з╨з:╨Ь╨Ь (╨Ь╨б╨Ъ).' });
    }
    const status = await updateSchedulerConfig({ enabled, runTimeMsk });
    res.json(status);
  } catch (error) {
    console.error('Scheduler config error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╤Б╨╛╤Е╤А╨░╨╜╨╡╨╜╨╕╤П ╨╜╨░╤Б╤В╤А╨╛╨╡╨║ ╨┐╨╗╨░╨╜╨╕╤А╨╛╨▓╤Й╨╕╨║╨░.' });
  }
});

app.post('/api/scheduler/run-now', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const out = await runSchedulerCycleNow(true);
    res.json(out);
  } catch (error) {
    console.error('Scheduler run-now error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨▓╤Л╨┐╨╛╨╗╨╜╨╡╨╜╨╕╤П ╤Ж╨╕╨║╨╗╨░ ╨┐╨╗╨░╨╜╨╕╤А╨╛╨▓╤Й╨╕╨║╨░.' });
  }
});

// Paper Trading Journal CRUD
app.get('/api/paper-trades', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const rows = await db.select().from(paperTrades)
      .where(or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace')))
      .orderBy(desc(paperTrades.createdAt)).limit(200);
    const openRows = rows.filter((trade) => trade.status === 'OPEN');
    if (!openRows.length) return res.json(rows.map((trade) => ({
      ...trade, unrealizedPnlRub: null,
      totalPnlRub: trade.status === 'CLOSED' && trade.pnlQuality !== 'INCOMPLETE' ? trade.netPnlRub : null,
      markStatus: trade.status === 'CLOSED' ? 'CLOSED' : 'UNPRICED',
    })));

    const secids = [...new Set(openRows.flatMap((trade) => trade.pairSecid ? [trade.secid, trade.pairSecid] : [trade.secid]))];
    const marketRows = await db.select({
      secid: marketBars.secid, tradeDate: marketBars.tradeDate,
      open: marketBars.open, close: marketBars.close,
    }).from(marketBars).where(and(
      eq(marketBars.timeframe, '1d'), eq(marketBars.isValid, true),
      eq(marketBars.qualityFlag, 'OK'), inArray(marketBars.secid, secids),
    )).orderBy(desc(marketBars.tradeDate));
    const marks = new Map<string, { tradeDate: string; close: number }>();
    const entryOpens = new Map<string, number>();
    for (const bar of marketRows) {
      if (!marks.has(bar.secid) && Number.isFinite(bar.close) && bar.close > 0) marks.set(bar.secid, bar);
      if (Number.isFinite(bar.open) && bar.open > 0) entryOpens.set(`${bar.secid}|${bar.tradeDate}`, bar.open);
    }

    const legacySignalIds = openRows
      .filter((trade) => trade.direction === 'Pair / Spread' && trade.signalId !== null)
      .map((trade) => trade.signalId!);
    const sourceSignals = legacySignalIds.length
      ? await db.select().from(screenerSignals).where(inArray(screenerSignals.id, legacySignalIds))
      : [];
    const signalById = new Map(sourceSignals.map((signal) => [signal.id, signal]));

    const today = new Date().toISOString().slice(0, 10);
    let keyRate: number | null = null;
    try {
      const dataset = await loadMarketDataset();
      keyRate = getKeyRateForDate(dataset, today);
    } catch (marketDataError) {
      console.warn('Could not load current key rate for paper-trade mark-to-market; using conservative fallback.', marketDataError);
    }
    const fundingRateAnnualPct = keyRate !== null ? keyRate + 2.5 : 18.5;
    const maxMarkAgeDays = 5;

    const valued = rows.map((trade) => {
      if (trade.status !== 'OPEN') return {
        ...trade, unrealizedPnlRub: null,
        totalPnlRub: trade.status === 'CLOSED' && trade.pnlQuality !== 'INCOMPLETE' ? trade.netPnlRub : null,
        markStatus: trade.status === 'CLOSED' ? 'CLOSED' : 'UNPRICED',
      };
      const primary = marks.get(trade.secid);
      const paired = trade.pairSecid ? marks.get(trade.pairSecid) : undefined;
      const ageDays = primary ? Math.max(0, Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${primary.tradeDate}T00:00:00Z`)) / 86400000)) : null;
      const pairAgeDays = paired ? Math.max(0, Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${paired.tradeDate}T00:00:00Z`)) / 86400000)) : null;
      const isPair = trade.direction === 'Pair / Spread';
      const sourceSignal = trade.signalId !== null ? signalById.get(trade.signalId) : undefined;
      const signalMatchesTrade = sourceSignal &&
        sourceSignal.secid === trade.secid &&
        sourceSignal.strategyCode === trade.strategyCode &&
        sourceSignal.direction === trade.direction &&
        (sourceSignal.pairSecid ?? null) === trade.pairSecid;
      const signalParams = signalMatchesTrade && sourceSignal.paramsSnapshot && typeof sourceSignal.paramsSnapshot === 'object'
        ? sourceSignal.paramsSnapshot as Record<string, unknown>
        : {};
      const resolvedDeviationValue = trade.deviationValue ?? (signalMatchesTrade ? sourceSignal.deviationValue : null);
      const resolvedHedgeRatio = trade.hedgeRatio ??
        (typeof signalParams.hedgeRatio === 'number' && signalParams.hedgeRatio > 0 ? signalParams.hedgeRatio : null);
      const estimatedPairEntryPrice = isPair && trade.pairEntryPrice == null && trade.pairSecid
        ? entryOpens.get(`${trade.pairSecid}|${trade.entryDate}`) ?? null
        : null;
      const resolvedPairEntryPrice = trade.pairEntryPrice ?? estimatedPairEntryPrice;
      const hasPairAccounting = !isPair || (
        resolvedPairEntryPrice !== null && resolvedPairEntryPrice > 0 &&
        resolvedDeviationValue !== null &&
        (trade.strategyCode !== 'H7' || (resolvedHedgeRatio !== null && resolvedHedgeRatio > 0))
      );
      const base = {
        ...trade,
        // Resolved legacy values are exposed for display without mutating persisted trade columns.
        deviationValue: resolvedDeviationValue,
        deviationValueSource: trade.deviationValue != null ? 'TRADE' : resolvedDeviationValue !== null ? 'SOURCE_SIGNAL' : null,
        hedgeRatio: resolvedHedgeRatio,
        hedgeRatioSource: trade.hedgeRatio != null ? 'TRADE' : resolvedHedgeRatio !== null ? 'SOURCE_SIGNAL' : null,
        estimatedPairEntryPrice,
        pairEntryPriceSource: trade.pairEntryPrice != null ? (trade.pairEntryPriceSource ?? 'ACTUAL') : estimatedPairEntryPrice !== null ? 'DAILY_OPEN_ESTIMATE' : null,
        markPrice: primary?.close ?? null, pairMarkPrice: paired?.close ?? null,
        markDate: primary?.tradeDate ?? null, pairMarkDate: paired?.tradeDate ?? null,
        markAgeDays: ageDays, pairMarkAgeDays: pairAgeDays,
      };
      if (!primary || (isPair && !paired) || !hasPairAccounting) return {
        ...base, unrealizedPnlRub: null, totalPnlRub: null, markStatus: 'UNPRICED',
      };
      if (ageDays! > maxMarkAgeDays || (isPair && pairAgeDays! > maxMarkAgeDays)) return {
        ...base, unrealizedPnlRub: null, totalPnlRub: null, markStatus: 'STALE',
      };

      const grossReturnRatio = computeTradeGrossReturnRatio({
        strategyCode: trade.strategyCode, direction: trade.direction,
        entryPrice: trade.actualEntryPrice, exitPrice: primary.close,
        pairEntryPrice: resolvedPairEntryPrice, pairExitPrice: paired?.close,
        deviationValue: resolvedDeviationValue ?? 0, hedgeRatio: resolvedHedgeRatio,
        ...(trade.strategyCode === 'H1' && trade.primaryQuantity !== null && trade.pairQuantity !== null
          ? {
              spotQuantity: trade.primaryQuantity,
              futuresContractsCount: trade.pairQuantity,
              referenceNotionalRub: trade.notionalRub,
            }
          : {}),
      });
      const tariff = getBrokerTariff(trade.brokerTariffId);
      const exitCosts = calcTradeExecutionCosts({
        strategyCode: trade.strategyCode, direction: trade.direction,
        deviationValue: resolvedDeviationValue ?? 0, hedgeRatio: resolvedHedgeRatio,
        contractNotionalRub: trade.strategyCode === 'H1' ? (paired?.close ?? resolvedPairEntryPrice) : resolvedPairEntryPrice,
        notionalRub: trade.notionalRub,
        ...(trade.strategyCode === 'H1' && trade.primaryQuantity !== null && trade.pairQuantity !== null
          ? {
              spotNotionalRub: trade.primaryQuantity * primary.close,
              futuresNotionalRub: trade.pairQuantity * (paired?.close ?? 0),
              futuresContractsCount: trade.pairQuantity,
            }
          : {}),
        commissionBuyBps: tariff.commissionBuyBps, commissionSellBps: tariff.commissionSellBps,
        exchangeFeeBps: tariff.exchangeFeeBps, futuresContractFeeRub: tariff.futuresContractFeeRub,
        slippageBpsPerSide: 3,
      });
      const exitCommissionRub = trade.notionalRub * exitCosts.exitAllCommissionBps / 10000;
      const exitSlippageRub = trade.notionalRub * exitCosts.exitSlippageBps / 10000;
      const holdingDays = Math.max(0, Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${trade.entryDate}T00:00:00Z`)) / 86400000));
      const borrowFraction = computeTradeBorrowFraction(
        trade.strategyCode, trade.direction, resolvedDeviationValue ?? 0, resolvedHedgeRatio
      );
      const estimatedFundingRub = trade.notionalRub * (fundingRateAnnualPct / 100) * (holdingDays / 365) * borrowFraction;
      const unrealizedPnlRub = Number((
        trade.notionalRub * grossReturnRatio - trade.commissionRub - exitCommissionRub -
        trade.slippageRub - exitSlippageRub - estimatedFundingRub
      ).toFixed(2));
      return {
        ...base, estimatedExitCommissionRub: Number(exitCommissionRub.toFixed(2)),
        estimatedExitSlippageRub: Number(exitSlippageRub.toFixed(2)),
        estimatedFundingRub: Number(estimatedFundingRub.toFixed(2)),
        unrealizedPnlRub, totalPnlRub: unrealizedPnlRub,
        markStatus: estimatedPairEntryPrice !== null ? 'ESTIMATED_ENTRY' : 'CURRENT',
      };
    });
    res.json(valued);
  } catch (error) {
    console.error('Failed to fetch paper trades:', error);
    res.status(500).json({ error: 'Ошибка загрузки журнала бумажных сделок.' });
  }
});

app.post('/api/paper-trades', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const body = req.body ?? {};
    const secid = String(body.secid ?? '').trim().toUpperCase();
    const strategyCode = String(body.strategyCode ?? '').trim().toUpperCase();
    const direction = String(body.direction ?? '');
    const brokerTariffId = String(body.brokerTariffId ?? 'bcs_trader');
    const signalDate = String(body.signalDate ?? '');
    const entryDate = String(body.entryDate ?? '');
    const plannedEntryPrice = Number(body.plannedEntryPrice);
    const actualEntryPrice = Number(body.actualEntryPrice);
    const notionalRub = Number(body.notionalRub);
    const signalId = body.signalId ? Number(body.signalId) : null;
    const pairSecid = body.pairSecid ? String(body.pairSecid).trim().slice(0, 40) : null;
    const pairEntryPrice = body.pairEntryPrice != null ? Number(body.pairEntryPrice) : null;
    const executionFields = ['primaryEntryAt', 'pairEntryAt', 'primaryExitAt', 'pairExitAt'] as const;
    const executionTimes = Object.fromEntries(executionFields.map((field) => [field, body[field] ? String(body[field]) : null]));
    const primaryQuantity = body.primaryQuantity != null ? Number(body.primaryQuantity) : null;
    const pairQuantity = body.pairQuantity != null ? Number(body.pairQuantity) : null;
    const deviationValue = body.deviationValue != null ? Number(body.deviationValue) : null;
    const hedgeRatio = body.hedgeRatio != null ? Number(body.hedgeRatio) : null;
    const notes = String(body.notes ?? '').slice(0, 500);

    if (
      !/^[A-Z0-9_-]{2,20}$/.test(secid) ||
      !/^H[1-7]$/.test(strategyCode) ||
      !['Long', 'Short', 'Pair / Spread'].includes(direction) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(signalDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entryDate) ||
      !Number.isFinite(plannedEntryPrice) ||
      plannedEntryPrice <= 0 ||
      !Number.isFinite(actualEntryPrice) ||
      actualEntryPrice <= 0 ||
      !Number.isFinite(notionalRub) ||
      notionalRub < 1000 ||
      (pairEntryPrice !== null && (!Number.isFinite(pairEntryPrice) || pairEntryPrice <= 0)) ||
      (deviationValue !== null && !Number.isFinite(deviationValue)) ||
      (hedgeRatio !== null && (!Number.isFinite(hedgeRatio) || hedgeRatio <= 0)) ||
      (primaryQuantity !== null && (!Number.isFinite(primaryQuantity) || primaryQuantity <= 0)) ||
      (pairQuantity !== null && (!Number.isFinite(pairQuantity) || pairQuantity <= 0)) ||
      (strategyCode === 'H1' && direction === 'Pair / Spread' &&
        ((primaryQuantity === null) !== (pairQuantity === null) ||
          (primaryQuantity !== null && !Number.isInteger(primaryQuantity)) ||
          (pairQuantity !== null && !Number.isInteger(pairQuantity)))) ||
      executionFields.some((field) => executionTimes[field] !== null && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(executionTimes[field]!) || !Number.isFinite(Date.parse(executionTimes[field]!)))) ||
      (direction === 'Pair / Spread' && !pairSecid)
    ) {
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╡ ╨┐╨░╤А╨░╨╝╨╡╤В╤А╤Л ╤Б╨┤╨╡╨╗╨║╨╕ ╨┤╨╗╤П ╨┤╨╜╨╡╨▓╨╜╨╕╨║╨░.' });
    }

    const [sourceSignal] = Number.isInteger(signalId) && signalId! > 0
      ? await db.select().from(screenerSignals).where(eq(screenerSignals.id, signalId!)).limit(1)
      : [];
    const signalMatchesTrade = sourceSignal &&
      sourceSignal.secid === secid &&
      sourceSignal.strategyCode === strategyCode &&
      sourceSignal.direction === direction &&
      (sourceSignal.pairSecid ?? null) === pairSecid;
    const resolvedDeviationValue = deviationValue ?? (signalMatchesTrade ? sourceSignal.deviationValue : null);
    const signalParams = signalMatchesTrade && sourceSignal.paramsSnapshot && typeof sourceSignal.paramsSnapshot === 'object'
      ? sourceSignal.paramsSnapshot as Record<string, unknown>
      : {};
    const resolvedHedgeRatio = hedgeRatio ??
      (typeof signalParams.hedgeRatio === 'number' && signalParams.hedgeRatio > 0 ? signalParams.hedgeRatio : null);

    const pairEntryError = validatePairTradeEntry({
      strategyCode,
      direction,
      pairSecid,
      pairEntryPrice,
      deviationValue: resolvedDeviationValue,
      hedgeRatio: resolvedHedgeRatio,
    });
    if (pairEntryError) {
      return res.status(400).json({ error: `${pairEntryError} Сделка не сохранена.` });
    }

    const tariff = getBrokerTariff(brokerTariffId);
    const entryCosts = calcTradeExecutionCosts({
      strategyCode,
      direction,
      deviationValue: resolvedDeviationValue ?? 0,
      hedgeRatio: resolvedHedgeRatio,
      contractNotionalRub: pairSecid && strategyCode === 'H1' ? pairEntryPrice : null,
      ...(strategyCode === 'H1' && direction === 'Pair / Spread' && primaryQuantity !== null && pairQuantity !== null
        ? {
            notionalRub,
            spotNotionalRub: primaryQuantity * actualEntryPrice,
            futuresNotionalRub: pairQuantity * (pairEntryPrice ?? 0),
            futuresContractsCount: pairQuantity,
          }
        : {}),
      commissionBuyBps: tariff.commissionBuyBps,
      commissionSellBps: tariff.commissionSellBps,
      exchangeFeeBps: tariff.exchangeFeeBps,
      futuresContractFeeRub: tariff.futuresContractFeeRub,
    });
    const commissionRub = Number((notionalRub * (entryCosts.entryAllCommissionBps / 10000)).toFixed(2));

    // Entry slippage vs planned open price (positive means worse fill)
    const primaryLegDirection = direction === 'Pair / Spread'
      ? getPairPrimaryLegDirection(strategyCode, resolvedDeviationValue ?? 0)
      : direction;
    const rawSlipRatio =
      primaryLegDirection === 'Short'
        ? (plannedEntryPrice - actualEntryPrice) / plannedEntryPrice
        : (actualEntryPrice - plannedEntryPrice) / plannedEntryPrice;
    const slippageRub = Number((notionalRub * rawSlipRatio).toFixed(2));

    const [created] = await db
      .insert(paperTrades)
      .values({
        signalId: Number.isInteger(signalId) && signalId! > 0 ? signalId : null,
        secid,
        pairSecid,
        strategyCode,
        direction,
        brokerTariffId: tariff.id,
        signalDate,
        entryDate,
        plannedEntryPrice,
        actualEntryPrice,
        pairEntryPrice,
        ...executionTimes,
        primaryQuantity,
        pairQuantity,
        pairEntryPriceSource: pairEntryPrice !== null ? 'ACTUAL_CAPTURED' : null,
        deviationValue: resolvedDeviationValue,
        hedgeRatio: resolvedHedgeRatio,
        notionalRub,
        commissionRub,
        fundingCostRub: 0,
        slippageRub,
        netPnlRub: Number((-commissionRub - slippageRub).toFixed(2)),
        netReturnPct: Number((((-commissionRub - slippageRub) / notionalRub) * 100).toFixed(3)),
        status: 'OPEN',
        notes,
        userUid: req.user?.uid ?? 'workspace',
      })
      .returning();

    res.status(201).json(created);
  } catch (error) {
    console.error('Create paper trade error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨┐╨╕╤Б╨╕ ╤Б╨┤╨╡╨╗╨║╨╕ ╨▓ ╨┤╨╜╨╡╨▓╨╜╨╕╨║.' });
  }
});

app.patch('/api/paper-trades/:id', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Некорректный идентификатор сделки.' });
    }

    const [existing] = await db.select().from(paperTrades).where(and(
      eq(paperTrades.id, id),
      or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace'))
    )).limit(1);
    if (!existing) return res.status(404).json({ error: 'Сделка не найдена.' });

    const actionStatus = String(req.body?.status ?? 'CLOSED');
    if (actionStatus === 'EDIT') {
      const body = req.body ?? {};
      const numericFields = [
        'plannedEntryPrice', 'actualEntryPrice', 'pairEntryPrice', 'deviationValue',
        'hedgeRatio', 'plannedExitPrice', 'actualExitPrice', 'pairExitPrice',
        'notionalRub', 'commissionRub', 'fundingCostRub', 'slippageRub',
        'primaryQuantity', 'pairQuantity',
      ] as const;
      const next: Record<string, unknown> = {};
      for (const field of numericFields) {
        if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
        const raw = body[field];
        if ((field === 'pairEntryPrice' || field === 'deviationValue' || field === 'hedgeRatio' ||
          field === 'plannedExitPrice' || field === 'actualExitPrice' || field === 'pairExitPrice' ||
          field === 'primaryQuantity' || field === 'pairQuantity') &&
          (raw === null || raw === '')) {
          next[field] = null;
          continue;
        }
        const value = Number(raw);
        if (!Number.isFinite(value)) {
          return res.status(400).json({ error: `Поле ${field}: укажите корректное числовое значение.` });
        }
        next[field] = value;
      }
      const merged = { ...existing, ...next } as typeof existing;
      if (merged.plannedEntryPrice <= 0 || merged.actualEntryPrice <= 0 || merged.notionalRub < 1000 ||
        merged.commissionRub < 0 || merged.fundingCostRub < 0 ||
        (merged.strategyCode === 'H1' && merged.direction === 'Pair / Spread' &&
          ((merged.primaryQuantity === null) !== (merged.pairQuantity === null) ||
            (merged.primaryQuantity !== null && !Number.isInteger(merged.primaryQuantity)) ||
            (merged.pairQuantity !== null && !Number.isInteger(merged.pairQuantity)))) ||
        (merged.pairEntryPrice !== null && merged.pairEntryPrice <= 0) ||
        (merged.pairExitPrice !== null && merged.pairExitPrice <= 0) ||
        (merged.hedgeRatio !== null && merged.hedgeRatio <= 0) ||
        (merged.plannedExitPrice !== null && merged.plannedExitPrice <= 0) ||
        (merged.actualExitPrice !== null && merged.actualExitPrice <= 0)) {
        return res.status(400).json({ error: 'Проверьте цены, номинал и расходы: значения должны быть положительными (кроме проскальзывания, которое может быть отрицательным).' });
      }
      for (const field of ['primaryEntryAt', 'pairEntryAt', 'primaryExitAt', 'pairExitAt'] as const) {
        if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
        const value = body[field] == null || body[field] === '' ? null : String(body[field]);
        if (value !== null && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))) {
          return res.status(400).json({ error: `Некорректное время исполнения: ${field}. Используйте ISO-8601 с часовым поясом.` });
        }
        next[field] = value;
      }
      for (const field of ['signalDate', 'entryDate', 'exitDate'] as const) {
        if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
        const value = body[field] == null || body[field] === '' ? null : String(body[field]);
        if (field !== 'exitDate' && (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value))) {
          return res.status(400).json({ error: `Некорректная дата: ${field}.` });
        }
        if (value !== null && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return res.status(400).json({ error: `Некорректная дата: ${field}.` });
        }
        next[field] = value;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'brokerTariffId')) {
        const tariffId = String(body.brokerTariffId);
        if (getBrokerTariff(tariffId).id !== tariffId) {
          return res.status(400).json({ error: 'Неизвестный тариф брокера.' });
        }
        next.brokerTariffId = tariffId;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'notes')) {
        next.notes = String(body.notes ?? '').slice(0, 500);
      }

      const [sourceSignal] = merged.signalId !== null
        ? await db.select().from(screenerSignals).where(eq(screenerSignals.id, merged.signalId)).limit(1)
        : [];
      const signalMatchesTrade = sourceSignal &&
        sourceSignal.secid === merged.secid &&
        sourceSignal.strategyCode === merged.strategyCode &&
        sourceSignal.direction === merged.direction &&
        (sourceSignal.pairSecid ?? null) === merged.pairSecid;
      const signalParams = signalMatchesTrade && sourceSignal.paramsSnapshot && typeof sourceSignal.paramsSnapshot === 'object'
        ? sourceSignal.paramsSnapshot as Record<string, unknown>
        : {};
      const resolvedDeviationValue = merged.deviationValue ?? (signalMatchesTrade ? sourceSignal.deviationValue : null);
      const resolvedHedgeRatio = merged.hedgeRatio ??
        (typeof signalParams.hedgeRatio === 'number' && signalParams.hedgeRatio > 0 ? signalParams.hedgeRatio : null);

      let pnlQuality: 'EXACT' | 'INCOMPLETE' = 'EXACT';
      let netPnlRub: number | null = merged.netPnlRub;
      let netReturnPct: number | null = merged.netReturnPct;
      if (merged.status === 'CLOSED') {
        pnlQuality = merged.actualExitPrice === null ? 'INCOMPLETE' : resolveTradePnlQuality({
          strategyCode: merged.strategyCode,
          direction: merged.direction,
          pairEntryPrice: merged.pairEntryPrice,
          pairExitPrice: merged.pairExitPrice,
          deviationValue: resolvedDeviationValue,
          hedgeRatio: resolvedHedgeRatio,
        });
        if (pnlQuality === 'EXACT' && validateH1PairPriceMovement({
          strategyCode: merged.strategyCode,
          direction: merged.direction,
          entryPrice: merged.actualEntryPrice,
          exitPrice: merged.actualExitPrice,
          pairEntryPrice: merged.pairEntryPrice,
          pairExitPrice: merged.pairExitPrice,
        })) pnlQuality = 'INCOMPLETE';
        if (pnlQuality === 'EXACT' && merged.actualExitPrice !== null) {
          const grossReturnRatio = computeTradeGrossReturnRatio({
            strategyCode: merged.strategyCode,
            direction: merged.direction,
            entryPrice: merged.actualEntryPrice,
            exitPrice: merged.actualExitPrice,
            pairEntryPrice: merged.pairEntryPrice,
            pairExitPrice: merged.pairExitPrice,
            deviationValue: resolvedDeviationValue ?? 0,
            hedgeRatio: resolvedHedgeRatio,
            ...(merged.strategyCode === 'H1' && merged.primaryQuantity !== null && merged.pairQuantity !== null
              ? {
                  spotQuantity: merged.primaryQuantity,
                  futuresContractsCount: merged.pairQuantity,
                  referenceNotionalRub: merged.notionalRub,
                }
              : {}),
          });
          netPnlRub = Number((merged.notionalRub * grossReturnRatio -
            merged.commissionRub - merged.fundingCostRub - merged.slippageRub).toFixed(2));
          netReturnPct = Number(((netPnlRub / merged.notionalRub) * 100).toFixed(3));
        } else {
          netPnlRub = null;
          netReturnPct = null;
        }
      }
      if (Object.prototype.hasOwnProperty.call(next, 'pairEntryPrice') && next.pairEntryPrice !== null) {
        next.pairEntryPriceSource = 'MANUAL_BACKFILL';
      }
      if (merged.status === 'CLOSED') {
        next.pnlQuality = pnlQuality;
        next.netPnlRub = netPnlRub;
        next.netReturnPct = netReturnPct;
      }
      const [updated] = await db.update(paperTrades).set(next as Partial<typeof paperTrades.$inferInsert>)
        .where(and(eq(paperTrades.id, id), or(
          eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace')
        ))).returning();
      return res.json(updated);
    }
    if (actionStatus === 'CANCELLED') {
      const [updated] = await db.update(paperTrades)
        .set({ status: 'CANCELLED', closedAt: new Date() })
        .where(and(eq(paperTrades.id, id), or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace'))))
        .returning();
      return res.json(updated);
    }

    const isPair = existing.direction === 'Pair / Spread';
    const requestedPairEntryPrice = req.body?.pairEntryPrice != null ? Number(req.body.pairEntryPrice) : null;
    const requestedPairExitPrice = req.body?.pairExitPrice != null ? Number(req.body.pairExitPrice) : null;

    // Legacy closed pairs can be fully accounted later when the user recovers the actual
    // historical fill of the missing leg. Never use a daily-open estimate as a real fill.
    if (existing.status === 'CLOSED') {
      if (!isPair || existing.pnlQuality !== 'INCOMPLETE' ||
        (requestedPairEntryPrice === null && requestedPairExitPrice === null)) {
        return res.status(409).json({ error: 'Для восстановления PnL укажите недостающую фактическую цену одной или обеих ног.' });
      }
      const pairEntryPrice = requestedPairEntryPrice ?? existing.pairEntryPrice ?? null;
      const pairExitPrice = requestedPairExitPrice ?? existing.pairExitPrice ?? null;
      if (!Number.isFinite(pairEntryPrice) || (pairEntryPrice ?? 0) <= 0 ||
        !Number.isFinite(pairExitPrice) || (pairExitPrice ?? 0) <= 0) {
        return res.status(400).json({ error: 'Для полного PnL нужны положительные фактические цены входа и выхода второй ноги.' });
      }
      const [sourceSignal] = existing.signalId !== null
        ? await db.select().from(screenerSignals).where(eq(screenerSignals.id, existing.signalId)).limit(1)
        : [];
      const signalMatchesTrade = sourceSignal &&
        sourceSignal.secid === existing.secid &&
        sourceSignal.strategyCode === existing.strategyCode &&
        sourceSignal.direction === existing.direction &&
        (sourceSignal.pairSecid ?? null) === existing.pairSecid;
      const signalParams = signalMatchesTrade && sourceSignal.paramsSnapshot && typeof sourceSignal.paramsSnapshot === 'object'
        ? sourceSignal.paramsSnapshot as Record<string, unknown>
        : {};
      const resolvedDeviationValue = existing.deviationValue ?? (signalMatchesTrade ? sourceSignal.deviationValue : null);
      const resolvedHedgeRatio = existing.hedgeRatio ??
        (typeof signalParams.hedgeRatio === 'number' && signalParams.hedgeRatio > 0 ? signalParams.hedgeRatio : null);
      const h1PriceValidationError = validateH1PairPriceMovement({
        strategyCode: existing.strategyCode,
        direction: existing.direction,
        entryPrice: existing.actualEntryPrice,
        exitPrice: existing.actualExitPrice,
        pairEntryPrice,
        pairExitPrice,
      });
      if (existing.actualExitPrice === null || resolvedDeviationValue === null ||
        (existing.strategyCode === 'H7' && (!resolvedHedgeRatio || resolvedHedgeRatio <= 0)) ||
        h1PriceValidationError) {
        return res.status(422).json({
          error: h1PriceValidationError ??
            'Для восстановления PnL не хватает фактических цен обеих ног, исходного отклонения или hedge ratio. Запись не изменена.',
        });
      }
      const grossReturnRatio = computeTradeGrossReturnRatio({
        strategyCode: existing.strategyCode,
        direction: existing.direction,
        entryPrice: existing.actualEntryPrice,
        exitPrice: existing.actualExitPrice,
        pairEntryPrice,
        pairExitPrice,
        deviationValue: resolvedDeviationValue,
        hedgeRatio: resolvedHedgeRatio,
        ...(existing.strategyCode === 'H1' && existing.primaryQuantity !== null && existing.pairQuantity !== null
          ? {
              spotQuantity: existing.primaryQuantity,
              futuresContractsCount: existing.pairQuantity,
              referenceNotionalRub: existing.notionalRub,
            }
          : {}),
      });
      const netPnlRub = Number((
        existing.notionalRub * grossReturnRatio -
        existing.commissionRub - existing.fundingCostRub - existing.slippageRub
      ).toFixed(2));
      const [updated] = await db.update(paperTrades).set({
        pairEntryPrice,
        pairExitPrice,
        pairEntryPriceSource: requestedPairEntryPrice !== null ? 'MANUAL_BACKFILL' : existing.pairEntryPriceSource,
        pnlQuality: 'EXACT',
        netPnlRub,
        netReturnPct: Number(((netPnlRub / existing.notionalRub) * 100).toFixed(3)),
      }).where(and(
        eq(paperTrades.id, id),
        or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace'))
      )).returning();
      return res.json(updated);
    }

    const actualExitPrice = Number(req.body?.actualExitPrice);
    const pairExitPrice = req.body?.pairExitPrice != null ? Number(req.body.pairExitPrice) : null;
    const pairEntryPrice = requestedPairEntryPrice ?? existing.pairEntryPrice ?? null;
    const exitDate = String(req.body?.exitDate ?? new Date().toISOString().slice(0, 10));
    const primaryExitAt = req.body?.primaryExitAt == null || req.body.primaryExitAt === ''
      ? existing.primaryExitAt
      : String(req.body.primaryExitAt);
    const pairExitAt = req.body?.pairExitAt == null || req.body.pairExitAt === ''
      ? existing.pairExitAt
      : String(req.body.pairExitAt);
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 500) : existing.notes;

    const executionTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/;
    if ([primaryExitAt, pairExitAt].some((value) =>
      value !== null && (!executionTimePattern.test(value) || !Number.isFinite(Date.parse(value)))
    )) {
      return res.status(400).json({ error: 'Время выхода должно быть ISO-8601 с часовым поясом.' });
    }

    if (!Number.isFinite(actualExitPrice) || actualExitPrice <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(exitDate)) {
      return res.status(400).json({ error: 'Укажите корректную фактическую цену выхода и дату закрытия.' });
    }
    if (isPair && (!Number.isFinite(pairExitPrice) || (pairExitPrice ?? 0) <= 0)) {
      return res.status(400).json({ error: 'Для закрытия парной сделки обязательна фактическая цена выхода второй ноги.' });
    }
    if (pairEntryPrice !== null && (!Number.isFinite(pairEntryPrice) || pairEntryPrice <= 0)) {
      return res.status(400).json({ error: 'Фактическая цена входа второй ноги должна быть положительной.' });
    }

    const [sourceSignal] = isPair && existing.signalId !== null
      ? await db.select().from(screenerSignals).where(eq(screenerSignals.id, existing.signalId)).limit(1)
      : [];
    const signalMatchesTrade = sourceSignal &&
      sourceSignal.secid === existing.secid &&
      sourceSignal.strategyCode === existing.strategyCode &&
      sourceSignal.direction === existing.direction &&
      (sourceSignal.pairSecid ?? null) === existing.pairSecid;
    const signalParams = signalMatchesTrade && sourceSignal.paramsSnapshot && typeof sourceSignal.paramsSnapshot === 'object'
      ? sourceSignal.paramsSnapshot as Record<string, unknown>
      : {};
    const resolvedDeviationValue = existing.deviationValue ?? (signalMatchesTrade ? sourceSignal.deviationValue : null);
    const resolvedHedgeRatio = existing.hedgeRatio ??
      (typeof signalParams.hedgeRatio === 'number' && signalParams.hedgeRatio > 0 ? signalParams.hedgeRatio : null);

    let pnlQuality = resolveTradePnlQuality({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      pairEntryPrice,
      pairExitPrice,
      deviationValue: resolvedDeviationValue,
      hedgeRatio: resolvedHedgeRatio,
    });
    if (pnlQuality === 'EXACT' && validateH1PairPriceMovement({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      entryPrice: existing.actualEntryPrice,
      exitPrice: actualExitPrice,
      pairEntryPrice,
      pairExitPrice,
    })) pnlQuality = 'INCOMPLETE';
    const hasCompletePairInputs = pnlQuality === 'EXACT';

    const dataset = await loadMarketDataset();
    const cbrRate = getKeyRateForDate(dataset, existing.entryDate);
    const defaultDynamicRepo = cbrRate !== null ? Number((cbrRate + 2.5).toFixed(2)) : 18.5;
    const fundingRateAnnualPct = req.body?.fundingRateAnnualPct !== undefined
      ? Math.max(0, Number(req.body.fundingRateAnnualPct))
      : defaultDynamicRepo;

    const tariff = getBrokerTariff(existing.brokerTariffId);
    const exitCosts = calcTradeExecutionCosts({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      deviationValue: resolvedDeviationValue ?? 0,
      hedgeRatio: resolvedHedgeRatio,
      // H1 FORTS exit fee is based on the actual exit contract notional.
      contractNotionalRub: existing.strategyCode === 'H1' ? pairExitPrice : pairEntryPrice,
      ...(existing.strategyCode === 'H1' && existing.primaryQuantity !== null && existing.pairQuantity !== null
        ? {
            notionalRub: existing.notionalRub,
            spotNotionalRub: existing.primaryQuantity * actualExitPrice,
            futuresNotionalRub: existing.pairQuantity * (pairExitPrice ?? 0),
            futuresContractsCount: existing.pairQuantity,
          }
        : {}),
      commissionBuyBps: tariff.commissionBuyBps,
      commissionSellBps: tariff.commissionSellBps,
      exchangeFeeBps: tariff.exchangeFeeBps,
      futuresContractFeeRub: tariff.futuresContractFeeRub,
      slippageBpsPerSide: 3,
    });
    const exitCommRub = existing.notionalRub * (exitCosts.exitAllCommissionBps / 10000);
    const totalCommissionRub = Number((existing.commissionRub + exitCommRub).toFixed(2));
    const exitSlippageRub = existing.notionalRub * (exitCosts.exitSlippageBps / 10000);
    const totalSlippageRub = Number((existing.slippageRub + exitSlippageRub).toFixed(2));

    const calDays = Math.max(1, Math.round(
      (Date.parse(`${exitDate}T00:00:00Z`) - Date.parse(`${existing.entryDate}T00:00:00Z`)) / 86400_000
    ));
    const borrowFraction = isPair && resolvedDeviationValue === null
      ? 0
      : computeTradeBorrowFraction(existing.strategyCode, existing.direction, resolvedDeviationValue ?? 0, resolvedHedgeRatio);
    const fundingCostRub = borrowFraction > 0
      ? Number((existing.notionalRub * (fundingRateAnnualPct / 100) * (calDays / 365) * borrowFraction).toFixed(2))
      : 0;

    const grossReturnRatio = hasCompletePairInputs ? computeTradeGrossReturnRatio({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      entryPrice: existing.actualEntryPrice,
      exitPrice: actualExitPrice,
      pairEntryPrice,
      pairExitPrice,
      deviationValue: resolvedDeviationValue ?? 0,
      hedgeRatio: resolvedHedgeRatio,
      ...(existing.strategyCode === 'H1' && existing.primaryQuantity !== null && existing.pairQuantity !== null
        ? {
            spotQuantity: existing.primaryQuantity,
            futuresContractsCount: existing.pairQuantity,
            referenceNotionalRub: existing.notionalRub,
          }
        : {}),
    }) : null;

    const netPnlRub = grossReturnRatio === null ? null : Number((
      existing.notionalRub * grossReturnRatio - totalCommissionRub - fundingCostRub - totalSlippageRub
    ).toFixed(2));
    const netReturnPct = netPnlRub === null ? null : Number(((netPnlRub / existing.notionalRub) * 100).toFixed(3));

    const [updated] = await db.update(paperTrades).set({
      actualExitPrice,
      pairEntryPrice: isPair ? pairEntryPrice : existing.pairEntryPrice,
      pairExitPrice: isPair ? pairExitPrice : existing.pairExitPrice,
      pairEntryPriceSource: isPair && pairEntryPrice !== null
        ? (existing.pairEntryPriceSource ?? (requestedPairEntryPrice !== null ? 'MANUAL_BACKFILL' : 'ACTUAL_CAPTURED'))
        : existing.pairEntryPriceSource,
      plannedExitPrice: actualExitPrice,
      exitDate,
      primaryExitAt,
      pairExitAt,
      commissionRub: totalCommissionRub,
      fundingCostRub,
      slippageRub: totalSlippageRub,
      netPnlRub,
      netReturnPct,
      pnlQuality,
      status: 'CLOSED',
      notes,
      closedAt: new Date(),
    }).where(and(
      eq(paperTrades.id, id),
      or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace'))
    )).returning();

    res.json(updated);
  } catch (error) {
    console.error('Close paper trade error:', error);
    res.status(500).json({ error: 'Ошибка закрытия бумажной сделки.' });
  }
});

app.delete('/api/paper-trades/:id', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ ╨╕╨┤╨╡╨╜╤В╨╕╤Д╨╕╨║╨░╤В╨╛╤А ╤Б╨┤╨╡╨╗╨║╨╕.' });
    }
    const deleted = await db.delete(paperTrades).where(and(eq(paperTrades.id, id), or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace')))).returning({ id: paperTrades.id });
    if (deleted.length === 0) {
      return res.status(404).json({ error: '╨б╨┤╨╡╨╗╨║╨░ ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜╨░.' });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Delete paper trade error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╤Г╨┤╨░╨╗╨╡╨╜╨╕╤П ╤Б╨┤╨╡╨╗╨║╨╕ ╨╕╨╖ ╨┤╨╜╨╡╨▓╨╜╨╕╨║╨░.' });
  }
});

// Telegram Daily Digest Alert Settings & Sending
app.get('/api/alerts/config', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    const [existing] = await db
      .select()
      .from(alertSettings)
      .where(eq(alertSettings.channelType, 'telegram'))
      .limit(1);

    const botTokenConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim());
    if (!existing) {
      return res.json({
        channelType: 'telegram',
        chatId: '',
        enabled: false,
        minSignalStrength: 60,
        onlyOosConfirmed: false,
        sendTimeMsk: '19:15',
        botTokenConfigured,
        lastSentAt: null,
        lastStatus: botTokenConfigured
          ? '╨г╨║╨░╨╢╨╕╤В╨╡ Chat ID ╨╕ ╨▓╨║╨╗╤О╤З╨╕╤В╨╡ ╤Г╨▓╨╡╨┤╨╛╨╝╨╗╨╡╨╜╨╕╤П'
          : '╨Ф╨╛╨▒╨░╨▓╤М╤В╨╡ ╤Б╨╡╨║╤А╨╡╤В TELEGRAM_BOT_TOKEN ╨▓ ╨┐╨╡╤А╨╡╨╝╨╡╨╜╨╜╤Л╨╡ ╨╛╨║╤А╤Г╨╢╨╡╨╜╨╕╤П ╤Б╨╡╤А╨▓╨╡╤А╨░',
      });
    }

    res.json({
      channelType: existing.channelType,
      chatId: existing.chatId,
      enabled: existing.enabled,
      minSignalStrength: existing.minSignalStrength,
      onlyOosConfirmed: existing.onlyOosConfirmed,
      sendTimeMsk: existing.sendTimeMsk,
      botTokenConfigured,
      lastSentAt: existing.lastSentAt ? existing.lastSentAt.toISOString() : null,
      lastStatus: existing.lastStatus,
    });
  } catch (error) {
    console.error('Get alert config error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╨╜╨░╤Б╤В╤А╨╛╨╡╨║ ╤Г╨▓╨╡╨┤╨╛╨╝╨╗╨╡╨╜╨╕╨╣.' });
  }
});

app.post('/api/alerts/config', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const chatId = String(req.body?.chatId ?? '').trim();
    const enabled = Boolean(req.body?.enabled);
    const minSignalStrength = Math.max(0, Math.min(100, Number(req.body?.minSignalStrength ?? 60)));
    const onlyOosConfirmed = Boolean(req.body?.onlyOosConfirmed);
    const sendTimeMsk = String(req.body?.sendTimeMsk ?? '19:15').trim();

    if (chatId && !/^(-?\d{4,20}|@[a-zA-Z0-9_]{4,32})$/.test(chatId)) {
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ Telegram Chat ID (╤Г╨║╨░╨╢╨╕╤В╨╡ ╤З╨╕╤Б╨╗╨╛╨▓╨╛╨╣ ID ╨╕╨╗╨╕ @username ╨║╨░╨╜╨░╨╗╨░).' });
    }
    if (!/^\d{2}:\d{2}$/.test(sendTimeMsk)) {
      return res.status(400).json({ error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╨▓╤А╨╡╨╝╤П ╨╛╤В╨┐╤А╨░╨▓╨║╨╕ ╨▓ ╤Д╨╛╤А╨╝╨░╤В╨╡ ╨з╨з:╨Ь╨Ь (╨Ь╨б╨Ъ).' });
    }

    const botTokenConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim());
    const [saved] = await db
      .insert(alertSettings)
      .values({
        channelType: 'telegram',
        chatId,
        enabled,
        minSignalStrength,
        onlyOosConfirmed,
        sendTimeMsk,
        lastStatus: enabled ? '╨Р╨║╤В╨╕╨▓╨╜╨╛' : '╨Ю╤В╨║╨╗╤О╤З╨╡╨╜╨╛',
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: alertSettings.channelType,
        set: {
          chatId,
          enabled,
          minSignalStrength,
          onlyOosConfirmed,
          sendTimeMsk,
          lastStatus: enabled ? '╨Э╨░╤Б╤В╤А╨╛╨╣╨║╨╕ ╤Б╨╛╤Е╤А╨░╨╜╨╡╨╜╤Л' : '╨Ю╤В╨║╨╗╤О╤З╨╡╨╜╨╛',
          updatedAt: new Date(),
        },
      })
      .returning();

    res.json({
      channelType: saved.channelType,
      chatId: saved.chatId,
      enabled: saved.enabled,
      minSignalStrength: saved.minSignalStrength,
      onlyOosConfirmed: saved.onlyOosConfirmed,
      sendTimeMsk: saved.sendTimeMsk,
      botTokenConfigured,
      lastSentAt: saved.lastSentAt ? saved.lastSentAt.toISOString() : null,
      lastStatus: saved.lastStatus,
    });
  } catch (error) {
    console.error('Save alert config error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╤Б╨╛╤Е╤А╨░╨╜╨╡╨╜╨╕╤П ╨╜╨░╤Б╤В╤А╨╛╨╡╨║ Telegram.' });
  }
});

app.post('/api/alerts/send-test', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    const [cfg] = await db
      .select()
      .from(alertSettings)
      .where(eq(alertSettings.channelType, 'telegram'))
      .limit(1);

    const activeSignals = await db
      .select()
      .from(screenerSignals)
      .where(eq(screenerSignals.isActive, true))
      .orderBy(desc(screenerSignals.signalStrength));

    const dataset = await loadMarketDataset();
    const latestKeyRatePct =
      dataset.keyRateSeries.length > 0
        ? dataset.keyRateSeries[dataset.keyRateSeries.length - 1].ratePct
        : null;

    const digestText = buildTelegramDigestText(
      activeSignals,
      cfg?.minSignalStrength ?? 60,
      cfg?.onlyOosConfirmed ?? false,
      latestKeyRatePct
    );

    if (!botToken) {
      return res.status(400).json({
        error: '╨б╨╡╤А╨▓╨╡╤А╨╜╨░╤П ╨┐╨╡╤А╨╡╨╝╨╡╨╜╨╜╨░╤П TELEGRAM_BOT_TOKEN ╨╜╨╡ ╨╖╨░╨┤╨░╨╜╨░. ╨Ф╨╛╨▒╨░╨▓╤М╤В╨╡ ╤В╨╛╨║╨╡╨╜ ╨▒╨╛╤В╨░ ╨▓ Secrets ╨┐╨░╨╜╨╡╨╗╨╕ ╨┐╤А╨╕╨╗╨╛╨╢╨╡╨╜╨╕╤П.',
        previewText: digestText,
      });
    }
    if (!cfg?.chatId) {
      return res.status(400).json({
        error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╨╕ ╤Б╨╛╤Е╤А╨░╨╜╨╕╤В╨╡ Telegram Chat ID ╨┐╨╡╤А╨╡╨┤ ╨╛╤В╨┐╤А╨░╨▓╨║╨╛╨╣.',
        previewText: digestText,
      });
    }

    const tgUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
    await fetchAllowlistedText(tgUrl, {
      method: 'POST',
      timeoutMs: 10000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: cfg.chatId,
        text: digestText,
      }),
    });

    await db
      .update(alertSettings)
      .set({
        lastSentAt: new Date(),
        lastStatus: `╨Ю╤В╨┐╤А╨░╨▓╨╗╨╡╨╜╨╛ (${activeSignals.length} ╤Б╨╕╨│╨╜╨░╨╗╨╛╨▓ ╨▓ ╤Б╨▓╨╛╨┤╨║╨╡)`,
        updatedAt: new Date(),
      })
      .where(eq(alertSettings.channelType, 'telegram'));

    res.json({ ok: true, previewText: digestText });
  } catch (error) {
    console.error('Telegram send error:', error);
    res.status(502).json({
      error: error instanceof Error ? `╨Ю╤И╨╕╨▒╨║╨░ ╨╛╤В╨┐╤А╨░╨▓╨║╨╕ ╨▓ Telegram API: ${error.message}` : '╨Ю╤И╨╕╨▒╨║╨░ ╨╛╤В╨┐╤А╨░╨▓╨║╨╕ ╨▓ Telegram API',
    });
  }
});

/** ╨Ш╨╜╨╕╤Ж╨╕╨░╨╗╨╕╨╖╨╕╤А╤Г╨╡╤В Vite dev middleware ╨╕╨╗╨╕ ╤Б╤В╨░╤В╨╕╤З╨╡╤Б╨║╤Г╤О ╤Б╨▒╨╛╤А╨║╤Г `dist/` ╨╕ ╨╖╨░╨┐╤Г╤Б╨║╨░╨╡╤В ╤Б╨╡╤А╨▓╨╡╤А + ╨┐╨╗╨░╨╜╨╕╤А╨╛╨▓╤Й╨╕╨║ EOD. */
async function startServer() {
  // Apply required PostgreSQL schema changes before accepting traffic.
  await runDatabaseMigrations();

  const port = Number(process.env.PORT ?? 3000);
  // Hosted preview environments provide PORT and need access through their reverse proxy.
  // Local runs without PORT remain loopback-only.
  const host = process.env.HOST ?? (process.env.PORT ? '0.0.0.0' : '127.0.0.1');

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      // Express owns the HTTP server. Disable the dev-only HMR websocket:
      // hosted preview proxies do not reliably forward this separate socket.
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, host, () => {
    console.log(`MOEX-Alpha-Research server listening on ${host}:${port}`);
    if (host !== '127.0.0.1' && host !== 'localhost') {
      console.warn(
        `[security] Bound to ${host}:${port} without authentication. Do not expose this port publicly.`
      );
    }
    startDailyScheduler();
    // ╨Р╤Б╨╕╨╜╤Е╤А╨╛╨╜╨╜╤Л╨╣ ╨┐╤А╨╛╨│╤А╨╡╨▓ in-memory ╨║╤Н╤И╨░ ╨┤╨░╤В╨░╤Б╨╡╤В╨░ ╨┐╨╛╤Б╨╗╨╡ ╤Б╤В╨░╤А╤В╨░ HTTP-╤Б╨╡╤А╨▓╨╡╤А╨░
    ensureMarketRepositorySeeded()
      .then(() => loadMarketDataset())
      .catch((err) => console.error('Initial background cache warm-up warning:', err))
      .finally(() => {
        // Start the hourly checker even if the optional cache warm-up fails.
        startAutoDataSync();
      });
  });
}

startServer();
