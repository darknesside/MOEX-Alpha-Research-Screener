/**
 * @file Вкладка «Бумажная торговля и Telegram»: журнал виртуальных сделок по сигналам скринера
 * с расчётом проскальзывания/комиссий/ставки ЦБ при закрытии, плюс настройки ежедневной рассылки Telegram.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Send, Trash2, CheckCircle2, Pencil } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';
import { AlertConfigRow, PaperTradeRow } from '../types/quant.ts';
import { getBrokerTariff } from '../engine/brokerTariffs.ts';

const toMoscowDateTimeInput = (value: string | null | undefined) => value
  ? new Date(new Date(value).getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 16)
  : '';
const fromMoscowDateTimeInput = (value: string) => value ? `${value}:00+03:00` : null;
const formatMoscowExecutionTime = (value: string | null | undefined) => value
  ? new Date(value).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' МСК'
  : 'время не записано';

/** Компонент журнала бумажных сделок и управления ежедневными уведомлениями в Telegram. */
export function PaperTradingView({ brokerTariffId }: { brokerTariffId: string }) {
  const { apiFetch } = useApi();
  const [trades, setTrades] = useState<PaperTradeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [closingId, setClosingId] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<Record<string, string>>({});
  const [exitPriceInput, setExitPriceInput] = useState<string>('');
  const [pairEntryInput, setPairEntryInput] = useState<string>('');
  const [pairExitInput, setPairExitInput] = useState<string>('');
  const [exitDateInput, setExitDateInput] = useState<string>(new Date().toISOString().slice(0, 10));
  const [primaryExitAtInput, setPrimaryExitAtInput] = useState('');
  const [pairExitAtInput, setPairExitAtInput] = useState('');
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
    const pExit = pairExitInput ? Number(pairExitInput) : undefined;
    const closingTrade = trades.find((trade) => trade.id === id);
    if (closingTrade?.direction === 'Pair / Spread' && (!pExit || pExit <= 0)) {
      setTradeMsg('Укажите фактическую цену выхода второй ноги.');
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
          ...(pExit && pExit > 0 ? { pairExitPrice: pExit } : {}),
          exitDate: exitDateInput,
          ...(primaryExitAtInput ? { primaryExitAt: `${primaryExitAtInput}:00+03:00` } : {}),
          ...(pairExitAtInput ? { pairExitAt: `${pairExitAtInput}:00+03:00` } : {}),
        }),
      });
      setClosingId(null);
      setExitPriceInput('');
      setPairEntryInput('');
      setPairExitInput('');
      await loadAll();
    } catch (err) {
      setTradeMsg(err instanceof Error ? err.message : 'Ошибка закрытия сделки');
    }
  };

  const handleBackfillPairEntry = async (id: number) => {
    const trade = trades.find((row) => row.id === id);
    const entryPx = pairEntryInput ? Number(pairEntryInput) : undefined;
    const exitPx = pairExitInput ? Number(pairExitInput) : undefined;
    if ((trade?.pairEntryPrice == null && (!entryPx || !Number.isFinite(entryPx) || entryPx <= 0)) ||
      (trade?.pairExitPrice == null && (!exitPx || !Number.isFinite(exitPx) || exitPx <= 0))) {
      setTradeMsg('Укажите фактические цены всех недостающих исполнений второй ноги.');
      return;
    }
    setTradeMsg(null);
    try {
      await apiFetch(`/api/paper-trades/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'CLOSED',
          ...(trade?.pairEntryPrice == null && entryPx !== undefined ? { pairEntryPrice: entryPx } : {}),
          ...(trade?.pairExitPrice == null && exitPx !== undefined ? { pairExitPrice: exitPx } : {}),
        }),
      });
      setClosingId(null);
      setPairEntryInput('');
      setPairExitInput('');
      await loadAll();
    } catch (err) {
      setTradeMsg(err instanceof Error ? err.message : 'Не удалось восстановить PnL сделки');
    }
  };

  const handleEditTrade = async (id: number) => {
    const numberOrNull = (key: string) => editDraft[key]?.trim() ? Number(editDraft[key]) : null;
    const requiredNumber = (key: string) => Number(editDraft[key]);
    const payload = {
      status: 'EDIT',
      signalDate: editDraft.signalDate,
      entryDate: editDraft.entryDate,
      plannedEntryPrice: requiredNumber('plannedEntryPrice'),
      actualEntryPrice: requiredNumber('actualEntryPrice'),
      pairEntryPrice: numberOrNull('pairEntryPrice'),
      deviationValue: numberOrNull('deviationValue'),
      hedgeRatio: numberOrNull('hedgeRatio'),
      exitDate: editDraft.exitDate || null,
      plannedExitPrice: numberOrNull('plannedExitPrice'),
      actualExitPrice: numberOrNull('actualExitPrice'),
      pairExitPrice: numberOrNull('pairExitPrice'),
      primaryEntryAt: fromMoscowDateTimeInput(editDraft.primaryEntryAt ?? ''),
      pairEntryAt: fromMoscowDateTimeInput(editDraft.pairEntryAt ?? ''),
      primaryExitAt: fromMoscowDateTimeInput(editDraft.primaryExitAt ?? ''),
      pairExitAt: fromMoscowDateTimeInput(editDraft.pairExitAt ?? ''),
      primaryQuantity: numberOrNull('primaryQuantity'),
      pairQuantity: numberOrNull('pairQuantity'),
      notionalRub: requiredNumber('notionalRub'),
      commissionRub: requiredNumber('commissionRub'),
      fundingCostRub: requiredNumber('fundingCostRub'),
      slippageRub: requiredNumber('slippageRub'),
      brokerTariffId: editDraft.brokerTariffId,
      notes: editDraft.notes,
    };
    if (Object.values(payload).some((value) => typeof value === 'number' && !Number.isFinite(value))) {
      setTradeMsg('Проверьте числовые поля сделки.');
      return;
    }
    setTradeMsg(null);
    try {
      const updated = await apiFetch<PaperTradeRow>(`/api/paper-trades/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      setEditingId(null);
      setEditDraft({});
      await loadAll();
      setTradeMsg(updated.pnlQuality === 'INCOMPLETE'
        ? 'Изменения сохранены, но PnL исключён из статистики: проверьте фактические цены обеих ног.'
        : 'Изменения сделки сохранены. PnL пересчитан.');
    } catch (err) {
      setTradeMsg(err instanceof Error ? err.message : 'Не удалось сохранить изменения сделки');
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
  const fullyAccountedClosedTrades = closedTrades.filter((t) => t.pnlQuality !== 'INCOMPLETE');
  const incompleteClosedCount = closedTrades.length - fullyAccountedClosedTrades.length;
  const realizedPnlRub = fullyAccountedClosedTrades.reduce((s, t) => s + (t.netPnlRub ?? 0), 0);
  const markedOpenTrades = trades.filter((t) => t.status === 'OPEN' && typeof t.unrealizedPnlRub === 'number');
  const unrealizedPnlRub = markedOpenTrades.reduce((sum, trade) => sum + (trade.unrealizedPnlRub ?? 0), 0);
  const unpricedOpenCount = openCount - markedOpenTrades.length;
  const totalPnlRub = realizedPnlRub + unrealizedPnlRub;
  const totalFeesRub = trades.reduce((s, t) => s + t.commissionRub + t.fundingCostRub, 0);
  const avgSlippageBps =
    trades.length > 0
      ? trades.reduce((s, t) => s + (t.slippageRub / Math.max(1, t.notionalRub)) * 10000, 0) /
        trades.length
      : 0;

  return (
    <div className="space-y-6">
      {/* KPI Strip */}
      <div className="bg-white border border-slate-200 rounded-md grid grid-cols-2 lg:grid-cols-6 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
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
            Закрытых сделок: {closedTrades.length} · без полного PnL: {incompleteClosedCount}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Нереализованный PnL</div>
          <div className={`mt-1 font-mono tabular-nums text-2xl font-semibold ${unrealizedPnlRub >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
            {unrealizedPnlRub >= 0 ? '+' : ''}{Math.round(unrealizedPnlRub).toLocaleString('ru-RU')} ₽
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Оценено: {markedOpenTrades.length} · без оценки: {unpricedOpenCount}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Общий PnL</div>
          <div className={`mt-1 font-mono tabular-nums text-2xl font-semibold ${totalPnlRub >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
            {totalPnlRub >= 0 ? '+' : ''}{Math.round(totalPnlRub).toLocaleString('ru-RU')} ₽
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Реализованный + оценённый открытых позиций
            {unpricedOpenCount > 0 ? ` · не оценено: ${unpricedOpenCount}` : ''}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Проскальзывание: факт входа + оценка выхода</div>
          <div className="mt-1 font-mono tabular-nums text-2xl font-semibold text-slate-900">
            {avgSlippageBps >= 0 ? '+' : ''}
            {avgSlippageBps.toFixed(1)} б.п.
          </div>
          <div className="text-xs text-slate-500 mt-1">
            Вход — факт; выход — оценка 3 б.п./сторону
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
                        {tr.direction === 'Pair / Spread' && tr.pairSecid && (() => {
                          const primaryLong = tr.strategyCode === 'H1' ? (tr.deviationValue ?? 0) > 0 : (tr.deviationValue ?? 0) <= 0;
                          const primarySide = primaryLong ? 'LONG' : 'SHORT';
                          const pairSide = primaryLong ? 'SHORT' : 'LONG';
                          return <div className="mt-1 space-y-1 text-[10px] font-sans text-slate-600">
                            <div><b className={primaryLong ? 'text-emerald-700' : 'text-rose-700'}>{primarySide}</b> {tr.secid}: {tr.actualEntryPrice} → {tr.actualExitPrice ?? '—'} · {tr.primaryQuantity ?? 'кол-во не записано'}</div>
                            <div><b className={primaryLong ? 'text-rose-700' : 'text-emerald-700'}>{pairSide}</b> {tr.pairSecid}: {tr.pairEntryPrice ?? '—'} → {tr.pairExitPrice ?? '—'} · {tr.pairQuantity ?? 'кол-во не записано'}</div>
                            <div className="text-slate-400">Вход: {formatMoscowExecutionTime(tr.primaryEntryAt)} / {formatMoscowExecutionTime(tr.pairEntryAt)} · Выход: {formatMoscowExecutionTime(tr.primaryExitAt)} / {formatMoscowExecutionTime(tr.pairExitAt)}</div>
                          </div>;
                        })()}
                        <div className="text-[11px] text-slate-500 font-sans">
                          {tr.strategyCode} · {getBrokerTariff(tr.brokerTariffId).broker}
                        </div>
                        {tr.status === 'CLOSED' && tr.pnlQuality === 'INCOMPLETE' && (
                          <div className="text-[10px] text-amber-700 font-sans">
                            PnL исключён из статистики — проверьте фактические цены
                          </div>
                        )}
                        {tr.status === 'OPEN' && (
                          <div className="text-[10px] text-slate-400 font-sans">
                            {tr.markStatus === 'CURRENT' ? `Котировка: ${tr.markDate ?? '—'}` : tr.markStatus === 'ESTIMATED_ENTRY' ? `Оценка: ${tr.markDate ?? '—'} · вход второй ноги восстановлен по open дневной свечи (${tr.estimatedPairEntryPrice?.toFixed(2) ?? '—'})` : tr.markStatus === 'STALE' ? `Устарела: ${tr.markDate ?? '—'}` : 'Нет надёжной оценки'}
                          </div>
                        )}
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
                          (tr.status === 'OPEN' ? (tr.unrealizedPnlRub ?? 0) : (tr.netPnlRub ?? 0)) >= 0
                            ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {tr.status === 'OPEN' ? (
                          typeof tr.unrealizedPnlRub === 'number'
                            ? `${tr.unrealizedPnlRub >= 0 ? '+' : ''}${Math.round(tr.unrealizedPnlRub).toLocaleString('ru-RU')} ₽`
                            : tr.markStatus === 'STALE' ? 'Устаревшая цена' : 'Нет оценки'
                        ) : tr.pnlQuality === 'INCOMPLETE' ? (
                          <span className="text-amber-700">Неполные данные</span>
                        ) : (
                          `${(tr.netPnlRub ?? 0) >= 0 ? '+' : ''}${Math.round(tr.netPnlRub ?? 0).toLocaleString('ru-RU')} ₽ (${(tr.netReturnPct ?? 0).toFixed(2)}%)`
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-sans whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (editingId === tr.id) {
                                setEditingId(null);
                                setEditDraft({});
                                return;
                              }
                              setClosingId(null);
                              setEditingId(tr.id);
                              setEditDraft({
                                signalDate: tr.signalDate,
                                entryDate: tr.entryDate,
                                plannedEntryPrice: String(tr.plannedEntryPrice),
                                actualEntryPrice: String(tr.actualEntryPrice),
                                pairEntryPrice: tr.pairEntryPrice == null ? '' : String(tr.pairEntryPrice),
                                deviationValue: tr.deviationValue == null ? '' : String(tr.deviationValue),
                                hedgeRatio: tr.hedgeRatio == null ? '' : String(tr.hedgeRatio),
                                exitDate: tr.exitDate ?? '',
                                plannedExitPrice: tr.plannedExitPrice == null ? '' : String(tr.plannedExitPrice),
                                actualExitPrice: tr.actualExitPrice == null ? '' : String(tr.actualExitPrice),
                                pairExitPrice: tr.pairExitPrice == null ? '' : String(tr.pairExitPrice),
                                primaryEntryAt: toMoscowDateTimeInput(tr.primaryEntryAt),
                                pairEntryAt: toMoscowDateTimeInput(tr.pairEntryAt),
                                primaryExitAt: toMoscowDateTimeInput(tr.primaryExitAt),
                                pairExitAt: toMoscowDateTimeInput(tr.pairExitAt),
                                primaryQuantity: tr.primaryQuantity == null ? '' : String(tr.primaryQuantity),
                                pairQuantity: tr.pairQuantity == null ? '' : String(tr.pairQuantity),
                                notionalRub: String(tr.notionalRub),
                                commissionRub: String(tr.commissionRub),
                                fundingCostRub: String(tr.fundingCostRub),
                                slippageRub: String(tr.slippageRub),
                                brokerTariffId: tr.brokerTariffId,
                                notes: tr.notes,
                              });
                            }}
                            className="text-violet-700 hover:text-violet-900 font-medium"
                          >
                            <Pencil className="inline w-3 h-3 mr-1" />Изменить
                          </button>
                          {tr.status === 'OPEN' && (
                            <button
                              type="button"
                              onClick={() => {
                                setClosingId(closingId === tr.id ? null : tr.id);
                                setExitPriceInput('');
                                setPrimaryExitAtInput('');
                                setPairExitAtInput('');
                                setPairEntryInput(tr.pairEntryPrice != null ? String(tr.pairEntryPrice) : '');
                                setPairExitInput('');
                              }}
                              className="text-blue-700 hover:text-blue-900 font-medium"
                            >
                              Закрыть
                            </button>
                          )}
                          {tr.status === 'CLOSED' && tr.pnlQuality === 'INCOMPLETE' && tr.direction === 'Pair / Spread' &&
                            (tr.pairEntryPrice == null || tr.pairExitPrice == null) && (
                            <button
                              type="button"
                              onClick={() => {
                                setClosingId(closingId === tr.id ? null : tr.id);
                                setPairEntryInput('');
                                setPairExitInput('');
                              }}
                              className="text-amber-700 hover:text-amber-900 font-medium"
                            >
                              Восстановить цены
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
                    {editingId === tr.id && (
                      <tr className="bg-violet-50/60">
                        <td colSpan={9} className="px-4 py-3 font-sans">
                          <div className="mb-2 flex items-center justify-between gap-3">
                            <span className="font-semibold text-slate-800">Редактирование сделки #{tr.id}</span>
                            <span className="text-[11px] text-slate-500">Для закрытой сделки нетто PnL пересчитается автоматически по указанным ценам и расходам.</span>
                          </div>
                          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-2 text-xs">
                            {([
                              ['signalDate', 'Дата сигнала', 'date'],
                              ['entryDate', 'Дата входа', 'date'],
                              ['plannedEntryPrice', 'План входа', 'number'],
                              ['actualEntryPrice', 'Факт входа', 'number'],
                              ['pairEntryPrice', `Вход ${tr.pairSecid ?? '2-й ноги'}`, 'number'],
                              ['deviationValue', 'Отклонение Z', 'number'],
                              ['hedgeRatio', 'Hedge ratio', 'number'],
                              ['exitDate', 'Дата выхода', 'date'],
                              ['plannedExitPrice', 'План выхода', 'number'],
                              ['actualExitPrice', 'Факт выхода', 'number'],
                              ['pairExitPrice', `Выход ${tr.pairSecid ?? '2-й ноги'}`, 'number'],
                              ['primaryQuantity', `Количество ${tr.secid} (акции)`, 'number'],
                              ['pairQuantity', `Количество ${tr.pairSecid ?? '2-й ноги'} (шт./контракты)`, 'number'],
                              ['notionalRub', 'Номинал ₽', 'number'],
                              ['commissionRub', 'Комиссия ₽', 'number'],
                              ['fundingCostRub', 'РЕПО / заём ₽', 'number'],
                              ['slippageRub', 'Проскальзывание ₽', 'number'],
                            ] as const).map(([key, label, type]) => (
                              <label key={key} className="flex flex-col gap-1 text-slate-600">
                                {label}
                                <input
                                  type={type}
                                  step={type === 'number' ? 'any' : undefined}
                                  value={editDraft[key] ?? ''}
                                  onChange={(e) => setEditDraft((draft) => ({ ...draft, [key]: e.target.value }))}
                                  className="min-w-0 border border-slate-300 rounded px-2 py-1.5 font-mono bg-white text-slate-900"
                                />
                              </label>
                            ))}
                            {([
                              ['primaryEntryAt', `Время входа ${tr.secid} (МСК)`],
                              ['pairEntryAt', `Время входа ${tr.pairSecid ?? '2-й ноги'} (МСК)`],
                              ['primaryExitAt', `Время выхода ${tr.secid} (МСК)`],
                              ['pairExitAt', `Время выхода ${tr.pairSecid ?? '2-й ноги'} (МСК)`],
                            ] as const).map(([key, label]) => (
                              <label key={key} className="flex flex-col gap-1 text-slate-600">{label}
                                <input type="datetime-local" value={editDraft[key] ?? ''}
                                  onChange={(e) => setEditDraft((draft) => ({ ...draft, [key]: e.target.value }))}
                                  className="min-w-0 border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-900" />
                              </label>
                            ))}
                            <label className="flex flex-col gap-1 text-slate-600">
                              Тариф брокера
                              <select value={editDraft.brokerTariffId ?? tr.brokerTariffId}
                                onChange={(e) => setEditDraft((draft) => ({ ...draft, brokerTariffId: e.target.value }))}
                                className="min-w-0 border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-900">
                                {(['bcs_trader','bcs_investor','vtb_online','vtb_pro','tinvest_trader','tinvest_premium','tinvest_investor','finam_strateg','finam_long','tz_base_345'] as const).map((id) => (
                                  <option key={id} value={id}>{getBrokerTariff(id).label}</option>
                                ))}
                              </select>
                            </label>
                            <label className="col-span-2 md:col-span-4 xl:col-span-5 flex flex-col gap-1 text-slate-600">
                              Примечание
                              <input value={editDraft.notes ?? ''}
                                onChange={(e) => setEditDraft((draft) => ({ ...draft, notes: e.target.value }))}
                                maxLength={500}
                                className="border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-900" />
                            </label>
                          </div>
                          <div className="mt-3 flex items-center gap-2">
                            <button type="button" onClick={() => handleEditTrade(tr.id)}
                              className="px-3 py-1.5 bg-violet-700 text-white rounded font-medium hover:bg-violet-800">
                              Сохранить изменения
                            </button>
                            <button type="button" onClick={() => { setEditingId(null); setEditDraft({}); }}
                              className="px-3 py-1.5 text-slate-600 hover:text-slate-900">Отмена</button>
                          </div>
                        </td>
                      </tr>
                    )}
                    {closingId === tr.id && tr.status === 'OPEN' && (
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
                                  <span>Вход {tr.pairSecid}:</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={pairEntryInput}
                                    onChange={(e) => setPairEntryInput(e.target.value)}
                                    placeholder="опц."
                                    className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                                  />
                                </label>
                                <label className="inline-flex items-center gap-1.5">
                                  <span>Выход {tr.pairSecid} (обяз.):</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={pairExitInput}
                                    onChange={(e) => setPairExitInput(e.target.value)}
                                    placeholder="опц."
                                    className="w-20 border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                                  />
                                </label>
                              </>
                            )}
                            <label className="inline-flex items-center gap-1.5">
                              <span>Дата выхода:</span>
                              <input
                                type="date"
                                value={exitDateInput}
                                onChange={(e) => setExitDateInput(e.target.value)}
                                className="border border-slate-300 rounded px-2 py-1 font-mono bg-white"
                              />
                            </label>
                            <label className="inline-flex items-center gap-1.5">
                              <span>Время выхода {tr.secid} (МСК):</span>
                              <input type="datetime-local" value={primaryExitAtInput} onChange={(e) => setPrimaryExitAtInput(e.target.value)} className="border border-slate-300 rounded px-2 py-1 bg-white" />
                            </label>
                            {tr.pairSecid && <label className="inline-flex items-center gap-1.5">
                              <span>Время выхода {tr.pairSecid} (МСК):</span>
                              <input type="datetime-local" value={pairExitAtInput} onChange={(e) => setPairExitAtInput(e.target.value)} className="border border-slate-300 rounded px-2 py-1 bg-white" />
                            </label>}
                            <span className="text-[11px] text-slate-500">
                              РЕПО по ставке ЦБ РФ + 2.5%
                            </span>
                            {tr.direction === 'Pair / Spread' && tr.pairEntryPrice == null && (
                              <span className="text-[11px] text-amber-800">
                                Если фактический вход второй ноги неизвестен, оставьте поле пустым: сделка закроется без рассчитанного PnL.
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => handleCloseTrade(tr.id)}
                              className="px-3 py-1 bg-emerald-700 text-white rounded font-medium hover:bg-emerald-800"
                            >
                              Подтвердить закрытие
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
                    {closingId === tr.id && tr.status === 'CLOSED' && tr.pnlQuality === 'INCOMPLETE' && (
                      <tr className="bg-amber-50/60">
                        <td colSpan={9} className="px-4 py-3 font-sans">
                          <div className="flex flex-wrap items-center gap-3 text-xs">
                            <span className="font-medium text-slate-800">Восстановление фактических исполнений {tr.pairSecid}:</span>
                            <span className="text-amber-800">Укажите только фактические цены. Оценки по дневным свечам не подходят.</span>
                            {tr.pairEntryPrice == null && (
                              <input type="number" step="0.01" value={pairEntryInput}
                                onChange={(e) => setPairEntryInput(e.target.value)}
                                placeholder="Факт. вход"
                                className="w-28 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                            )}
                            {tr.pairExitPrice == null && (
                              <input type="number" step="0.01" value={pairExitInput}
                                onChange={(e) => setPairExitInput(e.target.value)}
                                placeholder="Факт. выход"
                                className="w-28 border border-slate-300 rounded px-2 py-1 font-mono bg-white" />
                            )}
                            <button type="button" onClick={() => handleBackfillPairEntry(tr.id)}
                              className="px-3 py-1 bg-emerald-700 text-white rounded font-medium hover:bg-emerald-800">
                              Пересчитать PnL
                            </button>
                            <button type="button" onClick={() => setClosingId(null)}
                              className="px-2 py-1 text-slate-600 hover:text-slate-900">Отмена</button>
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
