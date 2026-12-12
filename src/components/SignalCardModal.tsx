/**
 * @file Модальная карточка сигнала: 90-дневный график, метрики TRAIN/TEST, аналогичные исторические сделки,
 * часовой VWAP первого часа, корпоративные события, PIT МСФО и быстрая запись в журнал бумажных сделок.
 */
import React, { useEffect, useState } from 'react';
import { X, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';
import { PriceSignalChart } from './Charts.tsx';
import {
  calcBrokerRoundTripCommissionBps,
  getBrokerTariff,
} from '../engine/brokerTariffs.ts';

function getStrengthCalibrationSummary(paramsSnapshot: Record<string, unknown>): string {
  const raw = paramsSnapshot.signalStrengthCalibration;
  if (!raw || typeof raw !== 'object') return 'Калибровка недоступна';
  const calibration = raw as Record<string, unknown>;
  const sampleSize = typeof calibration.sampleSize === 'number' ? calibration.sampleSize : 0;
  const minimum = typeof calibration.minimumSampleSize === 'number' ? calibration.minimumSampleSize : 100;
  const metric = typeof calibration.metricName === 'string' ? calibration.metricName : 'диагностическая метрика';
  const start = typeof calibration.referenceStartDate === 'string' ? calibration.referenceStartDate : '—';
  const end = typeof calibration.referenceEndDate === 'string' ? calibration.referenceEndDate : '—';
  return sampleSize < minimum
    ? `Калибровка перцентиля: недостаточно наблюдений ${sampleSize}/${minimum} · ${metric}`
    : `Калибровка перцентиля: n=${sampleSize} · ${metric} · ${start} — ${end}`;
}

interface SignalDetailData {
  signal: {
    id: number;
    signalDate: string;
    plannedEntryDate: string;
    secid: string;
    pairSecid: string | null;
    strategyCode: string;
    strategyVersion: string;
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
    paramsSnapshot: Record<string, unknown>;
    riskNotes: string[];
  };
  instrument: {
    secid: string;
    name: string;
    sector: string;
    lotSize: number;
    avgDailyTurnoverRub: number;
  } | null;
  strategy: {
    code: string;
    name: string;
    hypothesisType: string;
    version: string;
    status: string;
  } | null;
  riskPlan: {
    status: 'READY' | 'UNAVAILABLE';
    reason: string | null;
    referenceNotionalRub: number;
    riskBaseRub: number | null;
    grossExposureRub: number | null;
    primaryQuantity: number | null;
    pairQuantity: number | null;
    primaryDirection: 'Long' | 'Short' | null;
    pairDirection: 'Long' | 'Short' | null;
    primaryNotionalRub: number | null;
    pairNotionalRub: number | null;
    stopLossPct: number | null;
    takeProfitPct: number | null;
    stopLossPrice: number | null;
    takeProfitPrice: number | null;
    maxLossRub: number | null;
    grossRewardRub: number | null;
    estimatedCostsRub: number | null;
    netRewardRub: number | null;
    riskReward: number | null;
    holdingDays: number;
    exitRule: string;
    pricingNote: string;
  };
  priceHistory: Array<{
    tradeDate: string;
    open: number;
    high: number;
    low: number;
    close: number;
    turnoverRub: number;
  }>;
  analogousTrades: Array<{
    signalDate: string;
    entryDate: string;
    exitDate: string;
    direction: string;
    deviationValue: number;
    entryPrice: number;
    exitPrice: number;
    grossReturnPct: number;
    netReturnPct: number;
  }>;
  yearlyBreakdown: Array<{
    year: string;
    tradesCount: number;
    grossReturnPct: number;
    netReturnPct: number;
    winRatePct: number;
    sharpeRatio: number;
  }>;
  trainMetrics: {
    netReturnPct: number;
    meanTradeReturnPct: number;
    winRatePct: number;
    sharpeRatio: number;
    tradesCount: number;
  };
  testMetrics: {
    netReturnPct: number;
    meanTradeReturnPct: number;
    winRatePct: number;
    sharpeRatio: number;
    tradesCount: number;
  };
  costSensitivity: Array<{
    commissionPerSideBps: number;
    label: string;
    netReturnPct: number;
    meanTradeReturnPct: number;
    profitable: boolean;
  }>;
  corporateEvents: Array<{
    eventType: string;
    exDate: string;
    description: string;
  }>;
  pitFinancials: Array<{
    reportPeriod: string;
    standard: string;
    publicationDate: string;
    effectiveTradeDate: string;
    pe: number;
    evEbitda: number;
    fcfYield: number;
    debtEbitda: number;
  }>;
  intradayExecutionSummary?: {
    hourlyBarsCount: number;
    firstHourSessionsCount: number;
    avgFirstHourVwapVsOpenBps: number;
    avgHourlyRangePct: number;
    recentHourlyBars: Array<{
      tradeDate: string;
      open: number;
      high: number;
      low: number;
      close: number;
      turnoverRub: number;
    }>;
  };
}

/** Модальное окно детального анализа выбранного торгового сигнала. */
export function SignalCardModal({
  signalId,
  brokerTariffId = 'bcs_trader',
  onClose,
  onPaperTradeCreated,
}: {
  signalId: number | null;
  brokerTariffId?: string;
  onClose: () => void;
  onPaperTradeCreated?: () => void;
}) {
  const { apiFetch } = useApi();
  const [data, setData] = useState<SignalDetailData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [paperOpen, setPaperOpen] = useState(false);
  const [paperNotional, setPaperNotional] = useState(500000);
  const [paperPlannedPrice, setPaperPlannedPrice] = useState('');
  const [paperPrice, setPaperPrice] = useState<number>(0);
  const [paperPairPrice, setPaperPairPrice] = useState('');
  const [paperPlannedPairPrice, setPaperPlannedPairPrice] = useState('');
  const [paperPrimaryEntryAt, setPaperPrimaryEntryAt] = useState('');
  const [paperPairEntryAt, setPaperPairEntryAt] = useState('');
  const [paperPrimaryQuantity, setPaperPrimaryQuantity] = useState('');
  const [paperPairQuantity, setPaperPairQuantity] = useState('');
  const [paperNotes, setPaperNotes] = useState('');
  const [paperSaving, setPaperSaving] = useState(false);
  const [paperFeedback, setPaperFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (!signalId) {
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPaperOpen(false);
    setPaperFeedback(null);
    apiFetch<SignalDetailData>(`/api/screener/signals/${signalId}`)
      .then((res) => {
        if (!cancelled) {
          setData(res);
          // The previous close is not the next session's executable Open. Require explicit planned and actual fills.
          setPaperPlannedPrice('');
          setPaperPrice(0);
          setPaperPairPrice('');
          setPaperPlannedPairPrice('');
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Ошибка загрузки');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [signalId, apiFetch]);

  const handleBookPaperTrade = async () => {
    if (!data) return;
    const pairEntryPrice = data.signal.pairSecid ? Number(paperPairPrice) : null;
    const plannedPairEntryPrice = data.signal.pairSecid ? Number(paperPlannedPairPrice) : null;
    const rawHedgeRatio = data.signal.paramsSnapshot.hedgeRatio;
    const hedgeRatio = typeof rawHedgeRatio === 'number' ? rawHedgeRatio : null;
    if (!paperPlannedPrice || !Number.isFinite(Number(paperPlannedPrice)) || Number(paperPlannedPrice) <= 0) {
      setPaperFeedback('Укажите плановую цену входа основной ноги. Цена закрытия предыдущей сессии не является ценой исполнения.');
      return;
    }
    if (!Number.isFinite(paperPrice) || paperPrice <= 0) {
      setPaperFeedback('Укажите фактическую цену исполнения основной ноги.');
      return;
    }
    if (data.signal.pairSecid && (!Number.isFinite(pairEntryPrice) || pairEntryPrice! <= 0)) {
      setPaperFeedback(`Укажите фактическую цену входа второй ноги ${data.signal.pairSecid}.`);
      return;
    }
    if (data.signal.pairSecid && (!Number.isFinite(plannedPairEntryPrice) || plannedPairEntryPrice! <= 0)) {
      setPaperFeedback(`Укажите плановую цену входа второй ноги ${data.signal.pairSecid} для расчёта проскальзывания.`);
      return;
    }
    if (data.signal.strategyCode === 'H7' && (!hedgeRatio || hedgeRatio <= 0)) {
      setPaperFeedback('В данных сигнала H7 отсутствует коэффициент хеджирования. Сначала обновите сигналы после новой версии.');
      return;
    }
    if (data.signal.pairSecid && (
      !paperPrimaryQuantity || !paperPairQuantity ||
      !Number.isInteger(Number(paperPrimaryQuantity)) || Number(paperPrimaryQuantity) <= 0 ||
      !Number.isInteger(Number(paperPairQuantity)) || Number(paperPairQuantity) <= 0
    )) {
      setPaperFeedback('Для точного PnL укажите фактическое целое количество обеих ног.');
      return;
    }
    setPaperSaving(true);
    setPaperFeedback(null);
    try {
      await apiFetch('/api/paper-trades', {
        method: 'POST',
        body: JSON.stringify({
          signalId: data.signal.id,
          secid: data.signal.secid,
          pairSecid: data.signal.pairSecid,
          strategyCode: data.signal.strategyCode,
          direction: data.signal.direction,
          brokerTariffId,
          signalDate: data.signal.signalDate,
          entryDate: data.signal.plannedEntryDate,
          plannedEntryPrice: Number(paperPlannedPrice),
          actualEntryPrice: paperPrice,
          ...(pairEntryPrice !== null ? { pairEntryPrice } : {}),
          ...(plannedPairEntryPrice !== null ? { plannedPairEntryPrice } : {}),
          ...(paperPrimaryEntryAt ? { primaryEntryAt: `${paperPrimaryEntryAt}:00+03:00` } : {}),
          ...(paperPairEntryAt ? { pairEntryAt: `${paperPairEntryAt}:00+03:00` } : {}),
          ...(paperPrimaryQuantity ? { primaryQuantity: Number(paperPrimaryQuantity) } : {}),
          ...(paperPairQuantity ? { pairQuantity: Number(paperPairQuantity) } : {}),
          ...(data.signal.pairSecid ? { deviationValue: data.signal.deviationValue } : {}),
          ...(hedgeRatio !== null ? { hedgeRatio } : {}),
          notionalRub: paperNotional,
          notes: paperNotes,
        }),
      });
      setPaperFeedback('Сделка зафиксирована в дневнике (Paper Trading).');
      setPaperOpen(false);
      onPaperTradeCreated?.();
    } catch (err) {
      setPaperFeedback(err instanceof Error ? err.message : 'Ошибка записи сделки');
    } finally {
      setPaperSaving(false);
    }
  };

  if (!signalId) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl bg-white h-full overflow-y-auto border-l border-slate-200 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between gap-4">
          <div>
            {data ? (
              <>
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span>{data.strategy?.name ?? data.signal.strategyCode}</span>
                  <span aria-hidden="true">·</span>
                  <span>{data.instrument?.sector ?? 'MOEX'}</span>
                  <span aria-hidden="true">·</span>
                  <span>Статус: {data.signal.verificationStatus}</span>
                </div>
                <h2 className="text-xl font-semibold text-slate-900 mt-0.5">
                  {data.signal.secid} — {data.instrument?.name ?? data.signal.secid}
                  {data.signal.pairSecid ? ` / ${data.signal.pairSecid}` : ''}
                </h2>
                {data.signal.researchOnly && (
                  <p className="mt-2 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                    Исследовательский сигнал: гипотеза закрыта, результат не подтверждён для торговли.
                  </p>
                )}
              </>
            ) : (
              <h2 className="text-lg font-semibold text-slate-900">Карточка торгового сигнала</h2>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors"
            aria-label="Закрыть карточку сигнала"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-6">
          {loading && (
            <div className="space-y-4">
              <div className="h-20 bg-slate-100 animate-pulse rounded-md" />
              <div className="h-56 bg-slate-100 animate-pulse rounded-md" />
              <div className="h-40 bg-slate-100 animate-pulse rounded-md" />
            </div>
          )}

          {error && (
            <div className="p-4 border border-red-200 bg-red-50 text-red-800 text-sm rounded-md">
              {error}
            </div>
          )}

          {data && !loading && (
            <>
              {/* Trade Scenario Strip */}
              <div className="grid grid-cols-2 md:grid-cols-4 border border-slate-200 rounded-md divide-y md:divide-y-0 md:divide-x divide-slate-200 bg-slate-50/50">
                <div className="p-4">
                  <div className="text-xs text-slate-500">Направление и сила</div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span
                      className={`text-base font-semibold ${
                        data.signal.direction === 'Long'
                          ? 'text-emerald-700'
                          : data.signal.direction === 'Short'
                          ? 'text-rose-700'
                          : 'text-blue-700'
                      }`}
                    >
                      {data.signal.direction}
                    </span>
                    <span className="font-mono tabular-nums text-sm text-slate-700">
                      {data.signal.signalStrength === null ? 'Н/Д' : `${data.signal.signalStrength.toFixed(0)} / 100` }
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    Исторический перцентиль экстремальности, не вероятность прибыли
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    {getStrengthCalibrationSummary(data.signal.paramsSnapshot)}
                  </div>
                </div>

                <div className="p-4">
                  <div className="text-xs text-slate-500">Дата возможного входа (Open t+1)</div>
                  <div className="mt-1 font-mono tabular-nums text-base font-semibold text-slate-900">
                    {data.signal.plannedEntryDate}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                    Предыдущее закрытие: {data.signal.closePrice.toFixed(2)} ₽ · цена Open заранее неизвестна
                  </div>
                </div>

                <div className="p-4">
                  <div className="text-xs text-slate-500">Горизонт и издержки</div>
                  <div className="mt-1 font-mono tabular-nums text-base font-semibold text-slate-900">
                    {data.signal.holdingDays} сессий
                  </div>
                  {(() => {
                    const tariff = getBrokerTariff(brokerTariffId);
                    const isPair = data.signal.direction === 'Pair / Spread';
                    const baseCommBps = 3.45 * 2 * (isPair ? 2 : 1) + (isPair ? 0.5 : 0);
                    const brokerCommBps = calcBrokerRoundTripCommissionBps(tariff, isPair);
                    const adjCostBps = Math.max(
                      0,
                      data.signal.expectedCostBps + (brokerCommBps - baseCommBps)
                    );
                    return (
                      <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                        {tariff.broker}: {adjCostBps.toFixed(1)} б.п. (круг)
                      </div>
                    );
                  })()}
                </div>

                <div className="p-4">
                  <div className="text-xs text-slate-500">Ист. среднее (после изд.)</div>
                  {(() => {
                    const tariff = getBrokerTariff(brokerTariffId);
                    const isPair = data.signal.direction === 'Pair / Spread';
                    const baseCommBps = 3.45 * 2 * (isPair ? 2 : 1) + (isPair ? 0.5 : 0);
                    const brokerCommBps = calcBrokerRoundTripCommissionBps(tariff, isPair);
                    const adjNet = data.signal.histMeanNetReturnPct - (brokerCommBps - baseCommBps) / 100;
                    return (
                      <div
                        className={`mt-1 font-mono tabular-nums text-base font-semibold ${
                          adjNet >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {adjNet >= 0 ? '+' : ''}
                        {adjNet.toFixed(2)}%
                      </div>
                    );
                  })()}
                  <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                    Win Rate {data.signal.histWinRatePct.toFixed(1)}% · n={data.signal.sampleSize}
                  </div>
                </div>
              </div>

              <section className="border border-slate-200 rounded-md p-4 bg-white space-y-3" aria-label="План риска">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">План сделки и риск</h3>
                  <span className="text-[11px] text-slate-500">
                    Расчётный объём: {data.riskPlan.referenceNotionalRub.toLocaleString('ru-RU')} ₽
                  </span>
                </div>
                {data.riskPlan.status === 'UNAVAILABLE' ? (
                  <p className="text-sm text-amber-800 bg-amber-50 rounded p-3">
                    {data.riskPlan.reason ?? 'Недостаточно данных для расчёта плана риска.'}
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                      <div>
                        <div className="text-[11px] text-slate-500">Количество {data.signal.secid} · {data.riskPlan.primaryDirection}</div>
                        <div className="font-mono font-semibold text-sm">{data.riskPlan.primaryQuantity?.toLocaleString('ru-RU')} шт.</div>
                      </div>
                      {data.signal.pairSecid && (
                        <div>
                          <div className="text-[11px] text-slate-500">Количество {data.signal.pairSecid} · {data.riskPlan.pairDirection}</div>
                          <div className="font-mono font-semibold text-sm">{data.riskPlan.pairQuantity?.toLocaleString('ru-RU')} {data.signal.strategyCode === 'H1' ? 'контр.' : 'шт.'}</div>
                        </div>
                      )}
                      <div>
                        <div className="text-[11px] text-slate-500">Stop-Loss</div>
                        <div className="font-mono font-semibold text-sm text-rose-700">
                          {data.riskPlan.stopLossPct?.toFixed(2)}%
                          {data.riskPlan.stopLossPrice !== null ? ` · ${data.riskPlan.stopLossPrice.toFixed(2)} ₽` : ''}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">Take-Profit</div>
                        <div className="font-mono font-semibold text-sm text-emerald-700">
                          {data.riskPlan.takeProfitPct?.toFixed(2)}%
                          {data.riskPlan.takeProfitPrice !== null ? ` · ${data.riskPlan.takeProfitPrice.toFixed(2)} ₽` : ''}
                        </div>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 border-t border-slate-100 pt-3">
                      <div>
                        <div className="text-[11px] text-slate-500">Риск до стопа с издержками</div>
                        <div className="font-mono font-semibold text-sm text-rose-700">
                          {data.riskPlan.maxLossRub?.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">Прибыль до издержек</div>
                        <div className="font-mono font-semibold text-sm">
                          {data.riskPlan.grossRewardRub?.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">Издержки по модели скринера</div>
                        <div className="font-mono font-semibold text-sm">
                          {data.riskPlan.estimatedCostsRub?.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">R/R · прибыль нетто</div>
                        <div className="font-mono font-semibold text-sm">
                          {data.riskPlan.riskReward?.toFixed(2) ?? 'Н/Д'} · {data.riskPlan.netRewardRub?.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                        </div>
                      </div>
                    </div>
                    <div className="text-[11px] text-slate-500 space-y-1">
                      <p>Совокупный номинал ног: {data.riskPlan.grossExposureRub?.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽. {data.riskPlan.exitRule}</p>
                      <p>{data.riskPlan.pricingNote} Объём 500 000 ₽ — единый ориентир для сравнения сигналов, не рекомендация по размеру личной позиции.</p>
                    </div>
                  </>
                )}
              </section>

              {data.testMetrics.netReturnPct < 0 && data.testMetrics.sharpeRatio <= 0 && (
                <div role="alert" className="border border-rose-300 bg-rose-50 text-rose-900 rounded-md p-3 text-sm">
                  <strong>Отрицательное OOS-свидетельство.</strong> На тестовом периоде стратегия показала отрицательную чистую доходность ({data.testMetrics.netReturnPct.toFixed(2)}%) и Sharpe ({data.testMetrics.sharpeRatio.toFixed(2)}). Перцентиль сигнала не отменяет этот результат. Используйте сигнал только для исследования и Paper Trading, не как подтверждённую торговую рекомендацию.
                </div>
              )}

              {/* Quick Book Paper Trade Bar */}
              <div className="border border-slate-200 rounded-md p-3.5 bg-white space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs text-slate-600">
                    Зафиксируйте плановое или фактическое исполнение сигнала в журнале Paper Trading для сверки проскальзывания с моделью.
                  </div>
                  <button
                    type="button"
                    onClick={() => setPaperOpen((prev) => !prev)}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 whitespace-nowrap shrink-0"
                  >
                    {paperOpen ? 'Скрыть форму' : 'Открыть бумажную сделку'}
                  </button>
                </div>
                {paperFeedback && (
                  <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded">
                    {paperFeedback}
                  </div>
                )}
                {paperOpen && (
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 text-xs items-end">
                    <label>
                      <span className="text-slate-600 block mb-1">Плановая цена входа (₽)</span>
                      <input type="number" min="0.000001" step="0.01" value={paperPlannedPrice}
                        onChange={(e) => setPaperPlannedPrice(e.target.value)}
                        placeholder="Цена, по которой планируете войти"
                        className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" required />
                    </label>
                    <label>
                      <span className="text-slate-600 block mb-1">Объём позиции (₽)</span>
                      <input
                        type="number"
                        step={50000}
                        min={1000}
                        value={paperNotional}
                        onChange={(e) => setPaperNotional(Number(e.target.value))}
                        className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
                      />
                    </label>
                    <label>
                      <span className="text-slate-600 block mb-1">Фактическая цена исполнения (₽)</span>
                      <input
                        type="number"
                        min="0.000001"
                        step="0.01"
                        value={paperPrice}
                        onChange={(e) => setPaperPrice(Number(e.target.value))}
                        className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono"
                      />
                    </label>
                    {data.signal.pairSecid && (
                      <label>
                        <span className="text-slate-600 block mb-1">Плановая цена входа {data.signal.pairSecid} (₽)</span>
                        <input type="number" min="0.000001" step="0.01" value={paperPlannedPairPrice}
                          onChange={(e) => setPaperPlannedPairPrice(e.target.value)}
                          placeholder="Для оценки проскальзывания"
                          className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" required />
                      </label>
                    )}
                    {data.signal.pairSecid && (
                      <label>
                        <span className="text-slate-600 block mb-1">Фактическая цена входа {data.signal.pairSecid} (₽)</span>
                        <input type="number" min="0.000001" step="0.01" value={paperPairPrice}
                          onChange={(e) => setPaperPairPrice(e.target.value)}
                          placeholder="Обязательно для парной сделки"
                          className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" required />
                      </label>
                    )}
                    <label>
                      <span className="text-slate-600 block mb-1">Время входа {data.signal.secid} (МСК, необязательно)</span>
                      <input type="datetime-local" value={paperPrimaryEntryAt}
                        onChange={(e) => setPaperPrimaryEntryAt(e.target.value)}
                        className="w-full border border-slate-300 rounded px-2 py-1.5" />
                    </label>
                    {data.signal.pairSecid && <>
                      <label>
                        <span className="text-slate-600 block mb-1">Время входа {data.signal.pairSecid} (МСК)</span>
                        <input type="datetime-local" value={paperPairEntryAt}
                          onChange={(e) => setPaperPairEntryAt(e.target.value)}
                          className="w-full border border-slate-300 rounded px-2 py-1.5" />
                      </label>
                      <label>
                        <span className="text-slate-600 block mb-1">Количество {data.signal.secid} (акции)</span>
                        <input type="number" min="1" step="1" required value={paperPrimaryQuantity}
                          onChange={(e) => setPaperPrimaryQuantity(e.target.value)}
                          className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" />
                      </label>
                      <label>
                        <span className="text-slate-600 block mb-1">Количество {data.signal.pairSecid} (контракты / шт.)</span>
                        <input type="number" min="1" step="1" required value={paperPairQuantity}
                          onChange={(e) => setPaperPairQuantity(e.target.value)}
                          className="w-full border border-slate-300 rounded px-2 py-1.5 font-mono" />
                      </label>
                    </>}
                    <label>
                      <span className="text-slate-600 block mb-1">Заметка</span>
                      <input
                        type="text"
                        value={paperNotes}
                        onChange={(e) => setPaperNotes(e.target.value)}
                        placeholder="Утренний аукцион / лимит..."
                        className="w-full border border-slate-300 rounded px-2 py-1.5"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={handleBookPaperTrade}
                      disabled={paperSaving}
                      className="px-3 py-1.5 text-xs font-medium bg-blue-700 text-white rounded hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
                    >
                      {paperSaving ? 'Сохранение...' : 'Записать в дневник'}
                    </button>
                  </div>
                )}
              </div>

              {/* Reason & Data Quality */}
              <div className="border border-slate-200 rounded-md p-4 space-y-3">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Причина возникновения сигнала и сценарий сделки
                    </h3>
                    <p className="text-sm text-slate-700 mt-1 leading-relaxed">
                      {data.signal.reasonSummary}
                    </p>
                  </div>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-medium">
                    {data.signal.dataQualityFlag === 'OK' ? (
                      <span className="inline-flex items-center gap-1 text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" /> Данные валидированы
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-amber-700">
                        <AlertTriangle className="w-4 h-4" /> Data Warning
                      </span>
                    )}
                  </div>
                </div>

                <div className="pt-2 border-t border-slate-100 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  {Object.entries(data.signal.paramsSnapshot).map(([k, v]) => (
                    <div key={k}>
                      <span className="text-slate-500">{k}: </span>
                      <span className="font-mono tabular-nums text-slate-800 font-medium break-words">
                        {v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Price & Signal Chart */}
              <PriceSignalChart
                bars={data.priceHistory}
                markers={data.analogousTrades.map((t) => ({
                  signalDate: t.signalDate,
                  direction: t.direction,
                  netReturnPct: t.netReturnPct,
                }))}
              />

              {/* 1h Intraday Execution Quality Analysis */}
              {data.intradayExecutionSummary && data.intradayExecutionSummary.hourlyBarsCount > 0 && (
                <div className="border border-slate-200 rounded-md p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      Внутридневная микроструктура исполнения (свечи 1h MOEX ISS)
                    </h3>
                    <div className="text-xs font-mono tabular-nums text-slate-600">
                      Часов в базе: {data.intradayExecutionSummary.hourlyBarsCount} · Ср. часовой размах:{' '}
                      {data.intradayExecutionSummary.avgHourlyRangePct.toFixed(2)}% · VWAP 10:00 vs Open:{' '}
                      <strong
                        className={
                          Math.abs(data.intradayExecutionSummary.avgFirstHourVwapVsOpenBps) <= 25
                            ? 'text-emerald-700'
                            : 'text-amber-700'
                        }
                      >
                        {data.intradayExecutionSummary.avgFirstHourVwapVsOpenBps >= 0 ? '+' : ''}
                        {data.intradayExecutionSummary.avgFirstHourVwapVsOpenBps.toFixed(1)} б.п.
                      </strong>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-[11px] font-mono tabular-nums">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500 font-sans">
                          <th className="text-left py-1">Час (МСК)</th>
                          <th className="text-right py-1">Open</th>
                          <th className="text-right py-1">High</th>
                          <th className="text-right py-1">Low</th>
                          <th className="text-right py-1">Close</th>
                          <th className="text-right py-1">Оборот (млн ₽)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.intradayExecutionSummary.recentHourlyBars.slice(-8).reverse().map((hb) => (
                          <tr key={hb.tradeDate}>
                            <td className="py-1 text-slate-700">{hb.tradeDate}</td>
                            <td className="text-right">{hb.open.toFixed(2)}</td>
                            <td className="text-right text-slate-600">{hb.high.toFixed(2)}</td>
                            <td className="text-right text-slate-600">{hb.low.toFixed(2)}</td>
                            <td className="text-right font-semibold text-slate-900">{hb.close.toFixed(2)}</td>
                            <td className="text-right text-slate-600">
                              {(hb.turnoverRub / 1e6).toFixed(1)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* TRAIN vs TEST / OOS & Cost Sensitivity */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="border border-slate-200 rounded-md p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-3">
                    Проверка TRAIN vs TEST (OOS) по стратегии
                  </h3>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500">
                        <th className="text-left py-1.5 font-medium">Метрика</th>
                        <th className="text-right py-1.5 font-medium">TRAIN</th>
                        <th className="text-right py-1.5 font-medium">TEST (OOS)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      <tr>
                        <td className="py-1.5 font-sans text-slate-700">Сделок</td>
                        <td className="text-right">{data.trainMetrics.tradesCount}</td>
                        <td className="text-right">{data.testMetrics.tradesCount}</td>
                      </tr>
                      <tr>
                        <td className="py-1.5 font-sans text-slate-700">Чистая доходность</td>
                        <td className="text-right">{data.trainMetrics.netReturnPct.toFixed(2)}%</td>
                        <td className="text-right font-semibold text-slate-900">
                          {data.testMetrics.netReturnPct.toFixed(2)}%
                        </td>
                      </tr>
                      <tr>
                        <td className="py-1.5 font-sans text-slate-700">Средняя сделка (нетто)</td>
                        <td className="text-right">{data.trainMetrics.meanTradeReturnPct.toFixed(3)}%</td>
                        <td className="text-right">{data.testMetrics.meanTradeReturnPct.toFixed(3)}%</td>
                      </tr>
                      <tr>
                        <td className="py-1.5 font-sans text-slate-700">Sharpe Ratio</td>
                        <td className="text-right">{data.trainMetrics.sharpeRatio.toFixed(2)}</td>
                        <td className="text-right">{data.testMetrics.sharpeRatio.toFixed(2)}</td>
                      </tr>
                      <tr>
                        <td className="py-1.5 font-sans text-slate-700">Win Rate</td>
                        <td className="text-right">{data.trainMetrics.winRatePct.toFixed(1)}%</td>
                        <td className="text-right">{data.testMetrics.winRatePct.toFixed(1)}%</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div className="border border-slate-200 rounded-md p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-3">
                    Результаты по годам и устойчивость к комиссиям
                  </h3>
                  <table className="w-full text-xs mb-3">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500">
                        <th className="text-left py-1.5 font-medium">Год</th>
                        <th className="text-right py-1.5 font-medium">Сделок</th>
                        <th className="text-right py-1.5 font-medium">Нетто</th>
                        <th className="text-right py-1.5 font-medium">Sharpe</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {data.yearlyBreakdown.map((y) => (
                        <tr key={y.year}>
                          <td className="py-1.5 text-slate-800">{y.year}</td>
                          <td className="text-right">{y.tradesCount}</td>
                          <td
                            className={`text-right ${
                              y.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                            }`}
                          >
                            {y.netReturnPct >= 0 ? '+' : ''}
                            {y.netReturnPct.toFixed(2)}%
                          </td>
                          <td className="text-right">{y.sharpeRatio.toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="pt-2 border-t border-slate-100 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600">
                    {data.costSensitivity.map((c) => (
                      <span key={c.commissionPerSideBps} className="font-mono tabular-nums">
                        {c.commissionPerSideBps} б.п.:{' '}
                        <strong className={c.profitable ? 'text-emerald-700' : 'text-rose-700'}>
                          {c.netReturnPct >= 0 ? '+' : ''}
                          {c.netReturnPct.toFixed(1)}%
                        </strong>
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {/* Analogous Historical Signals on This Ticker */}
              <div className="border border-slate-200 rounded-md p-4">
                <h3 className="text-sm font-semibold text-slate-900 mb-3">
                  История аналогичных сигналов по {data.signal.secid} (вход на следующий день)
                </h3>
                {data.analogousTrades.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    По данной бумаге аналогичных исторических сигналов за период недостаточно.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500">
                          <th className="text-left py-2 font-medium">Сигнал</th>
                          <th className="text-left py-2 font-medium">Вход (Open t+1)</th>
                          <th className="text-left py-2 font-medium">Выход</th>
                          <th className="text-left py-2 font-medium">Напр.</th>
                          <th className="text-right py-2 font-medium">Откл.</th>
                          <th className="text-right py-2 font-medium">Валовая</th>
                          <th className="text-right py-2 font-medium">Чистая</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                        {data.analogousTrades.map((tr, i) => (
                          <tr key={i} className="hover:bg-slate-50">
                            <td className="py-1.5 text-slate-700">{tr.signalDate}</td>
                            <td className="py-1.5 text-slate-700">
                              {tr.entryDate} ({tr.entryPrice.toFixed(1)})
                            </td>
                            <td className="py-1.5 text-slate-700">
                              {tr.exitDate} ({tr.exitPrice.toFixed(1)})
                            </td>
                            <td className="py-1.5 font-sans">{tr.direction}</td>
                            <td className="text-right">{tr.deviationValue.toFixed(2)}</td>
                            <td className="text-right">{tr.grossReturnPct.toFixed(2)}%</td>
                            <td
                              className={`text-right font-medium ${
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
                )}
              </div>

              {/* Risk Factors & Corporate Events / PIT */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="border border-slate-200 rounded-md p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-2 flex items-center gap-1.5">
                    <Info className="w-4 h-4 text-slate-500" /> Основные риски и ограничения
                  </h3>
                  <ul className="space-y-1.5 text-xs text-slate-700 list-disc pl-4">
                    {data.signal.riskNotes.map((note, idx) => (
                      <li key={idx}>{note}</li>
                    ))}
                    <li>
                      Временная логика: сигнал рассчитан после закрытия {data.signal.signalDate}, вход
                      возможен только на открытии сессии {data.signal.plannedEntryDate}.
                    </li>
                  </ul>
                </div>

                <div className="border border-slate-200 rounded-md p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">
                    Корпоративные события и PIT-снимки
                  </h3>
                  {data.corporateEvents.length > 0 ? (
                    <ul className="space-y-1 text-xs text-slate-700 mb-2">
                      {data.corporateEvents.slice(0, 3).map((ev, idx) => (
                        <li key={idx} className="font-mono">
                          {ev.exDate}: <span className="font-sans">{ev.description}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-slate-500 mb-2">Ближайших корпоративных событий не зафиксировано.</p>
                  )}
                  {data.pitFinancials.length > 0 && (
                    <div className="pt-2 border-t border-slate-100 text-[11px] text-slate-600 font-mono tabular-nums">
                      Последний PIT ({data.pitFinancials[0].reportPeriod}, публ.{' '}
                      {data.pitFinancials[0].publicationDate}): P/E {data.pitFinancials[0].pe.toFixed(1)}x ·
                      EV/EBITDA {data.pitFinancials[0].evEbitda.toFixed(1)}x · FCF{' '}
                      {data.pitFinancials[0].fcfYield.toFixed(1)}%
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
