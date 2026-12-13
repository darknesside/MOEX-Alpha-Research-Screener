/**
 * @file Вкладка «Лаборатория бэктестинга»: настройка параметров гипотез H1–H7, выбор тарифа брокера
 * и режима ставки ЦБ РФ, запуск OOS-тестирования, Walk-Forward валидации, 2D Grid-Search и анализ результатов.
 */
import React, { useEffect, useState } from 'react';
import { Play, AlertTriangle, CheckCircle2, XCircle, Grid3X3 } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';
import {
  BacktestOutput,
  BacktestRequest,
  FundingMode,
  GridSearchAxisKey,
  GridSearchCell,
  GridSearchOutput,
  PairUniverseMode,
  SlippageModel,
  StopLossTakeProfitMode,
  StrategyParamSchema,
} from '../types/quant.ts';
import { DualEquityChart } from './Charts.tsx';
import { BROKER_TARIFFS, getBrokerTariff } from '../engine/brokerTariffs.ts';
import { applyAutoOptimizerPhaseParams, getAutoOptimizerAllowedAxes, getAutoOptimizerCandidateCount, getAutoOptimizerDeploymentBlockReason, getAutoOptimizerPhases } from '../engine/autoOptimizerProfiles.ts';

/** Метаданные исследовательской стратегии из базы данных. */
interface AutoSweepAuditRow {
  strategyCode: string;
  phase: string;
  xAxisLabel: string;
  yAxisLabel: string;
  cell: GridSearchCell;
  selectionNote: string;
}

interface AutoSweepStrategyStatus {
  strategyCode: string;
  status: 'COMPLETED' | 'RESEARCH_ONLY' | 'NO_ELIGIBLE' | 'BLOCKED' | 'ERROR' | 'MISSING';
  tested: number;
  message: string;
  bestParams?: StrategyParamSchema;
}

interface DurableOptimizerCandidate {
  id: number; candidateKey: string; ordinal: number; phase: string; status: string;
  paramsJson: StrategyParamSchema;
  trainMetrics?: { netReturnPct?: number; sharpeRatio?: number; tradesCount?: number } | null;
  walkForwardMetrics?: Array<{ testSharpe: number; testNetReturnPct: number; tradesCount: number }> | null;
  testMetrics?: { netReturnPct?: number; sharpeRatio?: number; tradesCount?: number } | null;
  diagnostics?: {
    score?: { compositeScore?: number };
    recommendedStatus?: string;
    finalistSelected?: boolean;
    finalTestFailed?: boolean;
    finalTest?: {
      activationAllowed?: boolean;
      recommendedStatus?: string;
      confirmationChecklist?: {
        noOverfittingGap?: boolean;
        noSingleYearDependency?: boolean;
        survivesBestTradeRemoval?: boolean;
      };
    };
  };
  errorMessage?: string | null; exclusionReason?: string | null;
}
interface DurableOptimizerRun {
  id: number; runCode: string; strategyCode: string; status: string; currentPhase: string;
  totalCandidates: number; completedCandidates: number;
  progress?: { completed: number; total: number; pending: number; finalTestCompleted: number; finalTestTotal: number; percent: number; elapsedMs: number; candidatesPerSecond: number; etaMs: number | null };
  candidates?: DurableOptimizerCandidate[];
}
interface StrategyStatusHistoryRow {
  id: number;
  previousStatus: string;
  newStatus: string;
  recommendedStatus: string;
  experimentCode: string | null;
  note: string;
  userUid: string;
  createdAt: string;
}

export interface StrategyMeta {
  id: number;
  code: string;
  name: string;
  hypothesisType: string;
  version: string;
  description: string;
  status: string;
  recommendedStatus: string;
  isClosed: boolean;
  closedReason: string | null;
  defaultParams: StrategyParamSchema;
  allowedDirections: string[];
  optimizerStatus?: string;
  optimizerMessage?: string | null;
  optimizedExperimentCode?: string | null;
  optimizedAt?: string | null;
}

/** Интерактивная лаборатория тестирования стратегий, оптимизации сетки параметров и проверки устойчивости. */
export function BacktestLabView({
  strategies,
  onExperimentSaved,
}: {
  strategies: StrategyMeta[];
  onExperimentSaved: () => void;
}) {
  const { apiFetch } = useApi();
  const [selectedCode, setSelectedCode] = useState<string>('H2');
  const currentStrat = strategies.find((s) => s.code === selectedCode) ?? strategies[0];
  const allowedManualAxes = currentStrat
    ? getAutoOptimizerAllowedAxes(currentStrat.code)
    : new Set<GridSearchAxisKey>();

  const [params, setParams] = useState<StrategyParamSchema>({
    lookbackDays: 40,
    zScoreThreshold: 1.85,
    holdingDays: 5,
    minTurnoverRub: 500000000,
    benchmarkMode: 'equal_weight_basket',
    factorCode: 'AUTO_EXPORT',
    allowShort: true,
    allowUnverifiedPitResearch: false,
  });

  const initialTariff = getBrokerTariff('bcs_trader');
  const [dateFrom, setDateFrom] = useState('2022-01-03');
  const [dateTo, setDateTo] = useState('2026-12-01');
  const [trainEndDate, setTrainEndDate] = useState('2024-12-31');
  const [brokerTariffId, setBrokerTariffId] = useState(initialTariff.id);
  const [commissionBuyBps, setCommissionBuyBps] = useState(initialTariff.commissionBuyBps);
  const [commissionSellBps, setCommissionSellBps] = useState(initialTariff.commissionSellBps);
  const [exchangeFeeBps, setExchangeFeeBps] = useState(initialTariff.exchangeFeeBps);
  const [futuresContractFeeRub, setFuturesContractFeeRub] = useState(initialTariff.futuresContractFeeRub);
  const [fundingMode, setFundingMode] = useState<FundingMode>('cbr_dynamic');
  const [fundingRateAnnualPct, setFundingRateAnnualPct] = useState(18.0);
  const [brokerBorrowSpreadPct, setBrokerBorrowSpreadPct] = useState(2.5);
  const [runWalkForward, setRunWalkForward] = useState(true);
  const [slippageModel, setSlippageModel] = useState<SlippageModel>('liquidity');
  const [slippageBps, setSlippageBps] = useState(3.0);
  const [commissionStressMaxBps, setCommissionStressMaxBps] = useState(20);
  const [commissionStressStepBps, setCommissionStressStepBps] = useState(2.5);
  const [initialCapitalRub, setInitialCapitalRub] = useState(1000000);
  const [marketImpactCoefficientBps, setMarketImpactCoefficientBps] = useState(10);
  const [notes, setNotes] = useState('');

  // 2D Grid-Search OOS Optimizer State
  const [xAxisKey, setXAxisKey] = useState<GridSearchAxisKey>('zScoreThreshold');
  const [xMin, setXMin] = useState(1.3);
  const [xMax, setXMax] = useState(2.5);
  const [xStep, setXStep] = useState(0.3);
  const [yAxisKey, setYAxisKey] = useState<GridSearchAxisKey>('holdingDays');
  const [yMin, setYMin] = useState(3);
  const [yMax, setYMax] = useState(15);
  const [yStep, setYStep] = useState(3);
  const [heatmapMetric, setHeatmapMetric] = useState<'testSharpe' | 'testNetReturnPct' | 'testTradesCount' | 'trainSharpe'>('testSharpe');
  const [gridRunning, setGridRunning] = useState(false);
  const [gridError, setGridError] = useState<string | null>(null);
  const [gridResult, setGridResult] = useState<GridSearchOutput | null>(null);

  // Cross-strategy audit: every H1-H7 grid cell is retained and rendered, not just the winner.
  const [autoSweepRunning, setAutoSweepRunning] = useState(false);
  const [autoSweepProgress, setAutoSweepProgress] = useState('');
  const [autoSweepRows, setAutoSweepRows] = useState<AutoSweepAuditRow[]>([]);
  const [autoSweepStatuses, setAutoSweepStatuses] = useState<AutoSweepStrategyStatus[]>([]);
  const [autoSweepApplyingCode, setAutoSweepApplyingCode] = useState<string | null>(null);
  const [autoSweepApplyMessage, setAutoSweepApplyMessage] = useState<string | null>(null);

  // Durable multidimensional optimizer job state.
  const [optimizerRunId, setOptimizerRunId] = useState<number | null>(null);
  const [optimizerRun, setOptimizerRun] = useState<DurableOptimizerRun | null>(null);
  const [optimizerStarting, setOptimizerStarting] = useState(false);
  const [optimizerError, setOptimizerError] = useState<string | null>(null);
  const [optimizerBroadCount, setOptimizerBroadCount] = useState(10000);
  const [optimizerRefinementCount, setOptimizerRefinementCount] = useState(10000);
  const [optimizerFinalistCount, setOptimizerFinalistCount] = useState(25);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('moex-alpha-h1-h7-optimizer-audit-v2');
      if (!saved) return;
      const parsed = JSON.parse(saved) as {
        rows?: AutoSweepAuditRow[];
        statuses?: AutoSweepStrategyStatus[];
      };
      if (Array.isArray(parsed.rows)) setAutoSweepRows(parsed.rows);
      if (Array.isArray(parsed.statuses)) setAutoSweepStatuses(parsed.statuses);
    } catch {
      // Ignore stale or malformed local audit snapshots; a new run can replace them.
    }
  }, []);

  useEffect(() => {
    if (autoSweepRows.length === 0 && autoSweepStatuses.length === 0) return;
    try {
      window.localStorage.setItem(
        'moex-alpha-h1-h7-optimizer-audit-v1',
        JSON.stringify({ rows: autoSweepRows, statuses: autoSweepStatuses })
      );
    } catch {
      // The visible in-memory audit remains usable if browser storage is unavailable.
    }
  }, [autoSweepRows, autoSweepStatuses]);

  useEffect(() => {
    let cancelled = false;
    apiFetch<DurableOptimizerRun[]>('/api/optimizer/runs').then((rows) => {
      if (cancelled) return;
      const latest = rows.find((row) => row.strategyCode === selectedCode && ['QUEUED', 'RUNNING', 'PAUSED'].includes(row.status))
        ?? rows.find((row) => row.strategyCode === selectedCode);
      if (latest) setOptimizerRunId(latest.id);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [apiFetch, selectedCode]);

  useEffect(() => {
    if (optimizerRunId === null) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const run = await apiFetch<DurableOptimizerRun>(`/api/optimizer/runs/${optimizerRunId}`);
        if (cancelled) return;
        setOptimizerRun(run);
        if (['COMPLETED', 'FAILED', 'CANCELLED', 'PAUSED'].includes(run.status) && timer !== undefined) window.clearInterval(timer);
      } catch (err) { if (!cancelled) setOptimizerError(err instanceof Error ? err.message : 'Не удалось обновить состояние оптимизатора.'); }
    };
    void poll();
    timer = window.setInterval(() => void poll(), 2500);
    return () => { cancelled = true; if (timer !== undefined) window.clearInterval(timer); };
  }, [apiFetch, optimizerRunId, optimizerRun?.status]);

  const startMultidimensionalOptimizer = async () => {
    if (!currentStrat || optimizerStarting) return;
    setOptimizerStarting(true); setOptimizerError(null);
    try {
      const run = await apiFetch<DurableOptimizerRun>('/api/optimizer/runs', {
        method: 'POST',
        body: JSON.stringify({
          broadCandidateCount: optimizerBroadCount,
          refinementCandidateCount: optimizerRefinementCount,
          finalistCount: optimizerFinalistCount,
          baseRequest: {
            strategyCode: selectedCode,
            params: { ...params, allowUnverifiedPitResearch: selectedCode === 'H4' },
            dateFrom, dateTo, trainEndDate,
            commissionBuyBps: 3.45, commissionSellBps: 3.45, exchangeFeeBps: 0,
            futuresContractFeeRub: 1.5, fundingMode: 'cbr_dynamic', brokerBorrowSpreadPct: 2.5,
            slippageModel: 'fixed', slippageBps: 3, runWalkForward: true,
            initialCapitalRub, marketImpactCoefficientBps,
          },
        }),
      });
      setOptimizerRunId(run.id); setOptimizerRun(run);
    } catch (err) { setOptimizerError(err instanceof Error ? err.message : 'Не удалось запустить оптимизатор.'); }
    finally { setOptimizerStarting(false); }
  };

  const controlMultidimensionalOptimizer = async (action: 'resume' | 'pause' | 'cancel') => {
    if (!optimizerRunId) return;
    setOptimizerError(null);
    try {
      await apiFetch(`/api/optimizer/runs/${optimizerRunId}/${action}`, { method: 'POST' });
      const run = await apiFetch<DurableOptimizerRun>(`/api/optimizer/runs/${optimizerRunId}`);
      setOptimizerRun(run);
    } catch (err) { setOptimizerError(err instanceof Error ? err.message : 'Не удалось изменить состояние запуска.'); }
  };

  const handleSelectTariff = (id: string) => {
    setBrokerTariffId(id);
    const t = getBrokerTariff(id);
    setCommissionBuyBps(t.commissionBuyBps);
    setCommissionSellBps(t.commissionSellBps);
    setExchangeFeeBps(t.exchangeFeeBps);
    setFuturesContractFeeRub(t.futuresContractFeeRub);
  };

  const handleAxisPreset = (axis: 'x' | 'y', key: GridSearchAxisKey) => {
    const presets: Record<GridSearchAxisKey, [number, number, number]> = {
      zScoreThreshold: [1.3, 2.5, 0.3],
      lookbackDays: [20, 70, 10],
      holdingDays: [3, 15, 3],
      stopLossValue: [1.0, 3.5, 0.5],
      takeProfitValue: [2.0, 6.0, 1.0],
      bbPeriod: [10, 40, 5],
      bbStdDev: [1.5, 3.0, 0.5],
      turnoverRatioThreshold: [1.2, 3.0, 0.3],
      consecutiveDays: [2, 5, 1],
    };
    const [mn, mx, st] = presets[key];
    if (axis === 'x') {
      setXAxisKey(key);
      setXMin(mn);
      setXMax(mx);
      setXStep(st);
    } else {
      setYAxisKey(key);
      setYMin(mn);
      setYMax(mx);
      setYStep(st);
    }
  };

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warningPrompt, setWarningPrompt] = useState<{
    message: string;
    warningType: string;
  } | null>(null);
  const [result, setResult] = useState<BacktestOutput | null>(null);
  const [nextApprovedStatus, setNextApprovedStatus] = useState('Research');
  const [statusNote, setStatusNote] = useState('');
  const [statusEvidenceCode, setStatusEvidenceCode] = useState('');
  const [statusHistory, setStatusHistory] = useState<StrategyStatusHistoryRow[]>([]);
  const [statusSaving, setStatusSaving] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  useEffect(() => {
    if (!currentStrat) {
      setStatusHistory([]);
      return;
    }
    setNextApprovedStatus(currentStrat.status);
    setStatusNote('');
    setStatusEvidenceCode('');
    setStatusError(null);
    let cancelled = false;
    apiFetch<StrategyStatusHistoryRow[]>(`/api/strategies/${currentStrat.code}/status-history`)
      .then((history) => {
        if (!cancelled) setStatusHistory(history);
      })
      .catch((err) => {
        if (!cancelled) setStatusError(err instanceof Error ? err.message : 'Не удалось загрузить историю статусов');
      });
    return () => {
      cancelled = true;
    };
  }, [apiFetch, currentStrat?.code, currentStrat?.status]);

  const saveStrategyStatus = async () => {
    if (!currentStrat) return;
    setStatusSaving(true);
    setStatusError(null);
    try {
      await apiFetch(`/api/strategies/${currentStrat.code}/status`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: nextApprovedStatus,
          note: statusNote,
          experimentCode: nextApprovedStatus === 'OOS Confirmed' ? statusEvidenceCode : undefined,
        }),
      });
      await onExperimentSaved();
      const history = await apiFetch<StrategyStatusHistoryRow[]>(
        `/api/strategies/${currentStrat.code}/status-history`
      );
      setStatusHistory(history);
      setStatusNote('');
      setStatusEvidenceCode('');
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Не удалось изменить статус стратегии');
    } finally {
      setStatusSaving(false);
    }
  };

  useEffect(() => {
    if (currentStrat) {
      setParams({
        lookbackDays: currentStrat.defaultParams.lookbackDays ?? 40,
        zScoreThreshold: currentStrat.defaultParams.zScoreThreshold ?? 1.8,
        holdingDays: currentStrat.defaultParams.holdingDays ?? 5,
        minTurnoverRub: currentStrat.defaultParams.minTurnoverRub ?? 500000000,
        benchmarkMode: currentStrat.defaultParams.benchmarkMode ?? 'equal_weight_basket',
        factorCode: currentStrat.defaultParams.factorCode ?? 'AUTO_EXPORT',
        pairUniverse: currentStrat.defaultParams.pairUniverse ?? 'all',
        bbPeriod: currentStrat.defaultParams.bbPeriod,
        bbStdDev: currentStrat.defaultParams.bbStdDev,
        turnoverRatioThreshold: currentStrat.defaultParams.turnoverRatioThreshold,
        consecutiveDays: currentStrat.defaultParams.consecutiveDays,
        allowShort: currentStrat.defaultParams.allowShort !== false,
        allowUnverifiedPitResearch: false,
        skipDividendCutoffDays: currentStrat.defaultParams.skipDividendCutoffDays ?? 2,
        useRegimeFilter: currentStrat.defaultParams.useRegimeFilter ?? false,
        maxRviThreshold: currentStrat.defaultParams.maxRviThreshold ?? 40,
        stopLossMode: currentStrat.defaultParams.stopLossMode ?? 'none',
        stopLossValue: currentStrat.defaultParams.stopLossValue ?? 2.0,
        takeProfitMode: currentStrat.defaultParams.takeProfitMode ?? 'none',
        takeProfitValue: currentStrat.defaultParams.takeProfitValue ?? 3.0,
        maxAtrPct: currentStrat.defaultParams.maxAtrPct,
        volatilitySizing: currentStrat.defaultParams.volatilitySizing ?? false,
        minDaysBetweenSignals: currentStrat.defaultParams.minDaysBetweenSignals ?? 0,
      });
      setWarningPrompt(null);
      setError(null);
      setGridResult(null);
      setGridError(null);
      const signalPhase = getAutoOptimizerPhases(currentStrat.code)[0];
      setXAxisKey(signalPhase.xAxis.key);
      setXMin(signalPhase.xAxis.values[0]);
      setXMax(signalPhase.xAxis.values[signalPhase.xAxis.values.length - 1]);
      setXStep(signalPhase.xAxis.values[1] - signalPhase.xAxis.values[0]);
      setYAxisKey(signalPhase.yAxis.key);
      setYMin(signalPhase.yAxis.values[0]);
      setYMax(signalPhase.yAxis.values[signalPhase.yAxis.values.length - 1]);
      setYStep(signalPhase.yAxis.values[1] - signalPhase.yAxis.values[0]);
    }
  }, [selectedCode, currentStrat]);

  const executeBacktest = async (
    forceRerun = false,
    overrideParams?: StrategyParamSchema,
    gridSearchTrials?: number,
    strategyCode = selectedCode
  ): Promise<BacktestOutput | null> => {
    setRunning(true);
    setError(null);
    setWarningPrompt(null);

    const requestedParams = overrideParams ?? params;
    const effectiveParams: StrategyParamSchema = {
      ...requestedParams,
      // Allow unversioned Smart-Lab PIT only for H4 research; never pass the flag to other strategies.
      allowUnverifiedPitResearch:
        strategyCode === 'H4',
    };
    const payload: BacktestRequest = {
      strategyCode,
      params: effectiveParams,
      dateFrom,
      dateTo,
      trainEndDate,
      brokerTariffId,
      commissionBuyBps,
      commissionSellBps,
      exchangeFeeBps,
      futuresContractFeeRub,
      fundingMode,
      fundingRateAnnualPct,
      brokerBorrowSpreadPct,
      slippageModel,
      slippageBps,
      commissionStressMaxBps,
      commissionStressStepBps,
      initialCapitalRub,
      marketImpactCoefficientBps,
      runWalkForward,
      forceRerunClosed: forceRerun,
      ...(gridSearchTrials !== undefined ? { multipleTestingTrials: gridSearchTrials } : {}),
      notes,
    };

    try {
      const res = await apiFetch<BacktestOutput>('/api/backtest/run', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setResult(res);
      onExperimentSaved();
      return res;
    } catch (err) {
      const e = err as Error & { status?: number; payload?: { warningType?: string; message?: string } };
      if (e.status === 409 && e.payload?.message) {
        setWarningPrompt({
          warningType: e.payload.warningType ?? 'DUPLICATE_EXPERIMENT',
          message: e.payload.message,
        });
      } else {
        setError(e.message || 'Ошибка выполнения бэктеста');
      }
      return null;
    } finally {
      setRunning(false);
    }
  };

  const buildAxisValues = (minV: number, maxV: number, stepV: number, key: GridSearchAxisKey): number[] => {
    const step = Math.max(['lookbackDays', 'holdingDays', 'bbPeriod', 'consecutiveDays'].includes(key) ? 1 : 0.05, stepV);
    const out: number[] = [];
    for (let v = minV; v <= maxV + 1e-6 && out.length < 6; v += step) {
      out.push(
        ['lookbackDays', 'holdingDays', 'bbPeriod', 'consecutiveDays'].includes(key) ? Math.round(v) : Number(v.toFixed(2))
      );
    }
    return Array.from(new Set(out));
  };

  const executeGridSearch = async () => {
    setGridError(null);
    if (xAxisKey === yAxisKey) {
      setGridError('Выберите два разных параметра для осей X и Y.');
      return;
    }
    const xValues = buildAxisValues(xMin, xMax, xStep, xAxisKey);
    const yValues = buildAxisValues(yMin, yMax, yStep, yAxisKey);
    if (xValues.length < 2 || yValues.length < 2) {
      setGridError('Каждая ось должна содержать минимум 2 шага (проверьте диапазон Min / Max / Шаг).');
      return;
    }

    setGridRunning(true);
    try {
      const res = await apiFetch<GridSearchOutput>('/api/backtest/grid-search', {
        method: 'POST',
        body: JSON.stringify({
          baseRequest: {
            strategyCode: selectedCode,
            params: {
              ...params,
              allowUnverifiedPitResearch: selectedCode === 'H4',
            },
            dateFrom,
            dateTo,
            trainEndDate,
            brokerTariffId,
            commissionBuyBps,
            commissionSellBps,
            exchangeFeeBps,
            futuresContractFeeRub,
            fundingMode,
            fundingRateAnnualPct,
            brokerBorrowSpreadPct,
            slippageModel,
            slippageBps,
            runWalkForward: false,
          },
          xAxis: { key: xAxisKey, values: xValues },
          yAxis: { key: yAxisKey, values: yValues },
        }),
      });
      setGridResult(res);
    } catch (err) {
      setGridError(err instanceof Error ? err.message : 'Ошибка выполнения Grid-Search');
    } finally {
      setGridRunning(false);
    }
  };

  const runAllHypothesesSweep = async () => {
    if (autoSweepRunning || strategies.length === 0) return;
    setAutoSweepRunning(true);
    setAutoSweepRows([]);
    setAutoSweepStatuses([]);
    setAutoSweepProgress('Подготовка H1–H7');
    const codes = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'];
    const rows: AutoSweepAuditRow[] = [];
    const statuses: AutoSweepStrategyStatus[] = [];
    try {
      for (const code of codes) {
        const strategy = strategies.find((item) => item.code === code);
        if (!strategy) {
          statuses.push({ strategyCode: code, status: 'MISSING', tested: 0, message: 'Запись стратегии отсутствует в API. Проверьте заполнение реестра.' });
          setAutoSweepStatuses([...statuses]);
          continue;
        }

        const strategyParams: StrategyParamSchema = {
          ...strategy.defaultParams,
          lookbackDays: strategy.defaultParams.lookbackDays ?? 40,
          zScoreThreshold: strategy.defaultParams.zScoreThreshold ?? 1.8,
          holdingDays: strategy.defaultParams.holdingDays ?? 5,
          minTurnoverRub: strategy.defaultParams.minTurnoverRub ?? 300000000,
          allowShort: strategy.defaultParams.allowShort !== false,
          // H4 is included automatically in research sweeps; unversioned PIT still blocks deployment.
          allowUnverifiedPitResearch: code === 'H4',
        };
        setAutoSweepProgress(`Расчёт ${code}: параметры сигнала и ATR SL/TP`);
        let candidateParams = strategyParams;
        let bestCell: GridSearchCell | null = null;
        let tested = 0;
        try {
          for (const phase of getAutoOptimizerPhases(code)) {
            candidateParams = applyAutoOptimizerPhaseParams(phase.id, candidateParams);
            const response = await apiFetch<GridSearchOutput>('/api/backtest/grid-search', {
              method: 'POST',
              body: JSON.stringify({
                baseRequest: {
                  strategyCode: code,
                  params: candidateParams,
                  dateFrom,
                  dateTo,
                  trainEndDate,
                  brokerTariffId,
                  commissionBuyBps,
                  commissionSellBps,
                  exchangeFeeBps,
                  futuresContractFeeRub,
                  fundingMode,
                  fundingRateAnnualPct,
                  brokerBorrowSpreadPct,
                  slippageModel,
                  slippageBps,
                  runWalkForward: false,
                },
                xAxis: phase.xAxis,
                yAxis: phase.yAxis,
              }),
            });
            tested += response.cells.length;
            const phaseBest = response.bestCell;
            rows.push(...response.cells.map((cell) => ({
              strategyCode: code,
              phase: phase.label,
              xAxisLabel: response.xAxis.label,
              yAxisLabel: response.yAxis.label,
              cell,
              selectionNote: cell.isBest
                ? cell.trainTradesCount >= 12 && cell.trainNetReturnPct > 0
                  ? 'Выбрана по основному TRAIN-критерию'
                  : 'Выбрана по резервному TRAIN-критерию'
                : cell.trainTradesCount < 5
                  ? 'Недостаточно сделок TRAIN (<5)'
                  : 'Не выбрана по TRAIN score',
            })));
            setAutoSweepRows([...rows]);
            if (phaseBest) {
              bestCell = phaseBest;
              candidateParams = phaseBest.params;
            }
          }
          const deploymentBlockReason = getAutoOptimizerDeploymentBlockReason(code, bestCell);
          statuses.push({
            strategyCode: code,
            status: bestCell ? (deploymentBlockReason ? 'RESEARCH_ONLY' : 'COMPLETED') : 'NO_ELIGIBLE',
            tested,
            bestParams: bestCell?.params,
            message: bestCell
              ? deploymentBlockReason
                ? `Комбинации рассчитаны; лучший кандидат выбран только по TRAIN, но не допущен к активации. ${deploymentBlockReason}`
                : 'TRAIN-критерии и независимая проверка TEST пройдены. Параметры можно отдельно проверить перед активацией.'
              : 'Все комбинации рассчитаны, но ни одна не прошла минимальный порог 5 сделок TRAIN. Параметры не активированы.',
          });
        } catch (error) {
          statuses.push({
            strategyCode: code,
            status: 'ERROR',
            tested,
            message: error instanceof Error ? error.message : 'Ошибка расчёта стратегии.',
          });
        }
        setAutoSweepStatuses([...statuses]);
      }
    } finally {
      setAutoSweepProgress('Перебор H1–H7 завершён');
      setAutoSweepRunning(false);
    }
  };

  const applyAutoSweepParams = async (item: AutoSweepStrategyStatus) => {
    if (item.status !== 'COMPLETED' || item.strategyCode === 'H4' || !item.bestParams || autoSweepApplyingCode) return;
    setAutoSweepApplyingCode(item.strategyCode);
    setAutoSweepApplyMessage(null);
    try {
      const candidateCount = getAutoOptimizerCandidateCount(item.strategyCode);
      const finalResult = await executeBacktest(true, item.bestParams, candidateCount, item.strategyCode);
      if (!finalResult) {
        setAutoSweepApplyMessage(`${item.strategyCode}: итоговый бэктест не завершился; параметры не активированы.`);
        return;
      }
      const activation = await apiFetch<{
        active: boolean;
        optimizerStatus: string;
        message: string;
      }>(`/api/strategies/${item.strategyCode}/optimized-params`, {
        method: 'POST',
        body: JSON.stringify({
          experimentCode: finalResult.experimentCode,
          candidateCount,
        }),
      });
      setAutoSweepApplyMessage(
        `${item.strategyCode}: ${activation.active ? 'параметры активированы в ежедневном скринере.' : 'параметры не активированы.'} ${activation.message}`
      );
      onExperimentSaved();
    } catch (error) {
      setAutoSweepApplyMessage(`${item.strategyCode}: ${error instanceof Error ? error.message : 'ошибка применения параметров'}`);
    } finally {
      setAutoSweepApplyingCode(null);
    }
  };

  const applyGridCellAndRun = async (cell: GridSearchCell) => {
    setParams(cell.params);
    // The API adds previously saved experiments to this actual grid size.
    const gridSearchTrials = Math.max(1, gridResult?.cells.length ?? 1);
    await executeBacktest(true, cell.params, gridSearchTrials);
  };

  return (
    <div className="space-y-6">
      {/* Hypothesis Selector Bar */}
      <div className="bg-white border border-slate-200 rounded-md p-4">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Исследовательские гипотезы и Backtest Engine
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Единая логика с дневным скринером: расчёт сигнала после закрытия сессии t, вход на открытии t+1, purge/embargo между TRAIN и TEST.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {strategies.slice().sort((a, b) => a.code.localeCompare(b.code)).map((s) => {
            const active = s.code === selectedCode;
            return (
              <button
                key={s.code}
                type="button"
                onClick={() => setSelectedCode(s.code)}
                className={`text-left p-3.5 rounded-md border transition-colors ${
                  active
                    ? 'border-blue-700 bg-blue-50/40'
                    : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono font-semibold text-slate-900">
                    {s.code} · {s.version}
                  </span>
                  <span
                    className={`font-medium ${
                      s.status === 'OOS Confirmed'
                        ? 'text-emerald-700'
                        : s.status === 'Promising'
                        ? 'text-blue-700'
                        : s.status === 'Archived'
                        ? 'text-slate-500'
                        : 'text-amber-700'
                    }`}
                  >
                    {s.isClosed ? 'Archived (закрыта)' : s.status}
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 mt-1">
                  Рекомендация модели: {s.recommendedStatus}
                </div>
                <div className="text-sm font-medium text-slate-900 mt-1 truncate">
                  {s.name.replace(/^H\d\.\s*/, '')}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5 line-clamp-2">
                  {s.hypothesisType}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <details className="bg-white border border-slate-200 rounded-md p-4">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">История и ручное изменение статуса гипотезы</summary>
        <div className="pt-4 space-y-3">
      <div className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Утверждённый статус и история решений</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              {currentStrat?.code}: статус решения не меняется при автоматическом пересчёте. Рекомендация модели: {currentStrat?.recommendedStatus ?? '—'}.
            </p>
          </div>
          <span className="text-xs font-semibold text-slate-700">
            Сейчас: {currentStrat?.isClosed ? 'Archived' : currentStrat?.status ?? '—'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="block text-xs text-slate-600">
            Новый утверждённый статус
            <select
              value={nextApprovedStatus}
              onChange={(event) => setNextApprovedStatus(event.target.value)}
              disabled={!currentStrat || statusSaving || Boolean(currentStrat.isClosed || currentStrat.status === 'Archived')}
              className="mt-1 w-full border border-slate-300 rounded-md px-2.5 py-2 bg-white text-slate-900"
            >
              {['Research', 'Data Blocked', 'Failed', 'Promising', 'OOS Confirmed', 'Monitoring', 'Archived'].map((status) => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>
          </label>
          <label className="block text-xs text-slate-600">
            Код эксперимента — обязателен для OOS Confirmed
            <input
              value={statusEvidenceCode}
              onChange={(event) => setStatusEvidenceCode(event.target.value)}
              placeholder="EXP-H2-..."
              disabled={statusSaving || nextApprovedStatus !== 'OOS Confirmed'}
              className="mt-1 w-full border border-slate-300 rounded-md px-2.5 py-2 text-slate-900 disabled:bg-slate-50"
            />
          </label>
        </div>
        <label className="block text-xs text-slate-600">
          Обоснование решения — обязательно
          <textarea
            value={statusNote}
            onChange={(event) => setStatusNote(event.target.value)}
            rows={2}
            placeholder="Почему меняется утверждённый статус?"
            disabled={statusSaving || Boolean(currentStrat?.isClosed || currentStrat?.status === 'Archived')}
            className="mt-1 w-full border border-slate-300 rounded-md px-2.5 py-2 text-slate-900 disabled:bg-slate-50"
          />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={saveStrategyStatus}
            disabled={!currentStrat || statusSaving || !statusNote.trim() ||
              (currentStrat.isClosed || currentStrat.status === 'Archived') ||
              (nextApprovedStatus === currentStrat.status && nextApprovedStatus !== 'OOS Confirmed') ||
              (nextApprovedStatus === 'OOS Confirmed' && !statusEvidenceCode.trim())}
            className="px-3 py-2 text-xs font-medium rounded-md bg-slate-900 text-white hover:bg-slate-700 disabled:opacity-40"
          >
            {statusSaving ? 'Сохраняем…' : 'Сохранить решение'}
          </button>
          {currentStrat?.status === 'Archived' || currentStrat?.isClosed ? (
            <span className="text-xs text-slate-500">Архивная гипотеза заблокирована от повторного открытия.</span>
          ) : null}
        </div>
        {statusError && <p className="text-xs text-rose-700">{statusError}</p>}

        <div className="border-t border-slate-100 pt-3">
          <h4 className="text-xs font-semibold text-slate-800 mb-2">История решений</h4>
          {statusHistory.length === 0 ? (
            <p className="text-xs text-slate-500">Записей пока нет. Старые статусы перенесены без выдумывания исторических подтверждений.</p>
          ) : (
            <div className="space-y-2 max-h-52 overflow-y-auto">
              {statusHistory.map((entry) => (
                <div key={entry.id} className="border-l-2 border-slate-200 pl-3 py-1">
                  <div className="flex flex-wrap items-center gap-x-2 text-xs">
                    <span className="font-semibold text-slate-900">{entry.previousStatus} → {entry.newStatus}</span>
                    <span className="text-slate-400">{new Date(entry.createdAt).toLocaleString('ru-RU')}</span>
                    <span className="text-slate-500">Автор: {entry.userUid}</span>
                  </div>
                  <p className="text-xs text-slate-600 mt-0.5">{entry.note}</p>
                  {entry.experimentCode && <p className="text-[11px] text-slate-500 mt-0.5">Доказательство: {entry.experimentCode}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

        </div>
      </details>

      <div className="bg-white border border-blue-200 rounded-md p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Многомерный оптимизатор — {selectedCode}</h3>
            <p className="text-xs text-slate-600 mt-1">Широкий поиск по параметрам стратегии → уточнение нескольких перспективных областей → независимый TEST только для финалистов. Все убыточные и ошибочные испытания сохраняются в PostgreSQL.</p>
            <p className="text-[11px] text-slate-500 mt-1">Фиксированные издержки: комиссия 3,45 б.п. на сторону, проскальзывание 3 б.п. на сторону, спред фондирования 2,5% годовых, фьючерсная комиссия 1,5 ₽/контракт. H4 остаётся research-only.</p>
          </div>
          <button type="button" onClick={startMultidimensionalOptimizer} disabled={optimizerStarting || !currentStrat || ['QUEUED','RUNNING'].includes(optimizerRun?.status ?? '')} className="px-4 py-2 text-xs font-medium bg-blue-700 text-white rounded-md hover:bg-blue-800 disabled:opacity-50">
            {optimizerStarting ? 'Создаём задачу…' : `Запустить ${optimizerBroadCount + optimizerRefinementCount} испытаний`}
          </button>
        </div>
        <div className="grid grid-cols-3 gap-3 max-w-xl">
          <label className="text-[11px] text-slate-600">Широкий поиск<input type="number" min={10} max={25000} step={500} value={optimizerBroadCount} onChange={(e) => setOptimizerBroadCount(Math.max(10, Math.min(25000, Number(e.target.value))))} className="mt-1 w-full border border-slate-300 rounded px-2 py-1.5 font-mono" /></label>
          <label className="text-[11px] text-slate-600">Уточнение<input type="number" min={0} max={25000} step={500} value={optimizerRefinementCount} onChange={(e) => setOptimizerRefinementCount(Math.max(0, Math.min(25000, Number(e.target.value))))} className="mt-1 w-full border border-slate-300 rounded px-2 py-1.5 font-mono" /></label>
          <label className="text-[11px] text-slate-600">Финалисты TEST<input type="number" min={1} max={100} value={optimizerFinalistCount} onChange={(e) => setOptimizerFinalistCount(Math.max(1, Math.min(100, Number(e.target.value))))} className="mt-1 w-full border border-slate-300 rounded px-2 py-1.5 font-mono" /></label>
        </div>
        {optimizerError && <p className="text-xs text-rose-700" role="alert">{optimizerError}</p>}
        {optimizerRun && optimizerRun.strategyCode === selectedCode && (
          <div className="border border-slate-200 rounded-md p-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div><span className="font-semibold">{optimizerRun.runCode}</span><span className="ml-2 text-slate-500">{optimizerRun.currentPhase}</span><span className="ml-2">Статус: {optimizerRun.status}</span></div>
              <div className="flex gap-2">
                {optimizerRun.status === 'PAUSED' && <button type="button" onClick={() => void controlMultidimensionalOptimizer('resume')} className="px-2 py-1 border rounded hover:bg-slate-50">Продолжить</button>}
                {['QUEUED','RUNNING'].includes(optimizerRun.status) && <button type="button" onClick={() => void controlMultidimensionalOptimizer('pause')} className="px-2 py-1 border rounded hover:bg-slate-50">Пауза</button>}
                {['QUEUED','RUNNING','PAUSED'].includes(optimizerRun.status) && <button type="button" onClick={() => void controlMultidimensionalOptimizer('cancel')} className="px-2 py-1 border rounded text-rose-700 hover:bg-rose-50">Отменить</button>}
              </div>
            </div>
            <div className="h-2 bg-slate-100 rounded overflow-hidden"><div className="h-full bg-blue-600 transition-all" style={{ width: `${optimizerRun.progress?.percent ?? 0}%` }} /></div>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-slate-600 tabular-nums">
              <span>Готово: {optimizerRun.progress?.completed ?? optimizerRun.completedCandidates}/{optimizerRun.progress?.total ?? optimizerRun.totalCandidates}</span>
              <span>{optimizerRun.progress?.percent ?? 0}%</span>
              <span>Скорость: {optimizerRun.progress?.candidatesPerSecond ?? 0} кандид./с</span><span>Финальный TEST: {optimizerRun.progress?.finalTestCompleted ?? 0}/{optimizerRun.progress?.finalTestTotal ?? 0}</span>
              <span>ETA: {optimizerRun.progress?.etaMs == null ? '—' : `${Math.ceil(optimizerRun.progress.etaMs / 60000)} мин`}</span>
            </div>
            <details open>
              <summary className="cursor-pointer text-xs font-semibold text-slate-700">Журнал испытаний ({optimizerRun.candidates?.length ?? 0})</summary>
              <p className="text-[11px] text-slate-500 mt-1">Фактически сохранено: широкий поиск {(optimizerRun.candidates ?? []).filter((c) => c.phase === 'BROAD').length}, уточнение {(optimizerRun.candidates ?? []).filter((c) => c.phase === 'REFINEMENT').length}, финалистов TEST {(optimizerRun.candidates ?? []).filter((c) => c.diagnostics?.finalistSelected).length}. «Оценка TRAIN» — предварительный статус только по обучающей выборке; отсутствие TEST у нефиналиста не является провалом.</p>
              <div className="overflow-auto max-h-80 mt-2">
                <table className="min-w-[900px] w-full text-[10px] tabular-nums">
                  <thead className="sticky top-0 bg-slate-50"><tr className="text-slate-600"><th className="p-2 text-left">№</th><th className="p-2 text-left">Этап</th><th className="p-2 text-left">Параметры</th><th className="p-2 text-left">Статус</th><th className="p-2 text-right">TRAIN сделок</th><th className="p-2 text-right">TRAIN net</th><th className="p-2 text-right">TRAIN Sharpe</th><th className="p-2 text-left">Оценка TRAIN</th><th className="p-2 text-right">WF folds</th><th className="p-2 text-right">WF net avg</th><th className="p-2 text-right">TEST сделок</th><th className="p-2 text-right">TEST net</th><th className="p-2 text-right">TEST Sharpe</th><th className="p-2 text-left">Итог TEST</th><th className="p-2 text-left">Ошибка / причина</th></tr></thead>
                  <tbody>{(optimizerRun.candidates ?? []).map((candidate) => (
                    <tr key={candidate.id} className="border-t border-slate-100">
                      <td className="p-2">{candidate.ordinal + 1}</td><td className="p-2">{candidate.phase}</td><td className="p-2 whitespace-normal min-w-[260px]">{Object.entries(candidate.paramsJson).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${String(value)}`).join(' · ')}</td><td className="p-2">{candidate.status}</td>
                      <td className="p-2 text-right">{candidate.trainMetrics?.tradesCount ?? '—'}</td><td className="p-2 text-right">{candidate.trainMetrics?.netReturnPct?.toFixed(2) ?? '—'}</td><td className="p-2 text-right">{candidate.trainMetrics?.sharpeRatio?.toFixed(2) ?? '—'}</td>
                      <td className="p-2">{candidate.diagnostics?.recommendedStatus ?? '—'}</td>
                      <td className="p-2 text-right">{candidate.walkForwardMetrics?.length ?? '—'}</td>
                      <td className="p-2 text-right">{candidate.walkForwardMetrics?.length ? (candidate.walkForwardMetrics.reduce((sum, fold) => sum + fold.testNetReturnPct, 0) / candidate.walkForwardMetrics.length).toFixed(2) : '—'}</td>
                      <td className="p-2 text-right">{candidate.testMetrics?.tradesCount ?? '—'}</td><td className="p-2 text-right">{candidate.testMetrics?.netReturnPct?.toFixed(2) ?? '—'}</td><td className="p-2 text-right">{candidate.testMetrics?.sharpeRatio?.toFixed(2) ?? '—'}</td>
                      <td className="p-2 whitespace-normal">
                        {candidate.testMetrics ? (candidate.diagnostics?.finalTest?.recommendedStatus ?? 'TEST рассчитан') : candidate.diagnostics?.finalistSelected ? (candidate.diagnostics?.finalTestFailed ? 'Ошибка TEST' : 'Ожидает TEST') : 'Не проверялся (не финалист)'}
                        {candidate.diagnostics?.finalTest?.activationAllowed === false ? ' · активация запрещена' : ''}
                        {candidate.diagnostics?.finalTest?.confirmationChecklist && Object.entries(candidate.diagnostics.finalTest.confirmationChecklist).some(([, passed]) => passed === false) && (
                          <div className="text-[9px] text-amber-700">Не пройдены: {Object.entries(candidate.diagnostics.finalTest.confirmationChecklist).filter(([, passed]) => passed === false).map(([key]) => (({ noOverfittingGap: 'разрыв TRAIN/TEST', noSingleYearDependency: 'зависимость от одного года', survivesBestTradeRemoval: 'устойчивость без лучшей сделки' } as Record<string, string>)[key] ?? key)).join(', ')}</div>
                        )}
                      </td>
                      <td className="p-2 text-rose-700">{candidate.errorMessage ?? candidate.exclusionReason ?? '—'}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </details>
          </div>
        )}
      </div>

      {/* One-click strategy-aware automatic parameter optimizer */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Единая оптимизация гипотез H1–H7</h3>
            <p className="text-xs text-slate-500 mt-1">
              Последовательно проверяются все H1–H7: параметры сигнала и ATR Stop-Loss / Take-Profit. Журнал сохраняет каждую комбинацию и раздельные результаты TRAIN и TEST. Найденные параметры не активируются автоматически.
            </p>
            <p className="text-xs mt-2" role="status">
              {currentStrat.optimizerStatus === 'ACTIVE'
                ? `Автопараметры применяются в ежедневном скринере · эксперимент ${currentStrat.optimizedExperimentCode ?? '—'}.`
                : currentStrat.optimizerStatus === 'REJECTED'
                  ? 'Последний подбор не прошёл проверку. Ранее активные параметры сохранены.'
                  : currentStrat.optimizerStatus === 'BLOCKED_H4_PIT'
                    ? 'Автоприменение заблокировано защитой PIT для H4.'
                    : 'Пока используются исходные параметры стратегии.'}
              {currentStrat.optimizerMessage ? ` ${currentStrat.optimizerMessage}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={runAllHypothesesSweep}
            disabled={autoSweepRunning || gridRunning || running}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium border border-blue-700 text-blue-800 rounded-md hover:bg-blue-50 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            {autoSweepRunning ? 'Оптимизируем H1–H7...' : 'Оптимизировать H1–H7'}
          </button>
        </div>

        <p className="text-[11px] text-amber-800">H4 автоматически входит в исследовательский перебор (18 комбинаций). Из-за неверсионированной истории Smart-Lab результат остаётся исследовательским и не может быть активирован в ежедневном скринере.</p>

        {autoSweepRunning && (
          <div className="border border-blue-200 bg-blue-50 rounded-md p-3 text-xs" role="status" aria-live="polite">
            <div className="font-semibold">{autoSweepProgress}</div>
            <div className="mt-1">Завершено гипотез: {autoSweepStatuses.length}/7 · проверено комбинаций: {autoSweepRows.length}. Расчёт выполняется последовательно.</div>
          </div>
        )}
        {autoSweepStatuses.length > 0 && (
          <details open className="border border-slate-200 rounded-md p-3 space-y-2">
            <summary className="cursor-pointer text-xs font-semibold text-slate-800">
              Итоги общего перебора H1–H7 ({autoSweepRows.length} комбинаций)
            </summary>
            <div className="overflow-x-auto">
              <table className="min-w-full text-[11px] border-collapse">
                <thead>
                  <tr className="bg-slate-50 text-slate-600">
                    <th className="p-2 text-left">Гипотеза</th>
                    <th className="p-2 text-left">Статус</th>
                    <th className="p-2 text-right">Комбинаций</th>
                    <th className="p-2 text-left">Результат / причина</th>
                    <th className="p-2 text-left">Действие</th>
                  </tr>
                </thead>
                <tbody>
                  {autoSweepStatuses.map((item) => (
                    <tr key={item.strategyCode} className="border-t border-slate-100 align-top">
                      <td className="p-2 font-semibold">{item.strategyCode}</td>
                      <td className="p-2">{({ COMPLETED: 'Допущена к проверке', RESEARCH_ONLY: 'Только исследование', NO_ELIGIBLE: 'Нет допустимой', BLOCKED: 'Заблокирована', ERROR: 'Ошибка', MISSING: 'Нет в реестре' } as Record<string, string>)[item.status]}</td>
                      <td className="p-2 text-right tabular-nums">{item.tested}</td>
                      <td className="p-2 whitespace-normal min-w-[260px]">{item.message}</td>
                      <td className="p-2">{item.status === 'COMPLETED' && item.bestParams ? (
                        <button type="button" onClick={() => void applyAutoSweepParams(item)} disabled={autoSweepApplyingCode !== null || running} className="rounded border border-slate-300 px-2 py-1 text-[10px] font-medium hover:bg-slate-50 disabled:opacity-50">
                          {autoSweepApplyingCode === item.strategyCode ? 'Проверяем...' : 'Применить параметры'}
                        </button>
                      ) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {autoSweepApplyMessage && <p className="text-xs text-slate-700" role="status">{autoSweepApplyMessage}</p>}
            <div className="overflow-x-auto max-h-[560px] overflow-y-auto border border-slate-100 rounded">
              <table className="min-w-[1320px] w-full text-[10px] border-collapse tabular-nums">
                <thead className="sticky top-0 bg-slate-50">
                  <tr className="text-slate-600">
                    <th className="p-2 text-left">Гипотеза</th>
                    <th className="p-2 text-left">Этап</th>
                    <th className="p-2 text-left">Комбинация параметров</th>
                    <th className="p-2 text-right">TRAIN сделок</th>
                    <th className="p-2 text-right">TRAIN net %</th>
                    <th className="p-2 text-right">TRAIN Sharpe</th>
                    <th className="p-2 text-right">TRAIN SL / TP</th>
                    <th className="p-2 text-right">TEST сделок</th>
                    <th className="p-2 text-right">TEST net %</th>
                    <th className="p-2 text-right">TEST Sharpe</th>
                    <th className="p-2 text-right">TEST SL / TP</th>
                    <th className="p-2 text-right">TEST MaxDD %</th>
                    <th className="p-2 text-left">Оценка</th>
                  </tr>
                </thead>
                <tbody>
                  {autoSweepRows.map((row, index) => {
                    const p = row.cell.params;
                    const parameterText = Object.entries(p)
                      .filter(([key, value]) => ['zScoreThreshold', 'lookbackDays', 'holdingDays', 'bbPeriod', 'bbStdDev', 'turnoverRatioThreshold', 'consecutiveDays', 'stopLossMode', 'stopLossValue', 'takeProfitMode', 'takeProfitValue'].includes(key) && value !== undefined)
                      .map(([key, value]) => `${key}=${String(value)}`)
                      .join(' · ');
                    return (
                      <tr key={`${row.strategyCode}-${row.phase}-${index}`} className={row.cell.isBest ? 'border-t border-slate-200 bg-blue-50/60' : 'border-t border-slate-100'}>
                        <td className="p-2 font-semibold">{row.strategyCode}</td>
                        <td className="p-2">{row.phase}</td>
                        <td className="p-2 whitespace-normal min-w-[250px]">{parameterText}</td>
                        <td className="p-2 text-right">{row.cell.trainTradesCount}</td>
                        <td className="p-2 text-right">{row.cell.trainNetReturnPct.toFixed(2)}</td>
                        <td className="p-2 text-right">{row.cell.trainSharpe.toFixed(2)}</td>
                        <td className="p-2 text-right" title="Количество выходов по Stop-Loss / Take-Profit">{row.cell.trainStopLossExits ?? 0} / {row.cell.trainTakeProfitExits ?? 0}</td>
                        <td className="p-2 text-right">{row.cell.testTradesCount}</td>
                        <td className="p-2 text-right">{row.cell.testNetReturnPct.toFixed(2)}</td>
                        <td className="p-2 text-right">{row.cell.testSharpe.toFixed(2)}</td>
                        <td className="p-2 text-right" title="Количество выходов по Stop-Loss / Take-Profit">{row.cell.testStopLossExits ?? 0} / {row.cell.testTakeProfitExits ?? 0}</td>
                        <td className="p-2 text-right">{row.cell.testMaxDrawdownPct.toFixed(2)}</td>
                        <td className="p-2 whitespace-normal min-w-[190px]">{row.selectionNote}{row.cell.isOverfit ? ' · признаки переобучения' : ''}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-[10px] text-slate-500">
              В колонках SL / TP показано фактическое количество выходов по стопу и цели (включая gap-выходы), отдельно для TRAIN и TEST. Если значения равны нулю, соответствующие уровни в этой выборке не сработали. Все 9 комбинаций этапа сигнала и 9 комбинаций этапа SL/TP показаны отдельно. Выбор делается только по TRAIN. TEST — независимая оценка. Этот общий прогон — исследовательский журнал; он не активирует параметры в ежедневном скринере.
            </p>
          </details>
        )}
      </div>


      <details className="bg-white border border-slate-200 rounded-md p-4">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Расширенные настройки — менять не требуется для обычной работы</summary>
        <div className="pt-4 space-y-4">
      {/* Parameter & Execution Configurator */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="max-w-2xl">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">{currentStrat?.name}</h3>
              {currentStrat?.isClosed && (
                <span className="inline-flex items-center gap-1 text-xs text-amber-800 font-medium">
                  Историческая архивная оценка · повторное исследование доступно
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600 mt-1">{currentStrat?.description}</p>
            {currentStrat?.closedReason && (
              <p className="text-xs text-amber-800 mt-1.5">Причина прежней архивации: {currentStrat.closedReason}</p>
            )}
          </div>

          <button
            type="button"
            onClick={() => executeBacktest(false)}
            disabled={running}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-700 text-white rounded-md hover:bg-blue-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {running ? 'Выполнение теста...' : 'Запустить бэктест TRAIN / TEST'}
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 text-xs">
          <label>
            <span className="text-slate-600 block mb-1">Окно расчёта (дней)</span>
            <input
              type="number"
              min={15}
              max={252}
              value={params.lookbackDays}
              onChange={(e) => setParams({ ...params, lookbackDays: Number(e.target.value) })}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Порог отклонения (Z)</span>
            <input
              type="number"
              step="0.05"
              min={0.5}
              max={4}
              value={params.zScoreThreshold}
              onChange={(e) => setParams({ ...params, zScoreThreshold: Number(e.target.value) })}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Удержание (сессий)</span>
            <input
              type="number"
              min={1}
              max={30}
              value={params.holdingDays}
              onChange={(e) => setParams({ ...params, holdingDays: Number(e.target.value) })}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Минимальный интервал между входами (сессий)</span>
            <input type="number" min={0} max={60} value={params.minDaysBetweenSignals ?? 0} onChange={(e) => setParams({ ...params, minDaysBetweenSignals: Math.max(0, Math.min(60, Number(e.target.value))) })} className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono" />
            <span className="text-[10px] text-slate-500">0 — без дополнительного фильтра; применяется отдельно к каждой ноге сделки.</span>
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Мин. оборот (млрд ₽/д)</span>
            <input
              type="number"
              step="0.1"
              min={0.1}
              value={Number((params.minTurnoverRub / 1e9).toFixed(2))}
              onChange={(e) =>
                setParams({ ...params, minTurnoverRub: Number(e.target.value) * 1e9 })
              }
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          {selectedCode === 'H2' && (
            <label>
              <span className="text-slate-600 block mb-1">Отраслевой ориентир</span>
              <select
                value={
                  params.benchmarkMode === 'cap_weight_basket'
                    ? 'equal_weight_basket'
                    : (params.benchmarkMode ?? 'equal_weight_basket')
                }
                onChange={(e) =>
                  setParams({
                    ...params,
                    benchmarkMode: e.target.value as StrategyParamSchema['benchmarkMode'],
                  })
                }
                className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                <option value="equal_weight_basket">Равновзвеш. корзина (LOO)</option>
                <option value="turnover_weighted_basket">Корзина по обороту (turnover LOO)</option>
                <option value="sector_index">Отраслевой индекс MOEX</option>
              </select>
            </label>
          )}

          {selectedCode === 'H3' && (
            <label>
              <span className="text-slate-600 block mb-1">Сырьевой фактор</span>
              <select
                value={params.factorCode ?? 'AUTO_EXPORT'}
                onChange={(e) => setParams({ ...params, factorCode: e.target.value })}
                className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                <option value="AUTO_EXPORT">Профильный фактор + USD/RUB</option>
                <option value="BRENT">Нефть Brent + USD/RUB</option>
                <option value="NATGAS">Природный газ (NG=F) + USD/RUB</option>
                <option value="GOLD">Золото (GC=F) + USD/RUB</option>
                <option value="SILVER">Серебро (SI=F) + USD/RUB</option>
                <option value="COPPER">Медь (HG=F) + USD/RUB</option>
                <option value="ALUMINUM">Алюминий (ALI=F) + USD/RUB</option>
                <option value="PALLADIUM">Палладий (PA=F) + USD/RUB</option>
              </select>
            </label>
          )}

          {selectedCode === 'H7' && (
            <label>
              <span className="text-slate-600 block mb-1">Вселенная пар (H7)</span>
              <select
                value={params.pairUniverse ?? 'all'}
                onChange={(e) =>
                  setParams({
                    ...params,
                    pairUniverse: e.target.value as PairUniverseMode,
                  })
                }
                className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                <option value="all">Все пары (ао/ап + сектор)</option>
                <option value="ord_pref">Только ао/ап (SBER, SNGS, BANE, RTKM)</option>
                <option value="sector_peers">Секторные пары (LKOH/ROSN и др.)</option>
              </select>
            </label>
          )}
        </div>

        {/* Broker Tariff & Dates & Transaction Costs */}
        <div className="pt-3 border-t border-slate-100 space-y-3 text-xs">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-end">
            <label>
              <span className="text-slate-600 block mb-1">Брокер и тариф (MOEX)</span>
              <select
                value={brokerTariffId}
                onChange={(e) => handleSelectTariff(e.target.value)}
                className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white text-slate-900 font-medium"
              >
                {BROKER_TARIFFS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="lg:col-span-2 text-[11px] text-slate-500 pb-1">
              <span className="font-medium text-slate-700">
                {getBrokerTariff(brokerTariffId).broker} «{getBrokerTariff(brokerTariffId).tariffName}»
              </span>
              {' · '}
              <span>{getBrokerTariff(brokerTariffId).monthlyFeeNote}</span>
              {' · '}
              <span>{getBrokerTariff(brokerTariffId).description}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
            <label>
              <span className="text-slate-600 block mb-1">Начало периода</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
              />
            </label>

            <label>
              <span className="text-slate-600 block mb-1">Граница TRAIN / TEST</span>
              <input
                type="date"
                value={trainEndDate}
                onChange={(e) => setTrainEndDate(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
              />
            </label>

            <label>
              <span className="text-slate-600 block mb-1">Конец периода</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
              />
            </label>

            <label>
              <span className="text-slate-600 block mb-1">Комиссия покупка (б.п.)</span>
              <input
                type="number"
                step="0.05"
                value={commissionBuyBps}
                onChange={(e) => setCommissionBuyBps(Number(e.target.value))}
                className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
              />
            </label>

            <label>
              <span className="text-slate-600 block mb-1">Комиссия продажа (б.п.)</span>
              <input
                type="number"
                step="0.05"
                value={commissionSellBps}
                onChange={(e) => setCommissionSellBps(Number(e.target.value))}
                className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
              />
            </label>

            <label>
              <span className="text-slate-600 block mb-1">Начальный капитал для ₽ P&amp;L</span>
              <input type="number" min={10000} step={100000} value={initialCapitalRub} onChange={(e) => setInitialCapitalRub(Math.max(10000, Number(e.target.value)))} className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" />
            </label>
            <label>
              <span className="text-slate-600 block mb-1">Макс. комиссия стресс-теста (б.п./сторону)</span>
              <input type="number" min={0} max={100} step={0.5} value={commissionStressMaxBps} onChange={(e) => setCommissionStressMaxBps(Math.max(0, Math.min(100, Number(e.target.value))))} className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" />
            </label>
            <label>
              <span className="text-slate-600 block mb-1">Шаг стресс-теста (б.п.)</span>
              <input type="number" min={0.25} max={25} step={0.25} value={commissionStressStepBps} onChange={(e) => setCommissionStressStepBps(Math.max(0.25, Math.min(25, Number(e.target.value))))} className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" />
            </label>
            <label>
              <span className="text-slate-600 block mb-1">Impact: коэффициент (б.п. при 1% ADV)</span>
              <input type="number" min={0} max={100} step={1} value={marketImpactCoefficientBps} onChange={(e) => setMarketImpactCoefficientBps(Math.max(0, Math.min(100, Number(e.target.value))))} className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" />
            </label>
            <label>
              <span className="text-slate-600 block mb-1">Модель проскальзывания</span>
              <div className="flex gap-1.5">
                <select
                  value={slippageModel}
                  onChange={(e) => setSlippageModel(e.target.value as SlippageModel)}
                  className="flex-1 border border-slate-300 rounded px-1.5 py-1.5 bg-white"
                >
                  <option value="liquidity">По ликвидности</option>
                  <option value="fixed">Фикс. б.п.</option>
                  <option value="stress">Стресс 2x</option>
                </select>
                <input
                  type="number"
                  step="0.5"
                  value={slippageBps}
                  onChange={(e) => setSlippageBps(Number(e.target.value))}
                  className="w-16 border border-slate-300 rounded px-2 py-1.5 font-mono"
                  title="Базовое проскальзывание, б.п."
                />
              </div>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-2 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={params.allowShort !== false}
                onChange={(e) => setParams({ ...params, allowShort: e.target.checked })}
                className="rounded border-slate-300"
              />
              Разрешить Short-сделки
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>Бирж. сбор (б.п.):</span>
              <input
                type="number"
                step="0.1"
                value={exchangeFeeBps}
                onChange={(e) => setExchangeFeeBps(Number(e.target.value))}
                className="w-16 border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>FORTS (₽/контр.):</span>
              <input
                type="number"
                step="0.05"
                value={futuresContractFeeRub}
                onChange={(e) => setFuturesContractFeeRub(Number(e.target.value))}
                className="w-16 border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>Фондирование РЕПО:</span>
              <select
                value={fundingMode}
                onChange={(e) => setFundingMode(e.target.value as FundingMode)}
                className="border border-slate-300 rounded px-2 py-1 bg-white text-slate-800"
              >
                <option value="cbr_dynamic">Ставка ЦБ РФ + спред</option>
                <option value="fixed">Фиксированная ставка</option>
              </select>
            </label>
            {fundingMode === 'cbr_dynamic' ? (
              <label className="inline-flex items-center gap-2 text-slate-700">
                <span>Спред (% год.):</span>
                <input
                  type="number"
                  step="0.5"
                  min={0}
                  max={15}
                  value={brokerBorrowSpreadPct}
                  onChange={(e) => setBrokerBorrowSpreadPct(Number(e.target.value))}
                  className="w-16 border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
            ) : (
              <label className="inline-flex items-center gap-2 text-slate-700">
                <span>РЕПО (% год.):</span>
                <input
                  type="number"
                  step="1"
                  min={0}
                  max={50}
                  value={fundingRateAnnualPct}
                  onChange={(e) => setFundingRateAnnualPct(Number(e.target.value))}
                  className="w-16 border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
            )}
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>Stop-Loss:</span>
              <select
                value={params.stopLossMode ?? 'none'}
                onChange={(e) =>
                  setParams({ ...params, stopLossMode: e.target.value as StopLossTakeProfitMode })
                }
                className="border border-slate-300 rounded px-1.5 py-1 bg-white"
              >
                <option value="none">Выкл.</option>
                <option value="atr">× ATR(14)</option>
                <option value="pct">%</option>
              </select>
              {(params.stopLossMode ?? 'none') !== 'none' && (
                <input
                  type="number"
                  step="0.25"
                  min={0.25}
                  max={25}
                  value={params.stopLossValue ?? 2.0}
                  onChange={(e) => setParams({ ...params, stopLossValue: Number(e.target.value) })}
                  className="w-14 border border-slate-300 rounded px-1.5 py-1 font-mono"
                />
              )}
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>Take-Profit:</span>
              <select
                value={params.takeProfitMode ?? 'none'}
                onChange={(e) =>
                  setParams({ ...params, takeProfitMode: e.target.value as StopLossTakeProfitMode })
                }
                className="border border-slate-300 rounded px-1.5 py-1 bg-white"
              >
                <option value="none">Выкл.</option>
                <option value="atr">× ATR(14)</option>
                <option value="pct">%</option>
              </select>
              {(params.takeProfitMode ?? 'none') !== 'none' && (
                <input
                  type="number"
                  step="0.25"
                  min={0.25}
                  max={40}
                  value={params.takeProfitValue ?? 3.0}
                  onChange={(e) => setParams({ ...params, takeProfitValue: Number(e.target.value) })}
                  className="w-14 border border-slate-300 rounded px-1.5 py-1 font-mono"
                />
              )}
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>Макс. ATR %:</span>
              <input
                type="number"
                step="0.5"
                min={0}
                max={20}
                value={params.maxAtrPct ?? 0}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setParams({ ...params, maxAtrPct: v > 0 ? v : undefined });
                }}
                className="w-14 border border-slate-300 rounded px-2 py-1 font-mono"
                title="0 = без ограничения волатильности"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={params.volatilitySizing ?? false}
                onChange={(e) => setParams({ ...params, volatilitySizing: e.target.checked })}
                className="rounded border-slate-300"
              />
              1/ATR-сайзинг
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700">
              <span>Див. отсечка (дней):</span>
              <input
                type="number"
                step="1"
                min={0}
                max={15}
                value={params.skipDividendCutoffDays ?? 2}
                onChange={(e) =>
                  setParams({ ...params, skipDividendCutoffDays: Number(e.target.value) })
                }
                className="w-14 border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={params.useRegimeFilter ?? false}
                onChange={(e) => setParams({ ...params, useRegimeFilter: e.target.checked })}
                className="rounded border-slate-300"
              />
              <span>Фильтр RVI ≤</span>
              <input
                type="number"
                min={15}
                max={100}
                value={params.maxRviThreshold ?? 40}
                onChange={(e) =>
                  setParams({ ...params, maxRviThreshold: Number(e.target.value) })
                }
                className="w-14 border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={runWalkForward}
                onChange={(e) => setRunWalkForward(e.target.checked)}
                className="rounded border-slate-300"
              />
              Walk-Forward
            </label>
          </div>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Комментарий к эксперименту (необязательно)..."
            className="flex-1 max-w-md border border-slate-300 rounded px-3 py-1.5 text-xs"
          />
        </div>

        {warningPrompt && (
          <div className="p-4 border border-amber-300 bg-amber-50 rounded-md flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-start gap-2.5 text-xs text-amber-900 max-w-2xl">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">
                  {warningPrompt.warningType === 'CLOSED_HYPOTHESIS'
                    ? 'Предупреждение: закрытая исследовательская гипотеза'
                    : 'Предупреждение: конфигурация уже есть в реестре'}
                </div>
                <p className="mt-0.5">{warningPrompt.message}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => executeBacktest(true)}
              className="px-3.5 py-1.5 text-xs font-medium bg-amber-800 text-white rounded hover:bg-amber-900 whitespace-nowrap shrink-0"
            >
              Подтвердить повторный запуск
            </button>
          </div>
        )}

        {error && (
          <div className="p-3 border border-red-200 bg-red-50 text-red-800 text-xs rounded-md">
            {error}
          </div>
        )}
      </div>
        </div>
      </details>

      <details className="bg-white border border-slate-200 rounded-md p-4">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Ручной подбор параметров и тепловая карта — для продвинутого анализа</summary>
        <div className="pt-4 space-y-4">
      {/* 2D Grid-Search Parameter Optimizer (OOS Heatmap) */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Grid3X3 className="w-4 h-4 text-slate-700" />
              2D Grid-Search оптимизатор параметров (OOS тепловая карта)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Проверка устойчивости параметров на out-of-sample (TEST &gt; {trainEndDate}) в оперативной памяти (до 36 комбинаций 6×6).
            </p>
          </div>
          <button
            type="button"
            onClick={executeGridSearch}
            disabled={gridRunning}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Grid3X3 className="w-3.5 h-3.5" />
            {gridRunning ? 'Сканирование сетки...' : 'Запустить 2D Grid-Search (OOS)'}
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="p-3 border border-slate-200 rounded-md space-y-2">
            <div className="font-medium text-slate-800">Ось X (столбцы тепловой карты)</div>
            <div className="grid grid-cols-4 gap-2">
              <select
                value={xAxisKey}
                onChange={(e) => handleAxisPreset('x', e.target.value as GridSearchAxisKey)}
                className="col-span-4 sm:col-span-1 border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                {([
                  ['zScoreThreshold', 'Порог Z'],
                  ['lookbackDays', 'Окно (д)'],
                  ['holdingDays', 'Удержание'],
                  ['stopLossValue', 'Stop-Loss (ATR)'],
                  ['takeProfitValue', 'Take-Profit (ATR)'],
                  ['bbPeriod', 'Период Bollinger'],
                  ['bbStdDev', 'Множитель Bollinger'],
                  ['turnoverRatioThreshold', 'Порог оборота'],
                  ['consecutiveDays', 'Дней подряд'],
                ] as Array<[GridSearchAxisKey, string]>)
                  .filter(([key]) => allowedManualAxes.has(key))
                  .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              <label>
                <span className="text-slate-500 block mb-0.5">От</span>
                <input
                  type="number"
                  step="0.1"
                  value={xMin}
                  onChange={(e) => setXMin(Number(e.target.value))}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500 block mb-0.5">До</span>
                <input
                  type="number"
                  step="0.1"
                  value={xMax}
                  onChange={(e) => setXMax(Number(e.target.value))}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500 block mb-0.5">Шаг</span>
                <input
                  type="number"
                  step="0.05"
                  value={xStep}
                  onChange={(e) => setXStep(Number(e.target.value))}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
            </div>
          </div>

          <div className="p-3 border border-slate-200 rounded-md space-y-2">
            <div className="font-medium text-slate-800">Ось Y (строки тепловой карты)</div>
            <div className="grid grid-cols-4 gap-2">
              <select
                value={yAxisKey}
                onChange={(e) => handleAxisPreset('y', e.target.value as GridSearchAxisKey)}
                className="col-span-4 sm:col-span-1 border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                {([
                  ['zScoreThreshold', 'Порог Z'],
                  ['lookbackDays', 'Окно (д)'],
                  ['holdingDays', 'Удержание'],
                  ['stopLossValue', 'Stop-Loss (ATR)'],
                  ['takeProfitValue', 'Take-Profit (ATR)'],
                  ['bbPeriod', 'Период Bollinger'],
                  ['bbStdDev', 'Множитель Bollinger'],
                  ['turnoverRatioThreshold', 'Порог оборота'],
                  ['consecutiveDays', 'Дней подряд'],
                ] as Array<[GridSearchAxisKey, string]>)
                  .filter(([key]) => allowedManualAxes.has(key))
                  .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              <label>
                <span className="text-slate-500 block mb-0.5">От</span>
                <input
                  type="number"
                  step="0.1"
                  value={yMin}
                  onChange={(e) => setYMin(Number(e.target.value))}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500 block mb-0.5">До</span>
                <input
                  type="number"
                  step="0.1"
                  value={yMax}
                  onChange={(e) => setYMax(Number(e.target.value))}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500 block mb-0.5">Шаг</span>
                <input
                  type="number"
                  step="0.05"
                  value={yStep}
                  onChange={(e) => setYStep(Number(e.target.value))}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
            </div>
          </div>
        </div>

        {gridError && (
          <div className="p-3 border border-red-200 bg-red-50 text-red-800 text-xs rounded-md">
            {gridError}
          </div>
        )}

        {gridResult && (
          <div className="space-y-3 pt-2 border-t border-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="text-slate-600 font-mono tabular-nums">
                Комбинаций: <strong>{gridResult.cells.length}</strong> · Расчёт за{' '}
                <strong>{gridResult.elapsedMs} мс</strong> · Кэш v{gridResult.cacheVersion} (
                {gridResult.cacheHit ? 'RAM HIT' : 'DB LOAD'})
              </div>
              <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded">
                {(
                  [
                    ['testSharpe', 'TEST Sharpe'],
                    ['testNetReturnPct', 'TEST Нетто %'],
                    ['testTradesCount', 'TEST Сделок'],
                    ['trainSharpe', 'TRAIN Sharpe'],
                  ] as const
                ).map(([mKey, mLabel]) => (
                  <button
                    key={mKey}
                    type="button"
                    onClick={() => setHeatmapMetric(mKey)}
                    className={`px-2.5 py-1 rounded font-medium transition-colors ${
                      heatmapMetric === mKey ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    {mLabel}
                  </button>
                ))}
              </div>
            </div>

            {gridResult.bestCell && (
              <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-md flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="text-slate-800">
                  Оптимум OOS:{' '}
                  <span className="font-mono font-semibold">
                    {gridResult.xAxis.label} = {gridResult.bestCell.xVal} · {gridResult.yAxis.label} ={' '}
                    {gridResult.bestCell.yVal}
                  </span>{' '}
                  · TEST Sharpe{' '}
                  <strong className="font-mono">{gridResult.bestCell.testSharpe.toFixed(2)}</strong> ·
                  TEST Нетто{' '}
                  <strong className="font-mono">
                    {gridResult.bestCell.testNetReturnPct >= 0 ? '+' : ''}
                    {gridResult.bestCell.testNetReturnPct.toFixed(2)}%
                  </strong>{' '}
                  ({gridResult.bestCell.testTradesCount} сделок OOS)
                </div>
                <button
                  type="button"
                  onClick={() => gridResult.bestCell && applyGridCellAndRun(gridResult.bestCell)}
                  className="px-3 py-1.5 bg-emerald-700 text-white font-medium rounded hover:bg-emerald-800 whitespace-nowrap"
                >
                  Применить оптимум и запустить бэктест
                </button>
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono tabular-nums border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-2 text-left font-sans">
                      {gridResult.yAxis.label} \ {gridResult.xAxis.label}
                    </th>
                    {gridResult.xAxis.values.map((xv) => (
                      <th key={xv} className="py-2 px-2 text-center font-semibold">
                        {xv}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {gridResult.yAxis.values.map((yv) => (
                    <tr key={yv} className="border-b border-slate-100">
                      <td className="py-2 px-2 font-semibold text-slate-700">{yv}</td>
                      {gridResult.xAxis.values.map((xv) => {
                        const cell = gridResult.cells.find((c) => c.xVal === xv && c.yVal === yv);
                        if (!cell) return <td key={xv} className="p-1 text-center text-slate-400">—</td>;

                        const val = cell[heatmapMetric];
                        const bgCls =
                          heatmapMetric === 'testTradesCount'
                            ? val >= 15
                              ? 'bg-slate-100 text-slate-900'
                              : 'bg-amber-50 text-amber-800'
                            : val >= 1.0 && heatmapMetric !== 'testNetReturnPct'
                            ? 'bg-emerald-100/80 text-emerald-900'
                            : val > 0
                            ? 'bg-emerald-50 text-emerald-800'
                            : val < -0.5
                            ? 'bg-rose-100/80 text-rose-900'
                            : val < 0
                            ? 'bg-rose-50 text-rose-800'
                            : 'bg-slate-50 text-slate-700';

                        return (
                          <td key={xv} className="p-1">
                            <button
                              type="button"
                              onClick={() => applyGridCellAndRun(cell)}
                              title={`Нажмите для запуска: TRAIN Sharpe ${cell.trainSharpe.toFixed(2)}, TEST Нетто ${cell.testNetReturnPct.toFixed(2)}%, WR ${cell.testWinRatePct.toFixed(0)}%, DD ${cell.testMaxDrawdownPct.toFixed(1)}%`}
                              className={`w-full py-2 px-1.5 rounded text-center transition-colors hover:ring-2 hover:ring-blue-600 ${bgCls} ${
                                cell.isBest ? 'ring-2 ring-slate-900 font-bold' : ''
                              }`}
                            >
                              <div className="text-xs">
                                {heatmapMetric === 'testNetReturnPct'
                                  ? `${val >= 0 ? '+' : ''}${val.toFixed(1)}%`
                                  : heatmapMetric === 'testTradesCount'
                                  ? `${val}`
                                  : val.toFixed(2)}
                              </div>
                              <div className="text-[10px] opacity-75">
                                {cell.testTradesCount} сд.{cell.isOverfit ? ' · overfit' : ''}
                              </div>
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

        </div>
      </details>

      {/* Backtest Results */}
      {result && (
        <div className="space-y-6">
          {/* Result Header Strip */}
          <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="text-xs text-slate-500 font-mono">
                {result.experimentCode} · Хэш {result.paramsHash} · Инструментов: {result.instrumentsCount}
              </div>
              <h3 className="text-base font-semibold text-slate-900 mt-0.5">
                Результаты исторического теста {result.strategyCode} ({result.dateFrom} — {result.dateTo})
              </h3>
            </div>
            <div className="text-right">
              <div className="text-xs text-slate-500">Присвоенный статус</div>
              <div
                className={`text-sm font-semibold ${
                  result.recommendedStatus === 'Promising' || result.recommendedStatus === 'OOS Confirmed'
                    ? 'text-emerald-700'
                    : result.recommendedStatus === 'Failed' || result.recommendedStatus === 'Archived'
                    ? 'text-rose-700'
                    : 'text-amber-700'
                }`}
              >
                {result.recommendedStatus}
              </div>
            </div>
          </div>

          <DualEquityChart points={result.equityCurve} trainEndDate={result.trainEndDate} />

          {/* TRAIN vs TEST Metrics + 8-Criterion Confirmation Checklist */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">
                Метрики стратегии (TRAIN vs TEST / OOS)
              </h4>
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="text-left py-2 font-medium">Метрика</th>
                    <th className="text-right py-2 font-medium">TRAIN (до {result.trainEndDate})</th>
                    <th className="text-right py-2 font-medium">TEST / OOS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  {[
                    ['Total Return (валовая)', `${result.trainMetrics.totalReturnPct.toFixed(2)}%`, `${result.testMetrics.totalReturnPct.toFixed(2)}%`],
                    ['Net Return (после издержек)', `${result.trainMetrics.netReturnPct.toFixed(2)}%`, `${result.testMetrics.netReturnPct.toFixed(2)}%`],
                    ['Mean Trade Return', `${result.trainMetrics.meanTradeReturnPct.toFixed(3)}%`, `${result.testMetrics.meanTradeReturnPct.toFixed(3)}%`],
                    ['Median Trade Return', `${result.trainMetrics.medianTradeReturnPct.toFixed(3)}%`, `${result.testMetrics.medianTradeReturnPct.toFixed(3)}%`],
                    ['Win Rate', `${result.trainMetrics.winRatePct.toFixed(1)}%`, `${result.testMetrics.winRatePct.toFixed(1)}%`],
                    ['Profit Factor', result.trainMetrics.profitFactor === null ? '∞ (без убытков)' : result.trainMetrics.profitFactor.toFixed(2), result.testMetrics.profitFactor === null ? '∞ (без убытков)' : result.testMetrics.profitFactor.toFixed(2)],
                    ['Sharpe Ratio', result.trainMetrics.sharpeRatio.toFixed(2), result.testMetrics.sharpeRatio.toFixed(2)],
                    ['Sortino Ratio', result.trainMetrics.sortinoRatio.toFixed(2), result.testMetrics.sortinoRatio.toFixed(2)],
                    ['Max Drawdown', `${result.trainMetrics.maxDrawdownPct.toFixed(2)}%`, `${result.testMetrics.maxDrawdownPct.toFixed(2)}%`],
                    ['Number of Trades', String(result.trainMetrics.tradesCount), String(result.testMetrics.tradesCount)],
                    ['Turnover', `${result.trainMetrics.turnoverPct}%`, `${result.testMetrics.turnoverPct}%`],
                    ['Exposure', `${result.trainMetrics.exposurePct.toFixed(1)}%`, `${result.testMetrics.exposurePct.toFixed(1)}%`],
                  ].map(([label, trVal, tsVal]) => (
                    <tr key={label}>
                      <td className="py-1.5 font-sans text-slate-700">{label}</td>
                      <td className="text-right text-slate-800">{trVal}</td>
                      <td className="text-right font-semibold text-slate-900">{tsVal}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-1">
                Критерии подтверждения (TEST / OOS)
              </h4>
              <p className="text-[11px] text-slate-500 mb-3">
                Устойчивость, стресс-комиссии, концентрация и удаление лучших сделок проверяются только на TEST.
                Promising — предварительная рекомендация бэктеста, а не OOS Confirmed.
              </p>
              <ul className="space-y-2.5 text-xs">
                {[
                  ['Положительное матожидание (нетто)', result.confirmationChecklist.positiveNetExpectancy],
                  ['Достаточное число сделок (≥ 40 всего, ≥ 15 TEST)', result.confirmationChecklist.sufficientTrades],
                  ['Положительный результат TEST / OOS', result.confirmationChecklist.positiveOosResult],
                  ['Нет зависимости от 1 бумаги', result.confirmationChecklist.noSingleTickerDependency],
                  ['Нет зависимости от 1 года', result.confirmationChecklist.noSingleYearDependency],
                  ['Устойчивость к стресс-комиссиям (5 б.п.)', result.confirmationChecklist.survivesCostStress],
                  ['Сохранение результата без топ-3 сделок', result.confirmationChecklist.survivesBestTradeRemoval],
                  ['Отсутствие переобучения TRAIN → TEST', result.confirmationChecklist.noOverfittingGap],
                ].map(([label, passed]) => (
                  <li key={String(label)} className="flex items-start gap-2">
                    {passed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    )}
                    <span className={passed ? 'text-slate-800' : 'text-slate-500'}>{String(label)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {/* Stress & Robustness Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Стресс-тест комиссий</h4>
              <table className="w-full text-xs font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-sans">
                    <th className="text-left py-1.5">Тариф / сторону</th>
                    <th className="text-right py-1.5">Нетто</th>
                    <th className="text-right py-1.5">Sharpe</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(result.testCostSensitivity ?? result.costSensitivity).map((c) => (
                    <tr key={c.commissionPerSideBps}>
                      <td className="py-1.5 font-sans text-slate-700">{c.label}</td>
                      <td
                        className={`text-right font-semibold ${
                          c.profitable ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {c.netReturnPct.toFixed(2)}%
                      </td>
                      <td className="text-right">{c.sharpeRatio.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-[11px] text-slate-500 mt-2">Показан TEST/OOS. Биржевые сборы, проскальзывание и фондирование сохранены.</p>
              <p className="text-xs text-slate-700 mt-1">Безубыточная комиссия: <strong>{result.testMetrics.tradesCount === 0 ? 'нет OOS-сделок' : result.breakEvenCommissionBps == null ? ((result.testCostSensitivity ?? [])[0]?.profitable ? 'выше заданного диапазона' : 'нет положительного edge уже при 0 б.п.') : result.breakEvenCommissionBps.toFixed(2) + ' б.п./сторону'}</strong></p>
            </div>

            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Исключение лучших сделок</h4>
              <table className="w-full text-xs font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-sans">
                    <th className="text-left py-1.5">Удалено лучших</th>
                    <th className="text-right py-1.5">Нетто</th>
                    <th className="text-right py-1.5">Ср. сделка</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {result.withoutBestTrades.map((w) => (
                    <tr key={w.removedCount}>
                      <td className="py-1.5 font-sans text-slate-700">Без топ-{w.removedCount}</td>
                      <td
                        className={`text-right font-semibold ${
                          w.stillPositive ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {w.netReturnPct.toFixed(2)}%
                      </td>
                      <td className="text-right">{w.meanTradeReturnPct.toFixed(3)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Распределение доходностей</h4>
              <div className="space-y-2 text-xs">
                {result.returnHistogram.map((b) => {
                  const maxC = Math.max(1, ...result.returnHistogram.map((x) => x.count));
                  const pct = (b.count / maxC) * 100;
                  return (
                    <div key={b.bucket} className="flex items-center gap-2 font-mono tabular-nums">
                      <span className="w-16 text-slate-600 text-[11px]">{b.bucket}</span>
                      <div className="flex-1 h-3 bg-slate-100 rounded-xs overflow-hidden">
                        <div className="h-full bg-blue-700" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="w-8 text-right text-slate-800">{b.count}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Russian Broker Comparison */}
          {result.brokerComparison && result.brokerComparison.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-md p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <h4 className="text-sm font-semibold text-slate-900">
                  Сравнение чистой доходности по тарифам брокеров (БКС / ВТБ / Т-Инвестиции / Финам)
                </h4>
                <span className="text-[11px] text-slate-500">
                  При сохранении текущей модели проскальзывания ({slippageModel}, {slippageBps} б.п.)
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="text-left py-2 font-medium">Брокер и тариф</th>
                      <th className="text-right py-2 font-medium">Комиссия круг (б.п.)</th>
                      <th className="text-right py-2 font-medium">Чистая доходность</th>
                      <th className="text-right py-2 font-medium">Ср. сделка (нетто)</th>
                      <th className="text-right py-2 font-medium">Sharpe</th>
                      <th className="text-left py-2 pl-4 font-medium">Вердикт</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                    {result.brokerComparison.map((bc) => {
                      const isCurrent = bc.tariffId === brokerTariffId;
                      return (
                        <tr
                          key={bc.tariffId}
                          className={isCurrent ? 'bg-blue-50/50' : 'hover:bg-slate-50'}
                        >
                          <td className="py-2 font-sans text-slate-900">
                            <span className="font-semibold">{bc.broker}</span> · {bc.tariffName}
                            {isCurrent && (
                              <span className="ml-2 text-[11px] text-blue-700 font-medium">
                                (выбран)
                              </span>
                            )}
                          </td>
                          <td className="text-right text-slate-700">{bc.roundTripBps.toFixed(1)} б.п.</td>
                          <td
                            className={`text-right font-semibold ${
                              bc.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                            }`}
                          >
                            {bc.netReturnPct >= 0 ? '+' : ''}
                            {bc.netReturnPct.toFixed(2)}%
                          </td>
                          <td
                            className={`text-right ${
                              bc.meanTradeReturnPct >= 0 ? 'text-slate-800' : 'text-rose-700'
                            }`}
                          >
                            {bc.meanTradeReturnPct >= 0 ? '+' : ''}
                            {bc.meanTradeReturnPct.toFixed(3)}%
                          </td>
                          <td className="text-right text-slate-800">{bc.sharpeRatio.toFixed(2)}</td>
                          <td className="py-2 pl-4 font-sans">
                            <span
                              className={`font-medium ${
                                bc.profitable ? 'text-emerald-700' : 'text-rose-700'
                              }`}
                            >
                              {bc.profitable ? 'Прибыльна' : 'Съедена комиссией'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Statistical Robustness (DSR, Permutation p-value) & Walk-Forward Folds */}
          {(result.statisticalTests || (result.walkForwardFolds && result.walkForwardFolds.length > 0)) && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {result.statisticalTests && (
                <div className="bg-white border border-slate-200 rounded-md p-4 space-y-2.5 text-xs">
                  <h4 className="text-sm font-semibold text-slate-900">
                    Статистическая устойчивость (OOS)
                  </h4>
                  <div className="flex justify-between py-1 border-b border-slate-100">
                    <span className="text-slate-600">
                      Deflated Sharpe Ratio (M={result.statisticalTests.multipleTestingTrials}
                      {result.statisticalTests.effectiveSampleSize
                        ? `, N_eff=${result.statisticalTests.effectiveSampleSize}`
                        : ''}
                      )
                      {result.statisticalTests.multipleTestingTrialsSource === 'default_single_trial'
                        ? ' · без учёта истории перебора'
                        : ' · сохранённые эксперименты + текущий поиск'}
                    </span>
                    <span
                      className={`font-mono tabular-nums font-semibold ${
                        result.statisticalTests.deflatedSharpeRatio >= 0.7
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {(result.statisticalTests.deflatedSharpeRatio * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-100">
                    <span className="text-slate-600">
                      Block sign-flip p-value
                      {result.statisticalTests.bootstrapBlockSizeDays
                        ? ` (блок ${result.statisticalTests.bootstrapBlockSizeDays}д)`
                        : ''}
                    </span>
                    <span
                      className={`font-mono tabular-nums font-semibold ${
                        result.statisticalTests.permutationPValue <= 0.05
                          ? 'text-emerald-700'
                          : 'text-rose-700'
                      }`}
                    >
                      p = {result.statisticalTests.permutationPValue.toFixed(4)}
                    </span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-100">
                    <span className="text-slate-600">Фондирование и ставка ЦБ РФ</span>
                    <span className="font-mono tabular-nums text-slate-800">
                      {result.statisticalTests.avgFundingCostBps.toFixed(1)} б.п. (
                      {result.statisticalTests.fundingMode === 'fixed' ? 'Фикс' : 'ЦБ'} ~
                      {(result.statisticalTests.avgAppliedFundingRatePct ?? 0).toFixed(1)}%
                      {result.statisticalTests.latestKeyRatePct != null
                        ? `, ключ. ${result.statisticalTests.latestKeyRatePct.toFixed(2)}%`
                        : ''}
                      )
                    </span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-100">
                    <span className="text-slate-600">Выходы по Stop / Take</span>
                    <span className="font-mono tabular-nums text-slate-700">
                      {result.statisticalTests.stopLossExits ?? 0} SL / {result.statisticalTests.takeProfitExits ?? 0} TP
                    </span>
                  </div>
                  <div className="flex justify-between py-1">
                    <span className="text-slate-600">Отсеяно (RVI / Див. / ATR)</span>
                    <span className="font-mono tabular-nums text-slate-700">
                      {result.statisticalTests.regimeFilteredCount} / {result.statisticalTests.dividendFilteredCount} / {result.statisticalTests.atrFilteredCount ?? 0}
                    </span>
                  </div>
                  {result.strategyCode === 'H1' && (
                    <>
                      <div className="flex justify-between py-1 border-t border-slate-100">
                        <span className="text-slate-600">H1: отклонено без подтверждённого контракта</span>
                        <span className="font-mono tabular-nums text-slate-700">
                          {result.statisticalTests.contractProvenanceFilteredCount ?? 0}
                        </span>
                      </div>
                      <div className="flex justify-between py-1">
                        <span className="text-slate-600">H1: закрыто перед сменой контракта</span>
                        <span className="font-mono tabular-nums text-slate-700">
                          {result.statisticalTests.contractRollExitCount ?? 0}
                        </span>
                      </div>
                    </>
                  )}
                </div>
              )}

              {result.walkForwardFolds && result.walkForwardFolds.length > 0 && (
                <div className="lg:col-span-2 bg-white border border-slate-200 rounded-md p-4">
                  <h4 className="text-sm font-semibold text-slate-900 mb-3">
                    Скользящая Walk-Forward валидация (250д TRAIN → 125д TEST)
                  </h4>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs font-mono tabular-nums">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500 font-sans">
                          <th className="text-left py-1.5">Фолд</th>
                          <th className="text-left py-1.5">TRAIN окно</th>
                          <th className="text-left py-1.5">TEST окно (OOS)</th>
                          <th className="text-right py-1.5">Сделок</th>
                          <th className="text-right py-1.5">TRAIN Sharpe</th>
                          <th className="text-right py-1.5">TEST Sharpe</th>
                          <th className="text-right py-1.5">TEST Нетто</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {result.walkForwardFolds.map((wf) => (
                          <tr key={wf.foldIndex}>
                            <td className="py-1.5 font-semibold text-slate-800">#{wf.foldIndex}</td>
                            <td className="py-1.5 text-slate-500">{wf.trainPeriod}</td>
                            <td className="py-1.5 text-slate-700">{wf.testPeriod}</td>
                            <td className="text-right">{wf.tradesCount}</td>
                            <td className="text-right text-slate-600">{wf.trainSharpe.toFixed(2)}</td>
                            <td className="text-right font-semibold text-slate-900">{wf.testSharpe.toFixed(2)}</td>
                            <td
                              className={`text-right font-semibold ${
                                wf.testNetReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                              }`}
                            >
                              {wf.testNetReturnPct >= 0 ? '+' : ''}
                              {wf.testNetReturnPct.toFixed(2)}%
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-md p-4 md:col-span-2">
              <h4 className="text-sm font-semibold text-slate-900 mb-2">Ёмкость стратегии — TEST/OOS</h4>
              <p className="text-[11px] text-slate-500 mb-3">Капитал рассчитан по 10-му перцентилю доступного оборота: ориентир, при котором около 90% исторических сделок укладываются в заданную долю ADV. Net доходность пересчитана с impact при этом капитале. Для пар используется минимальный оборот ног.</p>
              <div className="overflow-x-auto"><table className="w-full text-xs font-mono tabular-nums">
                <thead><tr className="border-b border-slate-200 text-slate-500 font-sans"><th className="text-left py-1.5">Участие в ADV</th><th className="text-right">Оценка капитала</th><th className="text-right">Минимум</th><th className="text-right">Медиана</th><th className="text-right">Impact / сторону</th><th className="text-right">Netto с impact</th><th className="text-right">Сделок</th></tr></thead>
                <tbody className="divide-y divide-slate-100">{(result.testCapacityScenarios ?? result.capacityScenarios ?? []).map((capacity) => (
                  <tr key={capacity.participationPct}><td className="py-1.5">{capacity.participationPct.toFixed(0)}%</td><td className="text-right font-semibold">{capacity.estimatedCapitalRub == null ? 'Нет данных' : (capacity.estimatedCapitalRub / 1e6).toFixed(2) + ' млн ₽'}</td><td className="text-right">{capacity.minimumCapitalRub == null ? '—' : (capacity.minimumCapitalRub / 1e6).toFixed(2) + ' млн ₽'}</td><td className="text-right">{capacity.medianCapitalRub == null ? '—' : (capacity.medianCapitalRub / 1e6).toFixed(2) + ' млн ₽'}</td><td className="text-right">{capacity.estimatedImpactBps == null ? '—' : capacity.estimatedImpactBps.toFixed(1) + ' б.п.'}</td><td className={`text-right font-semibold ${capacity.capacityAdjustedNetReturnPct == null ? 'text-slate-500' : capacity.capacityAdjustedNetReturnPct > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>{capacity.capacityAdjustedNetReturnPct == null ? '—' : capacity.capacityAdjustedNetReturnPct.toFixed(2) + '%'}</td><td className="text-right">{capacity.sampleTrades}</td></tr>
                ))}</tbody>
              </table></div>
              <p className="text-[10px] text-slate-500 mt-2">Impact — упрощённая square-root модель; он добавлен к проскальзыванию обеих сторон при расчёте Netto с impact. Коэффициент задаётся пользователем (по умолчанию 10 б.п. при 1% ADV); это сценарное допущение, не измеренный исторический market impact. Для калибровки нужны стакан и сделки.</p>
            </div>
          </div>

          {/* Yearly & Top Tickers */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Результаты по годам</h4>
              <table className="w-full text-xs font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-sans">
                    <th className="text-left py-1.5">Год</th>
                    <th className="text-right py-1.5">Сигналов</th>
                    <th className="text-right py-1.5">Сигн./мес.</th>
                    <th className="text-right py-1.5">Сделок</th>
                    <th className="text-right py-1.5">Прибыль ₽*</th>
                    <th className="text-right py-1.5">Валовая</th>
                    <th className="text-right py-1.5">Чистая</th>
                    <th className="text-right py-1.5">Win Rate</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {result.yearlyBreakdown.map((y) => (
                    <tr key={y.year}>
                      <td className="py-1.5">{y.year}</td>
                      <td className="text-right">{y.signalsCount}</td>
                      <td className="text-right">{y.signalsPerMonth.toFixed(1)}</td>
                      <td className="text-right">{y.tradesCount}</td>
                      <td className="text-right">{y.estimatedProfitRub == null ? '—' : Math.round(y.estimatedProfitRub).toLocaleString('ru-RU') + ' ₽'}</td>
                      <td className="text-right">{y.grossReturnPct.toFixed(2)}%</td>
                      <td
                        className={`text-right font-semibold ${
                          y.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {y.netReturnPct.toFixed(2)}%
                      </td>
                      <td className="text-right">{y.winRatePct.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-[10px] text-slate-500 mt-2">Сигналы — все валидные сгенерированные сигналы; сделки — смоделированные позиции. ₽ P&amp;L оценён на фиксированном капитале {initialCapitalRub.toLocaleString('ru-RU')} ₽.</p>
              <p className="text-xs text-slate-600 mt-1">Сигналов всего: {result.rawSignalsCount ?? '—'} · TEST/OOS: {result.testRawSignalsCount ?? '—'} · Сделок: {result.tradesCount}</p>
            </div>

            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Разбивка по бумагам (вкл. архивные)</h4>
              <div className="max-h-64 overflow-y-auto">
                <table className="w-full text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 font-sans">
                      <th className="text-left py-1.5">Тикер</th>
                      <th className="text-right py-1.5">Сделок</th>
                      <th className="text-right py-1.5">Нетто</th>
                      <th className="text-right py-1.5">Ср. сделка</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.tickerBreakdown.map((t) => (
                      <tr key={t.secid}>
                        <td className="py-1.5 font-semibold text-slate-800">{t.secid}</td>
                        <td className="text-right">{t.tradesCount}</td>
                        <td
                          className={`text-right ${
                            t.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {t.netReturnPct.toFixed(2)}%
                        </td>
                        <td className="text-right">{t.meanTradeReturnPct.toFixed(3)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-md p-4">
            <h4 className="text-sm font-semibold text-slate-900 mb-3">Годовые результаты TEST/OOS</h4>
            <p className="text-[11px] text-slate-500 mb-2">Только holdout-период после границы TRAIN. MTM учитывает все позиции TEST, которые были открыты в соответствующем календарном году.</p>
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono tabular-nums">
                <thead><tr className="border-b border-slate-200 text-slate-500 font-sans"><th className="text-left py-1.5">Год</th><th className="text-right">Сигналов</th><th className="text-right">Сделок</th><th className="text-right">Netto</th><th className="text-right">P&amp;L ₽*</th></tr></thead>
                <tbody className="divide-y divide-slate-100">{(result.testYearlyBreakdown ?? []).map((year) => (
                  <tr key={year.year}><td className="py-1.5">{year.year}</td><td className="text-right">{year.signalsCount}</td><td className="text-right">{year.tradesCount}</td><td className={`text-right font-semibold ${year.netReturnPct > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>{year.netReturnPct.toFixed(2)}%</td><td className="text-right">{year.estimatedProfitRub == null ? '—' : Math.round(year.estimatedProfitRub).toLocaleString('ru-RU') + ' ₽'}</td></tr>
                ))}</tbody>
              </table>
            </div>
            <p className="text-[10px] text-slate-500 mt-2">* На том же фиксированном капитале, который выбран в настройках. Годовой P&amp;L не реинвестируется.</p>
          </div>

          {/* Per-Trade Cost Breakdown Ledger (Section 6.3) */}
          {result.sampleTrades && result.sampleTrades.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">
                Журнал последних сделок: валовая, комиссии, проскальзывание и чистая доходность
              </h4>
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 font-sans">
                      <th className="text-left py-2">Выборка</th>
                      <th className="text-left py-2">Тикер / Напр.</th>
                      <th className="text-left py-2">Вход → Выход</th>
                      <th className="text-left py-2">Выход</th>
                      <th className="text-right py-2">Валовая</th>
                      <th className="text-right py-2">Ком. вход/вых.</th>
                      <th className="text-right py-2">Скольж.</th>
                      <th className="text-right py-2">РЕПО</th>
                      <th className="text-right py-2">Чистая</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.sampleTrades.map((tr, idx) => (
                      <tr key={idx} className="hover:bg-slate-50">
                        <td className="py-1.5 text-slate-600">{tr.split}</td>
                        <td className="py-1.5 font-semibold text-slate-900">
                          {tr.secid}
                          {tr.pairSecid ? `/${tr.pairSecid}` : ''}{' '}
                          <span className="font-sans font-normal text-slate-600">· {tr.direction}</span>
                        </td>
                        <td className="py-1.5 text-slate-600 whitespace-nowrap">
                          {tr.entryDate} → {tr.exitDate}
                        </td>
                        <td className="py-1.5 text-[11px] text-slate-600 whitespace-nowrap">
                          {tr.exitReason === 'STOP_LOSS'
                            ? 'SL'
                            : tr.exitReason === 'GAP_STOP'
                            ? 'Gap SL'
                            : tr.exitReason === 'TAKE_PROFIT'
                            ? 'TP'
                            : tr.exitReason === 'GAP_TAKE'
                            ? 'Gap TP'
                            : tr.exitReason === 'CONTRACT_ROLL'
                            ? 'Ролловер'
                            : 'Срок'}
                        </td>
                        <td className="text-right">{tr.grossReturnPct.toFixed(2)}%</td>
                        <td className="text-right text-slate-600">
                          {tr.entryCommissionBps.toFixed(1)} / {tr.exitCommissionBps.toFixed(1)} б.п.
                        </td>
                        <td className="text-right text-slate-600">
                          {tr.slippageBpsTotal.toFixed(1)} б.п.
                        </td>
                        <td className="text-right text-slate-600" title={tr.appliedFundingRatePct ? `Ставка ${tr.appliedFundingRatePct}% год.` : undefined}>
                          {(tr.fundingCostBps ?? 0).toFixed(1)} б.п.
                        </td>
                        <td
                          className={`text-right font-semibold ${
                            tr.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {tr.netReturnPct >= 0 ? '+' : ''}
                          {tr.netReturnPct.toFixed(2)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
