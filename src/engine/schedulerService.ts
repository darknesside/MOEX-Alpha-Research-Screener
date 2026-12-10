/**
 * @file Ежедневный фоновый планировщик EOD-обновления (после 19:05 МСК по будням):
 * догружает свежие бары MOEX ISS и ЦБ РФ, прогревает кэш, пересчитывает скринер и отправляет сводку в Telegram.
 */
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { alertSettings, ingestionLogs, screenerSignals } from '../db/schema.ts';
import { SchedulerStatusRow } from '../types/quant.ts';
import { syncLatestFromMoexIss } from './dataCollector.ts';
import { loadMarketDataset } from './marketCache.ts';
import { fetchAllowlistedText } from './moexClient.ts';
import { buildTelegramDigestText, refreshDailyScreener } from './screenerService.ts';

const SCHEDULER_CHANNEL = 'scheduler';
const DEFAULT_RUN_TIME_MSK = '19:05';

let schedulerStarted = false;
let schedulerRunningNow = false;
let schedulerTickInFlight = false;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;

/** Возвращает текущие дату, время и признак буднего дня в часовом поясе Москвы (Europe/Moscow). */
function getMskClock(): { dateStr: string; timeStr: string; weekdayShort: string; isWeekday: boolean } {
  const now = new Date();
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const timeParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Moscow',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const weekdayShort = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Moscow',
    weekday: 'short',
  }).format(now);

  const year = dateParts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = dateParts.find((p) => p.type === 'month')?.value ?? '01';
  const day = dateParts.find((p) => p.type === 'day')?.value ?? '01';
  const hour = timeParts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = timeParts.find((p) => p.type === 'minute')?.value ?? '00';

  const isWeekday = !['Sat', 'Sun'].includes(weekdayShort);
  return {
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${hour}:${minute}`,
    weekdayShort,
    isWeekday,
  };
}

async function ensureSchedulerRowOnce() {
  const [existing] = await db
    .select()
    .from(alertSettings)
    .where(eq(alertSettings.channelType, SCHEDULER_CHANNEL))
    .limit(1);

  if (existing) return existing;

  const [created] = await db
    .insert(alertSettings)
    .values({
      channelType: SCHEDULER_CHANNEL,
      chatId: '', // stores lastRunDateMsk (YYYY-MM-DD)
      enabled: true,
      minSignalStrength: 0,
      onlyOosConfirmed: false,
      sendTimeMsk: DEFAULT_RUN_TIME_MSK,
      lastStatus: 'Ожидает запуска (будни после 19:05 МСК)',
      updatedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning();

  if (created) return created;

  const [retry] = await db
    .select()
    .from(alertSettings)
    .where(eq(alertSettings.channelType, SCHEDULER_CHANNEL))
    .limit(1);
  return retry;
}

function isTransientDatabaseError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof Error) {
      const code = (current as Error & { code?: string }).code;
      if (
        /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|57P01|57P02|57P03|53300|08000|08003|08006|08001|08004)$/.test(code ?? '') ||
        /timeout|connection terminated|connection reset|connection refused|too many clients|server closed the connection/i.test(current.message)
      ) {
        return true;
      }
      current = (current as Error & { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

/** Повторяет только временные ошибки соединения; постоянные SQL/схемные ошибки не маскируются. */
async function ensureSchedulerRow() {
  const delaysMs = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await ensureSchedulerRowOnce();
    } catch (error) {
      if (!isTransientDatabaseError(error) || attempt >= delaysMs.length) throw error;
      console.warn(`[DAILY_SCHEDULER] PostgreSQL connection failed; retrying (${attempt + 1}/${delaysMs.length})...`);
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
    }
  }
}

/** Возвращает текущее состояние планировщика и московское время. */
export async function getSchedulerStatus(): Promise<SchedulerStatusRow> {
  const row = await ensureSchedulerRow();
  const clock = getMskClock();
  return {
    enabled: row?.enabled ?? true,
    runTimeMsk: row?.sendTimeMsk || DEFAULT_RUN_TIME_MSK,
    lastRunDateMsk: row?.chatId ?? '',
    lastRunAt: row?.lastSentAt ? row.lastSentAt.toISOString() : null,
    lastStatus: schedulerRunningNow ? 'RUNNING' : row?.lastSentAt ? 'SUCCESS' : 'IDLE',
    lastSummary: row?.lastStatus ?? 'Ожидает первого запуска',
    isRunningNow: schedulerRunningNow,
    currentMskTime: clock.timeStr,
    currentMskDate: clock.dateStr,
  };
}

/** Обновляет флаг активности и время ежедневного авто-запуска (МСК). */
export async function updateSchedulerConfig(input: {
  enabled: boolean;
  runTimeMsk: string;
}): Promise<SchedulerStatusRow> {
  const row = await ensureSchedulerRow();
  const cleanTime = /^\d{2}:\d{2}$/.test(input.runTimeMsk)
    ? input.runTimeMsk
    : row?.sendTimeMsk || DEFAULT_RUN_TIME_MSK;

  await db
    .update(alertSettings)
    .set({
      enabled: input.enabled,
      sendTimeMsk: cleanTime,
      lastStatus: input.enabled
        ? `Активен (расписание ${cleanTime} МСК, пн–пт)`
        : 'Авто-планировщик приостановлен',
      updatedAt: new Date(),
    })
    .where(eq(alertSettings.channelType, SCHEDULER_CHANNEL));

  return getSchedulerStatus();
}

/**
 * Выполняет полный EOD-цикл синхронизации: MOEX ISS + ЦБ РФ -> прогрев кэша ->
 * пересчёт сигналов скринера -> опциональная отправка Telegram-дайджеста.
 */
export async function runSchedulerCycleNow(sendTelegram = true): Promise<{
  ok: boolean;
  summary: string;
  signalDate: string;
  signalsGenerated: number;
  telegramSent: boolean;
  status: SchedulerStatusRow;
}> {
  if (schedulerRunningNow) {
    const status = await getSchedulerStatus();
    return {
      ok: false,
      summary: 'Цикл планировщика уже выполняется.',
      signalDate: '',
      signalsGenerated: 0,
      telegramSent: false,
      status,
    };
  }

  schedulerRunningNow = true;
  const startedAt = new Date();
  const clock = getMskClock();

  try {
    await ensureSchedulerRow();
    const syncRes = await syncLatestFromMoexIss();
    const dataset = await loadMarketDataset(true);
    const screenerRes = await refreshDailyScreener(dataset);

    let telegramSent = false;
    let tgNote = 'Telegram: не настроен/отключён';

    if (sendTelegram) {
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
      const [tgCfg] = await db
        .select()
        .from(alertSettings)
        .where(eq(alertSettings.channelType, 'telegram'))
        .limit(1);

      if (tgCfg?.enabled && tgCfg.chatId && botToken) {
        const activeSignals = await db
          .select()
          .from(screenerSignals)
          .where(and(eq(screenerSignals.isActive, true), eq(screenerSignals.researchOnly, false)))
          .orderBy(desc(screenerSignals.signalStrength));

        const latestKeyRatePct =
          dataset.keyRateSeries.length > 0
            ? dataset.keyRateSeries[dataset.keyRateSeries.length - 1].ratePct
            : null;

        const digestText = buildTelegramDigestText(
          activeSignals,
          tgCfg.minSignalStrength,
          tgCfg.onlyOosConfirmed,
          latestKeyRatePct
        );

        try {
          const tgUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
          await fetchAllowlistedText(tgUrl, {
            method: 'POST',
            timeoutMs: 10000,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: tgCfg.chatId,
              text: digestText,
            }),
          });
          telegramSent = true;
          tgNote = `Telegram отправлен (${activeSignals.length} сигн.)`;

          await db
            .update(alertSettings)
            .set({
              lastSentAt: new Date(),
              lastStatus: `Авто-дайджест отправлен (${activeSignals.length} сигналов)`,
              updatedAt: new Date(),
            })
            .where(eq(alertSettings.channelType, 'telegram'));
        } catch (tgErr) {
          tgNote = `Telegram ошибка: ${tgErr instanceof Error ? tgErr.message : 'API fail'}`;
        }
      }
    }

    const summary = `Авто-цикл (${clock.dateStr} ${clock.timeStr} МСК): новых баров ${syncRes.inserted}, кэш v${dataset.version}, сигналов ${screenerRes.signalsGenerated} на ${screenerRes.signalDate}. ${tgNote}.`;

    await db
      .update(alertSettings)
      .set({
        chatId: clock.dateStr,
        lastSentAt: new Date(),
        lastStatus: summary.slice(0, 240),
        updatedAt: new Date(),
      })
      .where(eq(alertSettings.channelType, SCHEDULER_CHANNEL));

    await db.insert(ingestionLogs).values({
      sourceCode: 'DAILY_SCHEDULER',
      runType: 'AUTO_SCHEDULED',
      startedAt,
      finishedAt: new Date(),
      recordsFetched: syncRes.fetched,
      recordsInserted: syncRes.inserted,
      duplicatesSkipped: syncRes.duplicates,
      warningsCount: syncRes.warnings,
      errorsCount: syncRes.errors,
      status: syncRes.sourceReached ? 'SUCCESS' : 'PARTIAL',
      summary,
      errorDetails: [],
    });

    const status = await getSchedulerStatus();
    return {
      ok: true,
      summary,
      signalDate: screenerRes.signalDate,
      signalsGenerated: screenerRes.signalsGenerated,
      telegramSent,
      status,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Неизвестная ошибка планировщика';
    try {
      await db
        .update(alertSettings)
        .set({
          lastStatus: `Ошибка (${clock.dateStr} ${clock.timeStr} МСК): ${errMsg.slice(0, 180)}`,
          updatedAt: new Date(),
        })
        .where(eq(alertSettings.channelType, SCHEDULER_CHANNEL));
    } catch (statusErr) {
      // Do not hide the original scheduler error when PostgreSQL is unavailable.
      console.error('[DAILY_SCHEDULER] Failed to persist error status:', statusErr);
    }
    throw err;
  } finally {
    schedulerRunningNow = false;
  }
}

async function tickScheduler() {
  if (schedulerRunningNow || schedulerTickInFlight) return;
  schedulerTickInFlight = true;
  try {
    const row = await ensureSchedulerRow();
    if (!row?.enabled) return;

    const clock = getMskClock();
    if (!clock.isWeekday) return;

    const targetTime = /^\d{2}:\d{2}$/.test(row.sendTimeMsk)
      ? row.sendTimeMsk
      : DEFAULT_RUN_TIME_MSK;

    if (clock.timeStr < targetTime) return;
    if (row.chatId === clock.dateStr) return;

    console.log(`[DAILY_SCHEDULER] Triggering scheduled EOD cycle for ${clock.dateStr} (${clock.timeStr} MSK >= ${targetTime})`);
    await runSchedulerCycleNow(true);
  } catch (err) {
    console.error('[DAILY_SCHEDULER] Tick error (will retry on the next minute):', err);
  } finally {
    schedulerTickInFlight = false;
  }
}

/** Запускает минутный таймер проверки расписания авто-синхронизации (с unref). */
export function startDailyScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  ensureSchedulerRow().catch((err) => {
    // The minute tick retries after transient PostgreSQL startup/connection failures.
    console.warn('[DAILY_SCHEDULER] Initial state unavailable; the scheduler will retry:', err);
  });
  schedulerTimer = setInterval(() => {
    void tickScheduler();
  }, 60_000);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
}
