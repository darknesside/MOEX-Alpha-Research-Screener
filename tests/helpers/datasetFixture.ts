/**
 * @file Детерминированный генератор тестовых наборов MarketDataset исключительно для модульных тестов
 * в директории tests/. Использует контролируемые временные ряды для воспроизводимой проверки
 * алгоритмов H1–H7, бэктестинга, оптимизации сетки и портфельной симуляции.
 */
import type { BarPoint, InstrumentMeta, KeyRatePoint, MarketDataset, PitSnapshot } from '../../src/engine/marketCache.ts';
import type { StrategyParamSchema } from '../../src/types/quant.ts';

/** Генерирует последовательность торговых будней (пн–пт) начиная с `startIso`. */
export function buildTradingWeekdays(startIso: string, count: number): string[] {
  const out: string[] = [];
  const dt = new Date(`${startIso}T00:00:00Z`);
  while (out.length < count) {
    const day = dt.getUTCDay();
    if (day !== 0 && day !== 6) {
      out.push(dt.toISOString().slice(0, 10));
    }
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return out;
}

/** Создаёт одиночный дневной бар с заданным закрытием и оборотом. */
export function makeBar(
  tradeDate: string,
  close: number,
  options?: {
    open?: number;
    high?: number;
    low?: number;
    adjClose?: number;
    volume?: number;
    turnoverRub?: number;
    isValid?: boolean;
    qualityFlag?: string;
  }
): BarPoint {
  const open = options?.open ?? close;
  const high = options?.high ?? Math.max(open, close) * 1.008;
  const low = options?.low ?? Math.min(open, close) * 0.992;
  const adjClose = options?.adjClose ?? close;
  const turnoverRub = options?.turnoverRub ?? 2_500_000_000;
  const volume = options?.volume ?? Math.round(turnoverRub / Math.max(1, close));
  return {
    tradeDate,
    open: Number(open.toFixed(4)),
    high: Number(high.toFixed(4)),
    low: Number(low.toFixed(4)),
    close: Number(close.toFixed(4)),
    adjClose: Number(adjClose.toFixed(4)),
    volume,
    turnoverRub,
    openInterest: null,
    isValid: options?.isValid ?? true,
    qualityFlag: options?.qualityFlag ?? 'OK',
  };
}

export interface FixtureOptions {
  /** Количество торговых сессий (по умолчанию 90). */
  sessionsCount?: number;
  /** Начальная дата торгов (по умолчанию 2024-01-03). */
  startDate?: string;
  /** Необязательная переопределяемая история ключевой ставки ЦБ РФ. */
  keyRateSeries?: KeyRatePoint[];
  /** Переопределение закрытий для конкретного тикера по индексу дня. */
  customSeries?: Record<string, (idx: number, date: string) => BarPoint>;
  /** Дополнительные корпоративные события. */
  eventsBySecid?: Map<string, Array<{ eventType: string; exDate: string; valueNumeric: number; description: string }>>;
  /** Дополнительные PIT-снимки отчётности. */
  pitBySecid?: Map<string, PitSnapshot[]>;
}

/**
 * Собирает детерминированный `MarketDataset` со всеми классами активов (акции, префы,
 * фьючерс SBRF-FUT, индексы секторов, RVI, USDRUB, BRENT, KEYRATE, PIT и события).
 */
export function createTestMarketDataset(opts?: FixtureOptions): MarketDataset {
  const sessionsCount = opts?.sessionsCount ?? 90;
  const startDate = opts?.startDate ?? '2024-01-03';
  const allDates = buildTradingWeekdays(startDate, sessionsCount);
  const dateToIndex = new Map<string, number>();
  allDates.forEach((d, idx) => dateToIndex.set(d, idx));

  const instrumentsList: InstrumentMeta[] = [
    {
      secid: 'SBER',
      name: 'Сбербанк ао',
      shortName: 'Сбербанк',
      assetType: 'stock',
      sector: 'Финансы',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 12_000_000_000,
    },
    {
      secid: 'SBERP',
      name: 'Сбербанк ап',
      shortName: 'Сбербанк-п',
      assetType: 'pref',
      sector: 'Финансы',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 3_500_000_000,
    },
    {
      secid: 'VTBR',
      name: 'Банк ВТБ ао',
      shortName: 'ВТБ',
      assetType: 'stock',
      sector: 'Финансы',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 4_000_000_000,
    },
    {
      secid: 'LKOH',
      name: 'НК ЛУКОЙЛ ао',
      shortName: 'ЛУКОЙЛ',
      assetType: 'stock',
      sector: 'Нефть и газ',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 7_500_000_000,
    },
    {
      secid: 'ROSN',
      name: 'НК Роснефть ао',
      shortName: 'Роснефть',
      assetType: 'stock',
      sector: 'Нефть и газ',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 4_200_000_000,
    },
    {
      secid: 'CHMF',
      name: 'Северсталь ао',
      shortName: 'Северсталь',
      assetType: 'stock',
      sector: 'Металлы и добыча',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 2_800_000_000,
    },
    {
      secid: 'NLMK',
      name: 'НЛМК ао',
      shortName: 'НЛМК',
      assetType: 'stock',
      sector: 'Металлы и добыча',
      currency: 'RUB',
      lotSize: 10,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 2_400_000_000,
    },
    {
      secid: 'SBRF-FUT',
      name: 'Фьючерс на акции Сбербанка',
      shortName: 'SBER Fut',
      assetType: 'future',
      sector: 'Финансы',
      currency: 'RUB',
      lotSize: 100,
      underlyingSecid: 'SBER',
      expiryDate: '2026-12-17',
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 5_000_000_000,
    },
    {
      secid: 'IMOEX',
      name: 'Индекс МосБиржи',
      shortName: 'IMOEX',
      assetType: 'index',
      sector: 'Индекс',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'MOEXFN',
      name: 'Индекс финансов МосБиржи',
      shortName: 'MOEXFN',
      assetType: 'index',
      sector: 'Финансы',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'MOEXOG',
      name: 'Индекс нефти и газа МосБиржи',
      shortName: 'MOEXOG',
      assetType: 'index',
      sector: 'Нефть и газ',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'MOEXMM',
      name: 'Индекс металлов и добычи МосБиржи',
      shortName: 'MOEXMM',
      assetType: 'index',
      sector: 'Металлы и добыча',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'RVI',
      name: 'Индекс волатильности RVI',
      shortName: 'RVI',
      assetType: 'index',
      sector: 'Волатильность',
      currency: 'PTS',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'USDRUB',
      name: 'Доллар США / Российский рубль',
      shortName: 'USD/RUB',
      assetType: 'fx',
      sector: 'Валюта',
      currency: 'RUB',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'BRENT',
      name: 'Нефть Brent',
      shortName: 'Brent',
      assetType: 'commodity',
      sector: 'Сырьё',
      currency: 'USD',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
    {
      secid: 'KEYRATE',
      name: 'Ключевая ставка Банка России',
      shortName: 'Ключ. ставка ЦБ',
      assetType: 'rate',
      sector: 'Макроставка',
      currency: 'PCT',
      lotSize: 1,
      underlyingSecid: null,
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 0,
    },
  ];

  const instrumentsBySecid = new Map<string, InstrumentMeta>();
  for (const m of instrumentsList) instrumentsBySecid.set(m.secid, m);

  const keyRateSeries: KeyRatePoint[] =
    opts?.keyRateSeries ?? [
      { date: allDates[0], ratePct: 16.0 },
      { date: allDates[Math.floor(allDates.length / 2)], ratePct: 19.0 },
    ];

  const barsBySecid = new Map<string, BarPoint[]>();
  const barBySecidDate = new Map<string, Map<string, BarPoint>>();
  const barIdxMapBySecid = new Map<string, Map<string, number>>();

  const defaultGenerators: Record<string, (idx: number, date: string) => BarPoint> = {
    SBER: (idx, d) => {
      const wave = Math.sin(idx * 0.25) * 4 + (idx > 60 && idx % 15 === 0 ? -16 : 0);
      const close = 280 + idx * 0.15 + wave;
      return makeBar(d, close, { turnoverRub: 10_000_000_000 });
    },
    SBERP: (idx, d) => {
      const close = 278 + idx * 0.15 + Math.sin(idx * 0.25) * 3.8;
      return makeBar(d, close, { turnoverRub: 3_500_000_000 });
    },
    VTBR: (idx, d) => {
      const close = 85 + idx * 0.05 + Math.sin(idx * 0.25) * 1.1;
      return makeBar(d, close, { turnoverRub: 4_000_000_000 });
    },
    LKOH: (idx, d) => {
      const close = 7200 + idx * 4 + Math.sin(idx * 0.3) * 90;
      return makeBar(d, close, { turnoverRub: 7_500_000_000 });
    },
    ROSN: (idx, d) => {
      const close = 560 + idx * 0.35 + Math.sin(idx * 0.3) * 6.5;
      return makeBar(d, close, { turnoverRub: 4_200_000_000 });
    },
    CHMF: (idx, d) => {
      const close = 1400 + idx * 1.2 + Math.cos(idx * 0.28) * 18;
      return makeBar(d, close, { turnoverRub: 2_800_000_000 });
    },
    NLMK: (idx, d) => {
      const close = 190 + idx * 0.14 + Math.cos(idx * 0.28) * 2.2;
      return makeBar(d, close, { turnoverRub: 2_400_000_000 });
    },
    'SBRF-FUT': (idx, d) => {
      const spotBase = 280 + idx * 0.15 + Math.sin(idx * 0.25) * 4;
      const basisMult = 1.02 + (idx % 12 === 0 ? 0.035 : Math.sin(idx * 0.4) * 0.005);
      return makeBar(d, spotBase * 100 * basisMult, { turnoverRub: 5_000_000_000 });
    },
    IMOEX: (idx, d) => makeBar(d, 3100 + idx * 2 + Math.sin(idx * 0.2) * 25, { turnoverRub: 50_000_000_000 }),
    MOEXFN: (idx, d) => makeBar(d, 9800 + idx * 5 + Math.sin(idx * 0.25) * 110, { turnoverRub: 15_000_000_000 }),
    MOEXOG: (idx, d) => makeBar(d, 7600 + idx * 4 + Math.sin(idx * 0.3) * 95, { turnoverRub: 18_000_000_000 }),
    MOEXMM: (idx, d) => makeBar(d, 6800 + idx * 3.5 + Math.cos(idx * 0.28) * 70, { turnoverRub: 10_000_000_000 }),
    RVI: (_idx, d) => makeBar(d, 22.5, { turnoverRub: 0 }),
    USDRUB: (idx, d) => makeBar(d, 90 + Math.sin(idx * 0.18) * 1.8, { turnoverRub: 0 }),
    BRENT: (idx, d) => makeBar(d, 80 + Math.sin(idx * 0.3) * 1.5, { turnoverRub: 0 }),
  };

  for (const inst of instrumentsList) {
    if (inst.secid === 'KEYRATE') continue;
    const gen = opts?.customSeries?.[inst.secid] ?? defaultGenerators[inst.secid];
    if (!gen) continue;
    const arr: BarPoint[] = [];
    const mapD = new Map<string, BarPoint>();
    const mapI = new Map<string, number>();
    allDates.forEach((d, idx) => {
      const pt = gen(idx, d);
      arr.push(pt);
      mapD.set(d, pt);
      mapI.set(d, idx);
    });
    barsBySecid.set(inst.secid, arr);
    barBySecidDate.set(inst.secid, mapD);
    barIdxMapBySecid.set(inst.secid, mapI);
  }

  const defaultPit = new Map<string, PitSnapshot[]>([
    [
      'LKOH',
      [
        {
          secid: 'LKOH',
          reportPeriod: '2023-FY',
          standard: 'МСФО',
          publicationDate: allDates[2],
          effectiveTradeDate: allDates[3],
          isRestatement: false,
          pe: 5.5,
          evEbitda: 3.4,
          pb: 1.1,
          evSales: 0.7,
          fcfYield: 14.5,
          debtEbitda: 0.2,
          roe: 21.0,
        },
        {
          secid: 'LKOH',
          reportPeriod: '2023-9M',
          standard: 'МСФО',
          publicationDate: allDates[10],
          effectiveTradeDate: allDates[11],
          isRestatement: false,
          pe: 6.0,
          evEbitda: 3.6,
          pb: 1.15,
          evSales: 0.75,
          fcfYield: 13.8,
          debtEbitda: 0.25,
          roe: 20.8,
        },
        {
          secid: 'LKOH',
          reportPeriod: '2024-H1',
          standard: 'МСФО',
          publicationDate: allDates[20],
          effectiveTradeDate: allDates[21],
          isRestatement: false,
          pe: 6.2,
          evEbitda: 3.8,
          pb: 1.2,
          evSales: 0.8,
          fcfYield: 13.0,
          debtEbitda: 0.3,
          roe: 20.5,
        },
        {
          secid: 'LKOH',
          reportPeriod: '2024-9M',
          standard: 'МСФО',
          publicationDate: allDates[40],
          effectiveTradeDate: allDates[41],
          isRestatement: false,
          pe: 6.8,
          evEbitda: 4.1,
          pb: 1.3,
          evSales: 0.9,
          fcfYield: 12.2,
          debtEbitda: 0.35,
          roe: 19.8,
        },
      ],
    ],
  ]);

  const baseParams = (partial: Partial<StrategyParamSchema>): StrategyParamSchema => ({
    lookbackDays: 30,
    zScoreThreshold: 1.6,
    holdingDays: 5,
    minTurnoverRub: 300_000_000,
    allowShort: true,
    ...partial,
  });

  const now = new Date();
  const strategiesList: MarketDataset['strategiesList'] = [
    {
      id: 1,
      code: 'H1',
      name: 'Базисный спред акция / фьючерс',
      hypothesisType: 'Basis Mean Reversion',
      version: 'v2.0',
      description: 'Возврат базиса к теоретическому carry по ставке ЦБ РФ',
      status: 'Promising',
      recommendedStatus: 'Promising',
      statusEvidenceExperimentCode: null,
      isClosed: false,
      closedReason: null,
      defaultParams: baseParams({ holdingDays: 5, zScoreThreshold: 1.7 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Pair / Spread'],
      updatedAt: now,
    },
    {
      id: 2,
      code: 'H2',
      name: 'Секторная возвратная реверсия',
      hypothesisType: 'Sector Residual Mean Reversion',
      version: 'v2.0',
      description: 'Возврат к сектору после аномального 3-дневного отклонения',
      status: 'OOS Confirmed',
      recommendedStatus: 'Promising',
      statusEvidenceExperimentCode: null,
      isClosed: false,
      closedReason: null,
      defaultParams: baseParams({ benchmarkMode: 'equal_weight_basket', zScoreThreshold: 1.65 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Long', 'Short'],
      updatedAt: now,
    },
    {
      id: 3,
      code: 'H3',
      name: 'Сырьевой и валютный факторный спред',
      hypothesisType: 'Commodity-FX Factor Spread',
      version: 'v1.5',
      description: 'Отставание экспортёров от рублёвой цены сырья',
      status: 'Research',
      recommendedStatus: 'Research',
      statusEvidenceExperimentCode: null,
      isClosed: false,
      closedReason: null,
      defaultParams: baseParams({ factorCode: 'AUTO_EXPORT', zScoreThreshold: 1.7 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Long', 'Short'],
      updatedAt: now,
    },
    {
      id: 4,
      code: 'H4',
      name: 'Point-in-Time фундаментальная оценка (P/E)',
      hypothesisType: 'PIT Valuation Mean Reversion',
      version: 'v1.2',
      description: 'Вход при исторически низком implied P/E без look-ahead',
      status: 'Research',
      recommendedStatus: 'Research',
      statusEvidenceExperimentCode: null,
      isClosed: false,
      closedReason: null,
      defaultParams: baseParams({ zScoreThreshold: 1.4, holdingDays: 10 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Long'],
      updatedAt: now,
    },
    {
      id: 5,
      code: 'H5',
      name: 'Полосы Боллинджера (закрытая)',
      hypothesisType: 'Technical Mean Reversion',
      version: 'v1.0',
      description: 'Закрытая гипотеза',
      status: 'Archived',
      recommendedStatus: 'Archived',
      statusEvidenceExperimentCode: null,
      isClosed: true,
      closedReason: 'Отрицательное матожидание после издержек на OOS',
      defaultParams: baseParams({ bbPeriod: 20, bbStdDev: 2.0 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Long', 'Short'],
      updatedAt: now,
    },
    {
      id: 6,
      code: 'H6',
      name: 'Аномальный 40-дневный оборот (закрытая)',
      hypothesisType: 'Volume Spike Momentum',
      version: 'v1.0',
      description: 'Закрытая гипотеза',
      status: 'Archived',
      recommendedStatus: 'Archived',
      statusEvidenceExperimentCode: null,
      isClosed: true,
      closedReason: 'Неустойчивость на тесте издержек',
      defaultParams: baseParams({ turnoverRatioThreshold: 1.5, consecutiveDays: 2 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Long', 'Short'],
      updatedAt: now,
    },
    {
      id: 7,
      code: 'H7',
      name: 'Парный трейдинг ао/ап и отраслевых аналогов',
      hypothesisType: 'Statistical Arbitrage',
      version: 'v1.0',
      description: 'Рыночно-нейтральный возврат лог-спреда пар акций',
      status: 'Promising',
      recommendedStatus: 'Promising',
      statusEvidenceExperimentCode: null,
      isClosed: false,
      closedReason: null,
      defaultParams: baseParams({ pairUniverse: 'all', zScoreThreshold: 1.65 }),
      optimizedParams: null,
      optimizedExperimentCode: null,
      optimizedAt: null,
      optimizerStatus: 'NEVER_RUN',
      optimizerMessage: null,
      allowedDirections: ['Pair / Spread'],
      updatedAt: now,
    },
  ];

  return {
    version: 1,
    loadedAt: '2026-01-01T00:00:00.000Z',
    cacheHit: true,
    allDates,
    dateToIndex,
    instrumentsBySecid,
    barsBySecid,
    barBySecidDate,
    barIdxMapBySecid,
    keyRateSeries,
    pitBySecid: opts?.pitBySecid ?? defaultPit,
    eventsBySecid: opts?.eventsBySecid ?? new Map(),
    strategiesList,
  };
}
