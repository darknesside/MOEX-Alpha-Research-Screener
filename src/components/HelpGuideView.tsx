/**
 * @file Вкладка «Справка и инструкция»: полное руководство пользователя по работе с платформой,
 * подробный словарь всех расчётных показателей/метрик (скринер, бэктест, портфель, PIT МСФО),
 * описание каждого фильтра и параметров риск-менеджмента, а также разбор стратегий H1–H7.
 */
import React, { useMemo, useState } from 'react';
import {
  Search,
  ArrowRight,
  BookOpen,
  SlidersHorizontal,
  BarChart3,
  Layers,
  ShieldAlert,
} from 'lucide-react';

export type GuideTargetTab = 'screener' | 'backtest' | 'portfolio' | 'registry' | 'paper' | 'data';

type GuideSectionId = 'all' | 'workflow' | 'strategies' | 'metrics' | 'filters' | 'methodology';

interface MetricEntry {
  name: string;
  screen: string;
  formulaOrSource: string;
  meaning: string;
  benchmark: string;
}

interface FilterEntry {
  name: string;
  screen: string;
  valuesOrRange: string;
  effect: string;
  recommendation: string;
}

interface StrategyEntry {
  code: string;
  title: string;
  status: string;
  mechanics: string;
  horizon: string;
  keyRisk: string;
}

const WORKFLOW_STEPS: Array<{
  step: string;
  title: string;
  tab: GuideTargetTab;
  tabLabel: string;
  actions: string[];
  outcome: string;
}> = [
  {
    step: '01',
    title: 'Проверка и обновление рыночных данных',
    tab: 'data',
    tabLabel: 'Данные и качество',
    actions: [
      'Нажмите «Обновить MOEX ISS» в верхней панели или кнопку инкрементальной синхронизации на вкладке «Данные и качество». Авто-планировщик также запускает этот процесс ежедневно в 19:05 МСК (после закрытия основной сессии MOEX).',
      'Убедитесь, что в сводке качества 0 ошибок OHLC, 0 нарушений look-ahead по PIT МСФО и 0 нарушений survivorship bias по делистингам.',
      'Кэш в оперативной памяти прогревается автоматически; при ручном редактировании данных его можно пересобрать кнопкой «Обновить кэш».',
    ],
    outcome: 'Чистые ряды цен (с учётом сплитов в adjClose), ключевая ставка ЦБ РФ, свежие отчёты МСФО с Smart-Lab и календарь дивидендных отсечек.',
  },
  {
    step: '02',
    title: 'Ежедневный отбор торговых идей в Скринере',
    tab: 'screener',
    tabLabel: 'Скринер сигналов',
    actions: [
      'Выберите ваш реальный брокерский тариф (БКС, ВТБ, Т-Инвестиции, Финам) — таблица мгновенно пересчитает издержки на круг и историческую чистую доходность.',
      'Отфильтруйте сигналы по статусу OOS Confirmed (или Promising), задайте минимальную ликвидность (например, ≥ 1.0 млрд ₽/д) и комфортный горизонт удержания.',
      'Нажмите на строку интересующего сигнала: откроется карточка с 90-дневным графиком, часовым VWAP (1h), историей аналогичных сделок по этой бумаге, ближайшими дивидендами и последними PIT-отчётами МСФО.',
    ],
    outcome: 'Список проверенных сигналов, рассчитанных по закрытию дня t для планового входа на открытии следующей сессии (Open t+1).',
  },
  {
    step: '03',
    title: 'Поиск альфы и проверка устойчивости параметров',
    tab: 'backtest',
    tabLabel: 'Исследования и бэктест',
    actions: [
      'Выберите гипотезу H1–H7 и задайте границы TRAIN (обучение, например до 2024-12-31) и TEST / OOS (проверка вне выборки после этой даты).',
      'Запустите 2D Grid-Search оптимизатор (OOS тепловая карта): ищите широкое зелёное «плато» устойчивых параметров с ≥ 15 сделок OOS и без метки overfit, а не одиночный случайный пик.',
      'Примените найденную область параметров и запустите полный бэктест с Walk-Forward валидацией. Проверьте чек-лист из 8 критериев подтверждения, Deflated Sharpe Ratio (DSR ≥ 70%) и Permutation p-value (≤ 0.05).',
    ],
    outcome: 'Статистически подтверждённая конфигурация стратегии и автоматическое сохранение результата в «Реестр экспериментов».',
  },
  {
    step: '04',
    title: 'Стресс-тест на реальном капитале в Симуляторе портфеля',
    tab: 'portfolio',
    tabLabel: 'Симулятор портфеля',
    actions: [
      'Отметьте галочками комбинацию стратегий (например, H1 + H2 + H7 + H3), задайте реальный депозит (₽) и лимиты концентрации (макс. % на бумагу, % на стратегию, число одновременных позиций).',
      'Укажите ограничение участия в дневном обороте ADV (обычно 1–2%), Stop-Loss / Take-Profit и режим фондирования (динамическая ставка ЦБ РФ + спред брокера).',
      'Запустите моделирование и оцените CAGR, Max Drawdown, загрузку капитала, максимальное маржинальное плечо и количество отклонённых сигналов из-за нехватки ликвидности или кэша.',
    ],
    outcome: 'Реалистичная кривая капитала (Equity Curve) с учётом конкуренции стратегий за один и тот же пул денег.',
  },
  {
    step: '05',
    title: 'Бумажный дневник сделок и Telegram-рассылка',
    tab: 'paper',
    tabLabel: 'Дневник сделок',
    actions: [
      'Из карточки любого сигнала нажмите «Открыть бумажную сделку» — система зафиксирует плановый вход по цене Open t+1, расчётную комиссию и размер позиции.',
      'После завершения сделки нажмите «Закрыть сделку», введите фактическую цену исполнения и дату — журнал автоматически вычислит реализованный чистый PnL в рублях, плату за перенос РЕПО и реальное проскальзывание в б.п.',
      'При необходимости настройте Chat ID и время отправки (рекомендуется 19:15 МСК, после авто-синка 19:05 МСК) для получения ежедневного Telegram-дайджеста лучших сигналов.',
    ],
    outcome: 'Непрерывный контроль расхождения между модельным бэктестом и реальным исполнением заявок на бирже.',
  },
];

const STRATEGIES_GUIDE: StrategyEntry[] = [
  {
    code: 'H1',
    title: 'Арбитраж базиса: Акция против фьючерса FORTS (Cash & Carry, v1.7)',
    status: 'OOS Confirmed (активная)',
    mechanics:
      'Сравнивает рыночный базис квартального фьючерса (Fut / LotSize / Spot − 1) со справедливым базисом с учётом ключевой ставки ЦБ РФ и PV объявленных дивидендов из календаря Smart-Lab: Fair Basis = (1 − PV(Див.) / Spot) × (1 + r)^(Дней/365) − 1. По умолчанию (allowShort: false) открывает только Cash & Carry (Long акция + Short фьючерс при Z > +порог) с 0% затрат на РЕПО и изоляцией окна при изменении дивидендного режима.',
    horizon: '4 торговых сессии (стандартно 4 дня)',
    keyRisk: 'Несинхронное исполнение двух ног, возможные расхождения дат объявления будущих дивидендов (используется консервативный PIT-якорь) и резкие движения вблизи отсечки (вход за 3–4 дня до отсечки блокируется).',
  },
  {
    code: 'H2',
    title: 'Возврат к среднему внутри сектора (Sector Mean Reversion)',
    status: 'Archived (закрыта)',
    mechanics:
      'Вычисляла относительную доходность акции против отраслевой LOO-корзины или индекса сектора. Закрыта по итогам аудита 2022–2026: на 1384 сделках преимущество на OOS отсутствует (+0.029%/сделку при p=0.453), портфельная симуляция показала отрицательную доходность после комиссий и РЕПО.',
    horizon: '3–10 торговых сессий (стандартно 5 дней)',
    keyRisk: 'Идиосинкразические корпоративные новости превращают временный отрыв в тренд, а издержки на шорт (ставка ЦБ + 2.5%) съедают остаточную альфу.',
  },
  {
    code: 'H3',
    title: 'Сырьевой и валютный факторный спред (Commodities + USD/RUB)',
    status: 'Archived (закрыта)',
    mechanics:
      'Оценивала остаток регрессии к Brent, Gold, Copper, Palladium, Aluminum, NatGas и USD/RUB. Закрыта по итогам аудита 2022–2026: на чистой истории без forward-fill FX стратегия даёт отрицательное матожидание (−0.19%/сделку на 1274 сделках, OOS −0.25%/сделку, DSR p=0.996).',
    horizon: '5–15 торговых сессий (стандартно 5 дней)',
    keyRisk: 'Распад корреляции с мировым сырьём при изменении налогов (НДПИ), логистики, санкционного дисконта и несовпадении торговых календарей.',
  },
  {
    code: 'H4',
    title: 'Фундаментальная оценка по Point-in-Time МСФО (P/E Valuation)',
    status: 'Archived (закрыта)',
    mechanics:
      'Считала подразумеваемый текущий P/E строго по дате публикации МСФО. Закрыта по итогам аудита 2022–2026: при строгом окне 252д без look-ahead набирается только 34 сделки за 5 лет (3 на OOS, −1.78%/сделку) — статистической мощности недостаточно.',
    horizon: '10–30 торговых сессий (стандартно 15 дней)',
    keyRisk: 'Редкое обновление МСФО-отчётов и «ловушки стоимости» (value trap) делают выборку непригодной для краткосрочного систематического трейдинга.',
  },
  {
    code: 'H7',
    title: 'Парный статистический арбитраж (ао/ап и секторные пары)',
    status: 'Archived (закрыта)',
    mechanics:
      'Строила логарифмический спред ln(LegA) − β · ln(LegB) по ао/ап и секторным парам. Закрыта по итогам аудита 2022–2026: на 681 сделке чистая доходность отрицательна (−0.088%/сделку, OOS −0.168%/сделку), а портфельная симуляция убыточна из-за стоимости переноса короткой ноги по ставке ЦБ + 2.5%.',
    horizon: '5–15 торговых сессий (стандартно 7 дней)',
    keyRisk: 'Разъезд обычки/префа перед объявлением дивидендов и высокая плата за РЕПО на короткую ногу перекрывают доходность схождения.',
  },
  {
    code: 'H5 / H6',
    title: 'Bollinger Bands (H5) и Аномальный объём 2×40д (H6)',
    status: 'Archived (закрыты)',
    mechanics:
      'H5 — классический пробой/отскок от границ полос Боллинджера; H6 — всплеск оборота выше 2× среднего 40-дневного значения в течение 2 дней подряд.',
    horizon: '5 дней',
    keyRisk: 'Обе гипотезы признаны несостоятельными на чистой истории после комиссий и проскальзывания и сохранены в реестре как закрытые отрицательные эксперименты (H6 используется только как справочный фильтр активности).',
  },
];

const METRICS_GUIDE: MetricEntry[] = [
  {
    name: 'Сила сигнала (0–100)',
    screen: 'Скринер сигналов',
    formulaOrSource: 'Нормированная шкала от превышения |Z-score| над порогом',
    meaning: 'Показывает, насколько далеко текущее отклонение ушло за минимальный порог входа стратегии. Чем выше значение, тем экстремальнее статистический перекос.',
    benchmark: '≥ 60 — рабочий сигнал; ≥ 75 — сильное отклонение',
  },
  {
    name: 'Отклонение (Z-score)',
    screen: 'Скринер / Карточка сигнала',
    formulaOrSource: '(Текущее значение − Среднее за окно) / Станд. отклонение',
    meaning: 'Величина аномалии в стандартных отклонениях (сигмах). Отрицательный Z-score означает недооценку бумаги/спреда (обычно Long), положительный — перекупленность (Short или обратная пара).',
    benchmark: '|Z| ≥ 1.6 – 2.2 в зависимости от стратегии',
  },
  {
    name: 'Валовая / Издержки (б.п.) / После изд.',
    screen: 'Скринер / Бэктест',
    formulaOrSource: 'Нетто (%) = Валовая (%) − (Комиссии + Скольжение + РЕПО) / 100',
    meaning: '1 базисный пункт (б.п.) = 0.01%. Показывает историческую среднюю доходность сделки до издержек, суммарную стоимость входа+выхода под выбранного брокера (включая плату за перенос шорта по ставке ЦБ РФ) и итоговый чистый результат.',
    benchmark: 'Чистая > +0.35% на сделку и > 0 при стресс-тесте',
  },
  {
    name: 'Выборка (N) и Win Rate (WR %)',
    screen: 'Скринер / Бэктест',
    formulaOrSource: 'Доля прибыльных сделок = Прибыльные / Всего × 100%',
    meaning: 'Количество аналогичных исторических сделок (сначала по конкретному тикеру, если ≥ 5 сделок, иначе по всей стратегии) и процент закрытий в плюс после издержек.',
    benchmark: 'N ≥ 40 по стратегии (для надёжной статистики), WR > 52%',
  },
  {
    name: 'Статус проверки (OOS Confirmed / Promising / Monitoring / Research / Failed)',
    screen: 'Скринер / Реестр',
    formulaOrSource: 'Автоматический вердикт по 8 критериям раздела 7.4',
    meaning: 'OOS Confirmed — пройдены 7–8 критериев включая тест вне выборки; Promising — 5–6 критериев; Monitoring — 3–4 критерия; Research — 1–2 критерия; Failed/Archived — не прошла проверку.',
    benchmark: 'Для реальной торговли ориентируйтесь на OOS Confirmed',
  },
  {
    name: 'ATR(14)% и Оборот / 40д средн.',
    screen: 'Карточка сигнала / Фильтры',
    formulaOrSource: 'ATR(14) / AdjClose × 100%; Оборот_t / Средний_оборот_40д',
    meaning: 'ATR(14)% измеряет средний дневной размах цены (волатильность) за 14 дней в процентах. Отношение оборота показывает, не происходит ли движение на аномально высоком объёме (признак крупной новости/инсайда).',
    benchmark: 'ATR ≤ 4–6% (умеренный риск), Оборот 0.7x–2.5x',
  },
  {
    name: 'Часовой VWAP (1h)',
    screen: 'Карточка сигнала',
    formulaOrSource: 'Σ(Типичная цена_1h × Объём_1h) / Σ(Объём_1h)',
    meaning: 'Средневзвешенная по объёму цена по часовым свечам (на 90-дневной карточке). Помогает оценить справедливый внутридневной ориентир перед выставлением заявки на открытии t+1.',
    benchmark: 'Вход ближе или лучше VWAP снижает проскальзывание',
  },
  {
    name: 'PIT-мультипликаторы МСФО (P/E, EV/EBITDA, FCF Yield, Debt/EBITDA)',
    screen: 'Карточка сигнала / Данные',
    formulaOrSource: 'Smart-Lab (/f/y/ + /f/q/ + LTM), effectiveTradeDate = следующий рабочий день после публикации',
    meaning: 'Финансовые коэффициенты строго на дату их реального раскрытия (Point-in-Time), без «заглядывания в будущее». FCF Yield — доходность свободного денежного потока (%); Debt/EBITDA — долговая нагрузка.',
    benchmark: 'Для H4: FCF Yield > 5%, Debt/EBITDA < 2.8x',
  },
  {
    name: 'Total Return vs Net Return и CAGR',
    screen: 'Бэктест / Симулятор портфеля',
    formulaOrSource: 'Кумулятивный прирост капитала; CAGR = ((Конечный / Начальный)^(365/дней) − 1) × 100%',
    meaning: 'Total Return — суммарная доходность без учёта трения рынка; Net Return — итоговая доходность после комиссий, биржевого сбора, проскальзывания и фондирования РЕПО; CAGR — среднегодовая сложная доходность в портфельном симуляторе.',
    benchmark: 'Net Return > 0 и устойчиво на TEST / OOS',
  },
  {
    name: 'Mean / Median Trade Return и Profit Factor',
    screen: 'Бэктест (TRAIN vs TEST)',
    formulaOrSource: 'Profit Factor = Сумма прибылей / |Сумма убытков|',
    meaning: 'Средняя и медианная чистая доходность одной сделки. Если Mean сильно выше Median, результат держится на редких выбросах. Profit Factor показывает, во сколько раз валовая прибыль перекрывает убытки.',
    benchmark: 'Mean > +0.3%, Median > 0%, Profit Factor ≥ 1.35',
  },
  {
    name: 'Sharpe Ratio и Sortino Ratio',
    screen: 'Бэктест / Портфель',
    formulaOrSource: 'Sharpe = (Доходность / Ст. откл.) × √252; Sortino учитывает только просадки (downside deviation)',
    meaning: 'Отношение доходности стратегии к её волатильности в годовом выражении. Sortino не наказывает стратегию за резкие прибыльные выбросы вверх, фокусируясь на риске падения.',
    benchmark: 'TEST Sharpe ≥ 1.0 — хорошо; ≥ 1.5 — отлично',
  },
  {
    name: 'Max Drawdown (Max DD), Turnover (%) и Exposure (%)',
    screen: 'Бэктест / Портфель',
    formulaOrSource: 'Max DD = макс. падение от пика кривой капитала; Exposure = % дней с открытой позицией',
    meaning: 'Максимальная историческая просадка от локального максимума до минимума. Turnover — оборачиваемость капитала, Exposure — доля времени, когда капитал находится в рынке (а не в кэше).',
    benchmark: 'Max DD < 15–20% на портфеле',
  },
  {
    name: 'Deflated Sharpe Ratio (DSR) и M (Multiple Testing)',
    screen: 'Бэктест (Стат. устойчивость)',
    formulaOrSource: 'Вероятность (0–100%), что истинный Sharpe > 0 с поправкой на M прогонов, асимметрию и эксцесс доходностей',
    meaning: 'Защита от «подгонки» (data snooping): чем больше конфигураций M перебрано в реестре, тем жёстче требование к наблюдаемому OOS Sharpe.',
    benchmark: 'DSR ≥ 70% (0.70) — высокая статистическая достоверность',
  },
  {
    name: 'Block Permutation p-value (дневной ряд)',
    screen: 'Бэктест (Стат. устойчивость)',
    formulaOrSource: '500 круговых блочных перестановок знаков дневных доходностей OOS (блок = средн. срок удержания)',
    meaning: 'Вероятность случайно получить такой же или лучший дневной Sharpe Ratio. Блоки сохраняют зависимость пересекающихся по времени позиций и автокорреляцию.',
    benchmark: 'p ≤ 0.05 (5% уровень значимости)',
  },
  {
    name: 'Walk-Forward валидация (250д TRAIN → 125д TEST)',
    screen: 'Бэктест',
    formulaOrSource: 'Скользящие непересекающиеся полугодовые OOS-окна по 125 торговых дней',
    meaning: 'Проверяет, сохраняет ли стратегия положительный Sharpe и доходность на каждом последовательном полугодии (2023, 2024, 2025, 2026), а не только в одном удачном рыночном режиме.',
    benchmark: 'Большинство фолдов в плюсе (TEST Нетто > 0)',
  },
  {
    name: '2D Grid-Search (TEST Sharpe / overfit)',
    screen: 'Оптимизатор параметров',
    formulaOrSource: 'Сетка до 36 комбинаций 6×6 в памяти; overfit если TRAIN Sharpe − TEST Sharpe > 1.2',
    meaning: 'Тепловая карта по паре параметров. Пометка overfit предупреждает о резком ухудшении результата при переходе от обучения к проверке. Оптимум выбирается с учётом минимального числа сделок OOS.',
    benchmark: 'Выбирайте центр устойчивой зелёной зоны с ≥ 15 сделок OOS',
  },
  {
    name: 'Капитал MTM vs Ликвидационная стоимость и Загрузка',
    screen: 'Симулятор портфеля',
    formulaOrSource: 'MTM включает ежедневное начисление РЕПО; Ликвидац. = MTM − комиссии и скольжение закрытия открытых позиций',
    meaning: 'Показывает текущую рыночную оценку портфеля (с уже удержанным ежедневным РЕПО), консервативную ликвидационную стоимость при немедленном закрытии позиций на дату конца теста и долю задействованного капитала.',
    benchmark: 'Загрузка 35–75%, минимум пропусков по ликвидности',
  },
  {
    name: 'IMOEX Бенчмарк, Alpha (α) и Beta (β)',
    screen: 'Симулятор портфеля',
    formulaOrSource: 'β = Cov(R_port, R_IMOEX) / Var(R_IMOEX); α = (R_port_ann − β · R_IMOEX_ann)',
    meaning: 'Сравнивает динамику портфеля с покупкой и удержанием индекса МосБиржи (IMOEX) на тех же датах. Beta показывает чувствительность портфеля к рынку, а Alpha — избыточную годовую доходность сверх рыночного риска.',
    benchmark: 'Alpha > 0% годовых, низкая β для рыночно-нейтральных стратегий',
  },
];

const FILTERS_GUIDE: FilterEntry[] = [
  {
    name: 'Брокер и тариф (MOEX)',
    screen: 'Скринер / Бэктест / Портфель',
    valuesOrRange: 'БКС, ВТБ, Т-Инвестиции, Финам (пресеты) или ручной ввод б.п.',
    effect: 'Задаёт комиссию на покупку, продажу, биржевой сбор MOEX и фиксированный сбор FORTS за контракт фьючерса.',
    recommendation: 'Ставьте реальный тариф вашего счёта — частые короткие сделки (H2, H7) очень чувствительны к комиссии.',
  },
  {
    name: 'Окно расчёта (lookbackDays)',
    screen: 'Бэктест / Оптимизатор',
    valuesOrRange: '15–252 торговых дней (обычно 20–60)',
    effect: 'Длина скользящей истории для вычисления среднего, стандартного отклонения (Z-score), корреляции и коэффициента хеджирования β.',
    recommendation: 'Короткое окно (20–30д) быстрее реагирует на смену режима; длинное (45–60д) даёт более плавный и редкий сигнал.',
  },
  {
    name: 'Порог отклонения (zScoreThreshold)',
    screen: 'Бэктест / Оптимизатор',
    valuesOrRange: '0.5–4.0 (обычно 1.5–2.2)',
    effect: 'Минимальное значение |Z-score| для генерации сигнала. Чем выше порог, тем меньше сделок, но выше средняя валовая прибыль на сделку.',
    recommendation: 'Слишком низкий порог (< 1.3) генерирует шум, который съедают комиссии; оптимально 1.6–2.1.',
  },
  {
    name: 'Удержание (holdingDays)',
    screen: 'Бэктест / Скринер (Макс. горизонт)',
    valuesOrRange: '1–30 торговых сессий',
    effect: 'Плановый срок жизни сделки до принудительного закрытия по таймеру (HOLDING_EXPIRY), если раньше не сработал Stop-Loss или Take-Profit.',
    recommendation: 'Для H2/H3 обычно 5 дней; для H1/H7 — 7–10 дней; для фундаментальной H4 — 15–25 дней.',
  },
  {
    name: 'Мин. оборот / Мин. ликвидность (₽/день)',
    screen: 'Скринер / Бэктест',
    valuesOrRange: 'от 0.1 до 4+ млрд ₽ (средний оборот за 20/40 дней)',
    effect: 'Отсекает неликвидные бумаги третьего эшелона с широким спредом в стакане.',
    recommendation: 'Для счетов до 5 млн ₽ достаточно ≥ 0.3–1.0 млрд ₽/д; для крупных портфелей — ≥ 1.5–2.0 млрд ₽/д.',
  },
  {
    name: 'Отраслевой ориентир (H2) / Фактор (H3) / Вселенная пар (H7)',
    screen: 'Бэктест',
    valuesOrRange: 'LOO-корзина / Корзина по обороту (Turnover LOO) / Индекс MOEX; Brent/Gold/Gas/Metals; ао/ап vs Сектор',
    effect: 'Специфические переключатели модели расчёта базовой линии внутри конкретной гипотезы.',
    recommendation: 'В H2 лучше использовать LOO-корзину (без влияния самой акции); в H7 можно отдельно протестировать только пары «ао/ап» (минимальный фундаментальный риск).',
  },
  {
    name: 'Модель проскальзывания',
    screen: 'Бэктест / Портфель',
    valuesOrRange: 'По ликвидности (liquidity) / Фикс. б.п. (fixed) / Стресс 2× (stress)',
    effect: 'В режиме «По ликвидности» базовые б.п. умножаются на штраф для менее ликвидных бумаг (вплоть до 2.6×); «Стресс 2×» удваивает проскальзывание на вход и выход.',
    recommendation: 'Для реалистичной оценки оставляйте «По ликвидности» (3 б.п.); перед запуском в реальные деньги прогоните «Стресс 2×».',
  },
  {
    name: 'Разрешить Short-сделки',
    screen: 'Бэктест / Скринер (Направление)',
    valuesOrRange: 'Вкл / Выкл (в Скринере фильтр Long / Short / Pair / Spread)',
    effect: 'Если выключено, односторонние короткие продажи (Short) в H2/H3/H5/H6 пропускаются, остаются только покупки Long.',
    recommendation: 'На тарифах без доступа к маржинальному шорту (например, ИИС) тестируйте с выключенным Short.',
  },
  {
    name: 'Фондирование РЕПО (ЦБ РФ + спред или Фикс)',
    screen: 'Бэктест / Портфель',
    valuesOrRange: 'cbr_dynamic (историческая ключевая ставка ЦБ + спред 0–15%) или фиксированная % годовых',
    effect: 'Начисляет ежедневную стоимость заимствования бумаг (овернайт РЕПО) пропорционально календарным дням удержания короткой позиции или шорт-ноги парного спреда.',
    recommendation: 'Всегда используйте «Ставка ЦБ РФ + спред» (2.5%–4%): в период ставки 16–21% удержание коротких ног дорого обходится на длинных горизонтах.',
  },
  {
    name: 'Stop-Loss и Take-Profit (× ATR(14) или %)',
    screen: 'Бэктест / Портфель',
    valuesOrRange: 'Выкл / × ATR(14) / % (с учётом утренних гэпов GAP_STOP и GAP_TAKE)',
    effect: 'Моделирует досрочный выход по дневным High/Low. При утреннем гэпе за уровень срабатывает цена открытия (Open). Для консервативности Stop-Loss всегда проверяется раньше Take-Profit внутри одного дня.',
    recommendation: 'Для волатильных бумаг удобнее стоп в единицах ATR(14), например 2.0 × ATR.',
  },
  {
    name: 'Макс. ATR (%) и 1/ATR-сайзинг',
    screen: 'Бэктест / Портфель',
    valuesOrRange: 'Макс. ATR: 0 (выкл) или порог в %; 1/ATR-сайзинг: Вкл/Выкл',
    effect: 'Макс. ATR отсекает входы во время экстремальной турбулентности бумаги. 1/ATR-сайзинг (volatility sizing) уменьшает размер позиции в волатильных акциях и увеличивает в спокойных (доли от 7% до 25% в зависимости от ATR).',
    recommendation: '1/ATR-сайзинг снижает просадку на бумагах с высокой бетой.',
  },
  {
    name: 'Див. отсечка (дней) — skipDividendCutoffDays',
    screen: 'Бэктест / Портфель',
    valuesOrRange: '0–15 календарных дней (по умолчанию 2 дня; для H1 автоматически +1 день)',
    effect: 'Блокирует открытие новых сделок, если у эмитента в ближайшие N календарных дней запланирована реальная дивидендная отсечка по данным Smart-Lab.',
    recommendation: 'Оставляйте 2–3 дня, чтобы статистические модели возврата к среднему не попадали в искусственный дивидендный гэп.',
  },
  {
    name: 'Фильтр рыночного режима RVI ≤ порог',
    screen: 'Бэктест / Портфель',
    valuesOrRange: 'Вкл/Выкл, порог индекса волатильности RVI (15–100, стандартно ≤ 40)',
    effect: 'Приостанавливает открытие новых позиций, когда индекс волатильности российского рынка RVI превышает заданный порог (рыночная паника).',
    recommendation: 'Помогает переждать макро-шоки в кэше без ловли «падающих ножей».',
  },
  {
    name: 'Лимиты портфеля (доли бумаги, стратегии, позиций, ADV %)',
    screen: 'Симулятор портфеля',
    valuesOrRange: 'Позиция 2–50%, 1 бумага ≤ 50%, 1 стратегия ≤ 100%, Позиций 1–30, ADV 0.2–10%',
    effect: 'Ограничивает концентрацию риска и максимальный объём заявки относительно среднего дневного оборота бумаги (ADV). Сигналы сверх лимита отклоняются и учитываются в счётчике пропусков.',
    recommendation: 'Классическая настройка: позиция 10%, на бумагу ≤ 15%, на стратегию ≤ 45%, не более 8–10 позиций и ≤ 2% ADV.',
  },
  {
    name: 'Пороги Telegram-дайджеста (Сила, Только OOS, Время МСК)',
    screen: 'Дневник сделок / Настройки алертов',
    valuesOrRange: 'Сила 0–100, чекбокс OOS Confirmed, время ЧЧ:ММ МСК',
    effect: 'Фильтрует ежедневную сводку сигналов, отправляемую ботом после закрытия сессии.',
    recommendation: 'Включайте «Только OOS Confirmed», минимальную силу 60 и время отправки 19:15 МСК (сразу после авто-синка в 19:05 МСК).',
  },
];

const METHODOLOGY_RULES: Array<{ title: string; detail: string }> = [
  {
    title: 'Строгая защита от заглядывания в будущее (No Look-Ahead)',
    detail:
      'Все сигналы рассчитываются исключительно по данным, известным к закрытию торгового дня t, а вход в сделку моделируется по цене открытия следующего рабочего дня (Open t+1). Отчётность МСФО (PIT) вступает в силу строго на следующий рабочий день после реальной даты публикации.',
  },
  {
    title: 'Учёт сплитов и делистингов (No Survivorship Bias)',
    detail:
      'Исторические цены акций, прошедших дробление или консолидацию (GMKN, TRNFP, VTBR, BELU, PLZL, T), пересчитаны в adjClose с точными коэффициентами. В бэктесте участвуют и делистингованные/обмененные бумаги (TCSG, YNDX, HHRU, POLY, FIVE) в пределах их реальных дат торгов.',
  },
  {
    title: 'Особенности учёта дивидендов',
    detail:
      'Загруженные реальные даты отсечек Smart-Lab защищают модели от открытия новых сделок прямо перед дивгэпом (фильтр skipDividendCutoffDays). При этом ряды adjClose не являются total-return (не корректируются на прошлые дивиденды), а по уже открытой ранее позиции, перенесённой через отсечку, денежные дивиденды в PnL не доначисляются и в базисе H1 не вычитаются.',
  },
  {
    title: 'Критерии подтверждения стратегии (раздел 7.4)',
    detail:
      'Статус OOS Confirmed присваивается только если стратегия проходит минимум 7 из 8 проверок: (1) положительная чистая доходность, (2) ≥ 40 сделок, (3) положительный результат на TEST / OOS, (4) нет зависимости от 1 тикера (≤ 45% прибыли), (5) нет зависимости от 1 года (≤ 55%), (6) прибыль сохраняется при комиссии 5 б.п./сторону, (7) прибыль сохраняется без топ-3 лучших сделок, (8) нет провала между TRAIN и TEST.',
  },
  {
    title: 'Календарь торгов MOEX и экспирация FORTS',
    detail:
      'Плановые даты входа и вступления отчётности МСФО в силу рассчитываются по реальному торговому календарю МосБиржи с учётом российских праздничных дней (1–2, 7 января, 23 февраля, 8 марта, 1 и 9 мая, 12 июня, 4 ноября, 31 декабря). В арбитраже H1 сделки принудительно закрываются до квартальной экспирации FORTS (третий четверг марта, июня, сентября, декабря), а скачки склейки фьючерсов на ролловере изолируются из Z-score.',
  },
  {
    title: 'Честная OOS-калибровка и строгий скринер без ослабления порогов',
    detail:
      'Ежедневный скринер применяет исключительно строгие пороги Z-score и актуальные статусы проверки из истории бэктестов без искусственного снижения планки. Если на спокойном рынке ни одна бумага не пересекла порог или отчёты МСФО компании устарели (> 550 дней, например при прекращении публикации МСФО), скринер честно показывает отсутствие сигналов.',
  },
];

/**
 * Компонент справочника и инструкции пользователя:
 * подробное описание всех метрик, фильтров, стратегий H1–H7 и пошагового рабочего процесса.
 */
export function HelpGuideView({
  onNavigateTab,
}: {
  onNavigateTab: (tab: GuideTargetTab) => void;
}) {
  const [section, setSection] = useState<GuideSectionId>('all');
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();

  const filteredWorkflow = useMemo(() => {
    if (!q) return WORKFLOW_STEPS;
    return WORKFLOW_STEPS.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.tabLabel.toLowerCase().includes(q) ||
        s.outcome.toLowerCase().includes(q) ||
        s.actions.some((a) => a.toLowerCase().includes(q))
    );
  }, [q]);

  const filteredStrategies = useMemo(() => {
    if (!q) return STRATEGIES_GUIDE;
    return STRATEGIES_GUIDE.filter(
      (s) =>
        s.code.toLowerCase().includes(q) ||
        s.title.toLowerCase().includes(q) ||
        s.mechanics.toLowerCase().includes(q) ||
        s.keyRisk.toLowerCase().includes(q)
    );
  }, [q]);

  const filteredMetrics = useMemo(() => {
    if (!q) return METRICS_GUIDE;
    return METRICS_GUIDE.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.screen.toLowerCase().includes(q) ||
        m.formulaOrSource.toLowerCase().includes(q) ||
        m.meaning.toLowerCase().includes(q) ||
        m.benchmark.toLowerCase().includes(q)
    );
  }, [q]);

  const filteredFilters = useMemo(() => {
    if (!q) return FILTERS_GUIDE;
    return FILTERS_GUIDE.filter(
      (f) =>
        f.name.toLowerCase().includes(q) ||
        f.screen.toLowerCase().includes(q) ||
        f.valuesOrRange.toLowerCase().includes(q) ||
        f.effect.toLowerCase().includes(q) ||
        f.recommendation.toLowerCase().includes(q)
    );
  }, [q]);

  const filteredMethodology = useMemo(() => {
    if (!q) return METHODOLOGY_RULES;
    return METHODOLOGY_RULES.filter(
      (r) => r.title.toLowerCase().includes(q) || r.detail.toLowerCase().includes(q)
    );
  }, [q]);

  const showSection = (id: Exclude<GuideSectionId, 'all'>) => section === 'all' || section === id;

  const totalMatches =
    (showSection('workflow') ? filteredWorkflow.length : 0) +
    (showSection('strategies') ? filteredStrategies.length : 0) +
    (showSection('metrics') ? filteredMetrics.length : 0) +
    (showSection('filters') ? filteredFilters.length : 0) +
    (showSection('methodology') ? filteredMethodology.length : 0);

  return (
    <div className="space-y-6">
      {/* Header & Search Toolbar */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="max-w-2xl">
            <h1 className="text-lg font-semibold text-slate-900">
              Справка по показателям, фильтрам и инструкция пользователя
            </h1>
            <p className="text-xs text-slate-600 mt-1">
              Подробное руководство по работе с MOEX Alpha Research: пошаговый регламент отбора сделок, формулы всех расчётных метрик, логика работы каждого фильтра и правила интерпретации бэктестов.
            </p>
          </div>
          <div className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap">
            Стратегий: 7 · Метрик: {METRICS_GUIDE.length} · Фильтров: {FILTERS_GUIDE.length}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[240px] max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Поиск показателя, фильтра, формулы или стратегии..."
              className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
            {(
              [
                ['all', 'Все разделы'],
                ['workflow', 'Инструкция'],
                ['strategies', 'Гипотезы H1–H7'],
                ['metrics', 'Показатели'],
                ['filters', 'Фильтры'],
                ['methodology', 'Методология'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSection(id)}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  section === id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {totalMatches === 0 && (
        <div className="bg-white border border-slate-200 rounded-md p-10 text-center space-y-3">
          <p className="text-sm text-slate-600">
            По запросу «{query}» ничего не найдено в выбранном разделе справки.
          </p>
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setSection('all');
            }}
            className="px-4 py-1.5 text-xs font-medium border border-slate-300 rounded-md text-slate-700 hover:bg-slate-50"
          >
            Сбросить поиск
          </button>
        </div>
      )}

      {/* 1. Workflow Guide */}
      {showSection('workflow') && filteredWorkflow.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-slate-700 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900">
                Пошаговая инструкция: как пользоваться платформой
              </h2>
            </div>
            <span className="text-xs text-slate-500 whitespace-nowrap">
              Рекомендуемый цикл работы · Шаги 01–05
            </span>
          </div>

          <div className="divide-y divide-slate-200">
            {filteredWorkflow.map((item) => (
              <div key={item.step} className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                <div className="lg:col-span-4 space-y-2">
                  <div className="text-xs text-slate-500 font-mono tabular-nums">
                    Шаг {item.step} · Вкладка «{item.tabLabel}»
                  </div>
                  <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                  <button
                    type="button"
                    onClick={() => onNavigateTab(item.tab)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
                  >
                    <span>Перейти в «{item.tabLabel}»</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="lg:col-span-8 space-y-2.5 text-xs text-slate-700 leading-relaxed">
                  <ul className="space-y-1.5 list-disc pl-4">
                    {item.actions.map((act, idx) => (
                      <li key={idx}>{act}</li>
                    ))}
                  </ul>
                  <div className="pt-2 border-t border-slate-100 text-slate-600">
                    <span className="font-medium text-slate-800">Результат шага: </span>
                    {item.outcome}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 2. Strategies H1–H7 */}
      {showSection('strategies') && filteredStrategies.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-slate-700 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900">
                Торговые гипотезы H1–H7: механика расчёта и риски
              </h2>
            </div>
            <span className="text-xs text-slate-500 whitespace-nowrap">
              5 активных · 2 архивные (отрицательный результат)
            </span>
          </div>

          <div className="divide-y divide-slate-200">
            {filteredStrategies.map((st) => (
              <div key={st.code} className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-4">
                <div className="lg:col-span-4 space-y-1">
                  <div className="text-xs text-slate-500 font-mono">
                    {st.code} · {st.status}
                  </div>
                  <h3 className="text-sm font-semibold text-slate-900">{st.title}</h3>
                  <div className="text-xs text-slate-500">Горизонт: {st.horizon}</div>
                </div>
                <div className="lg:col-span-8 space-y-2 text-xs text-slate-700 leading-relaxed">
                  <p>{st.mechanics}</p>
                  <p className="text-slate-600">
                    <span className="font-medium text-slate-800">Ключевой риск: </span>
                    {st.keyRisk}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. Detailed Metrics Dictionary */}
      {showSection('metrics') && filteredMetrics.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-slate-700 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900">
                Словарь всех показателей и статистических метрик
              </h2>
            </div>
            <span className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap">
              Показано: {filteredMetrics.length}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                  <th className="text-left py-2.5 px-4 font-medium w-[20%]">Показатель</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[14%]">Раздел</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[22%]">Формула / Источник</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[28%]">Смысл и как читать</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[16%]">Ориентир нормы</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 align-top">
                {filteredMetrics.map((m) => (
                  <tr key={m.name} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-semibold text-slate-900">{m.name}</td>
                    <td className="py-3 px-4 text-slate-500 whitespace-nowrap">{m.screen}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-slate-700">
                      {m.formulaOrSource}
                    </td>
                    <td className="py-3 px-4 text-slate-700 leading-relaxed">{m.meaning}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-emerald-800">
                      {m.benchmark}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 4. Detailed Filters & Settings Guide */}
      {showSection('filters') && filteredFilters.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-slate-700 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900">
                Описание каждого фильтра и параметра настройки
              </h2>
            </div>
            <span className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap">
              Показано: {filteredFilters.length}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                  <th className="text-left py-2.5 px-4 font-medium w-[20%]">Фильтр / Параметр</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[15%]">Где находится</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[19%]">Значения / Диапазон</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[26%]">Как влияет на расчёт</th>
                  <th className="text-left py-2.5 px-4 font-medium w-[20%]">Рекомендация</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 align-top">
                {filteredFilters.map((f) => (
                  <tr key={f.name} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 font-semibold text-slate-900">{f.name}</td>
                    <td className="py-3 px-4 text-slate-500">{f.screen}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-slate-700">
                      {f.valuesOrRange}
                    </td>
                    <td className="py-3 px-4 text-slate-700 leading-relaxed">{f.effect}</td>
                    <td className="py-3 px-4 text-slate-700 leading-relaxed">{f.recommendation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 5. Methodology & Model Boundaries */}
      {showSection('methodology') && filteredMethodology.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-slate-700 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900">
                Методология валидации, сплиты, дивиденды и границы модели
              </h2>
            </div>
            <span className="text-xs text-slate-500 whitespace-nowrap">
              Стандарты чистоты данных
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200">
            {filteredMethodology.map((rule, idx) => (
              <div
                key={rule.title}
                className={`p-5 space-y-1.5 ${idx >= 2 ? 'border-t border-slate-200' : ''}`}
              >
                <h3 className="text-sm font-semibold text-slate-900">{rule.title}</h3>
                <p className="text-xs text-slate-700 leading-relaxed">{rule.detail}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
