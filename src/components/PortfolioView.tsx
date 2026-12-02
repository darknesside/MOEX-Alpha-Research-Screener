/**
 * @file Вкладка «Портфельный симулятор»: моделирование реального распределения капитала между
 * стратегиями с учётом лимитов концентрации, ликвидности ADV, Stop/Take и ставки ЦБ РФ.
 */
import React, { useEffect, useState } from 'react';
import { Play } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { FundingMode, PortfolioSimOutput, PortfolioSimRequest, StopLossTakeProfitMode } from '../types/quant.ts';
import { PortfolioEquityChart } from './Charts.tsx';
import { BROKER_TARIFFS, getBrokerTariff } from '../engine/brokerTariffs.ts';

interface SavedSimRow {
  id: number;
  name: string;
  initialCapitalRub: number;
  strategyCodes: string[];
  summaryMetrics: PortfolioSimOutput['summaryMetrics'];
  executedTradesCount: number;
  skippedDueToLiquidity: number;
  skippedDueToCapital: number;
  createdAt: string;
}

/** Компонент настройки параметров портфеля, запуска симуляции и просмотра истории запусков. */
export function PortfolioView() {
  const { apiFetch } = useAuth();
  const [name, setName] = useState('Мультистратегический портфель H1+H2+H7+H3');
  const [initialCapitalRub, setInitialCapitalRub] = useState(10_000_000);
  const [positionSizePct, setPositionSizePct] = useState(10);
  const [maxSingleStockPct, setMaxSingleStockPct] = useState(15);
  const [maxStrategyPct, setMaxStrategyPct] = useState(45);
  const [maxConcurrentPositions, setMaxConcurrentPositions] = useState(8);
  const [maxAdvParticipationPct, setMaxAdvParticipationPct] = useState(2.0);
  const initialTariff = getBrokerTariff('bcs_trader');
  const [brokerTariffId, setBrokerTariffId] = useState(initialTariff.id);
  const [commissionBuyBps, setCommissionBuyBps] = useState(initialTariff.commissionBuyBps);
  const [commissionSellBps, setCommissionSellBps] = useState(initialTariff.commissionSellBps);
  const [exchangeFeeBps, setExchangeFeeBps] = useState(initialTariff.exchangeFeeBps);
  const [commissionBps, setCommissionBps] = useState(
    Number(((initialTariff.commissionBuyBps + initialTariff.commissionSellBps) / 2 + initialTariff.exchangeFeeBps).toFixed(2))
  );
  const [slippageBps, setSlippageBps] = useState(3.0);
  const [fundingMode, setFundingMode] = useState<FundingMode>('cbr_dynamic');
  const [fundingRateAnnualPct, setFundingRateAnnualPct] = useState(18.0);
  const [brokerBorrowSpreadPct, setBrokerBorrowSpreadPct] = useState(2.5);
  const [skipDividendCutoffDays, setSkipDividendCutoffDays] = useState(2);
  const [useRegimeFilter, setUseRegimeFilter] = useState(false);
  const [maxRviThreshold, setMaxRviThreshold] = useState(40);
  const [stopLossMode, setStopLossMode] = useState<StopLossTakeProfitMode>('none');
  const [stopLossValue, setStopLossValue] = useState(2.0);
  const [takeProfitMode, setTakeProfitMode] = useState<StopLossTakeProfitMode>('none');
  const [takeProfitValue, setTakeProfitValue] = useState(3.0);
  const [maxAtrPct, setMaxAtrPct] = useState(0);
  const [volatilitySizing, setVolatilitySizing] = useState(false);
  const [selectedStrategies, setSelectedStrategies] = useState<string[]>(['H2', 'H7', 'H3', 'H1']);
  const [dateFrom, setDateFrom] = useState('2022-01-03');
  const [dateTo, setDateTo] = useState('2026-12-01');

  const handleSelectTariff = (id: string) => {
    setBrokerTariffId(id);
    const t = getBrokerTariff(id);
    setCommissionBuyBps(t.commissionBuyBps);
    setCommissionSellBps(t.commissionSellBps);
    setExchangeFeeBps(t.exchangeFeeBps);
    setCommissionBps(Number(((t.commissionBuyBps + t.commissionSellBps) / 2 + t.exchangeFeeBps).toFixed(2)));
  };

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PortfolioSimOutput | null>(null);
  const [history, setHistory] = useState<SavedSimRow[]>([]);

  const loadHistory = async () => {
    try {
      const rows = await apiFetch<SavedSimRow[]>('/api/portfolio/simulations');
      setHistory(rows);
    } catch {
      // ignore initial empty load errors
    }
  };

  useEffect(() => {
    loadHistory();
  }, []);

  const toggleStrategy = (code: string) => {
    setSelectedStrategies((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const runSim = async () => {
    setRunning(true);
    setError(null);
    const payload: PortfolioSimRequest = {
      name,
      initialCapitalRub,
      positionSizePct,
      maxSingleStockPct,
      maxStrategyPct,
      maxConcurrentPositions,
      maxAdvParticipationPct,
      brokerTariffId,
      commissionBps,
      commissionBuyBps,
      commissionSellBps,
      exchangeFeeBps,
      fundingMode,
      fundingRateAnnualPct,
      brokerBorrowSpreadPct,
      skipDividendCutoffDays,
      useRegimeFilter,
      maxRviThreshold,
      stopLossMode,
      stopLossValue,
      takeProfitMode,
      takeProfitValue,
      ...(maxAtrPct > 0 ? { maxAtrPct } : {}),
      volatilitySizing,
      slippageBps,
      strategyCodes: selectedStrategies,
      dateFrom,
      dateTo,
    };

    try {
      const res = await apiFetch<PortfolioSimOutput>('/api/portfolio/simulate', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setResult(res);
      await loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка моделирования');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Portfolio Simulator — Моделирование капитала и ограничений
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Совместное исполнение сигналов нескольких стратегий с учётом лимитов концентрации, маржинальных требований, остатка кэша и ликвидности стакана.
            </p>
          </div>
          <button
            type="button"
            onClick={runSim}
            disabled={running || selectedStrategies.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {running ? 'Моделирование...' : 'Смоделировать портфель'}
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
          <label className="col-span-2">
            <span className="text-slate-600 block mb-1">Название симуляции</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Начальный капитал (₽)</span>
            <input
              type="number"
              step={500000}
              value={initialCapitalRub}
              onChange={(e) => setInitialCapitalRub(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Размер позиции (% капитала)</span>
            <input
              type="number"
              min={2}
              max={50}
              value={positionSizePct}
              onChange={(e) => setPositionSizePct(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Макс. доля 1 бумаги (%)</span>
            <input
              type="number"
              min={5}
              max={50}
              value={maxSingleStockPct}
              onChange={(e) => setMaxSingleStockPct(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Макс. доля 1 стратегии (%)</span>
            <input
              type="number"
              min={10}
              max={100}
              value={maxStrategyPct}
              onChange={(e) => setMaxStrategyPct(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Макс. одновременных позиций</span>
            <input
              type="number"
              min={1}
              max={30}
              value={maxConcurrentPositions}
              onChange={(e) => setMaxConcurrentPositions(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-600 block mb-1">Лимит от оборота ADV (%)</span>
            <input
              type="number"
              step={0.5}
              min={0.2}
              max={10}
              value={maxAdvParticipationPct}
              onChange={(e) => setMaxAdvParticipationPct(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>
        </div>

        <div className="pt-3 border-t border-slate-100 space-y-3 text-xs">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-end">
            <label>
              <span className="text-slate-600 block mb-1">Брокер и тариф</span>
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
              <span>Покупка {commissionBuyBps} / Продажа {commissionSellBps} + Биржа {exchangeFeeBps} б.п.</span>
              {' · '}
              <span>{getBrokerTariff(brokerTariffId).description}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-slate-500">Включённые стратегии:</span>
              {['H2', 'H7', 'H3', 'H1', 'H4'].map((code) => (
                <label key={code} className="inline-flex items-center gap-1.5 cursor-pointer font-mono">
                  <input
                    type="checkbox"
                    checked={selectedStrategies.includes(code)}
                    onChange={() => toggleStrategy(code)}
                  />
                  {code}
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono">
              <span className="font-sans text-slate-500">Покупка / Прод. / Биржа / Скольж. (б.п.):</span>
              <input
                type="number"
                step="0.05"
                value={commissionBuyBps}
                onChange={(e) => setCommissionBuyBps(Number(e.target.value))}
                className="w-16 border border-slate-300 rounded px-2 py-1"
                title="Комиссия покупки, б.п."
              />
              <input
                type="number"
                step="0.05"
                value={commissionSellBps}
                onChange={(e) => setCommissionSellBps(Number(e.target.value))}
                className="w-16 border border-slate-300 rounded px-2 py-1"
                title="Комиссия продажи, б.п."
              />
              <input
                type="number"
                step="0.1"
                value={exchangeFeeBps}
                onChange={(e) => setExchangeFeeBps(Number(e.target.value))}
                className="w-14 border border-slate-300 rounded px-2 py-1"
                title="Биржевой сбор, б.п."
              />
              <input
                type="number"
                step="0.5"
                value={slippageBps}
                onChange={(e) => setSlippageBps(Number(e.target.value))}
                className="w-14 border border-slate-300 rounded px-2 py-1"
                title="Проскальзывание, б.п."
              />
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1"
              />
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700 pt-1">
            <label className="inline-flex items-center gap-2">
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
              <label className="inline-flex items-center gap-2">
                <span>Спред брокера (%):</span>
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
              <label className="inline-flex items-center gap-2">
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
            <label className="inline-flex items-center gap-2">
              <span>Stop-Loss:</span>
              <select
                value={stopLossMode}
                onChange={(e) => setStopLossMode(e.target.value as StopLossTakeProfitMode)}
                className="border border-slate-300 rounded px-1.5 py-1 bg-white"
              >
                <option value="none">Выкл.</option>
                <option value="atr">× ATR(14)</option>
                <option value="pct">%</option>
              </select>
              {stopLossMode !== 'none' && (
                <input
                  type="number"
                  step="0.25"
                  min={0.25}
                  max={25}
                  value={stopLossValue}
                  onChange={(e) => setStopLossValue(Number(e.target.value))}
                  className="w-14 border border-slate-300 rounded px-1.5 py-1 font-mono"
                />
              )}
            </label>
            <label className="inline-flex items-center gap-2">
              <span>Take-Profit:</span>
              <select
                value={takeProfitMode}
                onChange={(e) => setTakeProfitMode(e.target.value as StopLossTakeProfitMode)}
                className="border border-slate-300 rounded px-1.5 py-1 bg-white"
              >
                <option value="none">Выкл.</option>
                <option value="atr">× ATR(14)</option>
                <option value="pct">%</option>
              </select>
              {takeProfitMode !== 'none' && (
                <input
                  type="number"
                  step="0.25"
                  min={0.25}
                  max={40}
                  value={takeProfitValue}
                  onChange={(e) => setTakeProfitValue(Number(e.target.value))}
                  className="w-14 border border-slate-300 rounded px-1.5 py-1 font-mono"
                />
              )}
            </label>
            <label className="inline-flex items-center gap-2">
              <span>Макс. ATR %:</span>
              <input
                type="number"
                step="0.5"
                min={0}
                max={20}
                value={maxAtrPct}
                onChange={(e) => setMaxAtrPct(Number(e.target.value))}
                className="w-14 border border-slate-300 rounded px-2 py-1 font-mono"
                title="0 = без ограничения"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={volatilitySizing}
                onChange={(e) => setVolatilitySizing(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>1/ATR-сайзинг</span>
            </label>
            <label className="inline-flex items-center gap-2">
              <span>Див. отсечка (дн.):</span>
              <input
                type="number"
                min={0}
                max={15}
                value={skipDividendCutoffDays}
                onChange={(e) => setSkipDividendCutoffDays(Number(e.target.value))}
                className="w-14 border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={useRegimeFilter}
                onChange={(e) => setUseRegimeFilter(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>RVI ≤</span>
              <input
                type="number"
                min={15}
                max={100}
                value={maxRviThreshold}
                onChange={(e) => setMaxRviThreshold(Number(e.target.value))}
                className="w-14 border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
          </div>
        </div>

        {error && (
          <div className="p-3 border border-red-200 bg-red-50 text-red-800 text-xs rounded-md">
            {error}
          </div>
        )}
      </div>

      {result && (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-md grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs text-slate-500">Итоговый капитал</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                {(result.summaryMetrics.finalCapitalRub / 1e6).toFixed(2)} млн ₽
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Чистая доходность: {result.summaryMetrics.totalNetReturnPct >= 0 ? '+' : ''}
                {result.summaryMetrics.totalNetReturnPct.toFixed(2)}% (CAGR {result.summaryMetrics.cagrPct.toFixed(1)}%)
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Риск и просадка</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                Sharpe {result.summaryMetrics.sharpeRatio.toFixed(2)}
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Max DD {result.summaryMetrics.maxDrawdownPct.toFixed(2)}% · Sortino {result.summaryMetrics.sortinoRatio.toFixed(2)}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Загрузка капитала и маржа</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                {result.summaryMetrics.avgCapitalUtilizationPct.toFixed(1)}%
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Макс. маржа (Short/Pair): {result.summaryMetrics.maxMarginUsedPct.toFixed(1)}%
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Сделки и фильтры ограничений</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                {result.executedTradesCount} исполнено
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Отклон.: лимит {result.skippedDueToRiskLimit} · кэш {result.skippedDueToCapital} · ADV {result.skippedDueToLiquidity}
              </div>
            </div>
          </div>

          <PortfolioEquityChart points={result.equityCurve} />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Вклад стратегий в портфель</h4>
              <table className="w-full text-xs font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-sans">
                    <th className="text-left py-1.5">Стратегия</th>
                    <th className="text-right py-1.5">Сделок</th>
                    <th className="text-right py-1.5">Чистый PnL (₽)</th>
                    <th className="text-right py-1.5">Вклад</th>
                    <th className="text-right py-1.5">Win Rate</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {result.strategyAttribution.map((a) => (
                    <tr key={a.strategyCode}>
                      <td className="py-1.5 font-semibold text-slate-900">{a.strategyCode}</td>
                      <td className="text-right">{a.tradesCount}</td>
                      <td
                        className={`text-right ${
                          a.netPnlRub >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {a.netPnlRub.toLocaleString('ru-RU')}
                      </td>
                      <td className="text-right">{a.contributionPct.toFixed(2)}%</td>
                      <td className="text-right">{a.winRatePct.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white border border-slate-200 rounded-md p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">Издержки исполнения за период</h4>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between py-1.5 border-b border-slate-100">
                  <span className="text-slate-600">Совокупные брокерские комиссии</span>
                  <span className="font-mono tabular-nums text-slate-900">
                    {result.summaryMetrics.totalCommissionsRub.toLocaleString('ru-RU')} ₽
                  </span>
                </div>
                <div className="flex justify-between py-1.5 border-b border-slate-100">
                  <span className="text-slate-600">Совокупное проскальзывание</span>
                  <span className="font-mono tabular-nums text-slate-900">
                    {result.summaryMetrics.totalSlippageRub.toLocaleString('ru-RU')} ₽
                  </span>
                </div>
                <div className="flex justify-between py-1.5 border-b border-slate-100">
                  <span className="text-slate-600">Совокупная плата за перенос/РЕПО</span>
                  <span className="font-mono tabular-nums text-slate-900">
                    {(result.summaryMetrics.totalFundingRub ?? 0).toLocaleString('ru-RU')} ₽
                  </span>
                </div>
                <div className="flex justify-between py-1.5">
                  <span className="text-slate-600">Суммарная нагрузка издержек</span>
                  <span className="font-mono tabular-nums font-semibold text-slate-900">
                    {(
                      result.summaryMetrics.totalCommissionsRub +
                      result.summaryMetrics.totalSlippageRub +
                      (result.summaryMetrics.totalFundingRub ?? 0)
                    ).toLocaleString('ru-RU')}{' '}
                    ₽
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {history.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-md p-4">
          <h4 className="text-sm font-semibold text-slate-900 mb-3">Сохранённые симуляции портфеля</h4>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="text-left py-2">Название</th>
                  <th className="text-left py-2">Стратегии</th>
                  <th className="text-right py-2">Капитал</th>
                  <th className="text-right py-2">Чистая дох.</th>
                  <th className="text-right py-2">Sharpe</th>
                  <th className="text-right py-2">Max DD</th>
                  <th className="text-right py-2">Сделок</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {history.map((h) => (
                  <tr key={h.id}>
                    <td className="py-2 font-sans text-slate-900">{h.name}</td>
                    <td className="py-2 text-slate-600">{h.strategyCodes.join(', ')}</td>
                    <td className="text-right">{(h.initialCapitalRub / 1e6).toFixed(1)}M ₽</td>
                    <td
                      className={`text-right font-semibold ${
                        h.summaryMetrics.totalNetReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {h.summaryMetrics.totalNetReturnPct.toFixed(2)}%
                    </td>
                    <td className="text-right">{h.summaryMetrics.sharpeRatio.toFixed(2)}</td>
                    <td className="text-right">{h.summaryMetrics.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="text-right">{h.executedTradesCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
