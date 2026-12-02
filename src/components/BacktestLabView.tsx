import React, { useEffect, useState } from 'react';
import { Play, AlertTriangle, CheckCircle2, XCircle, Lock } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import {
  BacktestOutput,
  BacktestRequest,
  SlippageModel,
  StrategyParamSchema,
} from '../types/quant.ts';
import { DualEquityChart } from './Charts.tsx';
import { BROKER_TARIFFS, getBrokerTariff } from '../engine/brokerTariffs.ts';

export interface StrategyMeta {
  id: number;
  code: string;
  name: string;
  hypothesisType: string;
  version: string;
  description: string;
  status: string;
  isClosed: boolean;
  closedReason: string | null;
  defaultParams: StrategyParamSchema;
  allowedDirections: string[];
}

export function BacktestLabView({
  strategies,
  onExperimentSaved,
}: {
  strategies: StrategyMeta[];
  onExperimentSaved: () => void;
}) {
  const { apiFetch } = useAuth();
  const [selectedCode, setSelectedCode] = useState<string>('H2');
  const currentStrat = strategies.find((s) => s.code === selectedCode) ?? strategies[0];

  const [params, setParams] = useState<StrategyParamSchema>({
    lookbackDays: 40,
    zScoreThreshold: 1.85,
    holdingDays: 5,
    minTurnoverRub: 500000000,
    benchmarkMode: 'equal_weight_basket',
    factorCode: 'AUTO_EXPORT',
    allowShort: true,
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
  const [fundingRateAnnualPct, setFundingRateAnnualPct] = useState(18.0);
  const [runWalkForward, setRunWalkForward] = useState(true);
  const [slippageModel, setSlippageModel] = useState<SlippageModel>('liquidity');
  const [slippageBps, setSlippageBps] = useState(3.0);
  const [notes, setNotes] = useState('');

  const handleSelectTariff = (id: string) => {
    setBrokerTariffId(id);
    const t = getBrokerTariff(id);
    setCommissionBuyBps(t.commissionBuyBps);
    setCommissionSellBps(t.commissionSellBps);
    setExchangeFeeBps(t.exchangeFeeBps);
    setFuturesContractFeeRub(t.futuresContractFeeRub);
  };

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warningPrompt, setWarningPrompt] = useState<{
    message: string;
    warningType: string;
  } | null>(null);
  const [result, setResult] = useState<BacktestOutput | null>(null);

  useEffect(() => {
    if (currentStrat) {
      setParams({
        lookbackDays: currentStrat.defaultParams.lookbackDays ?? 40,
        zScoreThreshold: currentStrat.defaultParams.zScoreThreshold ?? 1.8,
        holdingDays: currentStrat.defaultParams.holdingDays ?? 5,
        minTurnoverRub: currentStrat.defaultParams.minTurnoverRub ?? 500000000,
        benchmarkMode: currentStrat.defaultParams.benchmarkMode ?? 'equal_weight_basket',
        factorCode: currentStrat.defaultParams.factorCode ?? 'AUTO_EXPORT',
        bbPeriod: currentStrat.defaultParams.bbPeriod,
        bbStdDev: currentStrat.defaultParams.bbStdDev,
        turnoverRatioThreshold: currentStrat.defaultParams.turnoverRatioThreshold,
        consecutiveDays: currentStrat.defaultParams.consecutiveDays,
        allowShort: currentStrat.defaultParams.allowShort !== false,
        skipDividendCutoffDays: currentStrat.defaultParams.skipDividendCutoffDays ?? 2,
        useRegimeFilter: currentStrat.defaultParams.useRegimeFilter ?? false,
        maxRviThreshold: currentStrat.defaultParams.maxRviThreshold ?? 40,
      });
      setWarningPrompt(null);
      setError(null);
    }
  }, [selectedCode, currentStrat]);

  const executeBacktest = async (forceRerun = false) => {
    setRunning(true);
    setError(null);
    setWarningPrompt(null);

    const payload: BacktestRequest = {
      strategyCode: selectedCode,
      params,
      dateFrom,
      dateTo,
      trainEndDate,
      brokerTariffId,
      commissionBuyBps,
      commissionSellBps,
      exchangeFeeBps,
      futuresContractFeeRub,
      fundingRateAnnualPct,
      slippageModel,
      slippageBps,
      runWalkForward,
      forceRerunClosed: forceRerun,
      notes,
    };

    try {
      const res = await apiFetch<BacktestOutput>('/api/backtest/run', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setResult(res);
      onExperimentSaved();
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
    } finally {
      setRunning(false);
    }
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
          {strategies.map((s) => {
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

      {/* Parameter & Execution Configurator */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="max-w-2xl">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">{currentStrat?.name}</h3>
              {currentStrat?.isClosed && (
                <span className="inline-flex items-center gap-1 text-xs text-amber-800 font-medium">
                  <Lock className="w-3.5 h-3.5" /> Закрытая гипотеза
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600 mt-1">{currentStrat?.description}</p>
            {currentStrat?.closedReason && (
              <p className="text-xs text-amber-800 mt-1.5">{currentStrat.closedReason}</p>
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
                value={params.benchmarkMode ?? 'equal_weight_basket'}
                onChange={(e) =>
                  setParams({
                    ...params,
                    benchmarkMode: e.target.value as StrategyParamSchema['benchmarkMode'],
                  })
                }
                className="w-full border border-slate-300 rounded px-2 py-1.5 bg-white"
              >
                <option value="equal_weight_basket">Равновзвеш. корзина (LOO)</option>
                <option value="cap_weight_basket">Взвеш. по обороту (LOO)</option>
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
                <option value="GOLD">Золото + USD/RUB</option>
                <option value="PALLADIUM">Палладий (PA=F) + USD/RUB</option>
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
              <span>РЕПО шорт (% год.):</span>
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
                    ['Profit Factor', result.trainMetrics.profitFactor.toFixed(2), result.testMetrics.profitFactor.toFixed(2)],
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
              <h4 className="text-sm font-semibold text-slate-900 mb-3">
                Критерии подтверждения (раздел 7.4)
              </h4>
              <ul className="space-y-2.5 text-xs">
                {[
                  ['Положительное матожидание (нетто)', result.confirmationChecklist.positiveNetExpectancy],
                  ['Достаточное число сделок (≥ 40)', result.confirmationChecklist.sufficientTrades],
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
                  {result.costSensitivity.map((c) => (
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
                    <span className="text-slate-600">Deflated Sharpe Ratio (M={result.statisticalTests.multipleTestingTrials})</span>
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
                    <span className="text-slate-600">Monte Carlo Permutation p-value</span>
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
                    <span className="text-slate-600">Ср. плата за перенос/РЕПО</span>
                    <span className="font-mono tabular-nums text-slate-800">
                      {result.statisticalTests.avgFundingCostBps.toFixed(1)} б.п./сделка
                    </span>
                  </div>
                  <div className="flex justify-between py-1">
                    <span className="text-slate-600">Отсеяно (RVI / див. отсечка)</span>
                    <span className="font-mono tabular-nums text-slate-700">
                      {result.statisticalTests.regimeFilteredCount} сессий / {result.statisticalTests.dividendFilteredCount} сигналов
                    </span>
                  </div>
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

          {/* Yearly & Top Tickers */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Результаты по годам</h4>
              <table className="w-full text-xs font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-sans">
                    <th className="text-left py-1.5">Год</th>
                    <th className="text-right py-1.5">Сделок</th>
                    <th className="text-right py-1.5">Валовая</th>
                    <th className="text-right py-1.5">Чистая</th>
                    <th className="text-right py-1.5">Win Rate</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {result.yearlyBreakdown.map((y) => (
                    <tr key={y.year}>
                      <td className="py-1.5">{y.year}</td>
                      <td className="text-right">{y.tradesCount}</td>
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
                          {tr.secid} <span className="font-sans font-normal text-slate-600">· {tr.direction}</span>
                        </td>
                        <td className="py-1.5 text-slate-600 whitespace-nowrap">
                          {tr.entryDate} → {tr.exitDate}
                        </td>
                        <td className="text-right">{tr.grossReturnPct.toFixed(2)}%</td>
                        <td className="text-right text-slate-600">
                          {tr.entryCommissionBps.toFixed(1)} / {tr.exitCommissionBps.toFixed(1)} б.п.
                        </td>
                        <td className="text-right text-slate-600">
                          {tr.slippageBpsTotal.toFixed(1)} б.п.
                        </td>
                        <td className="text-right text-slate-600">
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
