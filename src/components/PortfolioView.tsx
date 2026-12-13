/**
 * @file Вкладка «Портфельный симулятор»: моделирование реального распределения капитала между
 * стратегиями с учётом лимитов концентрации, ликвидности ADV, Stop/Take и ставки ЦБ РФ.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Download, Play, Search } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';
import {
  FundingMode,
  PortfolioSimOutput,
  PortfolioSimRequest,
  PortfolioTradeExitReason,
  PortfolioTradeRecord,
  StopLossTakeProfitMode,
} from '../types/quant.ts';
import { PortfolioEquityChart } from './Charts.tsx';
import { BROKER_TARIFFS, getBrokerTariff } from '../engine/brokerTariffs.ts';

interface SavedSimRow {
  id: number;
  name: string;
  initialCapitalRub: number;
  positionSizePct: number;
  maxSingleStockPct: number;
  maxStrategyPct: number;
  maxConcurrentPositions: number;
  commissionBps: number;
  slippageBps: number;
  strategyCodes: string[];
  dateFrom: string;
  dateTo: string;
  configJson?: PortfolioSimRequest | null;
  tradesJson?: PortfolioTradeRecord[] | null;
  equityCurve?: PortfolioSimOutput['equityCurve'];
  strategyAttribution?: PortfolioSimOutput['strategyAttribution'];
  summaryMetrics: PortfolioSimOutput['summaryMetrics'];
  executedTradesCount: number;
  skippedDueToLiquidity: number;
  skippedDueToCapital: number;
  skippedDueToRiskLimit?: number;
  openTradesCount?: number;
  createdAt: string;
}

const EXIT_REASON_LABELS: Record<PortfolioTradeExitReason, string> = {
  HOLDING_EXPIRY: 'Истечение срока',
  STOP_LOSS: 'Stop-Loss',
  TAKE_PROFIT: 'Take-Profit',
  GAP_STOP: 'Гэп-стоп',
  GAP_TAKE: 'Гэп-тейк',
  CONTRACT_ROLL: 'Смена квартального контракта',
  MEAN_REVERSION_SLOWDOWN: 'Замедление возврата к среднему',
  OPEN_AT_END: 'Открыта на конец',
};

/** Компонент настройки параметров портфеля, запуска симуляции и просмотра истории запусков. */
export function PortfolioView() {
  const { apiFetch } = useApi();
  const [name, setName] = useState('Мультистратегический портфель H1+H2+H7+H3');
  const [initialCapitalRub, setInitialCapitalRub] = useState(10_000_000);
  const [positionSizePct, setPositionSizePct] = useState(10);
  const [maxSingleStockPct, setMaxSingleStockPct] = useState(15);
  const [maxStrategyPct, setMaxStrategyPct] = useState(45);
  const [maxConcurrentPositions, setMaxConcurrentPositions] = useState(8);
  const [maxAdvParticipationPct, setMaxAdvParticipationPct] = useState(2.0);
  const [maxGrossExposurePct, setMaxGrossExposurePct] = useState(100);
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

  const [tradeSearch, setTradeSearch] = useState('');
  const [tradeStratFilter, setTradeStratFilter] = useState('ALL');
  const [tradeOutcomeFilter, setTradeOutcomeFilter] = useState<'ALL' | 'PROFIT' | 'LOSS' | 'OPEN'>('ALL');
  const [tradeSort, setTradeSort] = useState<'entry_desc' | 'entry_asc' | 'pnl_desc' | 'pnl_asc'>('entry_desc');
  const [visibleTradesLimit, setVisibleTradesLimit] = useState(50);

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

  const runSim = async (overridePayload?: PortfolioSimRequest) => {
    setRunning(true);
    setError(null);
    const tariff = getBrokerTariff(brokerTariffId);
    const payload: PortfolioSimRequest = overridePayload ?? {
      name,
      initialCapitalRub,
      positionSizePct,
      maxSingleStockPct,
      maxStrategyPct,
      maxConcurrentPositions,
      maxAdvParticipationPct,
      maxGrossExposurePct,
      brokerTariffId,
      commissionBps,
      commissionBuyBps,
      commissionSellBps,
      exchangeFeeBps,
      futuresContractFeeRub: tariff.futuresContractFeeRub,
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
      setVisibleTradesLimit(50);
      await loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка моделирования');
    } finally {
      setRunning(false);
    }
  };

  const openSavedSim = async (row: SavedSimRow) => {
    const cfg = row.configJson;
    setName(row.name);
    setInitialCapitalRub(row.initialCapitalRub);
    setPositionSizePct(row.positionSizePct);
    setMaxSingleStockPct(row.maxSingleStockPct);
    setMaxStrategyPct(row.maxStrategyPct);
    setMaxConcurrentPositions(row.maxConcurrentPositions);
    setCommissionBps(row.commissionBps);
    setSlippageBps(row.slippageBps);
    setSelectedStrategies(row.strategyCodes);
    setDateFrom(row.dateFrom);
    setDateTo(row.dateTo);

    if (cfg) {
      if (cfg.brokerTariffId) setBrokerTariffId(cfg.brokerTariffId);
      setCommissionBuyBps(cfg.commissionBuyBps ?? row.commissionBps);
      setCommissionSellBps(cfg.commissionSellBps ?? row.commissionBps);
      setExchangeFeeBps(cfg.exchangeFeeBps ?? 0);
      if (cfg.maxAdvParticipationPct !== undefined) setMaxAdvParticipationPct(cfg.maxAdvParticipationPct);
      setMaxGrossExposurePct(cfg.maxGrossExposurePct ?? 100);
      if (cfg.fundingMode) setFundingMode(cfg.fundingMode);
      if (cfg.fundingRateAnnualPct !== undefined) setFundingRateAnnualPct(cfg.fundingRateAnnualPct);
      if (cfg.brokerBorrowSpreadPct !== undefined) setBrokerBorrowSpreadPct(cfg.brokerBorrowSpreadPct);
      if (cfg.skipDividendCutoffDays !== undefined) setSkipDividendCutoffDays(cfg.skipDividendCutoffDays);
      if (cfg.useRegimeFilter !== undefined) setUseRegimeFilter(cfg.useRegimeFilter);
      if (cfg.maxRviThreshold !== undefined) setMaxRviThreshold(cfg.maxRviThreshold);
      if (cfg.stopLossMode) setStopLossMode(cfg.stopLossMode);
      if (cfg.stopLossValue !== undefined) setStopLossValue(cfg.stopLossValue);
      if (cfg.takeProfitMode) setTakeProfitMode(cfg.takeProfitMode);
      if (cfg.takeProfitValue !== undefined) setTakeProfitValue(cfg.takeProfitValue);
      setMaxAtrPct(cfg.maxAtrPct ?? 0);
      setVolatilitySizing(Boolean(cfg.volatilitySizing));
    } else {
      setCommissionBuyBps(row.commissionBps);
      setCommissionSellBps(row.commissionBps);
      setExchangeFeeBps(0);
    }

    const fallbackCfg: PortfolioSimRequest = {
      name: row.name,
      initialCapitalRub: row.initialCapitalRub,
      positionSizePct: row.positionSizePct,
      maxSingleStockPct: row.maxSingleStockPct,
      maxStrategyPct: row.maxStrategyPct,
      maxConcurrentPositions: row.maxConcurrentPositions,
      maxAdvParticipationPct,
      maxGrossExposurePct: cfg?.maxGrossExposurePct ?? 100,
      commissionBps: row.commissionBps,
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
      slippageBps: row.slippageBps,
      strategyCodes: row.strategyCodes,
      dateFrom: row.dateFrom,
      dateTo: row.dateTo,
    };

    if (Array.isArray(row.tradesJson) && Array.isArray(row.equityCurve) && row.equityCurve.length > 0) {
      setError(null);
      setVisibleTradesLimit(50);
      setResult({
        id: row.id,
        name: row.name,
        config: cfg ?? fallbackCfg,
        equityCurve: row.equityCurve,
        strategyAttribution: row.strategyAttribution ?? [],
        trades: row.tradesJson,
        openTradesCount: row.openTradesCount ?? row.tradesJson.filter((t) => t.status === 'OPEN').length,
        summaryMetrics: row.summaryMetrics,
        executedTradesCount: row.executedTradesCount,
        skippedDueToLiquidity: row.skippedDueToLiquidity,
        skippedDueToCapital: row.skippedDueToCapital,
        skippedDueToRiskLimit: row.skippedDueToRiskLimit ?? 0,
      });
      return;
    }

    await runSim(cfg ?? fallbackCfg);
  };

  const filteredTrades = useMemo<PortfolioTradeRecord[]>(() => {
    if (!result?.trades) return [];
    const q = tradeSearch.trim().toUpperCase();
    const list = result.trades.filter((t) => {
      if (
        q &&
        !t.secid.toUpperCase().includes(q) &&
        !(t.pairSecid ?? '').toUpperCase().includes(q)
      ) {
        return false;
      }
      if (tradeStratFilter !== 'ALL' && t.strategyCode !== tradeStratFilter) return false;
      if (tradeOutcomeFilter === 'PROFIT' && (t.status !== 'CLOSED' || t.netPnlRub === null || t.netPnlRub <= 0)) return false;
      if (tradeOutcomeFilter === 'LOSS' && (t.status !== 'CLOSED' || t.netPnlRub === null || t.netPnlRub >= 0)) return false;
      if (tradeOutcomeFilter === 'OPEN' && t.status !== 'OPEN') return false;
      return true;
    });

    return [...list].sort((a, b) => {
      if (tradeSort === 'entry_asc') return a.entryDate.localeCompare(b.entryDate) || a.id - b.id;
      if (tradeSort === 'pnl_desc') {
        if (a.netPnlRub === null) return b.netPnlRub === null ? 0 : 1;
        if (b.netPnlRub === null) return -1;
        return b.netPnlRub - a.netPnlRub;
      }
      if (tradeSort === 'pnl_asc') {
        if (a.netPnlRub === null) return b.netPnlRub === null ? 0 : 1;
        if (b.netPnlRub === null) return -1;
        return a.netPnlRub - b.netPnlRub;
      }
      return b.entryDate.localeCompare(a.entryDate) || b.id - a.id;
    });
  }, [result, tradeSearch, tradeStratFilter, tradeOutcomeFilter, tradeSort]);

  const handleExportTradesCsv = () => {
    if (!filteredTrades.length) return;
    const headers = [
      'ID',
      'Стратегия',
      'Тикер',
      'Пара',
      'Направление',
      'Сигнал',
      'Вход',
      'Выход',
      'Сессий',
      'Цена входа',
      'Цена выхода',
      'Объем RUB',
      'Валовый PnL RUB',
      'Комиссия RUB',
      'Проскальзывание RUB',
      'Фондирование RUB',
      'Чистый PnL RUB',
      'Чистая дох. %',
      'Причина выхода',
      'Статус',
    ];
    const escapeCsv = (val: string | number | null) => {
      const str = val === null ? '' : String(val);
      return `"${str.replace(/"/g, '""')}"`;
    };
    const rows = filteredTrades.map((t) =>
      [
        t.id,
        t.strategyCode,
        t.secid,
        t.pairSecid ?? '',
        t.direction,
        t.signalDate,
        t.entryDate,
        t.exitDate,
        t.holdingDays,
        t.entryPrice.toFixed(2),
        t.exitPrice.toFixed(2),
        t.notionalRub,
        t.grossPnlRub,
        t.commissionRub,
        t.slippageRub,
        t.fundingCostRub,
        t.netPnlRub,
        t.netReturnPct === null ? null : t.netReturnPct.toFixed(2),
        EXIT_REASON_LABELS[t.exitReason] ?? t.exitReason,
        t.status,
      ]
        .map(escapeCsv)
        .join(';')
    );
    const csv = '\uFEFF' + [headers.map(escapeCsv).join(';'), ...rows].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `portfolio_trades_${dateFrom}_${dateTo}.csv`;
    a.click();
    URL.revokeObjectURL(url);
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
            onClick={() => runSim()}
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
            <span className="text-slate-600 block mb-1">Макс. валовая экспозиция (% капитала)</span>
            <input type="number" step={5} min={10} max={100} value={maxGrossExposurePct}
              onChange={(e) => setMaxGrossExposurePct(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
              title="Сумма абсолютных номиналов всех открытых позиций; для H1 учитываются акции и фьючерсы. Плечо выше 100% пока отключено." />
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
                title="Базовое проскальзывание на сторону; фактическое значение корректируется по среднему обороту инструмента по liquidity-модели."
              />
              <span className="text-[10px] text-slate-500" title="Портфельный симулятор и BacktestLab используют liquidity-модель, зависящую от среднего оборота за последние 20 сессий.">
                база liquidity-модели на сторону
              </span>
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
              <div className="text-xs text-slate-500">Итоговый капитал (MTM)</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                {(result.summaryMetrics.finalCapitalRub / 1e6).toFixed(2)} млн ₽
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Чистая: {result.summaryMetrics.totalNetReturnPct >= 0 ? '+' : ''}
                {result.summaryMetrics.totalNetReturnPct.toFixed(2)}% · CAGR {result.summaryMetrics.cagrPct.toFixed(1)}%
                {result.summaryMetrics.benchmarkReturnPct !== undefined
                  ? ` · IMOEX ${result.summaryMetrics.benchmarkReturnPct >= 0 ? '+' : ''}${result.summaryMetrics.benchmarkReturnPct.toFixed(1)}%`
                  : ''}
              </div>
              {result.summaryMetrics.liquidationCapitalRub !== undefined &&
                (result.openTradesCount ?? 0) > 0 && (
                  <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                    Ликвидац.: {(result.summaryMetrics.liquidationCapitalRub / 1e6).toFixed(2)} млн ₽ (
                    {(result.summaryMetrics.liquidationNetReturnPct ?? 0) >= 0 ? '+' : ''}
                    {(result.summaryMetrics.liquidationNetReturnPct ?? 0).toFixed(2)}%, закрытие ~
                    {(result.summaryMetrics.estimatedLiquidationCostRub ?? 0).toLocaleString('ru-RU')} ₽)
                  </div>
                )}
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Риск, Alpha и Beta</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                Sharpe (excess) {typeof result.summaryMetrics.sharpeRatio === 'number'
                  ? result.summaryMetrics.sharpeRatio.toFixed(2)
                  : 'Н/Д'}
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Max DD {result.summaryMetrics.maxDrawdownPct.toFixed(2)}% · Sortino (excess) {typeof result.summaryMetrics.sortinoRatio === 'number'
                  ? result.summaryMetrics.sortinoRatio.toFixed(2)
                  : 'Н/Д'}
                {result.summaryMetrics.alphaMethod === 'jensen_capm_daily_annualized' &&
                typeof result.summaryMetrics.alphaPct === 'number' &&
                typeof result.summaryMetrics.beta === 'number'
                  ? ` · α CAPM ${result.summaryMetrics.alphaPct >= 0 ? '+' : ''}${result.summaryMetrics.alphaPct.toFixed(1)}% год. · β ${result.summaryMetrics.beta.toFixed(2)}`
                  : ''}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Загрузка капитала и маржа</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                {result.summaryMetrics.avgCapitalUtilizationPct.toFixed(1)}%
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                Макс. валовая экспозиция: {(result.summaryMetrics.maxGrossExposurePct ?? 0).toFixed(1)}% · Макс. маржа: {result.summaryMetrics.maxMarginUsedPct.toFixed(1)}%
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Сделки и фильтры ограничений</div>
              <div className="mt-1 font-mono tabular-nums text-xl font-semibold text-slate-900">
                {result.executedTradesCount} исполнено
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                {result.openTradesCount ? `открытых ${result.openTradesCount} · ` : ''}
                откл.: лимит {result.skippedDueToRiskLimit} · кэш {result.skippedDueToCapital} · ADV{' '}
                {result.skippedDueToLiquidity}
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
          <div className="bg-white border border-slate-200 rounded-md p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-slate-900">
                  Журнал сделок симуляции портфеля
                </h4>
                <p className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
                  Показано {Math.min(visibleTradesLimit, filteredTrades.length)} из {filteredTrades.length}{' '}
                  (всего в симуляции: {result.trades?.length ?? result.executedTradesCount}
                  {result.openTradesCount ? `, открытых на ${dateTo}: ${result.openTradesCount}` : ''})
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={tradeSearch}
                    onChange={(e) => {
                      setTradeSearch(e.target.value);
                      setVisibleTradesLimit(50);
                    }}
                    placeholder="Тикер или пара..."
                    className="pl-8 pr-2.5 py-1.5 border border-slate-300 rounded w-36 bg-white"
                  />
                </label>

                <select
                  value={tradeStratFilter}
                  onChange={(e) => {
                    setTradeStratFilter(e.target.value);
                    setVisibleTradesLimit(50);
                  }}
                  className="border border-slate-300 rounded px-2.5 py-1.5 bg-white"
                >
                  <option value="ALL">Все стратегии</option>
                  {result.strategyAttribution.map((s) => (
                    <option key={s.strategyCode} value={s.strategyCode}>
                      {s.strategyCode} ({s.tradesCount})
                    </option>
                  ))}
                </select>

                <select
                  value={tradeOutcomeFilter}
                  onChange={(e) => {
                    setTradeOutcomeFilter(e.target.value as 'ALL' | 'PROFIT' | 'LOSS' | 'OPEN');
                    setVisibleTradesLimit(50);
                  }}
                  className="border border-slate-300 rounded px-2.5 py-1.5 bg-white"
                >
                  <option value="ALL">Все сделки</option>
                  <option value="PROFIT">Прибыльные</option>
                  <option value="LOSS">Убыточные</option>
                  <option value="OPEN">Открытые на конец</option>
                </select>

                <select
                  value={tradeSort}
                  onChange={(e) =>
                    setTradeSort(e.target.value as 'entry_desc' | 'entry_asc' | 'pnl_desc' | 'pnl_asc')
                  }
                  className="border border-slate-300 rounded px-2.5 py-1.5 bg-white"
                >
                  <option value="entry_desc">Сначала новые</option>
                  <option value="entry_asc">Сначала ранние</option>
                  <option value="pnl_desc">Макс. прибыль (₽)</option>
                  <option value="pnl_asc">Макс. убыток (₽)</option>
                </select>

                <button
                  type="button"
                  onClick={handleExportTradesCsv}
                  disabled={filteredTrades.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 bg-white text-slate-800 rounded hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  CSV
                </button>
              </div>
            </div>

            {filteredTrades.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded">
                По выбранным фильтрам сделок не найдено.
              </div>
            ) : (
              <>
                <div className="overflow-x-auto max-h-[520px] overflow-y-auto border border-slate-200 rounded">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="text-left py-2 px-3 font-medium">#</th>
                        <th className="text-left py-2 px-3 font-medium">Инструмент</th>
                        <th className="text-left py-2 px-3 font-medium">Страт. / Напр.</th>
                        <th className="text-left py-2 px-3 font-medium">Вход → Выход</th>
                        <th className="text-right py-2 px-3 font-medium">Цены (вх / вых)</th>
                        <th className="text-right py-2 px-3 font-medium">Объём (₽)</th>
                        <th className="text-right py-2 px-3 font-medium">Издержки (₽)</th>
                        <th className="text-right py-2 px-3 font-medium">Чистый PnL (₽ / %)</th>
                        <th className="text-left py-2 px-3 font-medium">Завершение</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {filteredTrades.slice(0, visibleTradesLimit).map((t) => {
                        const totalCostsRub = t.commissionRub + t.slippageRub + t.fundingCostRub;
                        return (
                          <tr key={t.id} className="hover:bg-slate-50/80">
                            <td className="py-2 px-3 text-slate-400">{t.id}</td>
                            <td className="py-2 px-3 font-semibold text-slate-900 whitespace-nowrap">
                              {t.secid}
                              {t.pairSecid ? (
                                <span className="font-normal text-slate-500"> / {t.pairSecid}</span>
                              ) : null}
                            </td>
                            <td className="py-2 px-3 font-sans whitespace-nowrap">
                              <span className="font-mono font-semibold text-slate-800">
                                {t.strategyCode}
                              </span>
                              <span className="text-slate-400"> · </span>
                              <span
                                className={
                                  t.direction === 'Long'
                                    ? 'text-emerald-700'
                                    : t.direction === 'Short'
                                    ? 'text-rose-700'
                                    : 'text-blue-700'
                                }
                              >
                                {t.direction}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                              {t.entryDate} → {t.exitDate}
                              <span className="text-slate-400"> ({t.holdingDays}с)</span>
                            </td>
                            <td className="py-2 px-3 text-right whitespace-nowrap text-slate-700">
                              {t.entryPrice.toFixed(2)} / {t.exitPrice.toFixed(2)}
                            </td>
                            <td className="py-2 px-3 text-right text-slate-800">
                              {t.notionalRub.toLocaleString('ru-RU')}
                            </td>
                            <td
                              className="py-2 px-3 text-right text-slate-600"
                              title={`Комиссия ${t.commissionRub} ₽ · Скольжение ${t.slippageRub} ₽ · РЕПО ${t.fundingCostRub} ₽`}
                            >
                              {totalCostsRub.toLocaleString('ru-RU')}
                            </td>
                            <td
                              className={`py-2 px-3 text-right font-semibold whitespace-nowrap ${
                                t.netPnlRub === null || t.netReturnPct === null
                                  ? 'text-amber-700'
                                  : t.netPnlRub >= 0 ? 'text-emerald-700' : 'text-rose-700'
                              }`}
                            >
                              {t.netPnlRub === null || t.netReturnPct === null
                                ? 'Н/Д — PnL не подтверждён'
                                : `${t.netPnlRub >= 0 ? '+' : ''}${t.netPnlRub.toLocaleString('ru-RU')} ₽ (${t.netReturnPct >= 0 ? '+' : ''}${t.netReturnPct.toFixed(2)}%)`}
                            </td>
                            <td className="py-2 px-3 font-sans whitespace-nowrap">
                              <span
                                className={
                                  t.status === 'OPEN'
                                    ? 'text-blue-700 font-medium'
                                    : t.exitReason === 'STOP_LOSS' || t.exitReason === 'GAP_STOP'
                                    ? 'text-rose-700'
                                    : t.exitReason === 'TAKE_PROFIT' || t.exitReason === 'GAP_TAKE'
                                    ? 'text-emerald-700'
                                    : 'text-slate-600'
                                }
                              >
                                {EXIT_REASON_LABELS[t.exitReason] ?? t.exitReason}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {filteredTrades.length > visibleTradesLimit && (
                  <div className="flex items-center justify-center gap-3 pt-1 text-xs">
                    <button
                      type="button"
                      onClick={() => setVisibleTradesLimit((n) => n + 100)}
                      className="px-3.5 py-1.5 border border-slate-300 bg-white text-slate-800 rounded hover:bg-slate-50"
                    >
                      Показать ещё 100
                    </button>
                    <button
                      type="button"
                      onClick={() => setVisibleTradesLimit(filteredTrades.length)}
                      className="px-3.5 py-1.5 text-slate-600 hover:text-slate-900"
                    >
                      Показать все ({filteredTrades.length})
                    </button>
                  </div>
                )}
              </>
            )}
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
                  <th className="text-right py-2">Сделки</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {history.map((h) => (
                  <tr key={h.id} className="hover:bg-slate-50/70">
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
                    <td className="text-right">{typeof h.summaryMetrics.sharpeRatio === 'number' ? h.summaryMetrics.sharpeRatio.toFixed(2) : 'Н/Д'}</td>
                    <td className="text-right">{h.summaryMetrics.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="text-right">{h.executedTradesCount}</td>
                    <td className="text-right font-sans">
                      <button
                        type="button"
                        onClick={() => openSavedSim(h)}
                        disabled={running}
                        className="text-teal-700 hover:text-teal-900 font-medium disabled:opacity-50"
                      >
                        Открыть
                      </button>
                    </td>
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
