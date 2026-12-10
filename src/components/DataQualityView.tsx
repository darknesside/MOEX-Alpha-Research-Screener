/**
 * @file Вкладка «Данные и аудит качества»: мониторинг источников (MOEX ISS, ЦБ РФ, Smart-Lab, Yahoo),
 * управление in-memory кэшем, расписанием EOD-планировщика 19:05 МСК, синхронизацией и аудитом БД.
 */
import React, { useEffect, useState } from 'react';
import { RefreshCw, CheckCircle2, AlertTriangle, ShieldCheck, Cpu, Clock } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';
import { CacheStatusInfo, SchedulerStatusRow } from '../types/quant.ts';

interface DataOverviewResponse {
  sources: Array<{
    code: string;
    name: string;
    category: string;
    dataComposition: string;
    historicalDepth: string;
    updateFrequency: string;
    qualityRating: string;
    termsOfUse: string;
    knownLimitations: string;
    lastSyncAt: string | null;
    status: string;
  }>;
  instruments: Array<{
    secid: string;
    name: string;
    assetType: string;
    sector: string;
    currency: string;
    lotSize: number;
    listingStartDate: string;
    delistingDate: string | null;
    isActive: boolean;
    avgDailyTurnoverRub: number;
  }>;
  corporateEvents: Array<{
    secid: string;
    eventType: string;
    exDate: string;
    announcementDate: string;
    valueNumeric: number;
    currency: string;
    description: string;
  }>;
  pitFinancials: Array<{
    secid: string;
    reportPeriod: string;
    standard: string;
    publicationDate: string;
    effectiveTradeDate: string;
    isRestatement: boolean;
    pe: number;
    evEbitda: number | null;
    fcfYield: number | null;
    debtEbitda: number | null;
  }>;
  ingestionLogs: Array<{
    id: number;
    sourceCode: string;
    runType: string;
    startedAt: string;
    recordsFetched: number;
    recordsInserted: number;
    duplicatesSkipped: number;
    warningsCount: number;
    errorsCount: number;
    status: string;
    summary: string;
  }>;
  qualitySummary: {
    total_bars: number;
    hourly_bars?: number;
    minute_bars?: number;
    minute_instruments?: number;
    latest_minute_at?: string | null;
    ok_bars: number;
    warning_bars: number;
    excluded_bars: number;
    min_date: string;
    max_date: string;
  };
}

interface HourlyH1DiagnosticsResponse {
  generatedAt: string;
  timeframe: '1h';
  mode: 'research_only';
  latestBarAt: string | null;
  dataAgeMinutes: number | null;
  candidatePairs: number;
  synchronizedPairs: number;
  insufficientHistoryPairs: number;
  liquidityFilteredPairs: number;
  zScoreThresholdPassed: number;
  costFilteredPairs: number;
  researchCandidates: number;
  estimatedRoundTripCostBpsPerLeg: number;
  pairs: Array<{
    secid: string;
    pairSecid: string;
    timestamp: string;
    basisPct: number;
    fairBasisPct: number;
    excessBasisPct: number;
    rollingMeanExcessBasisPct: number;
    knownDividendCount: number;
    rateFallbackUsed: boolean;
    basisDeviationBps: number;
    zScore: number;
    estimatedTwoLegRoundTripCostBps: number;
    status: 'RESEARCH_CANDIDATE' | 'FILTERED_COSTS' | 'FILTERED_LIQUIDITY';
  }>;
  limitations: string[];
}

interface FuturesRolloverDiagnosticsResponse {
  generatedAt: string;
  barsAnalyzed: number;
  barsMissingContract: number;
  instrumentsAnalyzed: number;
  rolloverCount: number;
  suspiciousGapCount: number;
  rollovers: Array<{
    secid: string;
    timeframe: string;
    tradeDate: string;
    previousContractSecid: string;
    contractSecid: string;
    previousClose: number;
    currentOpen: number;
    gapBps: number;
    suspiciousGap: boolean;
  }>;
  limitations: string[];
}

type MinuteH1DiagnosticsResponse = Omit<HourlyH1DiagnosticsResponse, 'timeframe'> & {
  timeframe: '1m';
};

interface AutoSyncStatus {
  state: 'CHECKING' | 'SYNCING' | 'CURRENT' | 'ERROR';
  message: string;
  checkedAt: string | null;
  lastSuccessfulSyncAt: string | null;
  nextCheckAt: string | null;
  lastSummary: string | null;
  lastError: string | null;
  intervalMinutes: number;
}

/** Панель управления качеством исторических данных, кэшем в памяти и авто-планировщиком. */
export function DataQualityView({ onDataSynced }: { onDataSynced: () => void }) {
  const { apiFetch } = useApi();
  const [data, setData] = useState<DataOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncingFull, setSyncingFull] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [auditReport, setAuditReport] = useState<{
    checkedAt: string;
    totalBarsChecked: number;
    instrumentsChecked: number;
    ohlcErrorsCount: number;
    calendarGapWarnings: number;
    survivorshipViolations: number;
    pitLookaheadViolations: number;
    duplicateCount: number;
    overallStatus: string;
    findings: Array<{ secid: string; check: string; severity: string; details: string }>;
  } | null>(null);
  const [subTab, setSubTab] = useState<'sources' | 'universe' | 'events' | 'pit' | 'logs'>('sources');
  const [pitSearch, setPitSearch] = useState('');
  const [pitFilter, setPitFilter] = useState<'ALL' | 'NET_CASH' | 'STALE'>('ALL');
  const [cacheStatus, setCacheStatus] = useState<CacheStatusInfo | null>(null);
  const [schedulerStatus, setSchedulerStatus] = useState<SchedulerStatusRow | null>(null);
  const [autoSyncStatus, setAutoSyncStatus] = useState<AutoSyncStatus | null>(null);
  const [hourlyH1Diagnostics, setHourlyH1Diagnostics] = useState<HourlyH1DiagnosticsResponse | null>(null);
  const [minuteH1Diagnostics, setMinuteH1Diagnostics] = useState<MinuteH1DiagnosticsResponse | null>(null);
  const [rolloverDiagnostics, setRolloverDiagnostics] = useState<FuturesRolloverDiagnosticsResponse | null>(null);
  const [schedEnabled, setSchedEnabled] = useState(true);
  const [schedTimeMsk, setSchedTimeMsk] = useState('19:05');
  const [cacheRefreshing, setCacheRefreshing] = useState(false);
  const [schedSaving, setSchedSaving] = useState(false);
  const [schedRunning, setSchedRunning] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const [res, cStat, sStat] = await Promise.all([
        apiFetch<DataOverviewResponse>('/api/data/overview'),
        apiFetch<CacheStatusInfo>('/api/data/cache-status'),
        apiFetch<SchedulerStatusRow>('/api/scheduler/status'),
      ]);
      setData(res);
      setCacheStatus(cStat);
      setSchedulerStatus(sStat);
      try {
        setHourlyH1Diagnostics(await apiFetch<HourlyH1DiagnosticsResponse>('/api/screener/hourly-h1-diagnostics'));
      } catch {
        // Daily data, cache and scheduler status remain available if hourly diagnostics fail.
      }
      try {
        setMinuteH1Diagnostics(await apiFetch<MinuteH1DiagnosticsResponse>('/api/screener/minute-h1-diagnostics'));
      } catch {
        // Minute research is optional; the rest of the quality dashboard remains usable.
      }
      try {
        setRolloverDiagnostics(await apiFetch<FuturesRolloverDiagnosticsResponse>('/api/screener/futures-rollover-diagnostics'));
      } catch {
        // Contract provenance diagnostics are optional; the rest of the dashboard remains usable.
      }
      setSchedEnabled(sStat.enabled);
      setSchedTimeMsk(sStat.runTimeMsk);
      try {
        setAutoSyncStatus(await apiFetch<AutoSyncStatus>('/api/data/auto-sync-status'));
      } catch {
        // The data overview remains usable even if auto-sync status is temporarily unavailable.
      }
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка загрузки данных качества и статуса');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
    const poll = window.setInterval(async () => {
      try {
        const status = await apiFetch<AutoSyncStatus>('/api/data/auto-sync-status');
        setAutoSyncStatus(status);
      } catch {
        // Keep the last known state visible and retry on the next poll.
      }
    }, 15000);
    const hourlyPoll = window.setInterval(async () => {
      try {
        setHourlyH1Diagnostics(await apiFetch<HourlyH1DiagnosticsResponse>('/api/screener/hourly-h1-diagnostics'));
      } catch {
        // Keep the last known hourly diagnostics and retry on the next poll.
      }
      try {
        setMinuteH1Diagnostics(await apiFetch<MinuteH1DiagnosticsResponse>('/api/screener/minute-h1-diagnostics'));
      } catch {
        // Keep the last known minute diagnostics and retry on the next poll.
      }
      try {
        setRolloverDiagnostics(await apiFetch<FuturesRolloverDiagnosticsResponse>('/api/screener/futures-rollover-diagnostics'));
      } catch {
        // Keep the last known rollover diagnostics and retry on the next poll.
      }
    }, 60000);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(hourlyPoll);
    };
  }, []);

  const handleAutoSyncCheck = async () => {
    try {
      const status = await apiFetch<AutoSyncStatus>('/api/data/auto-sync-run', { method: 'POST' });
      setAutoSyncStatus(status);
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Не удалось запустить проверку автообновления');
    }
  };

  const handleRefreshCache = async () => {
    setCacheRefreshing(true);
    setSyncMsg(null);
    try {
      const res = await apiFetch<CacheStatusInfo>('/api/data/cache-refresh', { method: 'POST' });
      setCacheStatus(res);
      setSyncMsg(
        `Кэш в памяти пересобран: v${res.version}, ${res.dailyBarsCount.toLocaleString('ru-RU')} баров за ${res.loadDurationMs} мс.`
      );
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка обновления кэша');
    } finally {
      setCacheRefreshing(false);
    }
  };

  const handleSaveScheduler = async () => {
    setSchedSaving(true);
    setSyncMsg(null);
    try {
      const updated = await apiFetch<SchedulerStatusRow>('/api/scheduler/config', {
        method: 'POST',
        body: JSON.stringify({ enabled: schedEnabled, runTimeMsk: schedTimeMsk }),
      });
      setSchedulerStatus(updated);
      setSyncMsg(`Настройки ежедневного авто-планировщика сохранены (${updated.runTimeMsk} МСК).`);
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка сохранения настроек планировщика');
    } finally {
      setSchedSaving(false);
    }
  };

  const handleRunSchedulerNow = async () => {
    setSchedRunning(true);
    setSyncMsg(null);
    try {
      const res = await apiFetch<{ summary: string; status: SchedulerStatusRow }>('/api/scheduler/run-now', {
        method: 'POST',
      });
      setSchedulerStatus(res.status);
      setSyncMsg(res.summary);
      await loadData();
      onDataSynced();
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка ручного запуска цикла планировщика');
    } finally {
      setSchedRunning(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const res = await apiFetch<{ summary: string }>('/api/data/sync-moex', { method: 'POST' });
      setSyncMsg(res.summary);
      await loadData();
      onDataSynced();
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка синхронизации с MOEX ISS');
    } finally {
      setSyncing(false);
    }
  };

  const handleFullSync = async () => {
    setSyncingFull(true);
    setSyncMsg(null);
    try {
      const res = await apiFetch<{ summary: string }>('/api/data/sync-moex-full', { method: 'POST' });
      setSyncMsg(res.summary);
      await loadData();
      onDataSynced();
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка полной перезагрузки истории MOEX ISS');
    } finally {
      setSyncingFull(false);
    }
  };

  const handleAudit = async () => {
    setAuditing(true);
    setSyncMsg(null);
    try {
      const report = await apiFetch<NonNullable<typeof auditReport>>('/api/data/audit', {
        method: 'POST',
      });
      setAuditReport(report);
      await loadData();
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Ошибка аудита качества данных');
    } finally {
      setAuditing(false);
    }
  };

  if (loading && !data) {
    return <div className="h-64 bg-white border border-slate-200 rounded-md animate-pulse" />;
  }

  return (
    <div className="space-y-6">
      {/* Data Repository Health & Sync */}
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Хранилище данных MOEX, валидация качества и корпоративные события
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Раздельное хранение сырых и нормализованных рядов без перезаписи истории, контроль дублей и учёт делистингов (защита от survivorship bias).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleAudit}
            disabled={auditing || syncingFull}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium border border-slate-300 bg-white text-slate-800 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            {auditing ? 'Проверка...' : 'Проверить качество данных'}
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing || syncingFull}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium border border-slate-300 bg-white text-slate-900 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Синхронизация...' : 'Докачать свежие дни'}
          </button>
          <button
            type="button"
            onClick={handleFullSync}
            disabled={syncingFull || syncing}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncingFull ? 'animate-spin' : ''}`} />
            {syncingFull ? 'Загрузка истории 2022–н.в....' : 'Перезагрузить реальную историю MOEX'}
          </button>
        </div>
      </div>

      <div className={`p-3 border rounded-md text-xs flex flex-wrap items-start justify-between gap-3 ${autoSyncStatus?.state === 'CURRENT' ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : autoSyncStatus?.state === 'ERROR' ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-blue-50 border-blue-200 text-blue-900'}`}>
        <div className="min-w-0">
          <div className="font-semibold">
            Автоматическое обновление данных · {autoSyncStatus?.state === 'CURRENT' ? 'Всё актуально' : autoSyncStatus?.state === 'SYNCING' ? 'Идёт загрузка' : autoSyncStatus?.state === 'ERROR' ? 'Требует внимания' : 'Проверка актуальности'}
          </div>
          <div className="mt-1">{autoSyncStatus?.message ?? 'Ожидание статуса сервера'}</div>
          <div className="mt-1 opacity-80">
            Последняя успешная синхронизация: {autoSyncStatus?.lastSuccessfulSyncAt ? new Date(autoSyncStatus.lastSuccessfulSyncAt).toLocaleString('ru-RU') : 'пока не выполнялась'}
            {' · '}Следующая проверка: {autoSyncStatus?.nextCheckAt ? new Date(autoSyncStatus.nextCheckAt).toLocaleTimeString('ru-RU') : '—'} · Проверка каждый час
          </div>
          {autoSyncStatus?.lastError && <div className="mt-1 font-medium">Ошибка: {autoSyncStatus.lastError}</div>}
          {autoSyncStatus?.lastSummary && <div className="mt-1">{autoSyncStatus.lastSummary}</div>}
        </div>
        <button type="button" onClick={handleAutoSyncCheck} disabled={autoSyncStatus?.state === 'SYNCING' || autoSyncStatus?.state === 'CHECKING'} className="px-3 py-1.5 border border-current/30 rounded-md font-medium disabled:opacity-50">
          Проверить и обновить при необходимости
        </button>
      </div>

      {syncMsg && (
        <div className="p-3 bg-blue-50 border border-blue-200 text-blue-900 text-xs rounded-md">
          {syncMsg}
        </div>
      )}

      {hourlyH1Diagnostics && (
        <section className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Часовая диагностика H1 · 1h</h3>
              <p className="text-xs text-slate-500 mt-1">
                Исследовательские кандидаты, не торговые сигналы. Обновление вместе с авто-проверкой.
              </p>
            </div>
            <span className="text-xs font-medium px-2 py-1 rounded bg-amber-50 text-amber-800">RESEARCH ONLY</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-3 text-xs">
            <div><div className="text-slate-500">Пар в справочнике</div><div className="font-semibold tabular-nums">{hourlyH1Diagnostics.candidatePairs}</div></div>
            <div><div className="text-slate-500">Синхронных пар</div><div className="font-semibold tabular-nums">{hourlyH1Diagnostics.synchronizedPairs}</div></div>
            <div><div className="text-slate-500">Недостаточно истории</div><div className="font-semibold tabular-nums">{hourlyH1Diagnostics.insufficientHistoryPairs}</div></div>
            <div><div className="text-slate-500">Прошли Z-score</div><div className="font-semibold tabular-nums">{hourlyH1Diagnostics.zScoreThresholdPassed}</div></div>
            <div><div className="text-slate-500">Отсев по ликвидности</div><div className="font-semibold tabular-nums">{hourlyH1Diagnostics.liquidityFilteredPairs}</div></div>
            <div><div className="text-slate-500">Отсев по издержкам</div><div className="font-semibold tabular-nums">{hourlyH1Diagnostics.costFilteredPairs}</div></div>
            <div><div className="text-slate-500">Исследовательских кандидатов</div><div className="font-semibold tabular-nums text-emerald-700">{hourlyH1Diagnostics.researchCandidates}</div></div>
          </div>
          <div className="text-xs text-slate-600">
            Последний часовой бар: <span className="font-mono">{hourlyH1Diagnostics.latestBarAt ?? 'нет данных'}</span>
            {hourlyH1Diagnostics.dataAgeMinutes != null && <> · Возраст: {hourlyH1Diagnostics.dataAgeMinutes} мин.</>}
            {' '}· Расчёт: {new Date(hourlyH1Diagnostics.generatedAt).toLocaleString('ru-RU')}
          </div>
          {hourlyH1Diagnostics.pairs.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr><th className="py-2 pr-3">Пара</th><th className="py-2 pr-3">Z-score</th><th className="py-2 pr-3">Отклонение, б.п.</th><th className="py-2 pr-3">Fair basis, %</th><th className="py-2 pr-3">PIT див.</th><th className="py-2 pr-3">Издержки, б.п.</th><th className="py-2">Статус</th></tr>
                </thead>
                <tbody>
                  {hourlyH1Diagnostics.pairs.map((pair) => (
                    <tr key={pair.secid + pair.pairSecid} className="border-b border-slate-100">
                      <td className="py-2 pr-3 font-medium">{pair.secid} / {pair.pairSecid}</td>
                      <td className="py-2 pr-3 font-mono">{pair.zScore.toFixed(2)}</td>
                      <td className="py-2 pr-3 font-mono">{pair.basisDeviationBps.toFixed(1)}</td>
                      <td className="py-2 pr-3 font-mono">{pair.fairBasisPct.toFixed(3)}</td>
                      <td className="py-2 pr-3">{pair.knownDividendCount}{pair.rateFallbackUsed ? ' · fallback ставки' : ''}</td>
                      <td className="py-2 pr-3 font-mono">{pair.estimatedTwoLegRoundTripCostBps.toFixed(1)}</td>
                      <td className="py-2">{pair.status === 'RESEARCH_CANDIDATE' ? 'Кандидат' : pair.status === 'FILTERED_COSTS' ? 'Издержки' : 'Ликвидность'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <ul className="list-disc pl-5 text-xs text-slate-500 space-y-1">
            {hourlyH1Diagnostics.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </section>
      )}

      {minuteH1Diagnostics && (
        <section className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Минутная диагностика H1 · 1m</h3>
              <p className="text-xs text-slate-500 mt-1">
                Скользящее отклонение базиса на минутных данных с учётом PIT-дивидендов, ставки и издержек.
              </p>
            </div>
            <span className="text-xs font-medium px-2 py-1 rounded bg-amber-50 text-amber-800">RESEARCH ONLY</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-6 gap-3 text-xs">
            <div><div className="text-slate-500">Пар в выборке</div><div className="font-semibold tabular-nums">{minuteH1Diagnostics.candidatePairs}</div></div>
            <div><div className="text-slate-500">Синхронных пар</div><div className="font-semibold tabular-nums">{minuteH1Diagnostics.synchronizedPairs}</div></div>
            <div><div className="text-slate-500">Недостаточно истории</div><div className="font-semibold tabular-nums">{minuteH1Diagnostics.insufficientHistoryPairs}</div></div>
            <div><div className="text-slate-500">Прошли Z-score</div><div className="font-semibold tabular-nums">{minuteH1Diagnostics.zScoreThresholdPassed}</div></div>
            <div><div className="text-slate-500">Отсев по ликвидности</div><div className="font-semibold tabular-nums">{minuteH1Diagnostics.liquidityFilteredPairs}</div></div>
            <div><div className="text-slate-500">Кандидаты</div><div className="font-semibold tabular-nums text-emerald-700">{minuteH1Diagnostics.researchCandidates}</div></div>
          </div>
          <div className="text-xs text-slate-600">
            Последняя синхронная минутка: <span className="font-mono">{minuteH1Diagnostics.latestBarAt ?? 'нет данных'}</span>
            {minuteH1Diagnostics.dataAgeMinutes != null && <> · Возраст: {minuteH1Diagnostics.dataAgeMinutes} мин.</>}
            {' '}· Расчёт: {new Date(minuteH1Diagnostics.generatedAt).toLocaleString('ru-RU')}
          </div>
          {minuteH1Diagnostics.pairs.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr><th className="py-2 pr-3">Пара</th><th className="py-2 pr-3">Z-score</th><th className="py-2 pr-3">Отклонение, б.п.</th><th className="py-2 pr-3">Издержки, б.п.</th><th className="py-2">Статус</th></tr>
                </thead>
                <tbody>
                  {minuteH1Diagnostics.pairs.map((pair) => (
                    <tr key={pair.secid + pair.pairSecid} className="border-b border-slate-100">
                      <td className="py-2 pr-3 font-medium">{pair.secid} / {pair.pairSecid}</td>
                      <td className="py-2 pr-3 font-mono">{pair.zScore.toFixed(2)}</td>
                      <td className="py-2 pr-3 font-mono">{pair.basisDeviationBps.toFixed(1)}</td>
                      <td className="py-2 pr-3 font-mono">{pair.estimatedTwoLegRoundTripCostBps.toFixed(1)}</td>
                      <td className="py-2">{pair.status === 'RESEARCH_CANDIDATE' ? 'Кандидат' : pair.status === 'FILTERED_COSTS' ? 'Издержки' : 'Ликвидность'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <ul className="list-disc pl-5 text-xs text-slate-500 space-y-1">
            {minuteH1Diagnostics.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </section>
      )}

      {rolloverDiagnostics && (
        <section className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Контроль склейки фьючерсов</h3>
              <p className="text-xs text-slate-500 mt-1">
                Фактический квартальный контракт, смены контракта и разрывы цены в непрерывном ряду.
              </p>
            </div>
            <span className="text-xs font-medium px-2 py-1 rounded bg-amber-50 text-amber-800">ДИАГНОСТИКА</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
            <div><div className="text-slate-500">Баров проверено</div><div className="font-semibold tabular-nums">{rolloverDiagnostics.barsAnalyzed.toLocaleString('ru-RU')}</div></div>
            <div><div className="text-slate-500">Инструментов</div><div className="font-semibold tabular-nums">{rolloverDiagnostics.instrumentsAnalyzed}</div></div>
            <div><div className="text-slate-500">Смен контрактов</div><div className="font-semibold tabular-nums">{rolloverDiagnostics.rolloverCount}</div></div>
            <div><div className="text-slate-500">Разрыв от 100 б.п.</div><div className="font-semibold tabular-nums">{rolloverDiagnostics.suspiciousGapCount}</div></div>
            <div><div className="text-slate-500">Без contract ID</div><div className="font-semibold tabular-nums">{rolloverDiagnostics.barsMissingContract.toLocaleString('ru-RU')}</div></div>
          </div>
          {rolloverDiagnostics.rollovers.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr><th className="py-2 pr-3">Инструмент</th><th className="py-2 pr-3">ТФ</th><th className="py-2 pr-3">Дата/время</th><th className="py-2 pr-3">Старый контракт</th><th className="py-2 pr-3">Новый контракт</th><th className="py-2">Разрыв, б.п.</th></tr>
                </thead>
                <tbody>
                  {rolloverDiagnostics.rollovers.slice(0, 30).map((item) => (
                    <tr key={item.secid + item.timeframe + item.tradeDate} className="border-b border-slate-100">
                      <td className="py-2 pr-3 font-medium">{item.secid}</td>
                      <td className="py-2 pr-3">{item.timeframe}</td>
                      <td className="py-2 pr-3 font-mono">{item.tradeDate}</td>
                      <td className="py-2 pr-3 font-mono">{item.previousContractSecid}</td>
                      <td className="py-2 pr-3 font-mono">{item.contractSecid}</td>
                      <td className={'py-2 font-mono ' + (item.suspiciousGap ? 'text-red-700 font-semibold' : '')}>{item.gapBps.toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <ul className="list-disc pl-5 text-xs text-slate-500 space-y-1">
            {rolloverDiagnostics.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </section>
      )}

      {/* In-Memory Cache & Daily Auto-Scheduler Strip */}
      <div className="bg-white border border-slate-200 rounded-md grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Cpu className="w-4 h-4 text-slate-700" />
              Кэш рыночных данных в памяти
            </div>
            <button
              type="button"
              onClick={handleRefreshCache}
              disabled={cacheRefreshing}
              className="px-3 py-1 text-xs font-medium border border-slate-300 bg-white text-slate-800 rounded hover:bg-slate-50 disabled:opacity-50"
            >
              {cacheRefreshing ? 'Загрузка...' : 'Обновить кэш'}
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-3 text-xs pt-1">
            <div>
              <div className="text-slate-500">Статус / Версия</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {cacheStatus?.warm ? (
                  <span className="text-emerald-700">RAM Тёплый · v{cacheStatus.version}</span>
                ) : (
                  <span className="text-amber-700">Холодный (загрузится при запросе)</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Дневные бары / Инструменты</div>
              <div className="font-mono tabular-nums text-slate-900 mt-0.5">
                {cacheStatus ? `${cacheStatus.dailyBarsCount.toLocaleString('ru-RU')} / ${cacheStatus.instrumentsCount}` : '—'}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Часовые бары в RAM</div>
              <div className="font-mono tabular-nums text-slate-900 mt-0.5">
                {cacheStatus ? cacheStatus.hourlyBarsCount.toLocaleString('ru-RU') : '—'}
              </div>
              <div className="text-slate-500 mt-0.5">
                Последний: {cacheStatus?.latestHourlyBarAt ?? 'нет данных'}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Синхронные пары H1 (акция + фьючерс)</div>
              <div className="font-mono tabular-nums text-slate-900 mt-0.5">
                {cacheStatus ? cacheStatus.hourlyH1PairsCount.toLocaleString('ru-RU') : '—'}
              </div>
              <div className="text-slate-500 mt-0.5">
                Совпавших часовых точек: {cacheStatus ? cacheStatus.hourlyH1MatchedBarsCount.toLocaleString('ru-RU') : '—'}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Ключевая ставка ЦБ РФ</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {cacheStatus?.latestKeyRatePct != null
                  ? `${cacheStatus.latestKeyRatePct.toFixed(2)}% (${cacheStatus.latestKeyRateDate ?? '—'})`
                  : 'Не загружена'}
              </div>
            </div>
          </div>
        </div>

        <div className="p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Clock className="w-4 h-4 text-slate-700" />
              Ежедневный авто-планировщик (будни МСК)
            </div>
            <span className="font-mono text-xs text-slate-500">
              МСК: {schedulerStatus?.currentMskDate ?? '—'} {schedulerStatus?.currentMskTime ?? ''}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs pt-1">
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-800">
              <input
                type="checkbox"
                checked={schedEnabled}
                onChange={(e) => setSchedEnabled(e.target.checked)}
                className="rounded border-slate-300"
              />
              Вкл. авто-цикл
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-700">
              <span>Время (МСК):</span>
              <input
                type="time"
                value={schedTimeMsk}
                onChange={(e) => setSchedTimeMsk(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1 font-mono bg-white"
              />
            </label>
            <button
              type="button"
              onClick={handleSaveScheduler}
              disabled={schedSaving}
              className="px-3 py-1 font-medium border border-slate-300 bg-white text-slate-800 rounded hover:bg-slate-50 disabled:opacity-50"
            >
              {schedSaving ? 'Сохр...' : 'Сохранить'}
            </button>
            <button
              type="button"
              onClick={handleRunSchedulerNow}
              disabled={schedRunning || schedulerStatus?.isRunningNow}
              className="px-3 py-1 font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
            >
              {schedRunning ? 'Выполняется...' : 'Запустить цикл сейчас'}
            </button>
          </div>
          {schedulerStatus && (
            <div className="text-[11px] text-slate-500">
              Последний авто-запуск: <span className="font-mono text-slate-700">{schedulerStatus.lastRunDateMsk || 'ещё не выполнялся'}</span> · {schedulerStatus.lastSummary}
            </div>
          )}
        </div>
      </div>

      {auditReport && (
        <div className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-semibold text-slate-900">
              Отчёт аудита качества данных ({auditReport.overallStatus})
            </div>
            <div className="text-xs font-mono tabular-nums text-slate-600">
              Баров: {auditReport.totalBarsChecked.toLocaleString('ru-RU')} · Ошибок OHLC: {auditReport.ohlcErrorsCount} · Дублей: {auditReport.duplicateCount} · Нарушений PIT/Survivorship: {auditReport.pitLookaheadViolations + auditReport.survivorshipViolations}
            </div>
          </div>
          <div className="divide-y divide-slate-100 text-xs">
            {auditReport.findings.map((f, idx) => (
              <div key={idx} className="py-1.5 flex items-center justify-between gap-4">
                <span className="font-mono font-semibold text-slate-800 w-24 shrink-0">{f.secid}</span>
                <span className="text-slate-600 w-44 shrink-0">{f.check}</span>
                <span className="flex-1 text-slate-700">{f.details}</span>
                <span
                  className={`font-medium shrink-0 ${
                    f.severity === 'OK'
                      ? 'text-emerald-700'
                      : f.severity === 'WARNING'
                      ? 'text-amber-700'
                      : 'text-rose-700'
                  }`}
                >
                  {f.severity}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {data && (
        <>
          {/* Quality Summary KPIs */}
          <div className="bg-white border border-slate-200 rounded-md grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs text-slate-500">Дневные бары в PostgreSQL (1d)</div>
              <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
                {Number(data.qualitySummary.total_bars).toLocaleString('ru-RU')}
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono">
                {data.qualitySummary.min_date} — {data.qualitySummary.max_date}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Часовые: {Number(data.qualitySummary.hourly_bars ?? 0).toLocaleString('ru-RU')}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Минутные: {Number(data.qualitySummary.minute_bars ?? 0).toLocaleString('ru-RU')} · инструментов: {Number(data.qualitySummary.minute_instruments ?? 0)}
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono">
                Последняя минутка: {data.qualitySummary.latest_minute_at ?? 'нет данных'}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Валидных баров (OK)</div>
              <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-emerald-700">
                {Number(data.qualitySummary.ok_bars).toLocaleString('ru-RU')}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Прошли все проверки календаря и OHLC
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Data Warning / Аномалии</div>
              <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-amber-700">
                {Number(data.qualitySummary.warning_bars)}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Помечены в скринере без искажения
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Архивных бумаг (Survivorship)</div>
              <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
                {data.instruments.filter((i) => !i.isActive).length}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                POLY, YNDX, FIVE, TCSG, HHRU в истории
              </div>
            </div>
          </div>

          {/* Sub-navigation Tabs */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md w-fit text-xs">
            {(
              [
                ['sources', 'Источники данных'],
                ['universe', 'Инструменты и состав рынка'],
                ['events', 'Корпоративные события'],
                ['pit', 'Отчётность PIT (H4)'],
                ['logs', 'Журнал загрузок'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSubTab(id)}
                className={`px-3 py-1.5 rounded font-medium transition-colors whitespace-nowrap shrink-0 ${
                  subTab === id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {subTab === 'sources' && (
            <div className="bg-white border border-slate-200 rounded-md divide-y divide-slate-200">
              {data.sources.map((src) => (
                <div key={src.code} className="p-4 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm font-semibold text-slate-900">{src.name}</div>
                    <div className="text-xs text-slate-500 font-mono">
                      {src.code} · {src.category} · Качество: {src.qualityRating}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-slate-700">
                    <div>
                      <span className="font-medium text-slate-900">Состав и глубина: </span>
                      {src.dataComposition} ({src.historicalDepth})
                    </div>
                    <div>
                      <span className="font-medium text-slate-900">Обновление и условия: </span>
                      {src.updateFrequency}. {src.termsOfUse}
                    </div>
                  </div>
                  <div className="text-xs text-amber-800">
                    <span className="font-medium">Известные ограничения: </span>
                    {src.knownLimitations}
                  </div>
                </div>
              ))}
            </div>
          )}

          {subTab === 'universe' && (
            <div className="bg-white border border-slate-200 rounded-md overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                    <th className="text-left py-2.5 px-3">Тикер</th>
                    <th className="text-left py-2.5 px-3">Наименование</th>
                    <th className="text-left py-2.5 px-3">Тип / Сектор</th>
                    <th className="text-left py-2.5 px-3">Исторический период</th>
                    <th className="text-right py-2.5 px-3">Ср. оборот (млрд ₽/д)</th>
                    <th className="text-left py-2.5 px-3">Статус</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.instruments.map((inst) => (
                    <tr key={inst.secid}>
                      <td className="py-2 px-3 font-mono font-semibold text-slate-900">{inst.secid}</td>
                      <td className="py-2 px-3 text-slate-800">{inst.name}</td>
                      <td className="py-2 px-3 text-slate-600">
                        {inst.assetType} · {inst.sector}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-600">
                        {inst.listingStartDate} — {inst.delistingDate ?? 'по н.в.'}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">
                        {inst.avgDailyTurnoverRub > 0
                          ? (inst.avgDailyTurnoverRub / 1e9).toFixed(2)
                          : '—'}
                      </td>
                      <td className="py-2 px-3">
                        {inst.isActive ? (
                          <span className="text-emerald-700 font-medium">Активен</span>
                        ) : (
                          <span className="text-amber-700 font-medium">Делистинг (в истории)</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {subTab === 'events' && (
            <div className="bg-white border border-slate-200 rounded-md overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                    <th className="text-left py-2.5 px-3">Дата события (Ex-date)</th>
                    <th className="text-left py-2.5 px-3">Тикер</th>
                    <th className="text-left py-2.5 px-3">Тип</th>
                    <th className="text-left py-2.5 px-3">Раскрытие</th>
                    <th className="text-left py-2.5 px-3">Описание</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.corporateEvents.map((ev, i) => (
                    <tr key={i}>
                      <td className="py-2 px-3 font-mono text-slate-800">{ev.exDate}</td>
                      <td className="py-2 px-3 font-mono font-semibold text-slate-900">{ev.secid}</td>
                      <td className="py-2 px-3 font-mono text-slate-600">{ev.eventType}</td>
                      <td className="py-2 px-3 font-mono text-slate-500">{ev.announcementDate}</td>
                      <td className="py-2 px-3 text-slate-700">{ev.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {subTab === 'pit' && (() => {
            const latestDate = data.qualitySummary.max_date || '2026-12-03';
            const latestMs = new Date(`${latestDate}T00:00:00Z`).getTime();
            const isStaleDate = (effDate: string) =>
              (latestMs - new Date(`${effDate}T00:00:00Z`).getTime()) / 86_400_000 > 550;

            const activeEquities = data.instruments.filter(
              (i) => i.isActive && i.assetType === 'Equity'
            );
            const latestEffByTicker = new Map<string, string>();
            for (const p of data.pitFinancials) {
              const cur = latestEffByTicker.get(p.secid);
              if (!cur || p.effectiveTradeDate > cur) {
                latestEffByTicker.set(p.secid, p.effectiveTradeDate);
              }
            }
            const freshTickersCount = activeEquities.filter((i) => {
              const eff = latestEffByTicker.get(i.secid);
              return eff !== undefined && !isStaleDate(eff);
            }).length;
            const staleOrMissingTickers = activeEquities
              .filter((i) => {
                const eff = latestEffByTicker.get(i.secid);
                return eff === undefined || isStaleDate(eff);
              })
              .map((i) => i.secid);

            const q = pitSearch.trim().toUpperCase();
            const filteredPit = data.pitFinancials.filter((p) => {
              if (q && !p.secid.toUpperCase().includes(q) && !p.reportPeriod.toUpperCase().includes(q)) {
                return false;
              }
              if (pitFilter === 'NET_CASH' && !(p.evEbitda !== null && p.debtEbitda !== null && p.evEbitda < 0 && p.debtEbitda <= 0)) {
                return false;
              }
              if (pitFilter === 'STALE' && !isStaleDate(p.effectiveTradeDate)) {
                return false;
              }
              return true;
            });

            return (
              <div className="space-y-3">
                <div className="bg-white border border-slate-200 rounded-md p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex flex-wrap items-center gap-3 text-slate-600">
                    <span>
                      Активных акций со свежим МСФО (&le;550д):{' '}
                      <strong className="font-mono text-slate-900">
                        {freshTickersCount} / {activeEquities.length}
                      </strong>
                    </span>
                    {staleOrMissingTickers.length > 0 && (
                      <span className="text-amber-700 font-mono">
                        Устарело/нет PIT: {staleOrMissingTickers.join(', ')}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={pitSearch}
                      onChange={(e) => setPitSearch(e.target.value)}
                      placeholder="Поиск тикера или периода..."
                      className="border border-slate-300 rounded px-2.5 py-1 bg-white w-48"
                    />
                    <select
                      value={pitFilter}
                      onChange={(e) => setPitFilter(e.target.value as 'ALL' | 'NET_CASH' | 'STALE')}
                      className="border border-slate-300 rounded px-2 py-1 bg-white"
                    >
                      <option value="ALL">Все отчёты ({data.pitFinancials.length})</option>
                      <option value="NET_CASH">Net Cash (EV/EBITDA &lt; 0)</option>
                      <option value="STALE">Устаревшие (&gt; 550 дн.)</option>
                    </select>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-md overflow-x-auto max-h-[540px] overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="text-left py-2.5 px-3">Тикер</th>
                        <th className="text-left py-2.5 px-3">Период</th>
                        <th className="text-left py-2.5 px-3">Дата публикации</th>
                        <th className="text-left py-2.5 px-3">Первая сессия PIT</th>
                        <th className="text-right py-2.5 px-3">P/E</th>
                        <th className="text-right py-2.5 px-3">EV/EBITDA</th>
                        <th className="text-right py-2.5 px-3">FCF Yield</th>
                        <th className="text-right py-2.5 px-3">Debt/EBITDA</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {filteredPit.map((p, i) => {
                        const isNetCash = p.evEbitda !== null && p.debtEbitda !== null && p.evEbitda < 0 && p.debtEbitda <= 0;
                        const stale = isStaleDate(p.effectiveTradeDate);
                        return (
                          <tr key={`${p.secid}_${p.reportPeriod}_${i}`}>
                            <td className="py-2 px-3 font-semibold text-slate-900">
                              {p.secid} {p.isRestatement ? '(испр.)' : ''}
                            </td>
                            <td className="py-2 px-3 text-slate-700">
                              {p.reportPeriod} · {p.standard}
                            </td>
                            <td className="py-2 px-3 text-slate-600">{p.publicationDate}</td>
                            <td className={`py-2 px-3 ${stale ? 'text-amber-700' : 'text-blue-700'}`}>
                              {p.effectiveTradeDate}
                              {stale ? ' · устарел' : ''}
                            </td>
                            <td className="py-2 px-3 text-right">{p.pe.toFixed(2)}x</td>
                            <td className={`py-2 px-3 text-right ${isNetCash ? 'text-teal-700' : ''}`}>
                              {p.evEbitda === null ? '—' : `${p.evEbitda.toFixed(2)}x`}{isNetCash ? ' (Net Cash)' : ''}
                            </td>
                            <td className="py-2 px-3 text-right">{p.fcfYield === null ? '—' : `${p.fcfYield.toFixed(1)}%`}</td>
                            <td className="py-2 px-3 text-right">{p.debtEbitda === null ? '—' : `${p.debtEbitda.toFixed(2)}x`}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}

          {subTab === 'logs' && (
            <div className="bg-white border border-slate-200 rounded-md overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                    <th className="text-left py-2.5 px-3">Время запуска</th>
                    <th className="text-left py-2.5 px-3">Источник / Тип</th>
                    <th className="text-right py-2.5 px-3">Получено</th>
                    <th className="text-right py-2.5 px-3">Новых</th>
                    <th className="text-right py-2.5 px-3">Дублей</th>
                    <th className="text-right py-2.5 px-3">Предупр.</th>
                    <th className="text-right py-2.5 px-3">Ошибок</th>
                    <th className="text-left py-2.5 px-3">Статус</th>
                    <th className="text-left py-2.5 px-3">Сводка</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.ingestionLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                        {log.startedAt.slice(0, 19).replace('T', ' ')}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-800">
                        {log.sourceCode} · {log.runType}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{log.recordsFetched}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{log.recordsInserted}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{log.duplicatesSkipped}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{log.warningsCount}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{log.errorsCount}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {log.status === 'SUCCESS' ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" /> {log.status}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
                            <AlertTriangle className="w-3.5 h-3.5" /> {log.status}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-slate-700">{log.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
