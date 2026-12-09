/**
 * @file Общие TypeScript-типы и контракты данных платформы MOEX-Alpha-Research.
 * Содержит описания стратегий, параметров бэктестинга, портфельной симуляции,
 * 2D Grid-Search оптимизатора, дневника бумажных сделок, кэша и планировщика.
 */

/** Тип финансового инструмента в рыночном справочнике. */
export type AssetType = 'stock' | 'pref' | 'future' | 'index' | 'commodity' | 'fx' | 'rate';

/** Исследовательский статус торговой гипотезы. */
export type StrategyStatus =
  | 'Research'
  | 'Data Blocked'
  | 'Failed'
  | 'Promising'
  | 'OOS Confirmed'
  | 'Monitoring'
  | 'Archived';

/** Направление торгового сигнала или позиции. */
export type SignalDirection = 'Long' | 'Short' | 'Pair / Spread' | 'Neutral';

/** Модель расчёта рыночного проскальзывания. */
export type SlippageModel = 'fixed' | 'liquidity' | 'stress';

/** Режим учёта стоимости фондирования / маржинального РЕПО. */
export type FundingMode = 'cbr_dynamic' | 'fixed';

/** Режим расчёта порогов Stop-Loss и Take-Profit. */
export type StopLossTakeProfitMode = 'none' | 'atr' | 'pct';

/** Режим фильтрации вселенной пар для стратегии H7. */
export type PairUniverseMode = 'ord_pref' | 'sector_peers' | 'all';

/** Причина закрытия позиции в историческом тесте. */
export type ExitReason = 'HOLDING_EXPIRY' | 'STOP_LOSS' | 'TAKE_PROFIT' | 'GAP_STOP' | 'GAP_TAKE';

/** Параметры расчёта сигналов и риск-фильтров торговой стратегии. */
export interface StrategyParamSchema {
  lookbackDays: number;
  zScoreThreshold: number;
  holdingDays: number;
  minTurnoverRub: number;
  benchmarkMode?:
    | 'sector_index'
    | 'equal_weight_basket'
    | 'turnover_weighted_basket'
    | 'cap_weight_basket';
  factorCode?: string;
  pairUniverse?: PairUniverseMode;
  bbPeriod?: number;
  bbStdDev?: number;
  turnoverRatioThreshold?: number;
  consecutiveDays?: number;
  allowShort?: boolean;
  skipDividendCutoffDays?: number;
  useRegimeFilter?: boolean;
  maxRviThreshold?: number;
  stopLossMode?: StopLossTakeProfitMode;
  stopLossValue?: number;
  takeProfitMode?: StopLossTakeProfitMode;
  takeProfitValue?: number;
  maxAtrPct?: number;
  volatilitySizing?: boolean;
  /** Minimum trading sessions between accepted signals for the same instrument (0 disables cooldown). */
  minDaysBetweenSignals?: number;
}

/** Входной запрос на запуск исторического бэктеста (TRAIN / TEST). */
export interface BacktestRequest {
  strategyCode: string;
  params: StrategyParamSchema;
  dateFrom: string;
  dateTo: string;
  trainEndDate: string;
  brokerTariffId?: string;
  commissionBuyBps: number;
  commissionSellBps: number;
  exchangeFeeBps: number;
  futuresContractFeeRub: number;
  fundingMode?: FundingMode;
  fundingRateAnnualPct?: number;
  brokerBorrowSpreadPct?: number;
  slippageModel: SlippageModel;
  slippageBps: number;
  runWalkForward?: boolean;
  multipleTestingTrials?: number;
  forceRerunClosed?: boolean;
  /** User-defined upper bound and step for commission stress, in bps per side. */
  commissionStressMaxBps?: number;
  commissionStressStepBps?: number;
  /** Capital base used only to translate annual percentage returns into estimated RUB P&L. */
  initialCapitalRub?: number;
  /** Square-root impact coefficient in bps at 1% ADV participation; explicit model assumption. */
  marketImpactCoefficientBps?: number;
  notes?: string;
}

export interface BacktestMetrics {
  totalReturnPct: number;
  netReturnPct: number;
  meanTradeReturnPct: number;
  medianTradeReturnPct: number;
  winRatePct: number;
  /** null means there were profitable trades but no losing trades. */
  profitFactor: number | null;
  sharpeRatio: number;
  sortinoRatio: number;
  maxDrawdownPct: number;
  tradesCount: number;
  turnoverPct: number;
  exposurePct: number;
}

export interface TradeRecord {
  secid: string;
  pairSecid?: string | null;
  strategyCode: string;
  direction: SignalDirection;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  holdingDays: number;
  entryPrice: number;
  exitPrice: number;
  pairEntryPrice?: number | null;
  pairExitPrice?: number | null;
  hedgeRatio?: number | null;
  exitReason?: ExitReason;
  atrPctAtEntry?: number | null;
  appliedFundingRatePct?: number;
  signalStrength: number;
  deviationValue: number;
  grossReturnPct: number;
  entryCommissionBps: number;
  exitCommissionBps: number;
  entrySlippageBps: number;
  exitSlippageBps: number;
  fundingCostBps: number;
  otherCostsBps: number;
  commissionBpsTotal: number;
  slippageBpsTotal: number;
  netReturnPct: number;
  split: 'TRAIN' | 'TEST';
}

export interface YearlyStat {
  year: string;
  signalsCount: number;
  signalsPerMonth: number;
  tradesCount: number;
  /** Approximate annual P&L on the user-selected fixed starting-capital base. */
  estimatedProfitRub?: number;
  grossReturnPct: number;
  netReturnPct: number;
  winRatePct: number;
  sharpeRatio: number;
}

export interface TickerStat {
  secid: string;
  tradesCount: number;
  netReturnPct: number;
  meanTradeReturnPct: number;
  winRatePct: number;
}

export interface CapacityScenario {
  participationPct: number;
  /** 10th percentile of per-trade capital limits; 90% of observed trades fit below this estimate. */
  estimatedCapitalRub: number | null;
  minimumCapitalRub: number | null;
  medianCapitalRub: number | null;
  estimatedImpactBps: number | null;
  capacityAdjustedNetReturnPct: number | null;
  capacityAdjustedSharpeRatio: number | null;
  sampleTrades: number;
}

export interface CostStressPoint {
  commissionPerSideBps: number;
  label: string;
  netReturnPct: number;
  meanTradeReturnPct: number;
  sharpeRatio: number;
  profitable: boolean;
}

export interface BestTradeRemovalStat {
  removedCount: number;
  netReturnPct: number;
  meanTradeReturnPct: number;
  stillPositive: boolean;
}

export interface ConfirmationChecklist {
  positiveNetExpectancy: boolean;
  sufficientTrades: boolean;
  positiveOosResult: boolean;
  noSingleTickerDependency: boolean;
  noSingleYearDependency: boolean;
  survivesCostStress: boolean;
  survivesBestTradeRemoval: boolean;
  noOverfittingGap: boolean;
}

/** Полный результат исторического бэктеста с разбивкой TRAIN/TEST и тестами устойчивости. */
export interface BacktestOutput {
  experimentCode: string;
  strategyCode: string;
  strategyVersion: string;
  params: StrategyParamSchema;
  paramsHash: string;
  dateFrom: string;
  dateTo: string;
  trainEndDate: string;
  instrumentsCount: number;
  tradesCount: number;
  trainMetrics: BacktestMetrics;
  testMetrics: BacktestMetrics;
  yearlyBreakdown: YearlyStat[];
  /** Yearly metrics calculated only from TEST trades; used for OOS stability checks. */
  testYearlyBreakdown?: YearlyStat[];
  tickerBreakdown: TickerStat[];
  /** Per-instrument / per-pair statistics calculated strictly from TEST trades. */
  testTickerBreakdown?: TickerStat[];
  directionBreakdown: Array<{
    direction: string;
    tradesCount: number;
    netReturnPct: number;
    winRatePct: number;
  }>;
  costSensitivity: CostStressPoint[];
  breakEvenCommissionBps?: number | null;
  capacityScenarios?: CapacityScenario[];
  testCapacityScenarios?: CapacityScenario[];
  rawSignalsCount?: number;
  testRawSignalsCount?: number;
  /** Commission stress metrics calculated only from TEST trades. */
  testCostSensitivity?: CostStressPoint[];
  brokerComparison: Array<{
    tariffId: string;
    broker: string;
    tariffName: string;
    roundTripBps: number;
    netReturnPct: number;
    meanTradeReturnPct: number;
    sharpeRatio: number;
    profitable: boolean;
  }>;
  withoutBestTrades: BestTradeRemovalStat[];
  /** Data-universe and signal funnel diagnostics for explaining sample coverage. */
  researchDiagnostics?: {
    universe: {
      equityInstruments: number;
      equitiesWithBarsInRange: number;
      equitiesWithValidBarsInRange: number;
      equitiesWithAtLeastLookbackHistory: number;
      futuresInstruments: number;
      mappedFuturesWithSpot: number;
      h7PairCandidates: number;
      h7PairsWithBothLegsInRange: number;
      pitCoveredEquities: number;
    };
    funnel: {
      candidateObservations: number;
      validDataObservations: number;
      insufficientHistoryObservations: number;
      liquidityFilteredObservations: number;
      modelDataFilteredObservations: number;
      correlationFilteredObservations: number;
      temporalGapFilteredObservations: number;
      dividendFilteredObservations: number;
      atrFilteredObservations: number;
      regimeFilteredObservations: number;
      zScoreEvaluations: number;
      thresholdPassedObservations: number;
      generatedSignals: number;
      uniqueSignalInstruments: number;
      uniqueSignalPairs: number;
      blockedByPositionOrCooldown: number;
      missingEntryBars: number;
      missingPairEntryBars: number;
      executedTrades: number;
      tradedInstruments: number;
      tradedPairs: number;
    };
    instrumentCoverage: Array<{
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
    limitations: string[];
  };
  /** Best-trade removal diagnostics calculated only from TEST trades. */
  testWithoutBestTrades?: BestTradeRemovalStat[];
  walkForwardFolds?: Array<{
    foldIndex: number;
    trainPeriod: string;
    testPeriod: string;
    trainSharpe: number;
    testSharpe: number;
    testNetReturnPct: number;
    tradesCount: number;
  }>;
  statisticalTests?: {
    deflatedSharpeRatio: number;
    permutationPValue: number;
    multipleTestingTrials: number;
    /** Defaults to one unless caller supplies the actual number of trials. */
    multipleTestingTrialsSource?: 'explicit' | 'default_single_trial';
    effectiveSampleSize?: number;
    effectiveSampleSizeMethod?: 'daily_hac_bartlett' | 'insufficient_sample';
    bootstrapBlockSizeDays?: number;
    regimeFilteredCount: number;
    dividendFilteredCount: number;
    atrFilteredCount?: number;
    stopLossExits?: number;
    takeProfitExits?: number;
    avgFundingCostBps: number;
    avgAppliedFundingRatePct?: number;
    fundingMode?: FundingMode;
    latestKeyRatePct?: number | null;
  };
  confirmationChecklist: ConfirmationChecklist;
  recommendedStatus: StrategyStatus;
  isNegativeResult: boolean;
  equityCurve: Array<{ date: string; netEquity: number; grossEquity: number; split: 'TRAIN' | 'TEST' }>;
  returnHistogram: Array<{ bucket: string; count: number }>;
  sampleTrades: TradeRecord[];
  duplicateWarning?: {
    exists: boolean;
    previousCode?: string;
    previousDate?: string;
    previousStatus?: string;
    isNegative?: boolean;
  };
}

/** Причина завершения позиции в симуляторе портфеля (включая открытые на конец периода). */
export type PortfolioTradeExitReason = ExitReason | 'OPEN_AT_END';

/** Исполненная (закрытая или открытая на конец периода) сделка в симуляторе портфеля. */
export interface PortfolioTradeRecord {
  id: number;
  strategyCode: string;
  secid: string;
  pairSecid: string | null;
  direction: SignalDirection;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  holdingDays: number;
  entryPrice: number;
  exitPrice: number;
  pairEntryPrice: number | null;
  pairExitPrice: number | null;
  notionalRub: number;
  /** Actual H1 execution quantities; absent for strategies without a futures leg. */
  stockQuantity?: number | null;
  futuresContractsCount?: number | null;
  futuresNotionalRub?: number | null;
  hedgeMismatchPct?: number | null;
  /** Calendar days since the last valid mark; populated for positions open at simulation end. */
  staleMarkAgeDays?: number | null;
  /** Calendar days since the last valid mark of the paired leg; null for single-leg trades. */
  pairStaleMarkAgeDays?: number | null;
  grossPnlRub: number;
  commissionRub: number;
  slippageRub: number;
  fundingCostRub: number;
  netPnlRub: number;
  netReturnPct: number;
  deviationValue: number;
  signalStrength: number;
  exitReason: PortfolioTradeExitReason;
  status: 'CLOSED' | 'OPEN';
}

/** Параметры запуска портфельного симулятора с ограничениями капитала и ликвидности. */
export interface PortfolioSimRequest {
  name: string;
  initialCapitalRub: number;
  positionSizePct: number;
  maxSingleStockPct: number;
  maxStrategyPct: number;
  maxConcurrentPositions: number;
  maxAdvParticipationPct: number;
  brokerTariffId?: string;
  commissionBps: number;
  commissionBuyBps?: number;
  commissionSellBps?: number;
  exchangeFeeBps?: number;
  futuresContractFeeRub?: number;
  fundingMode?: FundingMode;
  fundingRateAnnualPct?: number;
  brokerBorrowSpreadPct?: number;
  skipDividendCutoffDays?: number;
  useRegimeFilter?: boolean;
  maxRviThreshold?: number;
  stopLossMode?: StopLossTakeProfitMode;
  stopLossValue?: number;
  takeProfitMode?: StopLossTakeProfitMode;
  takeProfitValue?: number;
  maxAtrPct?: number;
  volatilitySizing?: boolean;
  slippageBps: number;
  strategyCodes: string[];
  dateFrom: string;
  dateTo: string;
}

export interface PortfolioSimOutput {
  id?: number;
  name: string;
  config: PortfolioSimRequest;
  summaryMetrics: {
    finalCapitalRub: number;
    totalNetReturnPct: number;
    liquidationCapitalRub?: number;
    liquidationNetReturnPct?: number;
    estimatedLiquidationCostRub?: number;
    cagrPct: number;
    benchmarkReturnPct?: number;
    alphaPct?: number;
    beta?: number;
    sharpeRatio: number;
    sortinoRatio: number;
    maxDrawdownPct: number;
    avgCapitalUtilizationPct: number;
    maxMarginUsedPct: number;
    totalCommissionsRub: number;
    totalFundingRub: number;
    totalSlippageRub: number;
  };
  executedTradesCount: number;
  openTradesCount?: number;
  skippedDueToLiquidity: number;
  skippedDueToCapital: number;
  skippedDueToRiskLimit: number;
  equityCurve: Array<{
    date: string;
    equityRub: number;
    benchmarkRub?: number;
    cashRub: number;
    investedPct: number;
    drawdownPct: number;
  }>;
  strategyAttribution: Array<{
    strategyCode: string;
    tradesCount: number;
    netPnlRub: number;
    contributionPct: number;
    winRatePct: number;
  }>;
  trades: PortfolioTradeRecord[];
}

export interface PaperTradeRow {
  id: number;
  signalId: number | null;
  secid: string;
  pairSecid: string | null;
  strategyCode: string;
  direction: string;
  brokerTariffId: string;
  signalDate: string;
  entryDate: string;
  plannedEntryPrice: number;
  actualEntryPrice: number;
  pairEntryPrice: number | null;
  pairExitPrice: number | null;
  primaryEntryAt: string | null;
  pairEntryAt: string | null;
  primaryExitAt: string | null;
  pairExitAt: string | null;
  primaryQuantity: number | null;
  pairQuantity: number | null;
  pnlQuality: 'EXACT' | 'INCOMPLETE';
  deviationValue: number | null;
  hedgeRatio: number | null;
  exitDate: string | null;
  plannedExitPrice: number | null;
  actualExitPrice: number | null;
  notionalRub: number;
  commissionRub: number;
  fundingCostRub: number;
  slippageRub: number;
  netPnlRub: number | null;
  netReturnPct: number | null;
  status: string;
  notes: string;
  createdAt: string;
  closedAt: string | null;
  /** Dynamic GET-only mark-to-market fields; persisted realized PnL is never overwritten. */
  markPrice?: number | null;
  pairMarkPrice?: number | null;
  markDate?: string | null;
  pairMarkDate?: string | null;
  markAgeDays?: number | null;
  pairMarkAgeDays?: number | null;
  estimatedPairEntryPrice?: number | null;
  pairEntryPriceSource?: 'ACTUAL' | 'ACTUAL_CAPTURED' | 'MANUAL_BACKFILL' | 'DAILY_OPEN_ESTIMATE' | null;
  unrealizedPnlRub?: number | null;
  totalPnlRub?: number | null;
  markStatus?: 'CURRENT' | 'ESTIMATED_ENTRY' | 'STALE' | 'UNPRICED' | 'CLOSED';
}

export interface AlertConfigRow {
  channelType: string;
  chatId: string;
  enabled: boolean;
  minSignalStrength: number;
  onlyOosConfirmed: boolean;
  sendTimeMsk: string;
  botTokenConfigured: boolean;
  lastSentAt: string | null;
  lastStatus: string;
}

export type GridSearchAxisKey =
  | 'zScoreThreshold'
  | 'lookbackDays'
  | 'holdingDays'
  | 'stopLossValue'
  | 'takeProfitValue';

export interface GridSearchAxisSpec {
  key: GridSearchAxisKey;
  values: number[];
}

/** Запрос на 2D Grid-Search оптимизацию параметров на выборке OOS. */
export interface GridSearchRequest {
  baseRequest: BacktestRequest;
  xAxis: GridSearchAxisSpec;
  yAxis: GridSearchAxisSpec;
}

/** Ячейка матрицы результатов 2D Grid-Search (сравнение TRAIN и TEST). */
export interface GridSearchCell {
  xVal: number;
  yVal: number;
  trainSharpe: number;
  testSharpe: number;
  trainNetReturnPct: number;
  testNetReturnPct: number;
  trainTradesCount: number;
  testTradesCount: number;
  totalTradesCount: number;
  testWinRatePct: number;
  testMaxDrawdownPct: number;
  oosRatio: number;
  isOverfit: boolean;
  isBest: boolean;
  params: StrategyParamSchema;
}

/** Полный результат 2D Grid-Search оптимизации с лучшей комбинацией параметров. */
export interface GridSearchOutput {
  strategyCode: string;
  xAxis: { key: GridSearchAxisKey; label: string; values: number[] };
  yAxis: { key: GridSearchAxisKey; label: string; values: number[] };
  cells: GridSearchCell[];
  bestCell: GridSearchCell | null;
  elapsedMs: number;
  cacheHit: boolean;
  cacheVersion: number;
}

/** Состояние in-memory кэша рыночных данных MarketDataset. */
export interface CacheStatusInfo {
  warm: boolean;
  version: number;
  loadedAt: string | null;
  loadDurationMs: number;
  instrumentsCount: number;
  dailyBarsCount: number;
  keyRatePointsCount: number;
  latestKeyRatePct: number | null;
  latestKeyRateDate: string | null;
}

/** Статус ежедневного автоматического планировщика синхронизации и рассылки. */
export interface SchedulerStatusRow {
  enabled: boolean;
  runTimeMsk: string;
  lastRunDateMsk: string;
  lastRunAt: string | null;
  lastStatus: string;
  lastSummary: string;
  isRunningNow: boolean;
  currentMskTime: string;
  currentMskDate: string;
}

