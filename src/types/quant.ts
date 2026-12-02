export type AssetType = 'stock' | 'pref' | 'future' | 'index' | 'commodity' | 'fx';

export type StrategyStatus =
  | 'Research'
  | 'Data Blocked'
  | 'Failed'
  | 'Promising'
  | 'OOS Confirmed'
  | 'Monitoring'
  | 'Archived';

export type SignalDirection = 'Long' | 'Short' | 'Pair / Spread' | 'Neutral';

export type SlippageModel = 'fixed' | 'liquidity' | 'stress';

export interface StrategyParamSchema {
  lookbackDays: number;
  zScoreThreshold: number;
  holdingDays: number;
  minTurnoverRub: number;
  benchmarkMode?: 'sector_index' | 'equal_weight_basket' | 'cap_weight_basket';
  factorCode?: string;
  bbPeriod?: number;
  bbStdDev?: number;
  turnoverRatioThreshold?: number;
  consecutiveDays?: number;
  allowShort?: boolean;
  skipDividendCutoffDays?: number;
  useRegimeFilter?: boolean;
  maxRviThreshold?: number;
}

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
  fundingRateAnnualPct?: number;
  slippageModel: SlippageModel;
  slippageBps: number;
  runWalkForward?: boolean;
  forceRerunClosed?: boolean;
  notes?: string;
}

export interface BacktestMetrics {
  totalReturnPct: number;
  netReturnPct: number;
  meanTradeReturnPct: number;
  medianTradeReturnPct: number;
  winRatePct: number;
  profitFactor: number;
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
  tradesCount: number;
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
  tickerBreakdown: TickerStat[];
  directionBreakdown: Array<{
    direction: string;
    tradesCount: number;
    netReturnPct: number;
    winRatePct: number;
  }>;
  costSensitivity: CostStressPoint[];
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
    regimeFilteredCount: number;
    dividendFilteredCount: number;
    avgFundingCostBps: number;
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
  fundingRateAnnualPct?: number;
  skipDividendCutoffDays?: number;
  useRegimeFilter?: boolean;
  maxRviThreshold?: number;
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
    cagrPct: number;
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
  skippedDueToLiquidity: number;
  skippedDueToCapital: number;
  skippedDueToRiskLimit: number;
  equityCurve: Array<{
    date: string;
    equityRub: number;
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
  exitDate: string | null;
  plannedExitPrice: number | null;
  actualExitPrice: number | null;
  notionalRub: number;
  commissionRub: number;
  fundingCostRub: number;
  slippageRub: number;
  netPnlRub: number;
  netReturnPct: number;
  status: string;
  notes: string;
  createdAt: string;
  closedAt: string | null;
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

