import { desc, inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { ingestionLogs } from '../db/schema.ts';
import { loadMarketDataset } from './marketCache.ts';
import { refreshDailyScreener } from './screenerService.ts';
import { syncLatestFromMoexIss, syncMinuteCandlesFromMoexIss } from './dataCollector.ts';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const FRESHNESS_WINDOW_MS = 60 * 60 * 1000;
const MINUTE_SYNC_INTERVAL_MS = 15 * 60 * 1000;

export type AutoDataSyncStatus = {
  state: 'CHECKING' | 'SYNCING' | 'CURRENT' | 'ERROR';
  message: string;
  checkedAt: string | null;
  lastSuccessfulSyncAt: string | null;
  nextCheckAt: string | null;
  lastSummary: string | null;
  lastError: string | null;
  intervalMinutes: number;
};

let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;

export function createForcedSyncFollowUpQueue() {
  let pending: Promise<void> | null = null;
  return (currentRun: Promise<void>, runForced: () => Promise<void>): Promise<void> => {
    if (!pending) {
      pending = currentRun.then(runForced).finally(() => {
        pending = null;
      });
    }
    return pending;
  };
}

const queueForcedSyncFollowUp = createForcedSyncFollowUpQueue();
let state: AutoDataSyncStatus = {
  state: 'CHECKING',
  message: 'Ожидание первой проверки актуальности данных',
  checkedAt: null,
  lastSuccessfulSyncAt: null,
  nextCheckAt: null,
  lastSummary: null,
  lastError: null,
  intervalMinutes: 60,
};

export function resolveLatestSuccessfulSync(
  recentRuns: Array<{ status: string; finishedAt: Date | null }>
): Date | null {
  const latestRun = recentRuns[0];
  return latestRun?.status === 'SUCCESS' ? latestRun.finishedAt : null;
}

export function shouldSkipAutoDataSync(
  force: boolean,
  lastSuccessfulSyncAt: Date | null,
  now = Date.now(),
): boolean {
  return !force && lastSuccessfulSyncAt !== null &&
    now - lastSuccessfulSyncAt.getTime() < FRESHNESS_WINDOW_MS;
}

async function findLastSuccessfulSync(): Promise<Date | null> {
  const latestRuns = await db
    .select({ status: ingestionLogs.status, finishedAt: ingestionLogs.finishedAt })
    .from(ingestionLogs)
    .where(inArray(ingestionLogs.runType, ['MANUAL_SYNC', 'INCREMENTAL_SYNC', 'FULL_HISTORICAL_SYNC']))
    .orderBy(desc(ingestionLogs.id))
    .limit(1);
  return resolveLatestSuccessfulSync(latestRuns);
}

export function getAutoDataSyncStatus(): AutoDataSyncStatus {
  return { ...state };
}

export async function runAutoDataSyncCheck(force = false): Promise<void> {
  if (running) {
    return force
      ? queueForcedSyncFollowUp(running, () => runAutoDataSyncCheck(true))
      : running;
  }
  running = (async () => {
    const checkedAt = new Date();
    state = { ...state, state: 'CHECKING', message: 'Проверяем актуальность рыночных данных', checkedAt: checkedAt.toISOString(), lastError: null };
    try {
      const lastSuccess = await findLastSuccessfulSync();
      state.lastSuccessfulSyncAt = lastSuccess?.toISOString() ?? null;
      if (shouldSkipAutoDataSync(force, lastSuccess)) {
        state = {
          ...state,
          state: 'CURRENT',
          message: 'Всё актуально: успешная синхронизация была менее часа назад',
          nextCheckAt: new Date(checkedAt.getTime() + CHECK_INTERVAL_MS).toISOString(),
          lastError: null,
        };
        return;
      }

      state = { ...state, state: 'SYNCING', message: 'Данные устарели. Идёт фоновая синхронизация', nextCheckAt: new Date(checkedAt.getTime() + CHECK_INTERVAL_MS).toISOString() };
      const result = await syncLatestFromMoexIss();
      // Even a partial sync may have inserted valid new bars. Refresh derived data
      // before reporting the source errors so the UI never leaves the screener stale.
      if (result.inserted > 0) {
        state = { ...state, message: `Получено ${result.fetched} баров, добавлено ${result.inserted}. Обновляем кэш и сигналы скринера` };
        const dataset = await loadMarketDataset(true);
        await refreshDailyScreener(dataset);
      }
      if (!result.sourceReached || result.errors > 0) {
        // The collector summary already includes its first diagnostic details.
        // Appending errorDetails again duplicated the same reasons in the UI.
        throw new Error(result.summary);
      }
      const completedAt = new Date();
      state = {
        state: 'CURRENT',
        message: 'Данные успешно проверены и обновлены',
        checkedAt: checkedAt.toISOString(),
        lastSuccessfulSyncAt: completedAt.toISOString(),
        nextCheckAt: new Date(completedAt.getTime() + CHECK_INTERVAL_MS).toISOString(),
        lastSummary: result.summary,
        lastError: null,
        intervalMinutes: 60,
      };
    } catch (error) {
      const completedAt = new Date();
      const message = error instanceof Error ? error.message : String(error);
      state = {
        ...state,
        state: 'ERROR',
        message: 'Не удалось подтвердить актуальность данных',
        checkedAt: checkedAt.toISOString(),
        nextCheckAt: new Date(completedAt.getTime() + CHECK_INTERVAL_MS).toISOString(),
        lastSummary: null,
        lastError: message,
      };
      console.error('[data-sync] Automatic hourly synchronization failed:', error);
    }
  })();
  try {
    await running;
  } finally {
    running = null;
  }
}

export function startAutoDataSync(runImmediately = true): void {
  if (timer) return;
  if (runImmediately) void runAutoDataSyncCheck();
  // Arm the hourly timer immediately; the caller may defer the first check
  // until repository seeding is complete to avoid racing the initial load.
  timer = setInterval(() => void runAutoDataSyncCheck(), CHECK_INTERVAL_MS);
  timer.unref?.();
}


let minuteTimer: ReturnType<typeof setInterval> | null = null;
let minuteRunning: Promise<void> | null = null;

/** Refreshes the limited paired 1m universe independently of the hourly EOD/data sync. */
export async function runMinuteDataSyncCheck(): Promise<void> {
  if (minuteRunning) return minuteRunning;
  minuteRunning = (async () => {
    try {
      const result = await syncMinuteCandlesFromMoexIss();
      console.info('[minute-data-sync]', result.summary);
    } catch (error) {
      console.error('[minute-data-sync] Minute candle synchronization failed:', error);
    }
  })();
  try {
    await minuteRunning;
  } finally {
    minuteRunning = null;
  }
}

export function startAutoMinuteDataSync(runImmediately = true): void {
  if (minuteTimer) return;
  if (runImmediately) void runMinuteDataSyncCheck();
  minuteTimer = setInterval(() => void runMinuteDataSyncCheck(), MINUTE_SYNC_INTERVAL_MS);
  minuteTimer.unref?.();
}
