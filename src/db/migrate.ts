/**
 * Applies the small set of application-owned SQL migrations before the HTTP server starts.
 * The migration is guarded by a PostgreSQL advisory transaction lock, so concurrent
 * application instances cannot execute it at the same time.
 */
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

const PIT_FINANCIAL_COLUMNS = [
  'ev_ebitda',
  'pb',
  'ev_sales',
  'fcf_yield',
  'debt_ebitda',
  'roe',
  'revenue_growth_pct',
  'net_income_growth_pct',
  'shares_outstanding',
] as const;

export async function runDatabaseMigrations(): Promise<void> {
  const pool = new Pool({
    host: process.env.SQL_HOST,
    user: process.env.SQL_ADMIN_USER || process.env.SQL_USER,
    password: process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
    max: 1,
    connectionTimeoutMillis: 15000,
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Same lock key across all instances of this application.
    await client.query('SELECT pg_advisory_xact_lock(78421931, 1)');

    const result = await client.query<{
      column_count: number;
      required_count: number;
    }>(
      `SELECT
         COUNT(*)::int AS column_count,
         COUNT(*) FILTER (WHERE is_nullable = 'NO')::int AS required_count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'pit_financials'
         AND column_name = ANY($1::text[])`,
      [PIT_FINANCIAL_COLUMNS],
    );

    const state = result.rows[0];
    if (!state || state.column_count !== PIT_FINANCIAL_COLUMNS.length) {
      throw new Error(
        `Cannot verify nullable PIT migration: expected ${PIT_FINANCIAL_COLUMNS.length} columns in public.pit_financials, found ${state?.column_count ?? 0}.`,
      );
    }

    if (state.required_count > 0) {
      const migrationSql = await readFile(
        new URL('./migrations/0001_nullable_pit_financials.sql', import.meta.url),
        'utf8',
      );
      await client.query(migrationSql);
      console.info('Applied database migration: 0001_nullable_pit_financials.sql');
    } else {
      console.info('Database migration already applied: 0001_nullable_pit_financials.sql');
    }


    const lifecycleCheck = await client.query<{
      missing_columns: number;
      history_table_exists: boolean;
    }>(
      `SELECT
         (
           SELECT COUNT(*)::int
           FROM unnest(ARRAY[
             'strategies.recommended_status',
             'strategies.status_evidence_experiment_code',
             'research_experiments.confirmation_checklist'
           ]::text[]) AS required(column_ref)
           WHERE NOT EXISTS (
             SELECT 1
             FROM information_schema.columns c
             WHERE c.table_schema = 'public'
               AND c.table_name = split_part(required.column_ref, '.', 1)
               AND c.column_name = split_part(required.column_ref, '.', 2)
           )
         ) AS missing_columns,
         to_regclass('public.strategy_status_history') IS NOT NULL AS history_table_exists`,
    );
    let missingLegacyHistory = 0;
    if (lifecycleCheck.rows[0]?.history_table_exists) {
      const historyBackfillCheck = await client.query<{ missing_legacy_history: number }>(
        `SELECT COUNT(*)::int AS missing_legacy_history
         FROM strategies s
         WHERE NOT EXISTS (
           SELECT 1
           FROM strategy_status_history h
           WHERE h.strategy_code = s.code
             AND h.user_uid = 'system-migration'
             AND h.note = 'Initial state carried forward by migration; historical approval evidence is unavailable.'
         )`,
      );
      missingLegacyHistory = historyBackfillCheck.rows[0]?.missing_legacy_history ?? 0;
    }
    const lifecycleReady =
      lifecycleCheck.rows[0]?.missing_columns === 0 &&
      lifecycleCheck.rows[0]?.history_table_exists &&
      missingLegacyHistory === 0;
    if (!lifecycleReady) {
      const lifecycleSql = await readFile(
        new URL('./migrations/0002_auditable_strategy_status.sql', import.meta.url),
        'utf8',
      );
      await client.query(lifecycleSql);
      console.info('Applied database migration: 0002_auditable_strategy_status.sql');
    } else {
      console.info('Database migration already applied: 0002_auditable_strategy_status.sql');
    }

    const diagnosticsColumn = await client.query<{ has_column: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'research_experiments'
           AND column_name = 'research_diagnostics'
       ) AS has_column`,
    );
    if (!diagnosticsColumn.rows[0]?.has_column) {
      const diagnosticsSql = await readFile(
        new URL('./migrations/0003_backtest_capacity_diagnostics.sql', import.meta.url),
        'utf8',
      );
      await client.query(diagnosticsSql);
      console.info('Applied database migration: 0003_backtest_capacity_diagnostics.sql');
    } else {
      console.info('Database migration already applied: 0003_backtest_capacity_diagnostics.sql');
    }

    const futuresProvenanceColumn = await client.query<{ has_column: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'market_bars'
           AND column_name = 'contract_secid'
       ) AS has_column`,
    );
    if (!futuresProvenanceColumn.rows[0]?.has_column) {
      const futuresProvenanceSql = await readFile(
        new URL('./migrations/0004_futures_contract_provenance.sql', import.meta.url),
        'utf8',
      );
      await client.query(futuresProvenanceSql);
      console.info('Applied database migration: 0004_futures_contract_provenance.sql');
    } else {
      console.info('Database migration already applied: 0004_futures_contract_provenance.sql');
    }

    const pairExecutionState = await client.query<{
      execution_columns: number;
      nullable_pnl_columns: number;
      execution_constraints: number;
    }>(
      `SELECT
         (
           SELECT COUNT(*)::int
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'paper_trades'
             AND column_name = ANY(ARRAY[
               'planned_pair_entry_price', 'pair_entry_price', 'pair_exit_price',
               'primary_entry_at', 'pair_entry_at', 'primary_exit_at', 'pair_exit_at',
               'primary_quantity', 'pair_quantity', 'pair_entry_price_source',
               'pnl_quality', 'deviation_value', 'hedge_ratio'
             ]::text[])
         ) AS execution_columns,
         (
           SELECT COUNT(*)::int
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'paper_trades'
             AND column_name = ANY(ARRAY['net_pnl_rub', 'net_return_pct']::text[])
             AND is_nullable = 'YES'
         ) AS nullable_pnl_columns,
         (
           SELECT COUNT(*)::int
           FROM pg_constraint
           WHERE conrelid = to_regclass('public.paper_trades')
             AND conname = ANY(ARRAY[
               'paper_trades_pnl_quality_check',
               'paper_trades_pair_prices_positive_check',
               'paper_trades_pair_quantities_positive_check'
             ]::text[])
         ) AS execution_constraints`,
    );
    const pairState = pairExecutionState.rows[0];
    const pairExecutionReady =
      pairState?.execution_columns === 13 &&
      pairState?.nullable_pnl_columns === 2 &&
      pairState?.execution_constraints === 3;
    if (!pairExecutionReady) {
      const pairExecutionSql = await readFile(
        new URL('./migrations/0005_paper_trade_pair_execution_accounting.sql', import.meta.url),
        'utf8',
      );
      await client.query(pairExecutionSql);
      console.info('Applied database migration: 0005_paper_trade_pair_execution_accounting.sql');
    } else {
      console.info('Database migration already applied: 0005_paper_trade_pair_execution_accounting.sql');
    }

    const adjustedCloseConstraint = await client.query<{ has_constraint: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_constraint
         WHERE conrelid = to_regclass('public.market_bars')
           AND conname = 'market_bars_adj_close_positive_finite_check'
       ) AS has_constraint`,
    );
    if (!adjustedCloseConstraint.rows[0]?.has_constraint) {
      const adjustedCloseSql = await readFile(
        new URL('./migrations/0006_finite_positive_adjusted_close.sql', import.meta.url),
        'utf8',
      );
      await client.query(adjustedCloseSql);
      console.info('Applied database migration: 0006_finite_positive_adjusted_close.sql');
    } else {
      console.info('Database migration already applied: 0006_finite_positive_adjusted_close.sql');
    }


    const requestHashColumn = await client.query<{ has_column: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'research_experiments'
           AND column_name = 'request_params_hash'
       ) AS has_column`,
    );
    if (!requestHashColumn.rows[0]?.has_column) {
      const requestHashSql = await readFile(
        new URL('./migrations/0007_research_experiment_request_hash.sql', import.meta.url),
        'utf8',
      );
      await client.query(requestHashSql);
      console.info('Applied database migration: 0007_research_experiment_request_hash.sql');
    } else {
      console.info('Database migration already applied: 0007_research_experiment_request_hash.sql');
    }

    const screenerResearchSchema = await client.query<{ settings_table_exists: boolean; research_only_column_exists: boolean }>(
      `SELECT
         to_regclass('public.screener_settings') IS NOT NULL AS settings_table_exists,
         EXISTS (
           SELECT 1
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'screener_signals'
             AND column_name = 'research_only'
         ) AS research_only_column_exists`,
    );
    if (
      !screenerResearchSchema.rows[0]?.settings_table_exists ||
      !screenerResearchSchema.rows[0]?.research_only_column_exists
    ) {
      const screenerResearchSql = await readFile(
        new URL('./migrations/0008_screener_research_toggle.sql', import.meta.url),
        'utf8',
      );
      await client.query(screenerResearchSql);
      console.info('Applied database migration: 0008_screener_research_toggle.sql');
    } else {
      console.info('Database migration already applied: 0008_screener_research_toggle.sql');
    }

    const calibratedStrengthColumn = await client.query<{ is_nullable: string | null }>(
      `SELECT is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'screener_signals'
         AND column_name = 'signal_strength'`,
    );
    if (calibratedStrengthColumn.rows[0]?.is_nullable !== 'YES') {
      const calibratedStrengthSql = await readFile(
        new URL('./migrations/0009_calibrated_screener_strength.sql', import.meta.url),
        'utf8',
      );
      await client.query(calibratedStrengthSql);
      console.info('Applied database migration: 0009_calibrated_screener_strength.sql');
    } else {
      console.info('Database migration already applied: 0009_calibrated_screener_strength.sql');
    }

    const archivedHypotheses = await client.query<{ archived_count: number }>(
      `SELECT COUNT(*)::int AS archived_count
       FROM strategies
       WHERE code IN ('H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7')
         AND (is_closed = true OR status = 'Archived')`,
    );
    if ((archivedHypotheses.rows[0]?.archived_count ?? 0) > 0) {
      const enableAllHypothesesSql = await readFile(
        new URL('./migrations/0010_enable_all_hypotheses.sql', import.meta.url),
        'utf8',
      );
      await client.query(enableAllHypothesesSql);
      console.info('Applied database migration: 0010_enable_all_hypotheses.sql');
    } else {
      console.info('Database migration already applied: 0010_enable_all_hypotheses.sql');
    }

    const optimizerColumns = await client.query<{ column_count: number }>(
      `SELECT COUNT(*)::int AS column_count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'strategies'
         AND column_name = ANY($1::text[])`,
      [['optimized_params', 'optimized_experiment_code', 'optimized_at', 'optimizer_status', 'optimizer_message']],
    );
    if ((optimizerColumns.rows[0]?.column_count ?? 0) !== 5) {
      const optimizerSql = await readFile(
        new URL('./migrations/0011_persist_validated_optimizer_params.sql', import.meta.url),
        'utf8',
      );
      await client.query(optimizerSql);
      console.info('Applied database migration: 0011_persist_validated_optimizer_params.sql');
    } else {
      console.info('Database migration already applied: 0011_persist_validated_optimizer_params.sql');
    }

    const optimizerJobTables = await client.query<{ runs_exists: boolean; candidates_exists: boolean }>(
      `SELECT
         to_regclass('public.optimizer_runs') IS NOT NULL AS runs_exists,
         to_regclass('public.optimizer_candidates') IS NOT NULL AS candidates_exists`,
    );
    if (!optimizerJobTables.rows[0]?.runs_exists || !optimizerJobTables.rows[0]?.candidates_exists) {
      const optimizerJobsSql = await readFile(
        new URL('./migrations/0012_multidimensional_optimizer_jobs.sql', import.meta.url),
        'utf8',
      );
      await client.query(optimizerJobsSql);
      console.info('Applied database migration: 0012_multidimensional_optimizer_jobs.sql');
    } else {
      console.info('Database migration already applied: 0012_multidimensional_optimizer_jobs.sql');
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error(
      `Database migration failed; application startup was stopped. Check SQL_ADMIN_USER/SQL_ADMIN_PASSWORD (or SQL_USER/SQL_PASSWORD) privileges: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    client.release();
    await pool.end();
  }
}
