/**
 * @file Схема базы данных PostgreSQL (Drizzle ORM) для MOEX-Alpha-Research.
 * Описывает таблицы инструментов, сырых и валидированных баров OHLCV,
 * корпоративных событий, Point-in-Time отчётности МСФО, гипотез, бэктестов,
 * сигналов скринера, портфельных симуляций, бумажных сделок и настроек уведомлений.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/** Пользователи рабочего пространства. */
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Справочник подключённых рыночных и макроэкономических источников данных. */
export const dataSources = pgTable('data_sources', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  dataComposition: text('data_composition').notNull(),
  historicalDepth: text('historical_depth').notNull(),
  updateFrequency: text('update_frequency').notNull(),
  qualityRating: text('quality_rating').notNull(),
  termsOfUse: text('terms_of_use').notNull(),
  knownLimitations: text('known_limitations').notNull(),
  lastSyncAt: timestamp('last_sync_at'),
  status: text('status').notNull().default('Active'),
});

/** Справочник торгуемых и архивных инструментов (акции, префы, фьючерсы, индексы, сырьё, валюты, ключевая ставка). */
export const instruments = pgTable('instruments', {
  id: serial('id').primaryKey(),
  secid: text('secid').notNull().unique(),
  name: text('name').notNull(),
  shortName: text('short_name').notNull(),
  assetType: text('asset_type').notNull(), // stock | pref | future | index | commodity | fx | rate
  sector: text('sector').notNull(),
  currency: text('currency').notNull().default('RUB'),
  lotSize: integer('lot_size').notNull().default(1),
  underlyingSecid: text('underlying_secid'),
  expiryDate: text('expiry_date'),
  listingStartDate: text('listing_start_date').notNull().default('2022-01-01'),
  delistingDate: text('delisting_date'),
  isActive: boolean('is_active').notNull().default(true),
  avgDailyTurnoverRub: doublePrecision('avg_daily_turnover_rub').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Сырые неизменяемые ответы биржевых и внешних API для аудита воспроизводимости. */
export const rawMarketData = pgTable(
  'raw_market_data',
  {
    id: serial('id').primaryKey(),
    sourceCode: text('source_code').notNull(),
    secid: text('secid').notNull(),
    tradeDate: text('trade_date').notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    fetchedAt: timestamp('fetched_at').defaultNow().notNull(),
    checksum: text('checksum').notNull(),
  },
  (table) => [
    index('raw_market_secid_date_idx').on(table.secid, table.tradeDate),
  ]
);

/** Валидированные свечи OHLCV (1d и 1h), с учётом сплитов в adjClose и флагов качества. */
export const marketBars = pgTable(
  'market_bars',
  {
    id: serial('id').primaryKey(),
    secid: text('secid').notNull(),
    tradeDate: text('trade_date').notNull(), // YYYY-MM-DD
    timeframe: text('timeframe').notNull().default('1d'),
    contractSecid: text('contract_secid'), // Actual quarterly FORTS contract behind a continuous-futures bar
    open: doublePrecision('open').notNull(),
    high: doublePrecision('high').notNull(),
    low: doublePrecision('low').notNull(),
    close: doublePrecision('close').notNull(),
    adjClose: doublePrecision('adj_close').notNull(),
    volume: doublePrecision('volume').notNull(),
    turnoverRub: doublePrecision('turnover_rub').notNull(),
    openInterest: doublePrecision('open_interest'),
    isValid: boolean('is_valid').notNull().default(true),
    qualityFlag: text('quality_flag').notNull().default('OK'), // OK | DATA_WARNING | EXCLUDED
    fetchedAt: timestamp('fetched_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('market_bars_secid_date_tf_uidx').on(table.secid, table.tradeDate, table.timeframe),
    index('market_bars_date_idx').on(table.tradeDate),
    check(
      'market_bars_adj_close_positive_finite_check',
      sql`${table.adjClose} > 0
        AND ${table.adjClose} <> 'NaN'::double precision
        AND ${table.adjClose} <> 'Infinity'::double precision
        AND ${table.adjClose} <> '-Infinity'::double precision`
    ),
  ]
);

/** Корпоративные события: дивидендные отсечки, дробления/консолидации и делистинги. */
export const corporateEvents = pgTable('corporate_events', {
  id: serial('id').primaryKey(),
  secid: text('secid').notNull(),
  eventType: text('event_type').notNull(), // dividend | split | consolidation | spo | buyback | expiry | delisting
  exDate: text('ex_date').notNull(),
  recordDate: text('record_date'),
  announcementDate: text('announcement_date').notNull(),
  valueNumeric: doublePrecision('value_numeric').notNull(),
  currency: text('currency').notNull().default('RUB'),
  description: text('description').notNull(),
  adjustmentFactor: doublePrecision('adjustment_factor').notNull().default(1),
});

/** Текущие исторические срезы Smart-Lab; дата строки отчёта не подтверждает disclosure date или revision history. */
export const pitFinancials = pgTable(
  'pit_financials',
  {
    id: serial('id').primaryKey(),
    secid: text('secid').notNull(),
    reportPeriod: text('report_period').notNull(),
    standard: text('standard').notNull().default('IFRS'), // IFRS | RAS
    publicationDate: text('publication_date').notNull(),
    effectiveTradeDate: text('effective_trade_date').notNull(),
    // Legacy flag only: false means no restatement was identified, not that the source is revision-verified.
    isRestatement: boolean('is_restatement').notNull().default(false),
    pe: doublePrecision('pe').notNull(),
    evEbitda: doublePrecision('ev_ebitda'),
    pb: doublePrecision('pb'),
    evSales: doublePrecision('ev_sales'),
    fcfYield: doublePrecision('fcf_yield'),
    debtEbitda: doublePrecision('debt_ebitda'),
    roe: doublePrecision('roe'),
    revenueGrowthPct: doublePrecision('revenue_growth_pct'),
    netIncomeGrowthPct: doublePrecision('net_income_growth_pct'),
    sharesOutstanding: doublePrecision('shares_outstanding'),
  },
  (table) => [
    index('pit_financials_secid_eff_idx').on(table.secid, table.effectiveTradeDate),
  ]
);

/** Журнал загрузок, синхронизаций MOEX/ЦБ, проверок качества и циклов планировщика. */
export const ingestionLogs = pgTable('ingestion_logs', {
  id: serial('id').primaryKey(),
  sourceCode: text('source_code').notNull(),
  runType: text('run_type').notNull(),
  startedAt: timestamp('started_at').defaultNow().notNull(),
  finishedAt: timestamp('finished_at'),
  recordsFetched: integer('records_fetched').notNull().default(0),
  recordsInserted: integer('records_inserted').notNull().default(0),
  duplicatesSkipped: integer('duplicates_skipped').notNull().default(0),
  warningsCount: integer('warnings_count').notNull().default(0),
  errorsCount: integer('errors_count').notNull().default(0),
  status: text('status').notNull(),
  summary: text('summary').notNull(),
  errorDetails: jsonb('error_details').notNull().default([]),
});

/** Реестр торговых стратегий и гипотез (H1–H7). */
export const strategies = pgTable('strategies', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(), // H1..H7
  name: text('name').notNull(),
  hypothesisType: text('hypothesis_type').notNull(),
  version: text('version').notNull(),
  description: text('description').notNull(),
  status: text('status').notNull(), // Approved operational status; automated evaluation is stored separately.
  recommendedStatus: text('recommended_status').notNull().default('Research'),
  statusEvidenceExperimentCode: text('status_evidence_experiment_code'),
  isClosed: boolean('is_closed').notNull().default(false),
  closedReason: text('closed_reason'),
  defaultParams: jsonb('default_params').notNull(),
  /** Last independently validated optimizer parameters; never overwrite manual defaults. */
  optimizedParams: jsonb('optimized_params'),
  optimizedExperimentCode: text('optimized_experiment_code'),
  optimizedAt: timestamp('optimized_at'),
  optimizerStatus: text('optimizer_status').notNull().default('NEVER_RUN'),
  optimizerMessage: text('optimizer_message'),
  allowedDirections: jsonb('allowed_directions').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});


/** Неизменяемая история ручных решений по статусам стратегий. */
export const strategyStatusHistory = pgTable(
  'strategy_status_history',
  {
    id: serial('id').primaryKey(),
    strategyCode: text('strategy_code').notNull(),
    previousStatus: text('previous_status').notNull(),
    newStatus: text('new_status').notNull(),
    recommendedStatus: text('recommended_status').notNull(),
    experimentCode: text('experiment_code'),
    note: text('note').notNull(),
    userUid: text('user_uid').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('strategy_status_history_code_created_idx').on(table.strategyCode, table.createdAt),
  ]
);

/** Журнал всех проведённых исследовательских бэктестов (включая отрицательные результаты). */
export const researchExperiments = pgTable('research_experiments', {
  id: serial('id').primaryKey(),
  experimentCode: text('experiment_code').notNull().unique(),
  strategyCode: text('strategy_code').notNull(),
  strategyVersion: text('strategy_version').notNull(),
  paramsJson: jsonb('params_json').notNull(),
  paramsHash: text('params_hash').notNull(),
  requestParamsHash: text('request_params_hash'),
  dateFrom: text('date_from').notNull(),
  dateTo: text('date_to').notNull(),
  trainEndDate: text('train_end_date').notNull(),
  instrumentsCount: integer('instruments_count').notNull(),
  tradesCount: integer('trades_count').notNull(),
  commissionBps: doublePrecision('commission_bps').notNull(),
  slippageModel: text('slippage_model').notNull(),
  slippageBps: doublePrecision('slippage_bps').notNull(),
  trainMetrics: jsonb('train_metrics').notNull(),
  testMetrics: jsonb('test_metrics').notNull(),
  yearlyBreakdown: jsonb('yearly_breakdown').notNull(),
  tickerBreakdown: jsonb('ticker_breakdown').notNull(),
  costSensitivity: jsonb('cost_sensitivity').notNull(),
  researchDiagnostics: jsonb('research_diagnostics').notNull().default({}),
  withoutBestTrades: jsonb('without_best_trades').notNull(),
  status: text('status').notNull(),
  confirmationChecklist: jsonb('confirmation_checklist').notNull().default({}),
  isNegativeResult: boolean('is_negative_result').notNull().default(false),
  notes: text('notes').notNull(),
  userUid: text('user_uid').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Durable optimizer jobs; run inputs and progress survive browser/server restarts. */
export const optimizerRuns = pgTable('optimizer_runs', {
  id: serial('id').primaryKey(),
  runCode: text('run_code').notNull().unique(),
  strategyCode: text('strategy_code').notNull(),
  status: text('status').notNull().default('QUEUED'),
  algorithmVersion: text('algorithm_version').notNull(),
  requestJson: jsonb('request_json').notNull(),
  totalCandidates: integer('total_candidates').notNull().default(0),
  completedCandidates: integer('completed_candidates').notNull().default(0),
  currentPhase: text('current_phase').notNull().default('QUEUED'),
  heartbeatAt: timestamp('heartbeat_at'),
  errorMessage: text('error_message'),
  userUid: text('user_uid').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  finishedAt: timestamp('finished_at'),
}, (table) => [
  index('optimizer_runs_user_created_idx').on(table.userUid, table.createdAt),
  index('optimizer_runs_status_heartbeat_idx').on(table.status, table.heartbeatAt),
]);

/** Immutable per-candidate journal, including losses, exclusions and failed attempts. */
export const optimizerCandidates = pgTable('optimizer_candidates', {
  id: serial('id').primaryKey(),
  runId: integer('run_id').notNull().references(() => optimizerRuns.id, { onDelete: 'cascade' }),
  candidateKey: text('candidate_key').notNull(),
  ordinal: integer('ordinal').notNull(),
  phase: text('phase').notNull(),
  status: text('status').notNull().default('PENDING'),
  paramsJson: jsonb('params_json').notNull(),
  trainMetrics: jsonb('train_metrics'),
  walkForwardMetrics: jsonb('walk_forward_metrics'),
  testMetrics: jsonb('test_metrics'),
  diagnostics: jsonb('diagnostics').notNull().default({}),
  exclusionReason: text('exclusion_reason'),
  errorMessage: text('error_message'),
  elapsedMs: integer('elapsed_ms'),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
}, (table) => [
  uniqueIndex('optimizer_candidates_run_key_uidx').on(table.runId, table.candidateKey),
  index('optimizer_candidates_run_phase_status_idx').on(table.runId, table.phase, table.status),
]);

/** Persisted opt-in for including archived hypotheses in the screener. */
export const screenerSettings = pgTable('screener_settings', {
  id: serial('id').primaryKey(),
  includeArchivedStrategies: boolean('include_archived_strategies').notNull().default(false),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Активные и исторические сигналы ежедневного скринера по закрытию сессии. */
export const screenerSignals = pgTable('screener_signals', {
  id: serial('id').primaryKey(),
  signalDate: text('signal_date').notNull(),
  plannedEntryDate: text('planned_entry_date').notNull(),
  secid: text('secid').notNull(),
  pairSecid: text('pair_secid'),
  strategyCode: text('strategy_code').notNull(),
  strategyVersion: text('strategy_version').notNull(),
  direction: text('direction').notNull(), // Long | Short | Pair / Spread | Neutral
  signalStrength: doublePrecision('signal_strength'),
  deviationMetricName: text('deviation_metric_name').notNull(),
  deviationValue: doublePrecision('deviation_value').notNull(),
  closePrice: doublePrecision('close_price').notNull(),
  plannedEntryPrice: doublePrecision('planned_entry_price').notNull(),
  holdingDays: integer('holding_days').notNull(),
  expectedGrossReturnPct: doublePrecision('expected_gross_return_pct').notNull(),
  expectedCostBps: doublePrecision('expected_cost_bps').notNull(),
  expectedNetReturnPct: doublePrecision('expected_net_return_pct').notNull(),
  histMeanNetReturnPct: doublePrecision('hist_mean_net_return_pct').notNull(),
  histWinRatePct: doublePrecision('hist_win_rate_pct').notNull(),
  sampleSize: integer('sample_size').notNull(),
  verificationStatus: text('verification_status').notNull(),
  researchOnly: boolean('research_only').notNull().default(false),
  dataQualityFlag: text('data_quality_flag').notNull().default('OK'),
  reasonSummary: text('reason_summary').notNull(),
  paramsSnapshot: jsonb('params_snapshot').notNull(),
  riskNotes: jsonb('risk_notes').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Сохранённые результаты мультистратегического симулятора портфеля. */
export const portfolioSimulations = pgTable('portfolio_simulations', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  initialCapitalRub: doublePrecision('initial_capital_rub').notNull(),
  positionSizePct: doublePrecision('position_size_pct').notNull(),
  maxSingleStockPct: doublePrecision('max_single_stock_pct').notNull(),
  maxStrategyPct: doublePrecision('max_strategy_pct').notNull(),
  maxConcurrentPositions: integer('max_concurrent_positions').notNull(),
  commissionBps: doublePrecision('commission_bps').notNull(),
  slippageBps: doublePrecision('slippage_bps').notNull(),
  strategyCodes: jsonb('strategy_codes').notNull(),
  dateFrom: text('date_from').notNull(),
  dateTo: text('date_to').notNull(),
  summaryMetrics: jsonb('summary_metrics').notNull(),
  equityCurve: jsonb('equity_curve').notNull(),
  strategyAttribution: jsonb('strategy_attribution').notNull(),
  configJson: jsonb('config_json'),
  tradesJson: jsonb('trades_json'),
  executedTradesCount: integer('executed_trades_count').notNull(),
  skippedDueToLiquidity: integer('skipped_due_to_liquidity').notNull(),
  skippedDueToCapital: integer('skipped_due_to_capital').notNull(),
  userUid: text('user_uid').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Дневник бумажных сделок (Paper Trading) с учётом фактического проскальзывания и РЕПО. */
export const paperTrades = pgTable('paper_trades', {
  id: serial('id').primaryKey(),
  signalId: integer('signal_id'),
  secid: text('secid').notNull(),
  pairSecid: text('pair_secid'),
  strategyCode: text('strategy_code').notNull(),
  direction: text('direction').notNull(), // Long | Short | Pair / Spread
  brokerTariffId: text('broker_tariff_id').notNull().default('bcs_trader'),
  signalDate: text('signal_date').notNull(),
  entryDate: text('entry_date').notNull(),
  plannedEntryPrice: doublePrecision('planned_entry_price').notNull(),
  actualEntryPrice: doublePrecision('actual_entry_price').notNull(),
  /** Actual fill price of the second leg in H1/H7 pair trades. */
  plannedPairEntryPrice: doublePrecision('planned_pair_entry_price'),
  pairEntryPrice: doublePrecision('pair_entry_price'),
  pairExitPrice: doublePrecision('pair_exit_price'),
  primaryEntryAt: text('primary_entry_at'),
  pairEntryAt: text('pair_entry_at'),
  primaryExitAt: text('primary_exit_at'),
  pairExitAt: text('pair_exit_at'),
  /** Executed shares for equity legs and whole contracts for the H1 futures leg. */
  primaryQuantity: doublePrecision('primary_quantity'),
  pairQuantity: doublePrecision('pair_quantity'),
  pairEntryPriceSource: text('pair_entry_price_source'),
  pnlQuality: text('pnl_quality').notNull().default('INCOMPLETE'),
  deviationValue: doublePrecision('deviation_value'),
  hedgeRatio: doublePrecision('hedge_ratio'),
  exitDate: text('exit_date'),
  plannedExitPrice: doublePrecision('planned_exit_price'),
  actualExitPrice: doublePrecision('actual_exit_price'),
  notionalRub: doublePrecision('notional_rub').notNull(),
  commissionRub: doublePrecision('commission_rub').notNull().default(0),
  fundingCostRub: doublePrecision('funding_cost_rub').notNull().default(0),
  slippageRub: doublePrecision('slippage_rub').notNull().default(0),
  netPnlRub: doublePrecision('net_pnl_rub').default(0),
  netReturnPct: doublePrecision('net_return_pct').default(0),
  status: text('status').notNull().default('OPEN'), // OPEN | CLOSED | CANCELLED
  notes: text('notes').notNull().default(''),
  userUid: text('user_uid').notNull().default('workspace'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  closedAt: timestamp('closed_at'),
});

/** Настройки Telegram-оповещений и состояния ежедневного авто-планировщика. */
export const alertSettings = pgTable('alert_settings', {
  id: serial('id').primaryKey(),
  channelType: text('channel_type').notNull().unique(), // telegram | scheduler
  chatId: text('chat_id').notNull().default(''),
  enabled: boolean('enabled').notNull().default(false),
  minSignalStrength: doublePrecision('min_signal_strength').notNull().default(60),
  onlyOosConfirmed: boolean('only_oos_confirmed').notNull().default(false),
  sendTimeMsk: text('send_time_msk').notNull().default('19:15'),
  lastSentAt: timestamp('last_sent_at'),
  lastStatus: text('last_status').notNull().default('Не настроено'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

