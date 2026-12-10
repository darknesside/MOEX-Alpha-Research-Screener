/**
 * @file Вкладка «Бумажная торговля и Telegram»: журнал виртуальных сделок по сигналам скринера
 * с расчётом проскальзывания/комиссий/ставки ЦБ при закрытии, плюс настройки ежедневной рассылки Telegram.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Send, Trash2, CheckCircle2 } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';
import { AlertConfigRow, PaperTradeRow } from '../types/quant.ts';
import { getBrokerTariff } from '../engine/brokerTariffs.ts';

/** Компонент журнала бумажных сделок и управления ежедневными уведомлениями в Telegram. */
export function PaperTradingView({ brokerTariffId }: { brokerTariffId: string }) {
  const { apiFetch } = useApi();
  const [trades, setTrades] = useState<PaperTradeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [closingId, setClosingId] = useState<number | null>(null);
  const [exitPriceInput, setExitPriceInput] = useState<string>('');
  const [pairEntryInput, setPairEntryInput] = useState<string>('');
  const [plannedPairEntryInput, setPlannedPairEntryInput] = useState<string>('');
  const [pairExitInput, setPairExitInput] = useState<string>('');
  const [primaryQuantityInput, setPrimaryQuantityInput] = useState<string>('');
  const [pairQuantityInput, setPairQuantityInput] = useState<string>('');
  const [deviationInput, setDeviationInput] = useState<string>('');
  const [hedgeRatioInput, setHedgeRatioInput] = useState<string>('');
  const [exitDateInput, setExitDateInput] = useState<string>(new Date().toISOString().slice(0, 10));
  const [tradeMsg, setTradeMsg] = useState<string | null>(null);

  const [alertCfg, setAlertCfg] = useState<AlertConfigRow | null>(null);
  const [chatId, setChatId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [minStrength, setMinStrength] = useState(60);
  const [onlyOos, setOnlyOos] = useState(false);
  const [sendTimeMsk, setSendTimeMsk] = useState('19:15');
  const [alertMsg, setAlertMsg] = useState<string | null>(null);
  const [digestPreview, setDigestPreview] = useState<string | null>(null);
  const [savingAlert, setSavingAlert] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [rows, cfg] = await Promise.all([
        apiFetch<PaperTradeRow[]>('/api/paper-trades'),
        apiFetch<AlertConfigRow>('/api/alerts/config'),
      ]);
      setTrades(rows);
      setAlertCfg(cfg);
      setChatId(cfg.chatId);
      setEnabled(cfg.enabled);
      setMinStrength(cfg.minSignalStrength);
      setOnlyOos(cfg.onlyOosConfirmed);
      setSendTimeMsk(cfg.sendTimeMsk);
    } catch (err) {
      setTradeMsg(err instanceof Error ? err.message : 'Ошибка загрузки журнала сделок и настроек');
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleCloseTrade = async (id: number) => {
    const px = Number(exitPriceInput);
    if (!Number.isFinite(px) || px <= 0) {
      setTradeMsg('Укажите корректную фактическую цену закрытия > 0.');
      return;
    }
    const pEntry = pairEntryInput ? Number(pairEntryInput) : undefined;
    const plannedPEntry = plannedPairEntryInput ? Number(plannedPairEntryInput) : undefined;
    const pExit = pairExitInput ? Number(pairExitInput) : undefined;
    const primaryQty = primaryQuantityInput ? Number(primaryQuantityInput) : undefined;
    const pairQty = pairQuantityInput ? Number(pairQuantityInput) : undefined;
    const deviation = deviationInput ? Number(deviationInput) : undefined;
    const hedgeRatio = hedgeRatioInput ? Number(hedgeRatioInput) : undefined;
    const closingTrade = trades.find((trade) => trade.id === id);
    if (closingTrade?.direction === 'Pair / Spread' &&
      ((!pEntry && closingTrade.pairEntryPrice == null) ||
       (!pExit || !Number.isFinite(pExit) || pExit <= 0) ||
       (!plannedPEntry && closingTrade.plannedPairEntryPrice == null) ||
       (!primaryQty && closingTrade.primaryQuantity == null) ||
       (!pairQty && closingTrade.pairQuantity == null) ||
       (deviation === undefined && closingTrade.deviationValue == null) ||
       (closingTrade.strategyCode === 'H7' && !hedgeRatio && closingTrade.hedgeRatio == null) ||
       !Number.isInteger(primaryQty ?? closingTrade.primaryQuantity) ||
       !Number.isInteger(pairQty ?? closingTrade.pairQuantity))) {
      setTradeMsg('Для точного PnL заполните плановую и фактическую цену второй ноги, количества обеих ног, отклонение и hedge ratio для H7.');
      return;
    }
    setTradeMsg(null);
    try {
      await apiFetch(`/api/paper-trades/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'CLOSED',
          actualExitPrice: px,
          ...(pEntry && pEntry > 0 ? { pairEntryPrice: pEntry } : {}),
          ...(plannedPEntry && plannedPEntry > 0 ? { plannedPairEntryPrice: plannedPEntry } : {}),
          ...(primaryQty && primaryQty > 0 ? { primaryQuantity: primaryQty } : {}),
          ...(pairQty && pairQty > 0 ? { pairQuantity: pairQty } : {}),
          ...(deviation !== undefined ? { deviationValue: deviation } : {}),
          ...(hedgeRatio !== undefined ? { hedgeRatio } : {}),
          ...(pExit && pExit > 0 ? { pairExitPrice: pExit } : {}),
          exitDate: exitDateInput,
        }),
      });
      setClosingId(null);
      setExitPriceInput('');
      setPairEntryInput('');
      setPlannedPairEntryInput('');
      setPairExitInput('');
      setPrimaryQuantityInput('');
      setPairQuantityInput('');
      setDeviationInput('');
      setHedgeRatioInput('');
      await loadAll();
    } catch (err) {
      setTradeMsg(err instanceof Error ? err.message : 'Ошибка закрытия сделки');
    }
  };

  const handleDeleteTrade = async (id: number) => {
    try {
      await apiFetch(`/api/paper-trades/${id}`, { method: 'DELETE' });
      await loadAll();
    } catch (err) {
      setTradeMsg(err instanceof Error ? err.message : 'Ошибка удаления сделки');
    }
  };

  const handleSaveAlert = async () => {
    setSavingAlert(true);
    setAlertMsg(null);
    try {
      const res = await apiFetch<AlertConfigRow>('/api/alerts/config', {
        method: 'POST',
        body: JSON.stringify({
          chatId,
          enabled,
          minSignalStrength: minStrength,
          onlyOosConfirmed: onlyOos,
          sendTimeMsk,
        }),
      });
      setAlertCfg(res);
      setAlertMsg('Настройки Telegram-уведомлений сохранены.');
    } catch (err) {
      setAlertMsg(err instanceof Error ? err.message : 'Ошибка сохранения настроек');
    } finally {
      setSavingAlert(false);
    }
  };

  const handleSendTest = async () => {
    setSendingTest(true);
    setAlertMsg(null);
    setDigestPreview(null);
    try {
      const res = await apiFetch<{ ok: boolean; previewText: string }>('/api/alerts/send-test', {
        method: 'POST',
      });
      setDigestPreview(res.previewText);
      setAlertMsg('Тестовый дайджест успешно отправлен в Telegram.');
      await loadAll();
    } catch (err) {
      const e = err as Error & { payload?: { previewText?: string; error?: string } };
      setAlertMsg(e.message || 'Не удалось отправить сообщение');
      if (e.payload?.previewText) {
        setDigestPreview(e.payload.previewText);
      }
    } finally {
      setSendingTest(false);
    }
  };

  const openCount = trades.filter((t) => t.status === 'OPEN').length;
  const closedTrades = trades.filter((t) => t.status === 'CLOSED');
  const exactClosedTrades = closedTrades.filter((t) => t.pnlQuality === 'EXACT' && t.netPnlRub !== null);
  const incompleteClosedTrades = closedTrades.length - exactClosedTrades.length;
  const realizedPnlRub = exactClosedTrades.reduce((s, t) => s + (t.netPnlRub ?? 0), 0);
  const totalFeesRub = trades.reduce((s, t) => s + t.commissionRub + t.fundingCostRub, 0);
  const avgSlippageBps =
    trades.length > 0
      ? trades.reduce((s, t) => s + (t.slippageRub / Math.max(1, t.notionalRub)) * 10000, 0) /
        trades.length
      : 0;

  return (
    <div className="space-y-6">
      {/* KPI Strip */}
      <div className="bg-white border border-slate-200 rounded-md grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs text-slate-500">Открытых бумажных позиций</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
            {openCount}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Всего в журнале: {trades.length}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Реализованный нетто PnL</div>
          <div
            className={`mt-1 font-mono tabular-nums text-2xl font-semibold ${
              realizedPnlRub >= 0 ? 'text-emerald-700' : 'text-rose-700'
            }`}
          >
            {realizedPnlRub >= 0 ? '+' : ''}
            {Math.round(realizedPnlRub).toLocaleString('ru-RU')} ₽
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Подтверждённый PnL: {exactClosedTrades.length} из {closedTrades.length}; неполных: {incompleteClosedTrades}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Ср. фактическое проскальзывание</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
            {avgSlippageBps >= 0 ? '+' : ''}
            {avgSlippageBps.toFixed(1)} б.п.
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Факт входа vs ориентир открытия t+1
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Комиссии и перенос РЕПО</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
            {Math.round(totalFeesRub).toLocaleString('ru-RU')} ₽
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Текущий профиль: {getBrokerTariff(brokerTariffId).broker}
          </div>
        </div>
      </div>

      {/* Paper Trades Journal */}
      <div className="bg-white border border-slate-200 rounded-md p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-slate-700" />
              Дневник бумажных сделок (Paper Trading Execution Tracker)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Для записи новой сделки откройте любую карточку сигнала на вкладке «Скринер сигналов» и нажмите «Открыть бумажную сделку».
            </p>
          </div>
        </div>

        {tradeMsg && (
          <div className="p-2.5 text-xs bg-amber-50 border border-amber-200 text-amber-900 rounded">
            {tradeMsg}
          </div>
        )}

        {loading ? (
          <div className="h-32 bg-slate-50 animate-pulse rounded" />
        ) : trades.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded">
            В дневнике пока нет зафиксированных сделок. Откройте сигнал в скринере, чтобы перевести его в Paper Trading.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                  <th className="text-left py-2.5 px-3">Статус</th>
                  <th className="text-left py-2.5 px-3">Инструмент</th>
                  <th className="text-left py-2.5 px-3">Напр.</th>
                  <th className="text-left py-2.5 px-3">Вход → Выход</th>
                  <th className="text-right py-2.5 px-3">План / Факт вход</th>
                  <th className="text-right py-2.5 px-3">Объём (₽)</th>
                  <th className="text-right py-2.5 px-3">Изд. (ком+РЕПО)</th>
                  <th className="text-right py-2.5 px-3">Нетто PnL</th>
                  <th className="text-right py-2.5 px-3">Действие</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {trades.map((tr) => (
                  <React.Fragment key={tr.id}>
                    <tr className="hover:bg-slate-50">
                      <td className="py-2.5 px-3 font-sans">
                        <span
                          className={`font-medium ${
                            tr.status === 'OPEN'
                              ? 'text-blue-700'
                              : tr.status === 'CLOSED'
                              ? 'text-emerald-700'
                              : 'text-slate-500'
                          }`}
                        >
                          {tr.status === 'OPEN' ? 'Открыта' : tr.status === 'CLOSED' ? 'Закрыта' : 'Отменена'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-900">
                          {tr.secid} {tr.pairSecid ? `/ ${tr.pairSecid}` : ''}
                        </div>
                        <div className="text-[11px] text-slate-500 font-sans">
                          {tr.strategyCode} · {getBrokerTariff(tr.brokerTariffId).broker}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-sans">{tr.direction}</td>
                      <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                        {tr.entryDate} → {tr.exitDate ?? '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        {tr.plannedEntryPrice.toFixed(2)} / {tr.actualEntryPrice.toFixed(2)}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        {Math.round(tr.notionalRub).toLocaleString('ru-RU')}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-600">
                        {Math.round(tr.commissionRub + tr.fundingCostRub).toLocaleString('ru-RU')} ₽
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-semibold ${
                          tr.netPnlRub === null || tr.netReturnPct === null
                            ? 'text-amber-700'
                            : tr.netPnlRub >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {tr.netPnlRub === null || tr.netReturnPct === null
                          ? 'Н/Д · неполный PnL'
                          : `${tr.netPnlRub >= 0 ? '+' : ''}${Math.round(tr.netPnlRub).toLocaleString('ru-RU')} ₽ (${tr.netReturnPct.toFixed(2)}%)`}
                      </td>
                      <td className="py-2.5 px-3 text-right font-sans whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          {tr.status === 'OPEN' && (
                            <button
                              type="button"
                              onClick={() => {
                                setClosingId(closingId === tr.id ? null : tr.id);
                                setExitPriceInput(String(tr.actualEntryPrice));
                                setPairEntryInput(tr.pairEntryPrice == null ? '' : String(tr.pairEntryPrice));
                                setPlannedPairEntryInput(tr.plannedPairEntryPrice == null ? '' : String(tr.plannedPairEntryPrice));
                                setPairExitInput('');
                                setPrimaryQuantityInput(tr.primaryQuantity == null ? '' : String(tr.primaryQuantity));
                                setPairQuantityInput(tr.pairQuantity == null ? '' : String(tr.pairQuantity));
                                setDeviationInput(tr.deviationValue == null ? '' : String(tr.deviationValue));
                                setHedgeRatioInput(tr.hedgeRatio == null ? '' : String(tr.hedgeRatio));
                              }}
                              className="text-blue-700 hover:text-blue-900 font-medium"
                            >
                              Закрыть
                            </button>
                          )}
                          {tr.status === 'CLOSED' && tr.pnlQuality === 'INCOMPLETE' && (
                            <button
                              type="button"
                              onClick={() => {
                                setClosingId(closingId === tr.id ? null : tr.id);
                                setExitPriceInput(String(tr.actualExitPrice ?? tr.actualEntryPrice));
                                setPairEntryInput(tr.pairEntryPrice == null ? '' : String(tr.pairEntryPrice));
                                setPlannedPairEntryInput(tr.plannedPairEntryPrice == null ? '' : String(tr.plannedPairEntryPrice));
                                setPairExitInput(tr.pairExitPrice == null ? '' : String(tr.pairExitPrice));
                                setPrimaryQuantityInput(tr.primaryQuantity == null ? '' : String(tr.primaryQuantity));
                                setPairQuantityInput(tr.pairQuantity == null ? '' : String(tr.pairQuantity));
                                setDeviationInput(tr.deviationValue == null ? '' : String(tr.deviationValue));
                                setHedgeRatioInput(tr.hedgeRatio == null ? '' : String(tr.hedgeRatio));
                              }}
                              className="text-amber-700 hover:text-amber-900 font-medium"
                            >
                              Уточнить PnL
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDeleteTrade(tr.id)}
                            className="text-slate-400 hover:text-rose-600 p-1"
                            title="Удалить запись"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                    {closingId === tr.id && (
                      <tr className="bg-blue-50/40">
                        <td colSpan={9} className="px-4 py-2.5 font-sans">
                          <div className="flex flex-wrap items-center gap-3 text-xs">
                            <span className="font-medium text-slate-800">
                              Закрытие {tr.secid}{tr.pairSecid ? ` / ${tr.pairSecid}` : ''}:
                            </span>
                            <label className="inline-flex items-center gap-1.5">
                              <span>Цена выхода {tr.secid} (₽):</span>
                              <input
                                type="number"
                                step="0.01"
                                value={exitPriceInput}
                                onChange={(e) => setExitPriceInput(e.target.value)}
                                className="w-24 border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                              />
                            </label>
                            {tr.direction === 'Pair / Spread' && tr.pairSecid && (
                              <>
                                <label className="inline-flex items-center gap-1.5">
                                  <span>Плановая цена {tr.pairSecid}:</span>
                                  <input type="number" step="0.01" value={plannedPairEntryInput}
                                    required
                                    onChange={(e) => setPlannedPairEntryInput(e.target.value)}
                                    className="w-24 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                                </label>
                                <label className="inline-flex items-center gap-1.5">
                                  <span>Вход {tr.pairSecid}:</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={pairEntryInput}
                                    required
                                    onChange={(e) => setPairEntryInput(e.target.value)}
                                    placeholder="обязательно"
                                    className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                                  />
                                </label>
                                <label className="inline-flex items-center gap-1.5">
                                  <span>Выход {tr.pairSecid}:</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={pairExitInput}
                                    onChange={(e) => setPairExitInput(e.target.value)}
                                    placeholder="обязательно"
                                    required
                                    className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                                  />
                                </label>
                              </>
                            )}
                            {tr.direction === 'Pair / Spread' && tr.pairSecid && <>
                              <label className="inline-flex items-center gap-1.5">
                                <span>Кол-во {tr.secid}:</span>
                                <input type="number" min="1" step="1" value={primaryQuantityInput}
                                  onChange={(e) => setPrimaryQuantityInput(e.target.value)}
                                  className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                              </label>
                              <label className="inline-flex items-center gap-1.5">
                                <span>Кол-во {tr.pairSecid}:</span>
                                <input type="number" min="1" step="1" value={pairQuantityInput}
                                  onChange={(e) => setPairQuantityInput(e.target.value)}
                                  className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                              </label>
                              <label className="inline-flex items-center gap-1.5">
                                <span>Отклонение:</span>
                                <input type="number" step="0.0001" value={deviationInput}
                                  onChange={(e) => setDeviationInput(e.target.value)}
                                  className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                              </label>
                              {tr.strategyCode === 'H7' && (
                                <label className="inline-flex items-center gap-1.5">
                                  <span>Hedge ratio:</span>
                                  <input type="number" min="0.000001" step="0.0001" value={hedgeRatioInput}
                                    onChange={(e) => setHedgeRatioInput(e.target.value)}
                                    className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                                </label>
                              )}
                            </>}
                            <label className="inline-flex items-center gap-1.5">
                              <span>Дата выхода:</span>
                              <input
                                type="date"
                                value={exitDateInput}
                                onChange={(e) => setExitDateInput(e.target.value)}
                                className="border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                              />
                            </label>
                            <span className="text-[11px] text-slate-500">
                              РЕПО по ставке ЦБ РФ + 2.5%
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCloseTrade(tr.id)}
                              className="px-3 py-1 bg-emerald-700 text-white rounded font-medium hover:bg-emerald-800"
                            >
                              {tr.status === 'OPEN' ? 'Подтвердить закрытие' : 'Пересчитать PnL'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setClosingId(null)}
                              className="px-2 py-1 text-slate-600 hover:text-slate-900"
                            >
                              Отмена
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Telegram Daily Digest Alerts */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Ежедневная сводка сигналов в Telegram (по закрытию MOEX)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Токен бота хранится строго на сервере (переменная <span className="font-mono">TELEGRAM_BOT_TOKEN</span>). Здесь настраивается Chat ID и порог фильтрации сигналов.
            </p>
          </div>
          <div className="text-xs font-mono">
            {alertCfg?.botTokenConfigured ? (
              <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5" /> Токен задан на сервере
              </span>
            ) : (
              <span className="text-amber-700 font-medium">
                Требуется TELEGRAM_BOT_TOKEN в Secrets
              </span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs items-end">
          <label>
            <span className="text-slate-600 block mb-1">Telegram Chat ID / @канал</span>
            <input
              type="text"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
              placeholder="-1001234567890 или @my_channel"
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>
          <label>
            <span className="text-slate-600 block mb-1">Мин. сила сигнала (0..100)</span>
            <input
              type="number"
              min={0}
              max={100}
              value={minStrength}
              onChange={(e) => setMinStrength(Number(e.target.value))}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>
          <label>
            <span className="text-slate-600 block mb-1">Время дайджеста (МСК)</span>
            <input
              type="time"
              value={sendTimeMsk}
              onChange={(e) => setSendTimeMsk(e.target.value)}
              className="w-full border border-slate-300 rounded px-2.5 py-1.5 font-mono"
            />
          </label>
          <div className="flex flex-col gap-2">
            <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700">
              <input
                type="checkbox"
                checked={onlyOos}
                onChange={(e) => setOnlyOos(e.target.checked)}
              />
              Только OOS Confirmed
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              Включить уведомления
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            onClick={handleSaveAlert}
            disabled={savingAlert}
            className="px-4 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
          >
            {savingAlert ? 'Сохранение...' : 'Сохранить настройки'}
          </button>
          <button
            type="button"
            onClick={handleSendTest}
            disabled={sendingTest}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium border border-slate-300 bg-white text-slate-800 rounded hover:bg-slate-50 disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            {sendingTest ? 'Отправка...' : 'Отправить дайджест / предпросмотр'}
          </button>
          {alertCfg?.lastStatus && (
            <span className="text-xs text-slate-500">Статус: {alertCfg.lastStatus}</span>
          )}
        </div>

        {alertMsg && (
          <div className="p-3 text-xs bg-slate-50 border border-slate-200 text-slate-800 rounded">
            {alertMsg}
          </div>
        )}

        {digestPreview && (
          <pre className="p-3 text-xs font-mono bg-slate-900 text-slate-100 rounded overflow-x-auto whitespace-pre-wrap">
            {digestPreview}
          </pre>
        )}
      </div>
    </div>
  );
}
