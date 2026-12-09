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

    const paperTradeColumns = await client.query<{ column_count: number }>(
      `SELECT COUNT(*)::int AS column_count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'paper_trades'
         AND column_name = ANY($1::text[])`,
      [['pair_entry_price', 'deviation_value', 'hedge_ratio']],
    );
    if ((paperTradeColumns.rows[0]?.column_count ?? 0) !== 3) {
      const paperTradeSql = await readFile(
        new URL('./migrations/0004_paper_trade_pair_accounting.sql', import.meta.url),
        'utf8',
      );
      await client.query(paperTradeSql);
      console.info('Applied database migration: 0004_paper_trade_pair_accounting.sql');
    } else {
      console.info('Database migration already applied: 0004_paper_trade_pair_accounting.sql');
    }

    const pairCloseColumns = await client.query<{ column_count: number }>(
      `SELECT COUNT(*)::int AS column_count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'paper_trades'
         AND column_name = ANY($1::text[])`,
      [['pair_exit_price', 'pair_entry_price_source', 'pnl_quality']],
    );
    if ((pairCloseColumns.rows[0]?.column_count ?? 0) !== 3) {
      const pairCloseSql = await readFile(
        new URL('./migrations/0005_paper_trade_incomplete_close_accounting.sql', import.meta.url),
        'utf8',
      );
      await client.query(pairCloseSql);
      console.info('Applied database migration: 0005_paper_trade_incomplete_close_accounting.sql');
    } else {
      console.info('Database migration already applied: 0005_paper_trade_incomplete_close_accounting.sql');
    }

    const nullablePnlColumns = await client.query<{ nullable_count: number; incomplete_legacy_count: number }>(
      `SELECT
         (SELECT COUNT(*) FILTER (WHERE is_nullable = 'YES')::int
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'paper_trades'
            AND column_name = ANY($1::text[])) AS nullable_count,
         (SELECT COUNT(*)::int FROM paper_trades
          WHERE status = 'CLOSED' AND direction = 'Pair / Spread'
            AND (pair_entry_price IS NULL OR pair_exit_price IS NULL)
            AND (pnl_quality <> 'INCOMPLETE' OR net_pnl_rub IS NOT NULL OR net_return_pct IS NOT NULL)) AS incomplete_legacy_count`,
      [['net_pnl_rub', 'net_return_pct']],
    );
    if ((nullablePnlColumns.rows[0]?.nullable_count ?? 0) !== 2 ||
      (nullablePnlColumns.rows[0]?.incomplete_legacy_count ?? 0) > 0) {
      const nullablePnlSql = await readFile(
        new URL('./migrations/0006_nullable_incomplete_trade_pnl.sql', import.meta.url),
        'utf8',
      );
      await client.query(nullablePnlSql);
      console.info('Applied database migration: 0006_nullable_incomplete_trade_pnl.sql');
    } else {
      console.info('Database migration already applied: 0006_nullable_incomplete_trade_pnl.sql');
    }

    const anomalousH1Trades = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM paper_trades
       WHERE status = 'CLOSED'
         AND strategy_code = 'H1'
         AND direction = 'Pair / Spread'
         AND actual_entry_price > 0
         AND actual_exit_price > 0
         AND pair_entry_price > 0
         AND pair_exit_price > 0
         AND (
           ABS(actual_exit_price / actual_entry_price - 1) > 0.5
           OR ABS(pair_exit_price / pair_entry_price - 1) > 0.5
         )
         AND (
           pnl_quality IS DISTINCT FROM 'INCOMPLETE'
           OR net_pnl_rub IS NOT NULL
           OR net_return_pct IS NOT NULL
         )`,
    );
    if ((anomalousH1Trades.rows[0]?.count ?? 0) > 0) {
      const anomalySql = await readFile(
        new URL('./migrations/0007_flag_anomalous_h1_trade_prices.sql', import.meta.url),
        'utf8',
      );
      await client.query(anomalySql);
      console.info('Applied database migration: 0007_flag_anomalous_h1_trade_prices.sql');
    } else {
      console.info('Database migration already applied: 0007_flag_anomalous_h1_trade_prices.sql');
    }
    const executionDetailColumns = await client.query<{ column_count: number }>(
      `SELECT COUNT(*)::int AS column_count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'paper_trades'
         AND column_name = ANY($1::text[])`,
      [['primary_entry_at', 'pair_entry_at', 'primary_exit_at', 'pair_exit_at', 'primary_quantity', 'pair_quantity']],
    );
    if ((executionDetailColumns.rows[0]?.column_count ?? 0) !== 6) {
      const executionDetailsSql = await readFile(
        new URL('./migrations/0008_paper_trade_execution_details.sql', import.meta.url),
        'utf8',
      );
      await client.query(executionDetailsSql);
      console.info('Applied database migration: 0008_paper_trade_execution_details.sql');
    } else {
      console.info('Database migration already applied: 0008_paper_trade_execution_details.sql');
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
