/**
 * @file HTTP-╤Б╨╡╤А╨▓╨╡╤А Express + Vite SSR/SPA ╨╜╨░ ╨┐╨╛╤А╤В╤Г 3000:
 * REST API ╤Б╨║╤А╨╕╨╜╨╡╤А╨░, ╨▒╤Н╨║╤В╨╡╤Б╤В╨╛╨▓, 2D Grid-Search ╨╛╨┐╤В╨╕╨╝╨╕╨╖╨░╤В╨╛╤А╨░, ╨┐╨╛╤А╤В╤Д╨╡╨╗╤М╨╜╨╛╨│╨╛ ╤Б╨╕╨╝╤Г╨╗╤П╤В╨╛╤А╨░,
 * ╨╢╤Г╤А╨╜╨░╨╗╨░ ╨▒╤Г╨╝╨░╨╢╨╜╤Л╤Е ╤Б╨┤╨╡╨╗╨╛╨║, ╨░╤Г╨┤╨╕╤В╨░ ╨┤╨░╨╜╨╜╤Л╤Е, ╨║╤Н╤И╨░ ╨▓ ╨┐╨░╨╝╤П╤В╨╕, ╨┐╨╗╨░╨╜╨╕╤А╨╛╨▓╤Й╨╕╨║╨░ EOD ╨╕ Telegram-╤Г╨▓╨╡╨┤╨╛╨╝╨╗╨╡╨╜╨╕╨╣.
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, count, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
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
  resolveTradePnlQuality,
  validateH1PairPriceMovement,
  validatePairTradeEntry,
} from './src/engine/tradeAccounting.ts';
import {
  type BarPoint,
  getKeyRateForDate,
  getMarketCacheStatus,
  loadMarketDataset,
  updateCachedStrategyLifecycle,
  invalidateMarketCache,
} from './src/engine/marketCache.ts';
import { evaluateHourlyH1Diagnostics } from './src/engine/hourlyH1Diagnostics.ts';
import { evaluateMinuteH1Diagnostics } from './src/engine/minuteH1Diagnostics.ts';
import { evaluateFuturesRolloverDiagnostics } from './src/engine/futuresRolloverDiagnostics.ts';
import {
  hashBacktestParams,
  hashBacktestParamsLegacy,
  runBacktestOnDataset,
  runGridSearchOptimization,
} from './src/engine/backtestEngine.ts';
import { runPortfolioSimulation } from './src/engine/portfolioSimulator.ts';
import { getAutoOptimizerAllowedAxes } from './src/engine/autoOptimizerProfiles.ts';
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
import { getAutoDataSyncStatus, runAutoDataSyncCheck, startAutoDataSync, runMinuteDataSyncCheck, startAutoMinuteDataSync } from './src/engine/dataSyncService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const readGitMetadata = (args: string[], fallback: string): string => {
  try {
    return execFileSync('git', args, {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || fallback;
  } catch {
    return fallback;
  }
};

const packageVersion = (() => {
  try {
    const packageJson = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version?: string };
    return packageJson.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const appVersionMetadata = {
  version: packageVersion,
  commit: (process.env.GITHUB_SHA ?? process.env.APP_GIT_SHA ?? readGitMetadata(['rev-parse', '--short=12', 'HEAD'], 'unknown')).slice(0, 12),
  branch: process.env.GITHUB_REF_NAME ?? process.env.APP_GIT_BRANCH ?? readGitMetadata(['branch', '--show-current'], 'unknown'),
  serverStartedAt: new Date().toISOString(),
};

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

// ╨Я╤А╨╛╨▓╨╡╤А╨║╨░ ╨┤╨╛╤Б╤В╤Г╨┐╨╜╨╛╤Б╤В╨╕ ╤Б╨╡╤А╨▓╨╕╤Б╨░ (health check)
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'moex-alpha-research' });
});

app.get('/api/version', (_req, res) => {
  res.json({
    ...appVersionMetadata,
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
  });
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

// Backward-compatible read: the retired toggle is permanently enabled; writes are no longer accepted.
app.get('/api/screener/settings', attachWorkspace, (_req: WorkspaceRequest, res) => {
  res.json({ includeArchivedStrategies: true, deprecated: true });
});

app.patch('/api/screener/settings', attachWorkspace, (_req: WorkspaceRequest, res) => {
  res.status(410).json({ error: 'Переключатель упразднён: все гипотезы H1–H7 оцениваются постоянно.' });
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
        .orderBy(sql`${screenerSignals.signalStrength} DESC NULLS LAST`),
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

app.get('/api/screener/hourly-h1-diagnostics', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    res.json(evaluateHourlyH1Diagnostics(dataset));
  } catch (error) {
    console.error('Failed to calculate hourly H1 diagnostics:', error);
    res.status(500).json({ error: 'Не удалось рассчитать часовую диагностику H1.' });
  }
});

app.get('/api/screener/minute-h1-diagnostics', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    // Match the collector's expanded universe: every configured single-stock
    // future whose underlying is present as a stock/preferred instrument.
    const futureRows = Array.from(dataset.instrumentsBySecid.values()).filter((instrument) => {
      if (instrument.assetType !== 'future' || !instrument.underlyingSecid) return false;
      const underlying = dataset.instrumentsBySecid.get(instrument.underlyingSecid);
      return underlying?.assetType === 'stock' || underlying?.assetType === 'pref';
    });
    const secids = Array.from(new Set([
      ...futureRows.map((future) => future.secid),
      ...futureRows.map((future) => future.underlyingSecid!),
    ]));
    // The rolling minute diagnostic needs only a bounded recent window.
    // Seven calendar days covers weekends/holidays while preventing this API
    // from loading the ever-growing minute table on every dashboard poll.
    const minuteWindowStart = new Date(Date.now() - 7 * 86400_000)
      .toISOString().slice(0, 10);
    const rows = secids.length > 0
      ? await db.select().from(marketBars)
        .where(and(
          eq(marketBars.timeframe, '1m'),
          inArray(marketBars.secid, secids),
          gte(marketBars.tradeDate, minuteWindowStart)
        ))
        .orderBy(asc(marketBars.tradeDate))
      : [];
    const minuteMaps = new Map<string, Map<string, BarPoint>>();
    // Preserve the configured pair universe even when MOEX returned zero bars
    // for one side; the evaluator needs empty maps to count it as a candidate.
    for (const secid of secids) minuteMaps.set(secid, new Map());
    for (const row of rows) {
      if (!minuteMaps.has(row.secid)) minuteMaps.set(row.secid, new Map());
      minuteMaps.get(row.secid)!.set(row.tradeDate, {
        tradeDate: row.tradeDate,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        adjClose: row.adjClose,
        volume: row.volume,
        turnoverRub: row.turnoverRub,
        openInterest: row.openInterest,
        contractSecid: row.contractSecid ?? null,
        isValid: row.isValid,
        qualityFlag: row.qualityFlag,
      });
    }
    res.json(evaluateMinuteH1Diagnostics(dataset, minuteMaps));
  } catch (error) {
    console.error('Failed to calculate minute H1 diagnostics:', error);
    res.status(500).json({ error: 'Не удалось рассчитать минутную диагностику H1.' });
  }
});

app.get('/api/screener/futures-rollover-diagnostics', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    await ensureMarketRepositorySeeded();
    const dataset = await loadMarketDataset();
    const futureSecids = Array.from(dataset.instrumentsBySecid.values())
      .filter((instrument) => instrument.assetType === 'future' && instrument.underlyingSecid)
      .map((instrument) => instrument.secid);
    if (futureSecids.length === 0) {
      return res.json(evaluateFuturesRolloverDiagnostics([]));
    }

    const longWindowStart = new Date(Date.now() - 180 * 86400_000).toISOString().slice(0, 10);
    const minuteWindowStart = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    const [longWindowRows, minuteRows] = await Promise.all([
      db.select({
        secid: marketBars.secid,
        tradeDate: marketBars.tradeDate,
        timeframe: marketBars.timeframe,
        contractSecid: marketBars.contractSecid,
        open: marketBars.open,
        close: marketBars.close,
      }).from(marketBars).where(and(
        inArray(marketBars.secid, futureSecids),
        inArray(marketBars.timeframe, ['1d', '1h']),
        gte(marketBars.tradeDate, longWindowStart),
      )),
      db.select({
        secid: marketBars.secid,
        tradeDate: marketBars.tradeDate,
        timeframe: marketBars.timeframe,
        contractSecid: marketBars.contractSecid,
        open: marketBars.open,
        close: marketBars.close,
      }).from(marketBars).where(and(
        inArray(marketBars.secid, futureSecids),
        eq(marketBars.timeframe, '1m'),
        gte(marketBars.tradeDate, minuteWindowStart),
      )),
    ]);
    res.json(evaluateFuturesRolloverDiagnostics([...longWindowRows, ...minuteRows]));
  } catch (error) {
    console.error('Failed to calculate futures rollover diagnostics:', error);
    res.status(500).json({ error: 'Не удалось рассчитать диагностику переключения фьючерсных контрактов.' });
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

app.post('/api/strategies/:code/optimized-params', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const experimentCode = String(req.body?.experimentCode ?? '').trim();
    const candidateCount = Number(req.body?.candidateCount);
    if (!/^H[1-7]$/.test(code) || !experimentCode || !Number.isInteger(candidateCount) || candidateCount < 1 || candidateCount > 1000) {
      return res.status(400).json({ error: 'Укажите стратегию, сохранённый эксперимент и корректное число проверенных вариантов.' });
    }

    const [experiment] = await db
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
    if (!experiment) {
      return res.status(404).json({ error: 'Сохранённый эксперимент этой стратегии не найден в доступном рабочем пространстве.' });
    }

    if (code === 'H4') {
      await db.update(strategies).set({
        optimizerStatus: 'BLOCKED_H4_PIT',
        optimizerMessage: 'H4 остаётся только исследовательской: источник PIT-отчётности не подтверждает историю редакций.',
        updatedAt: new Date(),
      }).where(eq(strategies.code, code));
      invalidateMarketCache();
      return res.json({
        active: false,
        optimizerStatus: 'BLOCKED_H4_PIT',
        message: 'H4 не активирована: защита Point-in-Time запрещает автоматическое применение неподтверждённых данных.',
      });
    }

    const [currentStrategy] = await db
      .select({ optimizedParams: strategies.optimizedParams })
      .from(strategies)
      .where(eq(strategies.code, code))
      .limit(1);
    if (!currentStrategy) {
      return res.status(404).json({ error: 'Стратегия не найдена.' });
    }

    const checklist = (experiment.confirmationChecklist ?? {}) as Record<string, unknown>;
    const requiredChecks = [
      'positiveNetExpectancy',
      'sufficientTrades',
      'positiveOosResult',
      'survivesCostStress',
      'noOverfittingGap',
    ];
    const failedChecks = requiredChecks.filter((key) => checklist[key] !== true);
    if (
      failedChecks.length > 0 ||
      experiment.isNegativeResult ||
      !experiment.paramsJson ||
      typeof experiment.paramsJson !== 'object' ||
      Array.isArray(experiment.paramsJson)
    ) {
      const message = failedChecks.length > 0
        ? `Не пройдены проверки: ${failedChecks.join(', ')}. Предыдущие активные параметры сохранены.`
        : 'Результат не прошёл проверку или не содержит корректный набор параметров. Предыдущие активные параметры сохранены.';
      await db.update(strategies).set({
        // A failed new run must not disable a previously validated parameter set.
        optimizerStatus: currentStrategy.optimizedParams ? 'ACTIVE' : 'REJECTED',
        optimizerMessage: message,
        updatedAt: new Date(),
      }).where(eq(strategies.code, code));
      invalidateMarketCache();
      return res.json({ active: false, optimizerStatus: 'REJECTED', message });
    }

    const [updated] = await db.update(strategies).set({
      optimizedParams: experiment.paramsJson,
      optimizedExperimentCode: experiment.experimentCode,
      optimizedAt: new Date(),
      optimizerStatus: 'ACTIVE',
      optimizerMessage: `Применён эксперимент ${experiment.experimentCode}; проверено вариантов: ${candidateCount}. TRAIN использовался для выбора, TEST/OOS — только для независимой проверки.`,
      updatedAt: new Date(),
    }).where(eq(strategies.code, code)).returning();

    invalidateMarketCache();
    res.json({
      active: true,
      optimizerStatus: updated.optimizerStatus,
      experimentCode: updated.optimizedExperimentCode,
      optimizedAt: updated.optimizedAt,
      candidateCount,
      message: updated.optimizerMessage,
    });
  } catch (error) {
    console.error('Failed to persist optimized strategy parameters:', error);
    res.status(500).json({ error: 'Не удалось сохранить результат автоматического подбора параметров.' });
  }
});

app.patch('/api/strategies/:code/status', attachWorkspace, async (req: WorkspaceRequest, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const allowed = ['Research', 'Data Blocked', 'Failed', 'Promising', 'OOS Confirmed', 'Monitoring'];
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

    const requestParamsHash = hashBacktestParams(body);
    const legacyParamsHash = hashBacktestParamsLegacy(body);
    const prevMatches = await db
      .select()
      .from(researchExperiments)
      .where(and(
        or(
          eq(researchExperiments.requestParamsHash, requestParamsHash),
          and(
            isNull(researchExperiments.requestParamsHash),
            or(
              eq(researchExperiments.paramsHash, legacyParamsHash),
              eq(researchExperiments.paramsHash, requestParamsHash),
            ),
          ),
        ),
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
      requestParamsHash,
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
        testYearlyBreakdown: result.testYearlyBreakdown ?? [],
        testCostSensitivity: result.testCostSensitivity ?? [],
        breakEvenCommissionBps: result.breakEvenCommissionBps ?? null,
        capacityScenarios: result.capacityScenarios ?? [],
        testCapacityScenarios: result.testCapacityScenarios ?? [],
        initialCapitalRub: body.initialCapitalRub ?? null,
        marketImpactCoefficientBps: body.marketImpactCoefficientBps ?? 10,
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
    if (!['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'].includes(base.strategyCode)) {
      return res.status(404).json({ error: 'Выбранная стратегия не найдена.' });
    }
    const allowedGridAxes = getAutoOptimizerAllowedAxes(base.strategyCode);
    if (!allowedGridAxes.has(body.xAxis.key) || !allowedGridAxes.has(body.yAxis.key)) {
      return res.status(400).json({ error: `Параметр не поддерживается стратегией ${base.strategyCode}.` });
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
    await bootstrapIfNeeded();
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
          COUNT(*) FILTER (WHERE timeframe = '1m')::int AS minute_bars,
          COUNT(DISTINCT secid) FILTER (WHERE timeframe = '1m')::int AS minute_instruments,
          MAX(trade_date) FILTER (WHERE timeframe = '1m') AS latest_minute_at,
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

app.get('/api/data/history-coverage', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    const [summaryResult, instrumentResult] = await Promise.all([
      db.execute(sql`
        SELECT
          timeframe,
          COUNT(*)::int AS bars,
          COUNT(DISTINCT secid)::int AS instruments,
          COUNT(DISTINCT secid) FILTER (WHERE is_valid = true)::int AS instruments_with_valid_bars,
          COUNT(*) FILTER (WHERE quality_flag = 'OK')::int AS ok_bars,
          COUNT(*) FILTER (WHERE quality_flag = 'DATA_WARNING')::int AS warning_bars,
          COUNT(*) FILTER (WHERE quality_flag = 'EXCLUDED')::int AS excluded_bars,
          COUNT(*) FILTER (WHERE is_valid = false)::int AS invalid_bars,
          MIN(trade_date) AS first_bar,
          MAX(trade_date) AS last_bar
        FROM market_bars
        WHERE timeframe IN ('1d', '1h')
        GROUP BY timeframe
        ORDER BY timeframe
      `),
      db.execute(sql`
        SELECT
          i.secid,
          i.short_name,
          i.asset_type,
          i.is_active,
          i.listing_start_date,
          i.delisting_date,
          tf.timeframe,
          COUNT(mb.id)::int AS bars,
          COUNT(mb.id) FILTER (WHERE mb.quality_flag = 'OK')::int AS ok_bars,
          COUNT(mb.id) FILTER (WHERE mb.quality_flag = 'DATA_WARNING')::int AS warning_bars,
          COUNT(mb.id) FILTER (WHERE mb.quality_flag = 'EXCLUDED')::int AS excluded_bars,
          COUNT(mb.id) FILTER (WHERE mb.is_valid = false)::int AS invalid_bars,
          MIN(mb.trade_date) AS first_bar,
          MAX(mb.trade_date) AS last_bar
        FROM instruments i
        CROSS JOIN (VALUES ('1d'::text), ('1h'::text)) AS tf(timeframe)
        LEFT JOIN market_bars mb
          ON mb.secid = i.secid AND mb.timeframe = tf.timeframe
        GROUP BY i.secid, i.short_name, i.asset_type, i.is_active,
          i.listing_start_date, i.delisting_date, tf.timeframe
        ORDER BY i.secid, tf.timeframe
      `),
    ]);

    const asNumber = (value: unknown) => Number(value ?? 0);
    res.json({
      generatedAt: new Date().toISOString(),
      summaries: summaryResult.rows.map((row) => ({
        timeframe: row.timeframe,
        bars: asNumber(row.bars),
        instruments: asNumber(row.instruments),
        instrumentsWithValidBars: asNumber(row.instruments_with_valid_bars),
        okBars: asNumber(row.ok_bars),
        warningBars: asNumber(row.warning_bars),
        excludedBars: asNumber(row.excluded_bars),
        invalidBars: asNumber(row.invalid_bars),
        firstBar: row.first_bar ? String(row.first_bar) : null,
        lastBar: row.last_bar ? String(row.last_bar) : null,
      })),
      instruments: instrumentResult.rows.map((row) => ({
        secid: String(row.secid),
        shortName: String(row.short_name),
        assetType: String(row.asset_type),
        isActive: Boolean(row.is_active),
        listingStartDate: String(row.listing_start_date),
        delistingDate: row.delisting_date ? String(row.delisting_date) : null,
        timeframe: row.timeframe,
        bars: asNumber(row.bars),
        okBars: asNumber(row.ok_bars),
        warningBars: asNumber(row.warning_bars),
        excludedBars: asNumber(row.excluded_bars),
        invalidBars: asNumber(row.invalid_bars),
        firstBar: row.first_bar ? String(row.first_bar) : null,
        lastBar: row.last_bar ? String(row.last_bar) : null,
      })),
    });
  } catch (error) {
    console.error('Market history coverage error:', error);
    res.status(500).json({ error: 'Не удалось получить покрытие дневной и часовой истории.' });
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

app.post('/api/data/auto-sync-run', attachWorkspace, async (_req: WorkspaceRequest, res) => {
  try {
    // Manual runs must bypass the freshness short-circuit and return only after completion.
    await runAutoDataSyncCheck(true);
    res.json(getAutoDataSyncStatus());
  } catch (error) {
    console.error('Manual data sync error:', error);
    res.status(500).json({ error: 'Не удалось выполнить ручную проверку обновления данных.' });
  }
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
    const rows = await db
      .select()
      .from(paperTrades)
      .where(or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace')))
      .orderBy(desc(paperTrades.createdAt))
      .limit(200);
    res.json(rows);
  } catch (error) {
    console.error('Failed to fetch paper trades:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨│╤А╤Г╨╖╨║╨╕ ╨╢╤Г╤А╨╜╨░╨╗╨░ ╨▒╤Г╨╝╨░╨╢╨╜╤Л╤Е ╤Б╨┤╨╡╨╗╨╛╨║.' });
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
    const plannedPairEntryPrice = body.plannedPairEntryPrice != null ? Number(body.plannedPairEntryPrice) : null;
    const pairEntryPrice = body.pairEntryPrice != null ? Number(body.pairEntryPrice) : null;
    const primaryQuantity = body.primaryQuantity != null ? Number(body.primaryQuantity) : null;
    const pairQuantity = body.pairQuantity != null ? Number(body.pairQuantity) : null;
    const deviationValue = body.deviationValue != null ? Number(body.deviationValue) : null;
    const hedgeRatio = body.hedgeRatio != null ? Number(body.hedgeRatio) : null;
    const executionFields = ['primaryEntryAt', 'pairEntryAt'] as const;
    const executionTimes = Object.fromEntries(executionFields.map((field) => [field, body[field] ? String(body[field]) : null]));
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
      (plannedPairEntryPrice !== null && (!Number.isFinite(plannedPairEntryPrice) || plannedPairEntryPrice <= 0)) ||
      (pairEntryPrice !== null && (!Number.isFinite(pairEntryPrice) || pairEntryPrice <= 0)) ||
      (primaryQuantity !== null && (!Number.isInteger(primaryQuantity) || primaryQuantity <= 0)) ||
      (pairQuantity !== null && (!Number.isInteger(pairQuantity) || pairQuantity <= 0)) ||
      ((primaryQuantity === null) !== (pairQuantity === null)) ||
      executionFields.some((field) => executionTimes[field] !== null &&
        (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(executionTimes[field]!) ||
          !Number.isFinite(Date.parse(executionTimes[field]!))))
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
    const signalParams = signalMatchesTrade && sourceSignal.paramsSnapshot && typeof sourceSignal.paramsSnapshot === 'object'
      ? sourceSignal.paramsSnapshot as Record<string, unknown>
      : {};
    const resolvedDeviationValue = deviationValue ?? (signalMatchesTrade ? sourceSignal.deviationValue : null);
    const resolvedHedgeRatio = hedgeRatio ??
      (typeof signalParams.hedgeRatio === 'number' && signalParams.hedgeRatio > 0 ? signalParams.hedgeRatio : null);
    const pairEntryError = validatePairTradeEntry({
      strategyCode, direction, pairSecid, pairEntryPrice, plannedPairEntryPrice,
      deviationValue: resolvedDeviationValue, hedgeRatio: resolvedHedgeRatio,
      primaryQuantity, pairQuantity,
    });
    if (pairEntryError) return res.status(400).json({ error: pairEntryError + ' Сделка не сохранена.' });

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
      ...(strategyCode === 'H7' && direction === 'Pair / Spread' && primaryQuantity !== null && pairQuantity !== null
        ? {
            notionalRub,
            primaryLegNotionalRub: primaryQuantity * actualEntryPrice,
            pairLegNotionalRub: pairQuantity * (pairEntryPrice ?? 0),
          }
        : {}),
      commissionBuyBps: tariff.commissionBuyBps,
      commissionSellBps: tariff.commissionSellBps,
      exchangeFeeBps: tariff.exchangeFeeBps,
      futuresContractFeeRub: tariff.futuresContractFeeRub,
    });
    const commissionRub = Number((notionalRub * (entryCosts.entryAllCommissionBps / 10000)).toFixed(2));

    // Entry slippage is measured against the actual direction of the primary pair leg.
    const primaryDirection = direction === 'Pair / Spread'
      ? getPairPrimaryLegDirection(strategyCode, resolvedDeviationValue ?? 0)
      : direction;
    const rawSlipRatio =
      primaryDirection === 'Short'
        ? (plannedEntryPrice - actualEntryPrice) / plannedEntryPrice
        : (actualEntryPrice - plannedEntryPrice) / plannedEntryPrice;
    let entrySlippageRub = notionalRub * rawSlipRatio;
    if (direction === 'Pair / Spread' && primaryQuantity !== null && pairQuantity !== null &&
      pairEntryPrice !== null && plannedPairEntryPrice !== null) {
      const pairDirection = primaryDirection === 'Long' ? 'Short' : 'Long';
      const pairSlipRatio = pairDirection === 'Short'
        ? (plannedPairEntryPrice - pairEntryPrice) / plannedPairEntryPrice
        : (pairEntryPrice - plannedPairEntryPrice) / plannedPairEntryPrice;
      entrySlippageRub =
        primaryQuantity * actualEntryPrice * rawSlipRatio +
        pairQuantity * pairEntryPrice * pairSlipRatio;
    }
    const slippageRub = Number(entrySlippageRub.toFixed(2));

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
        plannedPairEntryPrice,
        pairEntryPrice,
        ...executionTimes,
        primaryQuantity,
        pairQuantity,
        pairEntryPriceSource: pairEntryPrice !== null ? 'ACTUAL_CAPTURED' : null,
        deviationValue: resolvedDeviationValue,
        hedgeRatio: resolvedHedgeRatio,
        pnlQuality: direction === 'Pair / Spread' ? 'INCOMPLETE' : 'EXACT',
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
      return res.status(400).json({ error: '╨Э╨╡╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Л╨╣ ╨╕╨┤╨╡╨╜╤В╨╕╤Д╨╕╨║╨░╤В╨╛╤А ╤Б╨┤╨╡╨╗╨║╨╕.' });
    }

    const [existing] = await db.select().from(paperTrades).where(and(eq(paperTrades.id, id), or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace')))).limit(1);
    if (!existing) {
      return res.status(404).json({ error: '╨б╨┤╨╡╨╗╨║╨░ ╨╜╨╡ ╨╜╨░╨╣╨┤╨╡╨╜╨░.' });
    }

    const actionStatus = String(req.body?.status ?? 'CLOSED');
    if (actionStatus === 'CANCELLED') {
      const [updated] = await db
        .update(paperTrades)
        .set({ status: 'CANCELLED', closedAt: new Date() })
        .where(and(eq(paperTrades.id, id), or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace'))))
        .returning();
      return res.json(updated);
    }

    const actualExitPrice = Number(req.body?.actualExitPrice);
    const pairExitPrice = req.body?.pairExitPrice != null ? Number(req.body.pairExitPrice) : null;
    const pairEntryPrice = req.body?.pairEntryPrice != null ? Number(req.body.pairEntryPrice) : existing.pairEntryPrice;
    const plannedPairEntryPrice = req.body?.plannedPairEntryPrice != null
      ? Number(req.body.plannedPairEntryPrice) : existing.plannedPairEntryPrice;
    const primaryQuantity = req.body?.primaryQuantity != null ? Number(req.body.primaryQuantity) : existing.primaryQuantity;
    const pairQuantity = req.body?.pairQuantity != null ? Number(req.body.pairQuantity) : existing.pairQuantity;
    const deviationValue = req.body?.deviationValue != null ? Number(req.body.deviationValue) : existing.deviationValue;
    const hedgeRatio = req.body?.hedgeRatio != null ? Number(req.body.hedgeRatio) : existing.hedgeRatio;
    const exitDate = String(req.body?.exitDate ?? new Date().toISOString().slice(0, 10));
    const primaryExitAt = req.body?.primaryExitAt ? String(req.body.primaryExitAt) : existing.primaryExitAt;
    const pairExitAt = req.body?.pairExitAt ? String(req.body.pairExitAt) : existing.pairExitAt;
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 500) : existing.notes;

    if (!Number.isFinite(actualExitPrice) || actualExitPrice <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(exitDate)) {
      return res.status(400).json({ error: '╨г╨║╨░╨╢╨╕╤В╨╡ ╨║╨╛╤А╤А╨╡╨║╤В╨╜╤Г╤О ╤Д╨░╨║╤В╨╕╤З╨╡╤Б╨║╤Г╤О ╤Ж╨╡╨╜╤Г ╨╕ ╨┤╨░╤В╤Г ╨╖╨░╨║╤А╤Л╤В╨╕╤П.' });
    }
    if (existing.direction === 'Pair / Spread' &&
      (!Number.isFinite(pairEntryPrice) || (pairEntryPrice ?? 0) <= 0 ||
       !Number.isFinite(pairExitPrice) || (pairExitPrice ?? 0) <= 0)) {
      return res.status(400).json({ error: 'Для закрытия парной сделки нужны фактические цены входа и выхода обеих ног.' });
    }
    if (existing.direction === 'Pair / Spread' && (
      (plannedPairEntryPrice !== null && (!Number.isFinite(plannedPairEntryPrice) || plannedPairEntryPrice <= 0)) ||
      (primaryQuantity !== null && (!Number.isInteger(primaryQuantity) || primaryQuantity <= 0)) ||
      (pairQuantity !== null && (!Number.isInteger(pairQuantity) || pairQuantity <= 0)) ||
      (deviationValue !== null && !Number.isFinite(deviationValue)) ||
      (hedgeRatio !== null && (!Number.isFinite(hedgeRatio) || hedgeRatio <= 0))
    )) {
      return res.status(400).json({ error: 'Плановая цена, количества и hedge ratio должны быть положительными, а отклонение — числовым.' });
    }
    const executionTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/;
    if ([primaryExitAt, pairExitAt].some((value) =>
      value !== null && (!executionTimePattern.test(value) || !Number.isFinite(Date.parse(value)))
    )) {
      return res.status(400).json({ error: 'Время выхода должно быть ISO-8601 с часовым поясом.' });
    }

    const dataset = await loadMarketDataset();
    const cbrRate = getKeyRateForDate(dataset, existing.entryDate);
    const defaultDynamicRepo = cbrRate !== null ? Number((cbrRate + 2.5).toFixed(2)) : 18.5;
    const fundingRateAnnualPct =
      req.body?.fundingRateAnnualPct !== undefined
        ? Math.max(0, Number(req.body.fundingRateAnnualPct))
        : defaultDynamicRepo;

    const tariff = getBrokerTariff(existing.brokerTariffId);
    const isPair = existing.direction === 'Pair / Spread';
    const resolvedDeviationValue = deviationValue;
    const resolvedHedgeRatio = hedgeRatio;
    const entryCosts = calcTradeExecutionCosts({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      deviationValue: resolvedDeviationValue ?? 0,
      hedgeRatio: resolvedHedgeRatio,
      contractNotionalRub: existing.strategyCode === 'H1' ? pairEntryPrice : null,
      ...(existing.strategyCode === 'H1' && primaryQuantity !== null && pairQuantity !== null
        ? {
            notionalRub: existing.notionalRub,
            spotNotionalRub: primaryQuantity * existing.actualEntryPrice,
            futuresNotionalRub: pairQuantity * (pairEntryPrice ?? 0),
            futuresContractsCount: pairQuantity,
          }
        : {}),
      ...(existing.strategyCode === 'H7' && primaryQuantity !== null && pairQuantity !== null
        ? {
            notionalRub: existing.notionalRub,
            primaryLegNotionalRub: primaryQuantity * existing.actualEntryPrice,
            pairLegNotionalRub: pairQuantity * (pairEntryPrice ?? 0),
          }
        : {}),
      commissionBuyBps: tariff.commissionBuyBps,
      commissionSellBps: tariff.commissionSellBps,
      exchangeFeeBps: tariff.exchangeFeeBps,
      futuresContractFeeRub: tariff.futuresContractFeeRub,
    });
    const exitCosts = calcTradeExecutionCosts({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      deviationValue: resolvedDeviationValue ?? 0,
      hedgeRatio: resolvedHedgeRatio,
      contractNotionalRub: existing.strategyCode === 'H1' ? pairExitPrice : pairEntryPrice,
      ...(existing.strategyCode === 'H1' && primaryQuantity !== null && pairQuantity !== null
        ? {
            notionalRub: existing.notionalRub,
            spotNotionalRub: primaryQuantity * actualExitPrice,
            futuresNotionalRub: pairQuantity * (pairExitPrice ?? 0),
            futuresContractsCount: pairQuantity,
          }
        : {}),
      ...(existing.strategyCode === 'H7' && primaryQuantity !== null && pairQuantity !== null
        ? {
            notionalRub: existing.notionalRub,
            primaryLegNotionalRub: primaryQuantity * actualExitPrice,
            pairLegNotionalRub: pairQuantity * (pairExitPrice ?? 0),
          }
        : {}),
      commissionBuyBps: tariff.commissionBuyBps,
      commissionSellBps: tariff.commissionSellBps,
      exchangeFeeBps: tariff.exchangeFeeBps,
      futuresContractFeeRub: tariff.futuresContractFeeRub,
    });
    const entryCommRub = existing.notionalRub * (entryCosts.entryAllCommissionBps / 10000);
    const exitCommRub = existing.notionalRub * (exitCosts.exitAllCommissionBps / 10000);
    const totalCommissionRub = Number((entryCommRub + exitCommRub).toFixed(2));

    const calDays = Math.max(
      1,
      Math.round((Date.parse(`${exitDate}T00:00:00Z`) - Date.parse(`${existing.entryDate}T00:00:00Z`)) / 86400_000)
    );
    const borrowFraction = computeTradeBorrowFraction(
      existing.strategyCode,
      existing.direction,
      resolvedDeviationValue ?? 0,
      resolvedHedgeRatio,
      isPair && primaryQuantity !== null && pairQuantity !== null && pairEntryPrice !== null
        ? {
            primaryLegNotionalRub: primaryQuantity * existing.actualEntryPrice,
            pairLegNotionalRub: pairQuantity * pairEntryPrice,
            referenceNotionalRub: existing.notionalRub,
          }
        : undefined,
    );
    const fundingCostRub =
      borrowFraction > 0
        ? Number((existing.notionalRub * (fundingRateAnnualPct / 100) * (calDays / 365) * borrowFraction).toFixed(2))
        : 0;

    let pnlQuality = resolveTradePnlQuality({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      pairEntryPrice,
      plannedPairEntryPrice,
      pairExitPrice,
      deviationValue: resolvedDeviationValue,
      hedgeRatio: resolvedHedgeRatio,
      primaryQuantity,
      pairQuantity,
      referenceNotionalRub: existing.notionalRub,
    });
    if (pnlQuality === 'EXACT' && validateH1PairPriceMovement({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      entryPrice: existing.actualEntryPrice,
      exitPrice: actualExitPrice,
      pairEntryPrice,
      pairExitPrice,
    })) pnlQuality = 'INCOMPLETE';

    const grossReturnRatio = pnlQuality === 'EXACT' ? computeTradeGrossReturnRatio({
      strategyCode: existing.strategyCode,
      direction: existing.direction,
      entryPrice: existing.actualEntryPrice,
      exitPrice: actualExitPrice,
      pairEntryPrice,
      pairExitPrice,
      deviationValue: resolvedDeviationValue ?? 0,
      hedgeRatio: resolvedHedgeRatio,
      ...(isPair && primaryQuantity !== null && pairQuantity !== null
        ? {
            primaryQuantity,
            pairQuantity,
            spotQuantity: primaryQuantity,
            futuresContractsCount: pairQuantity,
            referenceNotionalRub: existing.notionalRub,
          }
        : {}),
    }) : null;
    let resolvedSlippageRub = existing.slippageRub;
    if (isPair && plannedPairEntryPrice !== null && pairEntryPrice !== null &&
      primaryQuantity !== null && pairQuantity !== null &&
      Number.isFinite(deviationValue) &&
      plannedPairEntryPrice > 0 && pairEntryPrice > 0 &&
      Number.isInteger(primaryQuantity) && primaryQuantity > 0 &&
      Number.isInteger(pairQuantity) && pairQuantity > 0) {
      const primaryDirection = getPairPrimaryLegDirection(existing.strategyCode, deviationValue!);
      const primarySlip = primaryDirection === 'Short'
        ? (existing.plannedEntryPrice - existing.actualEntryPrice) / existing.plannedEntryPrice
        : (existing.actualEntryPrice - existing.plannedEntryPrice) / existing.plannedEntryPrice;
      const pairDirection = primaryDirection === 'Long' ? 'Short' : 'Long';
      const pairSlip = pairDirection === 'Short'
        ? (plannedPairEntryPrice - pairEntryPrice) / plannedPairEntryPrice
        : (pairEntryPrice - plannedPairEntryPrice) / plannedPairEntryPrice;
      resolvedSlippageRub = Number((
        primaryQuantity * existing.actualEntryPrice * primarySlip +
        pairQuantity * pairEntryPrice * pairSlip
      ).toFixed(2));
    }
    const netPnlRub = grossReturnRatio === null ? null : Number((
      existing.notionalRub * grossReturnRatio - totalCommissionRub - fundingCostRub - resolvedSlippageRub
    ).toFixed(2));
    const netReturnPct = netPnlRub === null ? null : Number(((netPnlRub / existing.notionalRub) * 100).toFixed(3));

    const [updated] = await db
      .update(paperTrades)
      .set({
        actualExitPrice,
        pairEntryPrice,
        plannedPairEntryPrice,
        pairEntryPriceSource: pairEntryPrice !== null ? 'ACTUAL_CAPTURED' : existing.pairEntryPriceSource,
        primaryQuantity,
        pairQuantity,
        deviationValue,
        hedgeRatio,
        pairExitPrice,
        slippageRub: resolvedSlippageRub,
        primaryExitAt,
        pairExitAt,
        plannedExitPrice: actualExitPrice,
        exitDate,
        commissionRub: totalCommissionRub,
        fundingCostRub,
        netPnlRub,
        netReturnPct,
        pnlQuality,
        status: 'CLOSED',
        notes,
        closedAt: new Date(),
      })
      .where(and(eq(paperTrades.id, id), or(eq(paperTrades.userUid, req.user!.uid), eq(paperTrades.userUid, 'default-workspace'))))
      .returning();

    res.json(updated);
  } catch (error) {
    console.error('Close paper trade error:', error);
    res.status(500).json({ error: '╨Ю╤И╨╕╨▒╨║╨░ ╨╖╨░╨║╤А╤Л╤В╨╕╤П ╨▒╤Г╨╝╨░╨╢╨╜╨╛╨╣ ╤Б╨┤╨╡╨╗╨║╨╕.' });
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
      .where(and(eq(screenerSignals.isActive, true), eq(screenerSignals.researchOnly, false)))
      .orderBy(sql`${screenerSignals.signalStrength} DESC NULLS LAST`);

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
  // Bind local installations to loopback even when PORT is set.
  // Hosted deployments must explicitly set HOST=0.0.0.0 behind their trusted proxy.
  const host = process.env.HOST?.trim() || '127.0.0.1';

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
    // Arm the hourly timer immediately; run the first check after cache warm-up.
    startAutoDataSync(false);
    startAutoMinuteDataSync(false);
    ensureMarketRepositorySeeded()
      .then(() => loadMarketDataset())
      .catch((err) => console.error('Initial background cache warm-up warning:', err))
      .finally(() => {
        void runAutoDataSyncCheck();
        void runMinuteDataSyncCheck();
      });
  });
}

startServer();
