/**
 * Strategy construction taxonomy.
 *
 * Construction, return engine and residual risk are separate dimensions.
 * "Market-neutral" and "risk-neutral" are not synonyms: a market-neutral
 * portfolio targets low market beta; a hedged/low-directional-exposure
 * strategy may still carry volatility, basis, liquidity, funding or tail risk.
 * A risk-neutral probability measure is a pricing concept, not a portfolio type.
 */
export type StrategyConstruction =
  | 'DIRECTIONAL'
  | 'MARKET_NEUTRAL'
  | 'HEDGED_CARRY'
  | 'VOLATILITY'
  | 'TIME_DECAY'
  | 'RELATIVE_SPREAD'
  | 'DELTA_NEUTRAL_OPTIONS'
  | 'MARKET_MAKING';

export type ReturnEngine =
  | 'TREND'
  | 'MOMENTUM'
  | 'BREAKOUT'
  | 'MEAN_REVERSION'
  | 'LONG_SHORT'
  | 'PAIRS_TRADING'
  | 'STATISTICAL_ARBITRAGE'
  | 'FACTOR_LONG_SHORT'
  | 'BASIS_CONVERGENCE'
  | 'CARRY'
  | 'VOLATILITY_RISK_PREMIUM'
  | 'REALIZED_VOLATILITY'
  | 'TIME_DECAY'
  | 'CROSS_ASSET_SPREAD'
  | 'OPTION_GREEKS'
  | 'BID_ASK_SPREAD'
  | 'INVENTORY_MANAGEMENT';

export type NeutralityTarget =
  | 'NONE'
  | 'MARKET_BETA'
  | 'SECTOR_BETA'
  | 'DIRECTIONAL_ASSET'
  | 'DELTA'
  | 'MULTI_FACTOR'
  | 'NOT_ESTABLISHED';

export interface StrategyConstructionProfile {
  strategyCode: string;
  construction: StrategyConstruction;
  engines: readonly ReturnEngine[];
  neutralityTarget: NeutralityTarget;
  hedgeDescription: string;
  residualRisks: readonly string[];
  classificationNote: string;
}

export const STRATEGY_CONSTRUCTION_LABELS: Record<StrategyConstruction, string> = {
  DIRECTIONAL: 'Направленная',
  MARKET_NEUTRAL: 'Рыночно-нейтральная',
  HEDGED_CARRY: 'Хеджированная доходность / carry',
  VOLATILITY: 'Волатильностная',
  TIME_DECAY: 'Временной распад',
  RELATIVE_SPREAD: 'Спредовая / относительная стоимость',
  DELTA_NEUTRAL_OPTIONS: 'Дельта-нейтральная опционная',
  MARKET_MAKING: 'Маркет-мейкинг',
};

export const RETURN_ENGINE_LABELS: Record<ReturnEngine, string> = {
  TREND: 'Следование за трендом',
  MOMENTUM: 'Моментум',
  BREAKOUT: 'Пробой диапазона / уровня',
  MEAN_REVERSION: 'Возврат к среднему',
  LONG_SHORT: 'Длинная и короткая ноги',
  PAIRS_TRADING: 'Парный трейдинг',
  STATISTICAL_ARBITRAGE: 'Статистический арбитраж',
  FACTOR_LONG_SHORT: 'Лонг–шорт по факторам',
  BASIS_CONVERGENCE: 'Схождение базиса',
  CARRY: 'Доход от переноса / фондирования',
  VOLATILITY_RISK_PREMIUM: 'Премия за риск волатильности',
  REALIZED_VOLATILITY: 'Реализованная волатильность',
  TIME_DECAY: 'Временной распад опциона (theta)',
  CROSS_ASSET_SPREAD: 'Спред между связанными инструментами',
  OPTION_GREEKS: 'Экспозиции к грекам опциона',
  BID_ASK_SPREAD: 'Bid–ask спред',
  INVENTORY_MANAGEMENT: 'Управление запасом и инвентарным риском',
};

export const NEUTRALITY_TARGET_LABELS: Record<NeutralityTarget, string> = {
  NONE: 'Не нейтрализуется',
  MARKET_BETA: 'Рыночная beta',
  SECTOR_BETA: 'Отраслевая beta',
  DIRECTIONAL_ASSET: 'Направление базового актива',
  DELTA: 'Опционная delta',
  MULTI_FACTOR: 'Набор факторных экспозиций',
  NOT_ESTABLISHED: 'Не установлено / не измерено',
};

/**
 * Initial classification of current H1-H7 research strategies.
 * This is a description of intended construction, not proof that the
 * backtest or live portfolio actually achieves the stated neutrality.
 */
export const STRATEGY_CONSTRUCTION_PROFILES: readonly StrategyConstructionProfile[] = [
  {
    strategyCode: 'H1',
    construction: 'RELATIVE_SPREAD',
    engines: ['BASIS_CONVERGENCE', 'CARRY', 'CROSS_ASSET_SPREAD'],
    neutralityTarget: 'DIRECTIONAL_ASSET',
    hedgeDescription: 'Спот и фьючерс на один базовый актив; цель — убрать основную направленную экспозицию и заработать на изменении базиса.',
    residualRisks: ['Ошибка carry-модели и дивидендных ожиданий', 'Роллирование и экспирация', 'Разница ликвидности и bid–ask двух ног', 'Маржинальные требования и стоимость фондирования'],
    classificationNote: 'Это относительная стоимость / basis trade. Не считать его безрисковым арбитражем: хедж может быть неполным, а базис способен расширяться.',
  },
  {
    strategyCode: 'H2',
    construction: 'MARKET_NEUTRAL',
    engines: ['LONG_SHORT', 'FACTOR_LONG_SHORT', 'CROSS_ASSET_SPREAD'],
    neutralityTarget: 'SECTOR_BETA',
    hedgeDescription: 'Длинная позиция в акции против короткой позиции в отраслевом индексе или корзине; фактическое хеджирование зависит от beta и весов.',
    residualRisks: ['Ошибка оценки beta и состава корзины', 'Несовпадение торговых часов и ликвидности', 'Short constraints и borrow cost', 'Отраслевой и single-name риск'],
    classificationNote: 'Рыночно-нейтральность — целевой режим. Простое вычитание доходности индекса не гарантирует нейтральность портфеля.',
  },
  {
    strategyCode: 'H3',
    construction: 'RELATIVE_SPREAD',
    engines: ['CROSS_ASSET_SPREAD', 'STATISTICAL_ARBITRAGE', 'CARRY'],
    neutralityTarget: 'MULTI_FACTOR',
    hedgeDescription: 'Относительные позиции между связанными товарными, валютными и/или фондовыми инструментами; нейтральность должна задаваться и проверяться через факторные нагрузки.',
    residualRisks: ['Разрыв исторических связей', 'Валютный и товарный basis risk', 'Несинхронность котировок', 'Ликвидность и стоимость переноса'],
    classificationNote: 'Кросс-активная относительная стоимость; не считать автоматически market-neutral без оценки beta и факторных экспозиций.',
  },
  {
    strategyCode: 'H4',
    construction: 'DIRECTIONAL',
    engines: ['MOMENTUM', 'FACTOR_LONG_SHORT'],
    neutralityTarget: 'NOT_ESTABLISHED',
    hedgeDescription: 'PIT-фундаментальный сигнал сам по себе не задаёт хедж. Если строится long-only портфель, сохраняется рыночная экспозиция; факторный long–short требует отдельной реализации.',
    residualRisks: ['Рыночная и факторная beta', 'Запаздывание публикации отчётности', 'Пересмотры и survivorship bias', 'Концентрация и ликвидность'],
    classificationNote: 'Классификация предварительная: уточнить после проверки фактической логики формирования позиций H4.',
  },
  {
    strategyCode: 'H5',
    construction: 'DIRECTIONAL',
    engines: ['MEAN_REVERSION'],
    neutralityTarget: 'NONE',
    hedgeDescription: 'Сигнал Bollinger mean reversion открывает направленную позицию против отклонения; без второй ноги или beta-хеджа рыночный риск остаётся.',
    residualRisks: ['Устойчивый тренд против позиции', 'Gap risk', 'Изменение волатильностного режима', 'Издержки частых входов и выходов'],
    classificationNote: 'Mean reversion — механизм входа, а не синоним рыночно-нейтральной стратегии.',
  },
  {
    strategyCode: 'H6',
    construction: 'DIRECTIONAL',
    engines: ['MOMENTUM', 'BREAKOUT'],
    neutralityTarget: 'NONE',
    hedgeDescription: 'Аномалия оборота используется как подтверждение/триггер направленного движения; отдельный хедж не предполагается.',
    residualRisks: ['Ложные пробои', 'Adverse selection после всплеска объёма', 'Новостные гэпы', 'Рыночная beta и проскальзывание'],
    classificationNote: 'Оборот — признак активности, но не самостоятельное доказательство причины потока или наличия альфы.',
  },
  {
    strategyCode: 'H7',
    construction: 'MARKET_NEUTRAL',
    engines: ['PAIRS_TRADING', 'STATISTICAL_ARBITRAGE', 'MEAN_REVERSION', 'CROSS_ASSET_SPREAD'],
    neutralityTarget: 'MULTI_FACTOR',
    hedgeDescription: 'Длинная нога против короткой по оценённому hedge ratio; цель — заработать на схождении относительной цены, а не на общем направлении рынка.',
    residualRisks: ['Разрыв коинтеграции / структурный сдвиг', 'Нестабильный hedge ratio', 'Неполная beta-нейтральность', 'Short borrow, ликвидность и legging risk'],
    classificationNote: 'Парный трейдинг — частный случай relative value и возможная форма статистического арбитража; коинтеграция не гарантирует безрисковость.',
  },
];

export function getStrategyConstructionProfile(strategyCode: string): StrategyConstructionProfile | undefined {
  return STRATEGY_CONSTRUCTION_PROFILES.find((profile) => profile.strategyCode === strategyCode);
}
