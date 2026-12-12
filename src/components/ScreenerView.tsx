/**
 * @file Вкладка «Скринер сигналов»: таблица актуальных сигналов по закрытию последней сессии,
 * фильтры по стратегии/сектору/силе/обороту, пересчёт издержек под тариф брокера и экспорт в CSV.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, ArrowUpDown, AlertTriangle, Download } from 'lucide-react';
import {
  BROKER_TARIFFS,
  calcBrokerRoundTripCommissionBps,
  getBrokerTariff,
} from '../engine/brokerTariffs.ts';
import { resolveTradeClass } from '../engine/tradeAccounting.ts';
import type { SignalDirection } from '../types/quant.ts';

/** Строка активного сигнала скринера, обогащённая данными эмитента и стратегии. */
export interface ScreenerSignalRow {
  id: number;
  signalDate: string;
  plannedEntryDate: string;
  secid: string;
  pairSecid: string | null;
  instrumentName: string;
  sector: string;
  avgDailyTurnoverRub: number;
  strategyCode: string;
  strategyName: string;
  direction: string;
  signalStrength: number | null;
  deviationMetricName: string;
  deviationValue: number;
  closePrice: number;
  plannedEntryPrice: number;
  holdingDays: number;
  expectedGrossReturnPct: number;
  expectedCostBps: number;
  expectedNetReturnPct: number;
  histMeanNetReturnPct: number;
  histWinRatePct: number;
  sampleSize: number;
  verificationStatus: string;
  researchOnly: boolean;
  dataQualityFlag: string;
  reasonSummary: string;
  paramsSnapshot?: Record<string, unknown>;
}

export interface ScreenerFunnelRow {
  strategyCode: string;
  strategyName: string;
  candidateCount: number;
  validDataCount: number;
  insufficientHistoryCount: number;
  dividendFilteredCount: number;
  atrFilteredCount: number;
  liquidityFilteredCount: number;
  modelDataFilteredCount: number;
  temporalGapFilteredCount: number;
  staleFxObservationCount: number;
  correlationFilteredCount: number;
  regimeFilteredCount: number;
  zScoreEvaluatedCount: number;
  thresholdPassedCount: number;
  signalsGenerated: number;
  oosTrades: number;
  strategyOosMeanNetReturnPct: number;
  oosTickerValidatedCount: number;
  positiveOosTickerCount: number;
  signalsWithPositiveOosEvidence: number;
}

export interface H7ResearchPairDiagnostic {
  pair: string;
  legA: string;
  legB: string;
  sampleSize: number;
  temporalGapBreakCount?: number;
  levelHedgeRatio?: number;
  cointegration: null | {
    statistic: number;
    selectedLag: number;
    sampleSize: number;
    criticalValues: { onePct: number; fivePct: number; tenPct: number };
    rejectsNoCointegrationAt5Pct: boolean;
    rejectsNoCointegrationAt10Pct: boolean;
    criticalValueMethod: string;
  };
  halfLife: null | { lambda: number | null; halfLifeSessions: number | null; status: string };
  hedgeStability: null | { observations: number; meanBeta: number | null; betaCvPct: number | null; minBeta: number | null; maxBeta: number | null };
  walkForward: null | {
    tradesCount: number;
    foldsWithTrades: number;
    positiveFoldSharePct: number | null;
    medianFoldNetPct: number | null;
    worstFoldNetPct: number | null;
    meanGrossReturnPct: number | null;
    meanNetReturnPct: number | null;
    winRatePct: number | null;
    totalCostBpsMean: number | null;
    meanHoldingSessions: number | null;
    folds: number;
    positiveFolds: number;
    fundingFallbackCalendarDays: number;
  };
  status: string;
}

export interface H4EarningsSensitivityRow {
  secid: string;
  reportPeriod: string;
  publicationDate: string;
  effectiveTradeDate: string;
  pitAgeDays: number;
  currentPrice: number;
  publicationPrice: number;
  currentImpliedPe: number;
  historicalMeanPe: number;
  historicalSdPe: number;
  currentPeZ: number;
  h4PeThreshold: number;
  earningsDeclineToEraseDiscountPct: number;
  passesCurrentH4PeThreshold: boolean;
  earningsScenarios: Array<{
    earningsChangePct: number;
    impliedPe: number;
    peZ: number;
    passesH4PeThreshold: boolean;
  }>;
}

export interface H1DividendContractDiagnostic {
  futureSecid: string;
  underlyingSecid: string;
  expiryDate: string;
  daysToExpiry: number;
  actualBasisPct?: number;
  annualRatePct?: number;
  rateFallbackUsed?: boolean;
  knownDividendCount: number;
  excludedCurrencyEvents?: number;
  forwardDividendEventsLoaded?: number;
  duplicateDividendEventsSkipped?: number;
  conflictingDividendDates?: number;
  fairValue: null | {
    simpleCarryBasisPct: number;
    compoundedCarryBasisPct: number;
    pvDividendsPerShare: number;
    pvDividendPct: number;
    dividendAdjustedFairBasisPct: number;
    dividendAdjustmentPct: number;
  };
  actualMinusDividendAdjustedFairBasisPct?: number | null;
  status: string;
}

export interface InstrumentCoverageItem {
  key: string; secid: string; pairSecid: string | null; name: string; evaluated: boolean;
  reasonCode: string | null; reason: string | null;
}
export interface StrategyCoverage {
  strategyCode: string; universeCount: number; evaluatedCount: number; excludedCount: number;
  signalCount: number; exclusionReasonCounts: Record<string, number>;
  exclusions: InstrumentCoverageItem[]; countRule: string;
}

export interface ScreenerDiagnostics {
  signalDate: string;
  generatedAt: string;
  costAssumptions: {
    commissionBuyBps: number;
    commissionSellBps: number;
    slippageModel: string;
    slippageBps: number;
    brokerBorrowSpreadPct: number;
  };
  strategies: ScreenerFunnelRow[];
  instrumentCoverage?: StrategyCoverage[];
  h4EarningsSensitivity?: {
    methodology: string;
    asOfDate: string;
    zThreshold: number;
    signalRulesChanged: boolean;
    rows: H4EarningsSensitivityRow[];
  };
  h1DividendFairBasis?: {
    methodology: string;
    dividendAvailabilityDateProxy?: string;
    asOfDate: string;
    rateFallbackUsed: boolean;
    fallbackAnnualRatePct: number | null;
    signalRulesChanged: boolean;
    contracts: H1DividendContractDiagnostic[];
  };
  h7ResearchValidation?: {
    methodology: string;
    asOfDate: string;
    signalRulesChanged: boolean;
    pairs: H7ResearchPairDiagnostic[];
  };
}

/** Представление ежедневного скринера с пересчётом чистой доходности под выбранный брокерский тариф. */
export function ScreenerView({
  signals,
  signalDate,
  plannedEntryDate,
  diagnostics,
  loading,
  refreshing,
  onRefresh,
  onSelectSignal,
  onNavigateToBacktest,
  brokerTariffId: controlledBrokerTariffId,
  onChangeBrokerTariff,
}: {
  signals: ScreenerSignalRow[];
  signalDate: string;
  plannedEntryDate: string;
  diagnostics?: ScreenerDiagnostics | null;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onSelectSignal: (id: number) => void;
  onNavigateToBacktest?: () => void;
  brokerTariffId?: string;
  onChangeBrokerTariff?: (id: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [refreshElapsedSeconds, setRefreshElapsedSeconds] = useState(0);

  useEffect(() => {
    if (!refreshing) {
      setRefreshElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    setRefreshElapsedSeconds(0);
    const timer = window.setInterval(() => {
      setRefreshElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refreshing]);

  const refreshElapsedLabel = `${Math.floor(refreshElapsedSeconds / 60)
    .toString()
    .padStart(2, '0')}:${(refreshElapsedSeconds % 60).toString().padStart(2, '0')}`;
  const [strategyFilter, setStrategyFilter] = useState('ALL');
  const [sectorFilter, setSectorFilter] = useState('ALL');
  const [directionFilter, setDirectionFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [researchFilter, setResearchFilter] = useState<'ALL' | 'OPERATIONAL' | 'RESEARCH'>('ALL');
  const [minStrength, setMinStrength] = useState(0);
  const [minTurnoverBln, setMinTurnoverBln] = useState(0);
  const [maxHoldDays, setMaxHoldDays] = useState(30);
  const [sortBy, setSortBy] = useState<'strength' | 'netReturn' | 'sampleSize'>('strength');
  const [internalBrokerTariffId, setInternalBrokerTariffId] = useState<string>('bcs_trader');
  const brokerTariffId = controlledBrokerTariffId ?? internalBrokerTariffId;
  const setBrokerTariffId = (id: string) => {
    setInternalBrokerTariffId(id);
    onChangeBrokerTariff?.(id);
  };

  const selectedTariff = useMemo(() => getBrokerTariff(brokerTariffId), [brokerTariffId]);

  const adjustedSignals = useMemo(() => {
    const baseTariff = getBrokerTariff('tz_base_345');
    return signals.map((s) => {
      const tradeClass = resolveTradeClass(s.strategyCode, s.direction);
      const rawFutNotional = s.paramsSnapshot?.futContractNotionalRub;
      const contractNotionalRub =
        typeof rawFutNotional === 'number' && rawFutNotional > 0 ? rawFutNotional : null;
      const rawHedge = s.paramsSnapshot?.hedgeRatio;
      const hedgeRatio = typeof rawHedge === 'number' && rawHedge > 0 ? rawHedge : null;
      const opts = {
        contractNotionalRub,
        direction: (s.direction === 'Neutral' ? 'Long' : s.direction) as 'Long' | 'Short' | 'Pair / Spread',
        deviationValue: s.deviationValue,
        hedgeRatio,
      };
      const baseCommBps = calcBrokerRoundTripCommissionBps(baseTariff, tradeClass, opts);
      const brokerCommBps = calcBrokerRoundTripCommissionBps(selectedTariff, tradeClass, opts);
      const deltaBps = brokerCommBps - baseCommBps;
      return {
        ...s,
        strengthPercentile: s.signalStrength,
        displayCostBps: Number(Math.max(0, s.expectedCostBps + deltaBps).toFixed(1)),
        displayNetReturnPct: Number((s.histMeanNetReturnPct - deltaBps / 100).toFixed(2)),
      };
    });
  }, [signals, selectedTariff]);

  const sectors = useMemo(
    () => ['ALL', ...Array.from(new Set(signals.map((s) => s.sector)))],
    [signals]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase();
    const list = adjustedSignals.filter((s) => {
      if (
        q &&
        !s.secid.toUpperCase().includes(q) &&
        !s.instrumentName.toUpperCase().includes(q)
      ) {
        return false;
      }
      if (strategyFilter !== 'ALL' && s.strategyCode !== strategyFilter) return false;
      if (sectorFilter !== 'ALL' && s.sector !== sectorFilter) return false;
      if (directionFilter !== 'ALL' && s.direction !== directionFilter) return false;
      if (statusFilter !== 'ALL' && s.verificationStatus !== statusFilter) return false;
      if (researchFilter === 'OPERATIONAL' && s.researchOnly) return false;
      if (researchFilter === 'RESEARCH' && !s.researchOnly) return false;
      if (minStrength > 0 && (s.strengthPercentile === null || s.strengthPercentile < minStrength)) return false;
      if (s.avgDailyTurnoverRub < minTurnoverBln * 1e9) return false;
      if (s.holdingDays > maxHoldDays) return false;
      return true;
    });

    const rankStatus: Record<string, number> = {
      'OOS Confirmed': 4,
      Promising: 3,
      Monitoring: 2,
      Research: 1,
      Failed: 0,
    };

    return list.sort((a, b) => {
      const aHasTickerEvidence = a.verificationStatus !== 'Insufficient ticker sample';
      const bHasTickerEvidence = b.verificationStatus !== 'Insufficient ticker sample';
      if (aHasTickerEvidence !== bHasTickerEvidence) return aHasTickerEvidence ? -1 : 1;
      if (sortBy === 'netReturn') return b.displayNetReturnPct - a.displayNetReturnPct;
      if (sortBy === 'sampleSize') return b.sampleSize - a.sampleSize;
      const aStrength = a.strengthPercentile;
      const bStrength = b.strengthPercentile;
      if (aStrength === null && bStrength !== null) return 1;
      if (aStrength !== null && bStrength === null) return -1;
      if (aStrength !== null && bStrength !== null && aStrength !== bStrength) return bStrength - aStrength;
      return (rankStatus[b.verificationStatus] ?? 0) - (rankStatus[a.verificationStatus] ?? 0);
    });
  }, [
    adjustedSignals,
    search,
    strategyFilter,
    sectorFilter,
    directionFilter,
    statusFilter,
    researchFilter,
    minStrength,
    minTurnoverBln,
    maxHoldDays,
    sortBy,
  ]);

  const operationalSignals = adjustedSignals.filter((s) => !s.researchOnly);
  const oosCount = operationalSignals.filter((s) => s.verificationStatus === 'OOS Confirmed').length;
  const tickerValidatedSignals = operationalSignals.filter(
    (s) => s.verificationStatus !== 'Insufficient ticker sample'
  );
  const avgNet =
    tickerValidatedSignals.length > 0
      ? tickerValidatedSignals.reduce((acc, s) => acc + s.displayNetReturnPct, 0) /
        tickerValidatedSignals.length
      : null;

  const handleExportCsv = () => {
    const headers = [
      'Дата сигнала',
      'Плановый вход',
      'Тикер',
      'Пара',
      'Стратегия',
      'Направление',
      'Перцентиль экстремальности',
      'Отклонение',
      'Цена закрытия',
      'Горизонт (д)',
      'Валовая %',
      'Издержки б.п.',
      'Чистая %',
      'Выборка',
      'WinRate %',
      'Тип сигнала',
      'Статус',
    ];
    const escapeCsv = (val: string | number | null) => {
      const str = val === null ? '' : String(val);
      return `"${str.replace(/"/g, '""')}"`;
    };
    const rows = filtered.map((s) =>
      [
        s.signalDate,
        s.plannedEntryDate,
        s.secid,
        s.pairSecid ?? '',
        s.strategyCode,
        s.direction,
        s.strengthPercentile === null ? '' : s.strengthPercentile.toFixed(0),
        s.deviationValue.toFixed(2),
        s.closePrice.toFixed(2),
        s.holdingDays,
        s.expectedGrossReturnPct.toFixed(2),
        s.displayCostBps.toFixed(1),
        s.displayNetReturnPct.toFixed(2),
        s.sampleSize,
        s.histWinRatePct.toFixed(1),
        s.researchOnly ? 'Исследовательский' : 'Операционный',
        s.verificationStatus,
      ]
        .map(escapeCsv)
        .join(';')
    );
    const csv = '\uFEFF' + [headers.map(escapeCsv).join(';'), ...rows].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `moex_screener_${signalDate || 'signals'}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* KPI Strip — single clean container with hairline dividers */}
      <details className="bg-white border border-slate-200 rounded-md">
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-slate-800 flex items-center justify-between">
          <span>Диагностика воронки сигналов</span>
          <span className="text-xs font-normal text-slate-500">
            {diagnostics ? `Данные за ${diagnostics.signalDate}` : 'Ещё не рассчитана'}
          </span>
        </summary>
        <div className="border-t border-slate-200 p-4 space-y-3">
          {diagnostics ? (
            <>
              <div className="text-xs text-slate-500">
                Издержки эталонного теста: комиссия {diagnostics.costAssumptions.commissionBuyBps.toFixed(2)} б.п. на вход и {diagnostics.costAssumptions.commissionSellBps.toFixed(2)} б.п. на выход · проскальзывание {diagnostics.costAssumptions.slippageBps.toFixed(1)} б.п. на сторону ({diagnostics.costAssumptions.slippageModel}) · спред фондирования {diagnostics.costAssumptions.brokerBorrowSpreadPct.toFixed(1)}% годовых.
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1050px] text-xs text-left">
                  <thead className="text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="py-2 pr-3">Гипотеза</th>
                      <th className="py-2 px-2 text-right">Кандидаты</th>
                      <th className="py-2 px-2 text-right">Данные OK</th>
                      <th className="py-2 px-2 text-right">Нет истории</th>
                      <th className="py-2 px-2 text-right">Ликвидность</th>
                      <th className="py-2 px-2 text-right">Дивиденды</th>
                      <th className="py-2 px-2 text-right">ATR</th>
                      <th className="py-2 px-2 text-right">Нет факторов/PIT</th>
                      <th className="py-2 px-2 text-right">Разрывы сессий</th>
                      <th className="py-2 px-2 text-right">Устаревший FX</th>
                      <th className="py-2 px-2 text-right">Корреляция</th>
                      <th className="py-2 px-2 text-right">Z проверено</th>
                      <th className="py-2 px-2 text-right">Порог пройден</th>
                      <th className="py-2 px-2 text-right">Сигналы</th>
                      <th className="py-2 px-2 text-right">OOS сделок</th>
                      <th className="py-2 px-2 text-right">OOS тикеров ≥5</th>
                      <th className="py-2 px-2 text-right">Прибыльных тикеров</th>
                      <th className="py-2 px-2 text-right">Сигналов с OOS +</th>
                      <th className="py-2 px-2">Средняя OOS net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diagnostics.strategies.map((row) => (
                      <tr key={row.strategyCode} className="border-b border-slate-100 last:border-0">
                        <td className="py-2 pr-3 font-medium text-slate-800">{row.strategyCode} · {row.strategyName}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.candidateCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.validDataCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.insufficientHistoryCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.liquidityFilteredCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.dividendFilteredCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.atrFilteredCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.modelDataFilteredCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.temporalGapFilteredCount ?? 0}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.staleFxObservationCount ?? 0}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.correlationFilteredCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.zScoreEvaluatedCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.thresholdPassedCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums font-semibold">{row.signalsGenerated}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.oosTrades}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.oosTickerValidatedCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.positiveOosTickerCount}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{row.signalsWithPositiveOosEvidence}</td>
                        <td className={`py-2 px-2 font-medium ${row.strategyOosMeanNetReturnPct > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {row.oosTrades > 0 ? `${row.strategyOosMeanNetReturnPct >= 0 ? '+' : ''}${row.strategyOosMeanNetReturnPct.toFixed(3)}%` : 'Нет сделок'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-[11px] text-slate-500">
                Счётчики показывают причины отсева на текущей дате, а не независимые доли: один кандидат прекращает проверку на первом непройденном фильтре. Для закрытых гипотез диагностика не строится.
              </p>
              {diagnostics.instrumentCoverage && (
                <details className="mt-4 border-t border-slate-200 pt-4">
                  <summary className="cursor-pointer text-sm font-semibold text-slate-800">
                    Покрытие инструментов H1–H7 · полный список исключений
                  </summary>
                  <p className="mt-2 text-[11px] text-slate-500">
                    Для каждой гипотезы: вселенная = оценено + исключено. Каждый объект получает ровно одну первичную причину исключения; остальные фильтры остаются в воронке выше. «Оценено» означает, что объект дошёл до расчёта модели, а не что по нему обязательно появился сигнал.
                  </p>
                  <div className="mt-3 space-y-4">
                    {diagnostics.instrumentCoverage.map((row) => (
                      <div key={row.strategyCode}>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                          <span className="font-semibold text-slate-800">{row.strategyCode}</span>
                          <span>Вселенная: <b>{row.universeCount}</b></span>
                          <span>Оценено: <b className="text-emerald-700">{row.evaluatedCount}</b></span>
                          <span>Исключено: <b>{row.excludedCount}</b></span>
                          <span>Сигналы: <b>{row.signalCount}</b></span>
                        </div>
                        {row.exclusions.length > 0 ? (
                          <div className="mt-2 overflow-x-auto">
                            <table className="w-full min-w-[560px] text-xs text-left">
                              <thead className="text-slate-500 border-b border-slate-200">
                                <tr><th className="py-1.5 pr-3">Инструмент / пара</th><th className="py-1.5 pr-3">Код причины</th><th className="py-1.5">Почему исключён</th></tr>
                              </thead>
                              <tbody>
                                {row.exclusions.map((item) => (
                                  <tr key={item.key} className="border-b border-slate-100 last:border-0">
                                    <td className="py-1.5 pr-3 font-mono">{item.name}</td>
                                    <td className="py-1.5 pr-3 text-slate-600">{item.reasonCode}</td>
                                    <td className="py-1.5 text-slate-600">{item.reason}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : <p className="mt-1 text-xs text-slate-500">Исключений нет.</p>}
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {diagnostics.h4EarningsSensitivity && (
                <div className="mt-5 border-t border-slate-200 pt-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-800">H4 · Чувствительность оценки к снижению прибыли</h3>
                    <p className="mt-1 text-[11px] text-slate-500">
                      PIT-срез на {diagnostics.h4EarningsSensitivity.asOfDate}; показаны до 15 бумаг с наименьшим текущим P/E Z-score.
                      Текущая оценка предполагает неизменную прибыль с последней опубликованной отчётности. Таблица показывает, какое снижение EPS устранит дисконт и как меняется Z-score при шоках прибыли.
                      Это диагностика устойчивости, не новый фильтр сигналов.
                    </p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[850px] text-xs text-left">
                      <thead className="text-slate-500 border-b border-slate-200">
                        <tr>
                          <th className="py-2 pr-3">Тикер</th>
                          <th className="py-2 px-2 text-right">Отчёт / возраст</th>
                          <th className="py-2 px-2 text-right">P/E сейчас</th>
                          <th className="py-2 px-2 text-right">Ист. среднее</th>
                          <th className="py-2 px-2 text-right">Z-score</th>
                          <th className="py-2 px-2 text-right">Порог P/E</th>
                          <th className="py-2 px-2 text-right">Снижение EPS до снятия дисконта</th>
                          <th className="py-2 px-2">Статус</th>
                        </tr>
                      </thead>
                      <tbody>
                        {diagnostics.h4EarningsSensitivity.rows.slice(0, 15).map((row) => (
                          <tr key={row.secid} className="border-b border-slate-100 last:border-0">
                            <td className="py-2 pr-3 font-medium text-slate-800">{row.secid}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{row.reportPeriod} · {row.pitAgeDays} дн.</td>
                            <td className="py-2 px-2 text-right tabular-nums">{row.currentImpliedPe.toFixed(1)}x</td>
                            <td className="py-2 px-2 text-right tabular-nums">{row.historicalMeanPe.toFixed(1)}x</td>
                            <td className="py-2 px-2 text-right tabular-nums">{row.currentPeZ.toFixed(2)}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{row.h4PeThreshold.toFixed(1)}x</td>
                            <td className="py-2 px-2 text-right tabular-nums">{row.earningsDeclineToEraseDiscountPct.toFixed(1)}%</td>
                            <td className="py-2 px-2">{row.passesCurrentH4PeThreshold ? 'Проходит P/E порог' : 'Не проходит P/E порог'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    EPS-шоки: −30%, −20%, −10%, 0%, +10%, +20%. При расчёте не прогнозируется будущая прибыль: это механическая чувствительность последнего PIT P/E при неизменной цене.
                  </p>
                </div>
              )}
              {diagnostics.h1DividendFairBasis && (
                <div className="mt-5 border-t border-slate-200 pt-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-800">H1 · Дивидендная поправка к fair basis</h3>
                    <p className="mt-1 text-[11px] text-slate-500">
                      Срез на {diagnostics.h1DividendFairBasis.asOfDate}. Загружаются как исторические выплаты по страницам тикеров, так и актуальный календарь утверждённых предстоящих дивидендов Smart-Lab (`smart-lab.ru/dividends/`) с расчётом ex-date как следующего торгового дня после «Купить До» (T-1) и строгим PIT-якорем даты объявления. Активная модель H1 (v1.7, Cash &amp; Carry при allowShort=false) учитывает эти события при наличии ≥10 сессий после изменения дивидендного режима.
                    </p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[850px] text-xs text-left">
                      <thead className="text-slate-500 border-b border-slate-200">
                        <tr>
                          <th className="py-2 pr-3">Контракт / акция</th>
                          <th className="py-2 px-2 text-right">До эксп., дн.</th>
                          <th className="py-2 px-2 text-right">Известных див.</th>
                          <th className="py-2 px-2 text-right">PV див., ₽/акц.</th>
                          <th className="py-2 px-2 text-right">Факт. basis</th>
                          <th className="py-2 px-2 text-right">Carry без див.</th>
                          <th className="py-2 px-2 text-right">Fair basis с див.</th>
                          <th className="py-2 px-2 text-right">Отклонение</th>
                        </tr>
                      </thead>
                      <tbody>
                        {diagnostics.h1DividendFairBasis.contracts.map((contract) => (
                          <tr key={contract.futureSecid} className="border-b border-slate-100 last:border-0">
                            <td className="py-2 pr-3 font-medium text-slate-800">{contract.futureSecid} / {contract.underlyingSecid}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.daysToExpiry}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.knownDividendCount}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.fairValue?.pvDividendsPerShare.toFixed(2) ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.actualBasisPct?.toFixed(3) ?? '—'}%</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.fairValue?.compoundedCarryBasisPct.toFixed(3) ?? '—'}%</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.fairValue?.dividendAdjustedFairBasisPct.toFixed(3) ?? '—'}%</td>
                            <td className="py-2 px-2 text-right tabular-nums">{contract.actualMinusDividendAdjustedFairBasisPct == null ? '—' : `${contract.actualMinusDividendAdjustedFairBasisPct >= 0 ? '+' : ''}${contract.actualMinusDividendAdjustedFairBasisPct.toFixed(3)}%`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Это теоретическая оценка, а не торговый сигнал. Неизвестные на дату среза дивиденды исключены; события в другой валюте не конвертируются и не включаются.
                    Дубликаты событий схлопываются по ex-date, а даты с конфликтующими суммами или валютами исключаются.
                    Загружено строк будущих дивидендных событий до экспирации: {diagnostics.h1DividendFairBasis.contracts.reduce((sum, contract) => sum + (contract.forwardDividendEventsLoaded ?? 0), 0)}.
                    {diagnostics.h1DividendFairBasis.rateFallbackUsed ? ` Для текущей ставки использован fallback ${diagnostics.h1DividendFairBasis.fallbackAnnualRatePct}% годовых.` : ''}
                  </p>
                </div>
              )}
              {diagnostics.h7ResearchValidation && (
                <div className="mt-5 border-t border-slate-200 pt-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-800">H7 · Коинтеграция и walk-forward проверка</h3>
                    <p className="mt-1 text-[11px] text-slate-500">
                      Срез {diagnostics.h7ResearchValidation.asOfDate}. Исследовательская диагностика использует ту же level-OLS и Engle–Granger проверку, что и активный H7; walk-forward остаётся отдельной оценкой.
                      Engle–Granger: level OLS с константой, residual ADF с подбором лагов AIC, конечновыборочные критические значения MacKinnon (2010), N=2.
                    </p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[1080px] text-xs text-left">
                      <thead className="text-slate-500 border-b border-slate-200">
                        <tr>
                          <th className="py-2 pr-3">Пара</th>
                          <th className="py-2 px-2 text-right">N</th>
                          <th className="py-2 px-2 text-right">Разрывы</th>
                          <th className="py-2 px-2 text-right">β level</th>
                          <th className="py-2 px-2 text-right">EG t-stat</th>
                          <th className="py-2 px-2 text-right">Крит. 5%</th>
                          <th className="py-2 px-2 text-right">Half-life, сессий</th>
                          <th className="py-2 px-2 text-right">CV β, %</th>
                          <th className="py-2 px-2 text-right">OOS сделок</th>
                          <th className="py-2 px-2 text-right">Плюсовых фолдов</th>
                          <th className="py-2 px-2 text-right">Худший фолд</th>
                          <th className="py-2 px-2 text-right">Net / сделку</th>
                          <th className="py-2 px-2">Статус</th>
                        </tr>
                      </thead>
                      <tbody>
                        {diagnostics.h7ResearchValidation.pairs.map((pair) => (
                          <tr key={pair.legA + pair.legB} className="border-b border-slate-100 last:border-0">
                            <td className="py-2 pr-3 font-medium text-slate-800">{pair.legA}/{pair.legB}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.sampleSize}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.temporalGapBreakCount ?? 0}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.levelHedgeRatio?.toFixed(3) ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.cointegration?.statistic.toFixed(3) ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.cointegration?.criticalValues.fivePct.toFixed(3) ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.halfLife?.halfLifeSessions?.toFixed(1) ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.hedgeStability?.betaCvPct?.toFixed(1) ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">{pair.walkForward?.tradesCount ?? '—'}</td>
                            <td className="py-2 px-2 text-right tabular-nums">
                              {pair.walkForward?.positiveFoldSharePct == null ? '—' : `${pair.walkForward.positiveFoldSharePct.toFixed(0)}% (${pair.walkForward.foldsWithTrades})`}
                            </td>
                            <td className={`py-2 px-2 text-right tabular-nums ${(pair.walkForward?.worstFoldNetPct ?? 0) >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                              {pair.walkForward?.worstFoldNetPct == null ? '—' : `${pair.walkForward.worstFoldNetPct >= 0 ? '+' : ''}${pair.walkForward.worstFoldNetPct.toFixed(3)}%`}
                            </td>
                            <td className={`py-2 px-2 text-right tabular-nums font-medium ${(pair.walkForward?.meanNetReturnPct ?? 0) > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                              {pair.walkForward?.meanNetReturnPct == null ? '—' : `${pair.walkForward.meanNetReturnPct >= 0 ? '+' : ''}${pair.walkForward.meanNetReturnPct.toFixed(3)}%`}
                            </td>
                            <td className="py-2 px-2">
                              {pair.status === 'research_candidate' ? 'Кандидат для дальнейшего теста' : pair.status === 'insufficient_history' ? 'Недостаточно истории' : 'Не подтверждена'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Walk-forward: обучение 120 сессий, тестовые блоки по 20 сессий; вход при |Z| ≥ 1,9, выход при |Z| ≤ 0,25 или через 7 сессий.
                    В net учтены 3,45 б.п. комиссии на сторону каждой ноги, liquidity-slippage и историческая ставка ЦБ + 2,5% для короткой ноги с начислением по календарным дням.
                    Вход моделируется на следующем открытии после сигнала, выход — по закрытию; это дневная аппроксимация, не фактическое исполнение. Проскальзывание оценивается отдельно на входе и выходе по среднему обороту за 20 предыдущих сессий; для входа используются только данные, известные на момент сигнала. При отсутствии исторической ставки используется 18% годовых; число таких начислений по всем парам: {diagnostics.h7ResearchValidation.pairs.reduce((total, item) => total + (item.walkForward?.fundingFallbackCalendarDays ?? 0), 0)}. Для статуса кандидата требуется ≥20 OOS-сделок, положительная средняя net, EG на 5%, CV β ≤25% и half-life ≤20 сессий.
                  </p>
                </div>
              )}

            </>
          ) : (
            <p className="text-xs text-slate-500">Диагностика появится после первого пересчёта скринера. Нажмите «Обновить сигналы».</p>
          )}
        </div>
      </details>

      {refreshing && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-3 rounded-md border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900"
        >
          <RefreshCw className="h-4 w-4 shrink-0 animate-spin" />
          <div className="min-w-0">
            <div className="font-semibold">Выполняется полный пересчёт скринера H1–H7</div>
            <div className="mt-0.5 text-xs text-blue-800">
              Прошло {refreshElapsedLabel}. Рассчитываются исторические результаты и текущие сигналы; это может занять около двух минут. Не запускайте повторный пересчёт.
            </div>
          </div>
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-md grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs text-slate-500">Активных сигналов</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
            {operationalSignals.length}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Исследовательских: {adjustedSignals.length - operationalSignals.length} · Отфильтровано: {filtered.length} · Закрытие {signalDate}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500">Подтверждено OOS</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-emerald-700">
            {oosCount}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            По статусу OOS Confirmed
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500">Средняя ист. сделка (нетто)</div>
          <div
            className={`mt-1 font-mono tabular-nums text-2xl font-semibold ${
              avgNet === null || avgNet >= 0 ? 'text-slate-900' : 'text-rose-700'
            }`}
          >
            {avgNet === null ? '—' : `${avgNet >= 0 ? '+' : ''}${avgNet.toFixed(2)}%`}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Только сигналы с тикерной выборкой ≥ 5 сделок
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500">Планируемый вход</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
            {plannedEntryDate}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            На открытии следующей торговой сессии
          </div>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="text-sm font-semibold text-slate-800">
              Все гипотезы H1–H7 оцениваются ежедневно
            </div>
            <p className="text-[11px] text-slate-500 max-w-2xl">
              Слабые и отрицательные результаты остаются в исследовательской выборке и не скрывают сигналы. Статус Research не означает подтверждённую доходность или рекомендацию к торговле.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
            <div className="relative flex-1 max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Тикер или эмитент..."
                className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
              {['ALL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'].map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setStrategyFilter(code)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                    strategyFilter === code
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {code === 'ALL' ? 'Все гипотезы' : code}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filtered.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white text-slate-800 rounded-md hover:bg-slate-50 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Экспорт CSV
            </button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className="inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? 'Пересчёт...' : 'Пересчитать сигналы'}
            </button>
          </div>
        </div>

        <details className="border-t border-slate-100 pt-2">
          <summary className="cursor-pointer text-xs font-medium text-slate-600 py-1">Фильтры и брокер — при необходимости</summary>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-8 gap-3 pt-3 text-xs">
          <label className="block lg:col-span-2">
            <span className="text-slate-500 block mb-1">Брокер (расчёт издержек)</span>
            <select
              value={brokerTariffId}
              onChange={(e) => setBrokerTariffId(e.target.value)}
              className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-900 font-medium"
            >
              {BROKER_TARIFFS.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="text-slate-500 block mb-1">Сектор</span>
            <select
              value={sectorFilter}
              onChange={(e) => setSectorFilter(e.target.value)}
              className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-800"
            >
              {sectors.map((sec) => (
                <option key={sec} value={sec}>
                  {sec === 'ALL' ? 'Все сектора' : sec}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="text-slate-500 block mb-1">Направление</span>
            <select
              value={directionFilter}
              onChange={(e) => setDirectionFilter(e.target.value)}
              className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-800"
            >
              <option value="ALL">Все</option>
              <option value="Long">Long</option>
              <option value="Short">Short</option>
              <option value="Pair / Spread">Pair / Spread</option>
            </select>
          </label>

          <label className="block">
            <span className="text-slate-500 block mb-1">Тип сигнала</span>
            <select
              value={researchFilter}
              onChange={(e) => setResearchFilter(e.target.value as 'ALL' | 'OPERATIONAL' | 'RESEARCH')}
              className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-800"
            >
              <option value="ALL">Все сигналы</option>
              <option value="OPERATIONAL">Операционные</option>
              <option value="RESEARCH">Исследовательские</option>
            </select>
          </label>

          <label className="block">
            <span className="text-slate-500 block mb-1">Статус проверки</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-800"
            >
              <option value="ALL">Любой статус</option>
              <option value="OOS Confirmed">OOS Confirmed</option>
              <option value="Promising">Promising</option>
              <option value="Monitoring">Monitoring</option>
              <option value="Research">Research</option>
              <option value="Research only">Исследовательский сигнал</option>
              <option value="Failed">Failed</option>
              <option value="Insufficient ticker sample">Недостаточная выборка тикера</option>
            </select>
          </label>

          <label className="block">
            <span className="text-slate-500 block mb-1">Мин. ликвидность</span>
            <select
              value={minTurnoverBln}
              onChange={(e) => setMinTurnoverBln(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-800 font-mono"
            >
              <option value={0}>Любая</option>
              <option value={1}>≥ 1.0 млрд ₽</option>
              <option value={2}>≥ 2.0 млрд ₽</option>
              <option value={4}>≥ 4.0 млрд ₽</option>
            </select>
          </label>

          <label className="block">
            <span className="text-slate-500 block mb-1">Перцентиль / Горизонт</span>
            <div className="flex gap-1">
              <select
                value={minStrength}
                onChange={(e) => setMinStrength(Number(e.target.value))}
                className="w-1/2 border border-slate-300 rounded px-1.5 py-1.5 bg-white text-slate-800 font-mono"
              >
                <option value={0}>Любой</option>
                <option value={55}>≥55</option>
                <option value={65}>≥65</option>
                <option value={75}>≥75</option>
              </select>
              <select
                value={maxHoldDays}
                onChange={(e) => setMaxHoldDays(Number(e.target.value))}
                className="w-1/2 border border-slate-300 rounded px-1.5 py-1.5 bg-white text-slate-800 font-mono"
              >
                <option value={30}>≤30д</option>
                <option value={10}>≤10д</option>
                <option value={5}>≤5д</option>
              </select>
            </div>
          </label>
          </div>
        </details>
      </div>

      {/* Main Screener Table */}
      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-slate-600">
            Нажмите на строку для открытия карточки сигнала, графика и истории OOS
          </div>
          <div className="flex items-center gap-2 text-xs">
            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
            <span className="text-slate-500">Сортировка:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'strength' | 'netReturn' | 'sampleSize')}
              className="border border-slate-300 rounded px-2 py-1 bg-white text-slate-800"
            >
              <option value="strength">Перцентиль экстремальности</option>
              <option value="netReturn">Ист. доходность (нетто)</option>
              <option value="sampleSize">Размер выборки</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-2">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="h-10 bg-slate-100 animate-pulse rounded" />
            ))}
          </div>
        ) : signals.length === 0 ? (
          <div className="p-10 text-center space-y-3 max-w-xl mx-auto">
            <p className="text-sm font-medium text-slate-800">
              На дату закрытия {signalDate} строгих сигналов по текущим порогам Z-score не сформировано.
            </p>
            <p className="text-xs text-slate-500 leading-relaxed">
              Скринер не ослабляет статистические пороги в спокойные дни, чтобы сохранять качество OOS-отбора. Вы можете проверить устойчивость параметров в лаборатории бэктеста или пересчитать сигналы после обновления MOEX ISS.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {onNavigateToBacktest && (
                <button
                  type="button"
                  onClick={onNavigateToBacktest}
                  className="px-4 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800"
                >
                  Открыть Исследования и бэктест
                </button>
              )}
              <button
                type="button"
                onClick={onRefresh}
                disabled={refreshing}
                className="px-4 py-1.5 text-xs font-medium border border-slate-300 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {refreshing ? 'Пересчёт...' : 'Пересчитать сигналы'}
              </button>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-slate-600">
              По выбранным фильтрам активные сигналы на дату закрытия {signalDate} не найдены.
            </p>
            <button
              type="button"
              onClick={() => {
                setSearch('');
                setStrategyFilter('ALL');
                setSectorFilter('ALL');
                setDirectionFilter('ALL');
                setStatusFilter('ALL');
                setMinStrength(0);
                setMinTurnoverBln(0);
                setMaxHoldDays(30);
              }}
              className="px-4 py-1.5 text-xs font-medium border border-slate-300 rounded-md text-slate-700 hover:bg-slate-50"
            >
              Сбросить фильтры
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                  <th className="text-left py-2.5 px-3 font-medium">Инструмент</th>
                  <th className="text-left py-2.5 px-3 font-medium">Стратегия</th>
                  <th className="text-left py-2.5 px-3 font-medium">Напр.</th>
                  <th className="text-right py-2.5 px-3 font-medium">Перцентиль</th>
                  <th className="text-right py-2.5 px-3 font-medium">Отклонение</th>
                  <th className="text-right py-2.5 px-3 font-medium">Закрытие</th>
                  <th className="text-center py-2.5 px-3 font-medium">Вход / Горизонт</th>
                  <th className="text-right py-2.5 px-3 font-medium">Ист. валовая</th>
                  <th className="text-right py-2.5 px-3 font-medium">Издержки</th>
                  <th className="text-right py-2.5 px-3 font-medium">После изд.</th>
                  <th className="text-right py-2.5 px-3 font-medium">Выборка</th>
                  <th className="text-left py-2.5 px-3 font-medium">Статус</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((s) => (
                  <tr
                    key={s.id}
                    onClick={() => onSelectSignal(s.id)}
                    className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                  >
                    <td className="py-2.5 px-3">
                      <div className="font-mono font-semibold text-slate-900">
                        {s.secid}
                        {s.pairSecid && (
                          <span className="text-slate-400 font-normal"> / {s.pairSecid}</span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate max-w-[180px]">
                        {s.instrumentName} · {s.sector}
                      </div>
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="font-mono font-medium text-slate-800">{s.strategyCode}</span>
                      <div className="text-[11px] text-slate-500 truncate max-w-[150px]">
                        {s.strategyName.replace(/^H\d\.\s*/, '')}
                      </div>
                      {s.researchOnly && (
                        <span className="mt-1 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                          Исследовательский сигнал
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-medium whitespace-nowrap">
                      <span
                        className={
                          s.direction === 'Long'
                            ? 'text-emerald-700'
                            : s.direction === 'Short'
                            ? 'text-rose-700'
                            : 'text-blue-700'
                        }
                      >
                        {s.direction}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                      {s.strengthPercentile === null ? '—' : s.strengthPercentile.toFixed(0)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      <span className="text-slate-900">{s.deviationValue.toFixed(2)}</span>
                      <div className="text-[10px] text-slate-400">Исходная метрика</div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800">
                      {s.closePrice.toFixed(2)} ₽
                    </td>
                    <td className="py-2.5 px-3 text-center font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {s.plannedEntryDate.slice(5)} · {s.holdingDays}д
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                      {s.expectedGrossReturnPct >= 0 ? '+' : ''}
                      {s.expectedGrossReturnPct.toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                      -{s.displayCostBps.toFixed(1)} б.п.
                    </td>
                    <td
                      className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold ${
                        s.displayNetReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {s.displayNetReturnPct >= 0 ? '+' : ''}
                      {s.displayNetReturnPct.toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                      {s.sampleSize}
                      <div className="text-[10px] text-slate-400">WR {s.histWinRatePct.toFixed(0)}%</div>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`font-medium ${
                            s.verificationStatus === 'OOS Confirmed'
                              ? 'text-emerald-700'
                              : s.verificationStatus === 'Promising'
                              ? 'text-blue-700'
                              : s.verificationStatus === 'Monitoring'
                              ? 'text-amber-700'
                              : s.verificationStatus === 'Failed'
                              ? 'text-rose-700'
                              : 'text-slate-600'
                          }`}
                        >
                          {s.verificationStatus}
                        </span>
                        {s.dataQualityFlag !== 'OK' && (
                          <span title="Data Warning">
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
