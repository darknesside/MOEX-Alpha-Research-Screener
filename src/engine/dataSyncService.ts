import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { ingestionLogs } from '../db/schema.ts';
import { loadMarketDataset } from './marketCache.ts';
import { refreshDailyScreener } from './screenerService.ts';
import { syncLatestFromMoexIss } from './dataCollector.ts';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const FRESHNESS_WINDOW_MS = 60 * 60 * 1000;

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

async function findLastSuccessfulSync(): Promise<Date | null> {
  const [row] = await db
    .select({ finishedAt: ingestionLogs.finishedAt, startedAt: ingestionLogs.startedAt, summary: ingestionLogs.summary })
    .from(ingestionLogs)
    .where(inArray(ingestionLogs.runType, ['MANUAL_SYNC', 'INCREMENTAL_SYNC']))
    .orderBy(desc(ingestionLogs.id))
    .limit(20);
  if (!row || !['SUCCESS', 'PARTIAL'].includes((row as { status?: string }).status ?? '')) {
    const [successful] = await db
      .select({ finishedAt: ingestionLogs.finishedAt, startedAt: ingestionLogs.startedAt, summary: ingestionLogs.summary })
      .from(ingestionLogs)
      .where(inArray(ingestionLogs.runType, ['MANUAL_SYNC', 'INCREMENTAL_SYNC']))
      .orderBy(desc(ingestionLogs.id))
      .limit(1);
    return successful?.finishedAt ?? null;
  }
  return row.finishedAt ?? row.startedAt ?? null;
}

export function getAutoDataSyncStatus(): AutoDataSyncStatus {
  return { ...state };
}

export async function runAutoDataSyncCheck(force = false): Promise<void> {
  if (running) return running;
  running = (async () => {
    const checkedAt = new Date();
    state = { ...state, state: 'CHECKING', message: 'Проверяем актуальность рыночных данных', checkedAt: checkedAt.toISOString(), lastError: null };
    try {
      const lastSuccess = await findLastSuccessfulSync();
      state.lastSuccessfulSyncAt = lastSuccess?.toISOString() ?? null;
      const isFresh = lastSuccess !== null && Date.now() - lastSuccess.getTime() < FRESHNESS_WINDOW_MS;
      if (!force && isFresh) {
        const next = new Date(checkedAt.getTime() + CHECK_INTERVAL_MS);
        state = {
          ...state,
          state: 'CURRENT',
          message: 'Всё актуально: последняя успешная синхронизация была менее часа назад',
          nextCheckAt: next.toISOString(),
          lastError: null,
        };
        return;
      }

      state = { ...state, state: 'SYNCING', message: 'Обнаружены устаревшие данные. Идёт фоновая синхронизация', nextCheckAt: new Date(checkedAt.getTime() + CHECK_INTERVAL_MS).toISOString() };
      const result = await syncLatestFromMoexIss();
      if (!result.sourceReached || result.errors > 0) {
        throw new Error(result.summary || 'Источник данных недоступен или синхронизация завершилась с ошибками');
      }
      const dataset = await loadMarketDataset(true);
      await refreshDailyScreener(dataset);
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

export function startAutoDataSync(): void {
  if (timer) return;
  void runAutoDataSyncCheck();
  timer = setInterval(() => void runAutoDataSyncCheck(), CHECK_INTERVAL_MS);
  timer.unref?.();
}
