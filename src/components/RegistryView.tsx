/**
 * @file Вкладка «Реестр исследований»: неизменяемый журнал всех проведённых бэктестов
 * (включая отрицательные и архивные H5/H6) для предотвращения data-snooping и повторного подбора.
 */
import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { BacktestMetrics, CostStressPoint, YearlyStat } from '../types/quant.ts';

/** Запись исторического эксперимента в реестре исследований. */
export interface ExperimentRow {
  id: number;
  experimentCode: string;
  strategyCode: string;
  strategyVersion: string;
  paramsJson: Record<string, unknown>;
  paramsHash: string;
  dateFrom: string;
  dateTo: string;
  trainEndDate: string;
  instrumentsCount: number;
  tradesCount: number;
  commissionBps: number;
  slippageModel: string;
  slippageBps: number;
  trainMetrics: BacktestMetrics;
  testMetrics: BacktestMetrics;
  yearlyBreakdown: YearlyStat[];
  costSensitivity: CostStressPoint[];
  researchDiagnostics?: Record<string, unknown>;
  status: string;
  isNegativeResult: boolean;
  notes: string;
  createdAt: string;
}

/** Таблица реестра экспериментов с фильтрацией по стратегии/результату и раскрытием параметров. */
export function RegistryView({ experiments }: { experiments: ExperimentRow[] }) {
  const [strategyFilter, setStrategyFilter] = useState('ALL');
  const [onlyNegative, setOnlyNegative] = useState<'ALL' | 'POSITIVE' | 'NEGATIVE'>('ALL');
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [selectedExperimentIds, setSelectedExperimentIds] = useState<number[]>([]);

  const selectedExperiments = useMemo(
    () => experiments.filter((experiment) => selectedExperimentIds.includes(experiment.id)),
    [experiments, selectedExperimentIds]
  );
  const comparisonAssumptionKeys = [
    'fundingMode', 'fundingRateAnnualPct', 'brokerBorrowSpreadPct',
    'commissionBuyBps', 'commissionSellBps', 'exchangeFeeBps',
    'futuresContractFeeRub', 'initialCapitalRub', 'marketImpactCoefficientBps',
  ];
  const comparisonAssumptionsKnown = selectedExperiments.length < 2 || selectedExperiments.every((experiment) =>
    comparisonAssumptionKeys.every((key) => experiment.researchDiagnostics?.[key] !== undefined)
  );
  const comparisonConditionsMatch = selectedExperiments.length < 2 || (
    comparisonAssumptionsKnown && selectedExperiments.every((experiment) => {
      const first = selectedExperiments[0];
      return experiment.dateFrom === first.dateFrom &&
        experiment.dateTo === first.dateTo &&
        experiment.trainEndDate === first.trainEndDate &&
        experiment.commissionBps === first.commissionBps &&
        experiment.slippageModel === first.slippageModel &&
        experiment.slippageBps === first.slippageBps &&
        comparisonAssumptionKeys.every((key) =>
          experiment.researchDiagnostics?.[key] === first.researchDiagnostics?.[key]
        );
    })
  );

  const toggleExperimentSelection = (id: number) => {
    setSelectedExperimentIds((current) => {
      if (current.includes(id)) return current.filter((value) => value !== id);
      if (current.length >= 7) return current;
      return [...current, id];
    });
  };

  const filtered = useMemo(() => {
    return experiments.filter((e) => {
      if (strategyFilter !== 'ALL' && e.strategyCode !== strategyFilter) return false;
      if (onlyNegative === 'NEGATIVE' && !e.isNegativeResult) return false;
      if (onlyNegative === 'POSITIVE' && e.isNegativeResult) return false;
      return true;
    });
  }, [experiments, strategyFilter, onlyNegative]);

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Реестр исследований (Research Registry)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Хранение всех проведённых экспериментов, включая отрицательные и закрытые гипотезы (H5, H6), для предотвращения случайного подбора параметров.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={strategyFilter}
            onChange={(e) => setStrategyFilter(e.target.value)}
            className="border border-slate-300 rounded px-2.5 py-1.5 bg-white"
          >
            <option value="ALL">Все стратегии</option>
            {['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'].map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
            {(
              [
                ['ALL', 'Все результаты'],
                ['POSITIVE', 'Перспективные'],
                ['NEGATIVE', 'Отрицательные / Закрытые'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setOnlyNegative(k)}
                className={`px-2.5 py-1 rounded transition-colors whitespace-nowrap shrink-0 ${
                  onlyNegative === k ? 'bg-white text-slate-900 shadow-xs font-medium' : 'text-slate-600'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {true && (
        <div className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Сравнение гипотез · {selectedExperiments.length}/7</h3>
              <p className="text-xs text-slate-600 mt-1">
                Отметьте флажки в колонке «Сравнить» у двух или более запусков в таблице ниже.
                Можно сравнивать разные гипотезы H1–H7 и несколько вариантов одной гипотезы.
                Сопоставляются сохранённые результаты TEST, а не текущие статусы стратегий.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSelectedExperimentIds([])}
              className="text-xs text-slate-600 underline underline-offset-2"
            >
              Сбросить выбор
            </button>
          </div>
          {selectedExperiments.length === 0 ? (
            <p className="text-sm text-slate-700">Пока ничего не выбрано. Найдите в таблице ниже столбец «Сравнить» и отметьте минимум два запуска.</p>
          ) : selectedExperiments.length === 1 ? (
            <p className="text-sm text-slate-700">Выбран 1 запуск ({selectedExperiments[0].strategyCode}). Отметьте ещё один запуск в таблице ниже.</p>
          ) : (
            <>
              {!comparisonConditionsMatch && (
                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                  {!comparisonAssumptionsKnown
                    ? 'Для части старых экспериментов не сохранены все параметры издержек и фондирования. Сравнение ориентировочное; для строгого вывода перезапустите гипотезы на одинаковом периоде, тарифе, проскальзывании и ставке фондирования.'
                    : 'Условия запусков различаются по периоду TRAIN/TEST, комиссиям, проскальзыванию, фондированию или модели ёмкости. Метрики показаны рядом, но прямое ранжирование некорректно. Повторите тесты с одинаковыми условиями.'}
                </p>
              )}
              <div className="overflow-x-auto">
                <table className="w-full min-w-[900px] text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="text-left py-2 pr-3 font-medium">Гипотеза / эксперимент</th>
                      <th className="text-right py-2 px-2 font-medium">TEST Net</th>
                      <th className="text-right py-2 px-2 font-medium">Sharpe</th>
                      <th className="text-right py-2 px-2 font-medium">Sortino</th>
                      <th className="text-right py-2 px-2 font-medium">Max DD</th>
                      <th className="text-right py-2 px-2 font-medium">Profit Factor</th>
                      <th className="text-right py-2 px-2 font-medium">Win rate</th>
                      <th className="text-right py-2 px-2 font-medium">Сделок</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedExperiments.map((experiment) => (
                      <tr key={experiment.id}>
                        <td className="py-2 pr-3">
                          <div className="font-semibold text-slate-900">{experiment.strategyCode} · {experiment.strategyVersion}</div>
                          <div className="font-mono text-[10px] text-slate-500">{experiment.experimentCode}</div>
                        </td>
                        <td className={`py-2 px-2 text-right font-mono font-semibold ${experiment.testMetrics.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {experiment.testMetrics.netReturnPct >= 0 ? '+' : ''}{experiment.testMetrics.netReturnPct.toFixed(2)}%
                        </td>
                        <td className="py-2 px-2 text-right font-mono">{experiment.testMetrics.sharpeRatio.toFixed(2)}</td>
                        <td className="py-2 px-2 text-right font-mono">{experiment.testMetrics.sortinoRatio.toFixed(2)}</td>
                        <td className="py-2 px-2 text-right font-mono">{experiment.testMetrics.maxDrawdownPct.toFixed(2)}%</td>
                        <td className="py-2 px-2 text-right font-mono">{experiment.testMetrics.profitFactor === null ? '∞' : experiment.testMetrics.profitFactor.toFixed(2)}</td>
                        <td className="py-2 px-2 text-right font-mono">{experiment.testMetrics.winRatePct.toFixed(1)}%</td>
                        <td className="py-2 px-2 text-right font-mono">{experiment.testMetrics.tradesCount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="text-[11px] text-slate-500">
                Период первого запуска: {selectedExperiments[0].dateFrom} — {selectedExperiments[0].dateTo}; граница TRAIN: {selectedExperiments[0].trainEndDate}. В расчёт сопоставимости входят комиссия, проскальзывание, фондирование, начальный капитал и модель рыночного воздействия.
              </div>
            </>
          )}
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                <th className="py-2.5 px-3 font-semibold text-blue-800">Сравнить</th>
                <th className="text-left py-2.5 px-3 font-medium">ID / Дата</th>
                <th className="text-left py-2.5 px-3 font-medium">Стратегия</th>
                <th className="text-left py-2.5 px-3 font-medium">Период TRAIN / TEST</th>
                <th className="text-right py-2.5 px-3 font-medium">Сделок</th>
                <th className="text-right py-2.5 px-3 font-medium">Издержки</th>
                <th className="text-right py-2.5 px-3 font-medium">TRAIN Net</th>
                <th className="text-right py-2.5 px-3 font-medium">TEST Net</th>
                <th className="text-right py-2.5 px-3 font-medium">TEST Sharpe</th>
                <th className="text-left py-2.5 px-3 font-medium">Статус</th>
                <th className="py-2.5 px-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map((exp) => {
                const isExp = expandedId === exp.id;
                const coverageDiagnostics = exp.researchDiagnostics?.universeDiagnostics as {
                  universe?: Record<string, number>;
                  funnel?: Record<string, number>;
                  instrumentCoverage?: Array<{
                    secid: string;
                    assetType: string;
                    sector: string;
                    barsInRange: number;
                    validBarsInRange: number;
                    firstDate: string | null;
                    lastDate: string | null;
                    averageTurnoverRub: number;
                    pitSnapshots: number;
                  }>;
                  limitations?: string[];
                } | undefined;
                return (
                  <React.Fragment key={exp.id}>
                    <tr
                      onClick={() => setExpandedId(isExp ? null : exp.id)}
                      className="hover:bg-slate-50 cursor-pointer"
                    >
                      <td className="py-2.5 px-3 text-center" onClick={(event) => event.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selectedExperimentIds.includes(exp.id)}
                          onChange={() => toggleExperimentSelection(exp.id)}
                          disabled={!selectedExperimentIds.includes(exp.id) && selectedExperimentIds.length >= 7}
                          aria-label={`Добавить ${exp.experimentCode} в сравнение`}
                          title="Добавить эксперимент в сравнение"
                        />
                      </td>
                      <td className="py-2.5 px-3 font-mono">
                        <div className="font-semibold text-slate-900">{exp.experimentCode}</div>
                        <div className="text-[11px] text-slate-500">
                          {exp.createdAt ? exp.createdAt.slice(0, 10) : exp.dateTo}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono">
                        {exp.strategyCode} · {exp.strategyVersion}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                        {exp.dateFrom} → {exp.trainEndDate} → {exp.dateTo}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        {exp.tradesCount}
                        <div className="text-[10px] text-slate-400">{exp.instrumentsCount} бумаг</div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600">
                        {exp.commissionBps} + {exp.slippageBps} б.п.
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                          exp.trainMetrics.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {exp.trainMetrics.netReturnPct >= 0 ? '+' : ''}
                        {exp.trainMetrics.netReturnPct.toFixed(2)}%
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold ${
                          exp.testMetrics.netReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {exp.testMetrics.netReturnPct >= 0 ? '+' : ''}
                        {exp.testMetrics.netReturnPct.toFixed(2)}%
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        {exp.testMetrics.sharpeRatio.toFixed(2)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap font-medium">
                        <span
                          className={
                            exp.status === 'OOS Confirmed' || exp.status === 'Promising'
                              ? 'text-emerald-700'
                              : exp.status === 'Archived' || exp.status === 'Failed'
                              ? 'text-rose-700'
                              : 'text-slate-700'
                          }
                        >
                          {exp.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-400">
                        {isExp ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                      </td>
                    </tr>
                    {isExp && (
                      <tr className="bg-slate-50/70">
                        <td colSpan={11} className="p-4 border-t border-slate-200 space-y-3">
                          <div className="text-xs text-slate-700">
                            <span className="font-semibold text-slate-900">Вывод эксперимента: </span>
                            {exp.notes}
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                            <div>
                              <div className="font-semibold text-slate-800 mb-1">
                                Параметры (хэш {exp.paramsHash})
                              </div>
                              <div className="font-mono text-[11px] text-slate-600 bg-white border border-slate-200 rounded p-2.5">
                                {Object.entries(exp.paramsJson)
                                  .map(([k, v]) => `${k}: ${String(v)}`)
                                  .join(' · ')}
                              </div>
                            </div>
                            <div>
                              <div className="font-semibold text-slate-800 mb-1">
                                Устойчивость к комиссиям
                              </div>
                              <div className="flex flex-wrap gap-3 bg-white border border-slate-200 rounded p-2.5 font-mono text-[11px]">
                                {exp.costSensitivity.map((c) => (
                                  <span key={c.commissionPerSideBps}>
                                    {c.commissionPerSideBps} б.п.:{' '}
                                    <strong className={c.profitable ? 'text-emerald-700' : 'text-rose-700'}>
                                      {c.netReturnPct.toFixed(1)}%
                                    </strong>
                                  </span>
                                ))}
                              </div>
                            </div>
                          </div>
                          {coverageDiagnostics && (
                            <div className="space-y-3">
                              <div className="font-semibold text-sm text-slate-900">Охват данных и воронка отбора</div>
                              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                                {[
                                  ['Акции в справочнике', coverageDiagnostics.universe?.equityInstruments],
                                  ['Акции с историей в периоде', coverageDiagnostics.universe?.equitiesWithBarsInRange],
                                  ['С валидными свечами', coverageDiagnostics.universe?.equitiesWithValidBarsInRange],
                                  ['С историей для lookback', coverageDiagnostics.universe?.equitiesWithAtLeastLookbackHistory],
                                  ['Фьючерсы в справочнике', coverageDiagnostics.universe?.futuresInstruments],
                                  ['Фьючерсы с базовой акцией', coverageDiagnostics.universe?.mappedFuturesWithSpot],
                                  ['Кандидаты пар H7', coverageDiagnostics.universe?.h7PairCandidates],
                                  ['Пары H7 с обеими ногами', coverageDiagnostics.universe?.h7PairsWithBothLegsInRange],
                                  ['Эмитенты с 2+ PIT-снимками', coverageDiagnostics.universe?.pitCoveredEquities],
                                ].map(([label, value]) => (
                                  <div key={String(label)} className="bg-white border border-slate-200 rounded p-2">
                                    <div className="text-slate-500">{label}</div>
                                    <div className="font-mono font-semibold text-slate-900">{value ?? '—'}</div>
                                  </div>
                                ))}
                              </div>
                              <div className="overflow-x-auto">
                                <table className="w-full text-[11px]">
                                  <thead className="text-slate-500 border-b border-slate-200">
                                    <tr>
                                      <th className="text-left py-1.5">Этап</th>
                                      <th className="text-right py-1.5">Наблюдений</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {[
                                      ['Кандидаты (инструмент × дата)', coverageDiagnostics.funnel?.candidateObservations],
                                      ['Есть валидные данные', coverageDiagnostics.funnel?.validDataObservations],
                                      ['Недостаточно истории', coverageDiagnostics.funnel?.insufficientHistoryObservations],
                                      ['Отсев по ликвидности', coverageDiagnostics.funnel?.liquidityFilteredObservations],
                                      ['Отсев по модели / PIT / факторам', coverageDiagnostics.funnel?.modelDataFilteredObservations],
                                      ['Отсев по корреляции / коинтеграции', coverageDiagnostics.funnel?.correlationFilteredObservations],
                                      ['Временные разрывы', coverageDiagnostics.funnel?.temporalGapFilteredObservations],
                                      ['Отсев по дивидендам', coverageDiagnostics.funnel?.dividendFilteredObservations],
                                      ['Отсев по ATR', coverageDiagnostics.funnel?.atrFilteredObservations],
                                      ['Отсев по режиму рынка', coverageDiagnostics.funnel?.regimeFilteredObservations],
                                      ['Рассчитан Z-score', coverageDiagnostics.funnel?.zScoreEvaluations],
                                      ['Пройден порог сигнала', coverageDiagnostics.funnel?.thresholdPassedObservations],
                                      ['Сгенерировано сигналов', coverageDiagnostics.funnel?.generatedSignals],
                                      ['Уникальных бумаг с сигналами', coverageDiagnostics.funnel?.uniqueSignalInstruments],
                                      ['Уникальных пар / бенчмарков с сигналами', coverageDiagnostics.funnel?.uniqueSignalPairs],
                                      ['Заблокировано позицией / cooldown', coverageDiagnostics.funnel?.blockedByPositionOrCooldown],
                                      ['Нет цены входа', coverageDiagnostics.funnel?.missingEntryBars],
                                      ['Нет цены второй ноги', coverageDiagnostics.funnel?.missingPairEntryBars],
                                      ['Открыто сделок', coverageDiagnostics.funnel?.executedTrades],
                                      ['Уникальных бумаг в сделках', coverageDiagnostics.funnel?.tradedInstruments],
                                      ['Уникальных пар в сделках', coverageDiagnostics.funnel?.tradedPairs],
                                    ].map(([label, value]) => (
                                      <tr key={String(label)} className="border-b border-slate-100">
                                        <td className="py-1.5 text-slate-600">{label}</td>
                                        <td className="py-1.5 text-right font-mono text-slate-900">{value ?? '—'}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                              {(coverageDiagnostics.instrumentCoverage?.length ?? 0) > 0 && (
                                <div className="overflow-x-auto">
                                  <div className="font-semibold text-xs text-slate-800 mb-1">Покрытие отдельных акций (первые 20 по числу свечей)</div>
                                  <table className="w-full text-[11px]">
                                    <thead className="text-slate-500 border-b border-slate-200">
                                      <tr>
                                        <th className="text-left py-1.5">SECID</th>
                                        <th className="text-right py-1.5">Свечи</th>
                                        <th className="text-right py-1.5">Валидные</th>
                                        <th className="text-left py-1.5">Период</th>
                                        <th className="text-right py-1.5">Ср. оборот, ₽</th>
                                        <th className="text-right py-1.5">PIT</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {coverageDiagnostics.instrumentCoverage?.slice(0, 20).map((item) => (
                                        <tr key={item.secid} className="border-b border-slate-100">
                                          <td className="py-1.5 font-mono">{item.secid}</td>
                                          <td className="py-1.5 text-right font-mono">{item.barsInRange}</td>
                                          <td className="py-1.5 text-right font-mono">{item.validBarsInRange}</td>
                                          <td className="py-1.5 font-mono">{item.firstDate ?? '—'} → {item.lastDate ?? '—'}</td>
                                          <td className="py-1.5 text-right font-mono">{Math.round(item.averageTurnoverRub).toLocaleString('ru-RU')}</td>
                                          <td className="py-1.5 text-right font-mono">{item.pitSnapshots}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                              {(coverageDiagnostics.limitations?.length ?? 0) > 0 && (
                                <ul className="list-disc pl-5 text-[11px] text-amber-800 space-y-1">
                                  {coverageDiagnostics.limitations?.map((item) => <li key={item}>{item}</li>)}
                                </ul>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
