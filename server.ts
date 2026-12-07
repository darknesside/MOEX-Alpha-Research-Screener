/**
 * @file HTTP-сервер Express + Vite SSR/SPA на порту 3000:
 * REST API скринера, бэктестов, 2D Grid-Search оптимизатора, портфельного симулятора,
 * журнала бумажных сделок, аудита данных, кэша в памяти, планировщика EOD и Telegram-уведомлений.
 */
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, count, desc, eq, or, sql } from 'drizzle-orm';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

// Проверка доступности сервиса (health check)
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'moex-alpha-research' });
});

let bootstrapLock: Promise<void> | null = null;

/** Идемпотентная первичная инициализация репозитория данных и эталонного скринера/экспериментов. */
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

// SEE FULL FILE IN FOLLOW-UP - PARTIAL RESTORE START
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
    res.status(500).json({ error: 'Не удалось инициализировать рабочее пространство.' });
  }
});

console.error('INCOMPLETE SERVER RESTORE - full file must be restored');
process.exit(1);
