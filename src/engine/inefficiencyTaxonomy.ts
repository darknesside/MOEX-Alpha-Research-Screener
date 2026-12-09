/**
 * Research taxonomy for the economic source of strategy alpha.
 *
 * These records are hypotheses, not causal findings. OHLCV-only evidence cannot
 * identify stop orders, mandatory fund flows, or information-processing delays.
 * A strategy must not be labelled "validated" until its mechanism has independent
 * evidence and survives an out-of-sample falsification test.
 */

export type InefficiencyType =
  | 'STRUCTURAL'
  | 'BEHAVIORAL'
  | 'TECHNOLOGICAL'
  | 'INFORMATIONAL';

export type EvidenceGrade = 'HYPOTHESIS' | 'PROXY_SUPPORTED' | 'DIRECTLY_SUPPORTED';

export type CounterpartyClass =
  | 'RULE_BOUND_FUND'
  | 'RISK_CONSTRAINED_MANAGER'
  | 'RETAIL_STOP_FLOW'
  | 'EMOTIONAL_DISCRETIONARY'
  | 'SLOW_EXECUTOR'
  | 'WEAK_DATA_PROCESSOR'
  | 'HEDGER_OR_BASIS_TRADER'
  | 'OTHER_OR_UNKNOWN';

export interface InefficiencyMechanism {
  /** Stable machine-readable mechanism identifier. */
  id: string;
  type: InefficiencyType;
  label: string;
  /** How the price pressure is hypothesized to arise. */
  mechanism: string;
  /** Economic counterparty who may bear the cost; never infer identity from price data alone. */
  payer: CounterpartyClass[];
  /** Observable evidence needed to support this causal story. */
  confirmingEvidence: string[];
  /** Observation that would weaken or falsify the hypothesis. */
  falsification: string[];
  /** Evidence grade for this strategy-level mapping. */
  evidence: EvidenceGrade;
}

export interface StrategyInefficiencyProfile {
  strategyCode: string;
  primaryMechanismId: string;
  alternativeMechanismIds: string[];
  note: string;
}

export const INEFFICIENCY_MECHANISMS: readonly InefficiencyMechanism[] = [
  {
    id: 'index-rebalance-flow',
    type: 'STRUCTURAL',
    label: 'Обязательные индексные и мандатные потоки',
    mechanism: 'Покупки и продажи вблизи ребалансировок, изменений состава индекса, лимитов мандата или регламентных дат могут быть менее чувствительны к цене.',
    payer: ['RULE_BOUND_FUND', 'RISK_CONSTRAINED_MANAGER'],
    confirmingEvidence: ['Календарь и состав индекса на дату события', 'Изменение весов и оценка требуемого объёма сделок', 'Аномальный дисбаланс объёма около события и последующая нормализация'],
    falsification: ['Эффект отсутствует вне обучающей выборки', 'Нет связи с датой/размером обязательного потока', 'Доходность исчезает после реалистичных издержек'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'basis-carry-convergence',
    type: 'STRUCTURAL',
    label: 'Схождение базиса и стоимость переноса',
    mechanism: 'Базис фьючерса относительно спота может сходиться к справедливой стоимости по мере приближения экспирации; отклонения связаны со ставкой фондирования, дивидендами, стоимостью займа, маржой и спросом на хеджирование.',
    payer: ['HEDGER_OR_BASIS_TRADER', 'RISK_CONSTRAINED_MANAGER'],
    confirmingEvidence: ['Синхронизированные цены спота и фьючерса', 'Сопоставление базиса с carry-моделью с учётом ставки, дивидендов и срока до экспирации', 'Сходимость базиса к экспирации после комиссий, спреда и фондирования'],
    falsification: ['Базис не сходится после учёта стоимости переноса', 'Отклонение объясняется ограничениями поставки, ликвидностью или ошибкой спецификации контракта', 'Результат исчезает при реальном роллировании фьючерсов'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'relative-value-flow-dislocation',
    type: 'STRUCTURAL',
    label: 'Временный дисбаланс потоков в связанных активах',
    mechanism: 'Вынужденный или несинхронный поток заявок в одной бумаге может временно раздвигать относительную цену экономически связанных активов, после чего спред частично нормализуется.',
    payer: ['RISK_CONSTRAINED_MANAGER', 'HEDGER_OR_BASIS_TRADER', 'OTHER_OR_UNKNOWN'],
    confirmingEvidence: ['Синхронные котировки и данные потока заявок по обеим ногам', 'Дисбаланс глубины/агрессивных сделок преимущественно в одной ноге', 'Стабильная нормализация спреда вне обучающей выборки'],
    falsification: ['Спред отражает устойчивое изменение фундаментальной стоимости', 'Нет независимых данных о потоке или ликвидности', 'Сходимость исчезает после bid-ask, задержки и short constraints'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'risk-limit-liquidation',
    type: 'STRUCTURAL',
    label: 'Вынужденное сокращение риска',
    mechanism: 'Маржинальные требования, лимиты риска и правила фондов могут вызывать синхронные продажи/покупки независимо от фундаментальной оценки.',
    payer: ['RISK_CONSTRAINED_MANAGER', 'HEDGER_OR_BASIS_TRADER'],
    confirmingEvidence: ['Событийная связь с изменением волатильности/маржи/лимитов', 'Синхронность потоков в связанных инструментах', 'Восстановление цены после исчерпания потока'],
    falsification: ['Нет устойчивого события-источника', 'Движение полностью объясняется новой информацией о стоимости'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'stop-cascade-overreaction',
    type: 'BEHAVIORAL',
    label: 'Стоп-каскады и эмоциональная капитуляция',
    mechanism: 'Скопление защитных приказов и паническая реакция могут временно усилить движение цены за пределы изменения фундаментальной стоимости.',
    payer: ['RETAIL_STOP_FLOW', 'EMOTIONAL_DISCRETIONARY'],
    confirmingEvidence: ['Данные стакана/ленты о каскаде агрессивных исполнений', 'Резкий дисбаланс потока и последующий price reversal', 'Повторяемость после экстремальных движений'],
    falsification: ['Нет последующего возврата цены', 'Эффект объясняется устойчивым новостным шоком', 'После издержек и задержки входа эффект исчезает'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'attention-herding',
    type: 'BEHAVIORAL',
    label: 'Стадное поведение и запаздывающая реакция',
    mechanism: 'Участники могут синхронно покупать популярные активы или продавать активы после заметного движения, усиливая краткосрочное отклонение.',
    payer: ['EMOTIONAL_DISCRETIONARY', 'RETAIL_STOP_FLOW'],
    confirmingEvidence: ['Поток заявок/объём подтверждает одностороннее давление', 'Связь с публичным вниманием или резким движением', 'Устойчивое последующее ослабление импульса'],
    falsification: ['Импульс продолжает отражать новую информацию', 'Нет независимого индикатора потока/внимания'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'execution-latency',
    type: 'TECHNOLOGICAL',
    label: 'Разница в скорости исполнения',
    mechanism: 'Задержка получения котировок, расчёта сигналов или отправки заявок может оставлять краткое окно для более быстрых участников.',
    payer: ['SLOW_EXECUTOR'],
    confirmingEvidence: ['Синхронизированные timestamp котировок и сделок', 'Измеренная end-to-end latency', 'Положительный результат после очереди, спреда и adverse selection'],
    falsification: ['Преимущество исчезает на реалистичной задержке', 'Нет измеримого временного преимущества', 'Доходность обусловлена look-ahead или несинхронными timestamp'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'data-processing-delay',
    type: 'INFORMATIONAL',
    label: 'Запаздывающая обработка доступной информации',
    mechanism: 'Участники могут поздно очищать, связывать или интерпретировать уже публичные данные, создавая временную неоднородность реакции.',
    payer: ['WEAK_DATA_PROCESSOR', 'SLOW_EXECUTOR'],
    confirmingEvidence: ['Точные публичные timestamp публикации и доступности данных', 'Реалистичный лаг между публикацией и сигналом', 'Сохранение результата при point-in-time реконструкции'],
    falsification: ['Данные фактически не были доступны на момент сигнала', 'Преимущество исчезает при корректном лаге публикации', 'Используется пересмотренная/будущая версия данных'],
    evidence: 'HYPOTHESIS',
  },
  {
    id: 'cross-market-information-diffusion',
    type: 'INFORMATIONAL',
    label: 'Запаздывающая реакция связанных рынков',
    mechanism: 'Связанная цена/фактор может обновляться раньше другого инструмента, а передача информации между рынками происходит с задержкой.',
    payer: ['SLOW_EXECUTOR', 'WEAK_DATA_PROCESSOR', 'HEDGER_OR_BASIS_TRADER'],
    confirmingEvidence: ['Синхронизированные временные ряды источника и целевого инструмента', 'Стабильный лаг вне обучающей выборки', 'Результат после bid-ask, latency и funding'],
    falsification: ['Лаг исчезает после синхронизации календарей и временных меток', 'Carry-forward устаревших данных создаёт сигнал', 'Нет устойчивости на TEST/OOS'],
    evidence: 'HYPOTHESIS',
  },
] as const;

/**
 * Initial research map. The assignments are deliberately marked as hypotheses.
 * They describe plausible mechanisms to test, not known sources of realized PnL.
 */
export const STRATEGY_INEFFICIENCY_PROFILES: readonly StrategyInefficiencyProfile[] = [
  {
    strategyCode: 'H1',
    primaryMechanismId: 'basis-carry-convergence',
    alternativeMechanismIds: ['risk-limit-liquidation', 'execution-latency'],
    note: 'H1 is a basis/carry and hedging hypothesis. Index-fund flows are not assumed to be the counterparty; test actual basis and hedging evidence.',
  },
  {
    strategyCode: 'H2',
    primaryMechanismId: 'cross-market-information-diffusion',
    alternativeMechanismIds: ['index-rebalance-flow'],
    note: 'Sector/index repricing may propagate unevenly; test synchronized prices and benchmark construction before attributing it to fund flows.',
  },
  {
    strategyCode: 'H3',
    primaryMechanismId: 'cross-market-information-diffusion',
    alternativeMechanismIds: ['execution-latency'],
    note: 'Cross-asset lead/lag hypothesis; strict timestamp and stale-price controls are essential.',
  },
  {
    strategyCode: 'H4',
    primaryMechanismId: 'data-processing-delay',
    alternativeMechanismIds: ['attention-herding'],
    note: 'Fundamental information diffusion hypothesis; point-in-time publication availability is a hard requirement.',
  },
  {
    strategyCode: 'H5',
    primaryMechanismId: 'stop-cascade-overreaction',
    alternativeMechanismIds: ['attention-herding'],
    note: 'Mean-reversion is not proof of stop cascades; distinguish temporary liquidity pressure from rational repricing.',
  },
  {
    strategyCode: 'H6',
    primaryMechanismId: 'attention-herding',
    alternativeMechanismIds: ['index-rebalance-flow', 'stop-cascade-overreaction'],
    note: 'Turnover anomaly is a detector, not a causal explanation; volume alone does not identify who traded or why.',
  },
  {
    strategyCode: 'H7',
    primaryMechanismId: 'relative-value-flow-dislocation',
    alternativeMechanismIds: ['attention-herding', 'risk-limit-liquidation'],
    note: 'Pair spread convergence may reflect temporary relative-value flow dislocations; cointegration alone does not identify the payer.',
  },
] as const;

export function getStrategyInefficiencyProfile(
  strategyCode: string
): StrategyInefficiencyProfile | undefined {
  return STRATEGY_INEFFICIENCY_PROFILES.find((profile) => profile.strategyCode === strategyCode);
}

export function getInefficiencyMechanism(
  mechanismId: string
): InefficiencyMechanism | undefined {
  return INEFFICIENCY_MECHANISMS.find((mechanism) => mechanism.id === mechanismId);
}
