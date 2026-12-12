# Database migrations

Application-owned SQL migrations in this directory are applied automatically at
server startup (`runDatabaseMigrations` in `src/db/migrate.ts`), before the HTTP
listener accepts traffic.

## Runner behaviour

- Takes a PostgreSQL advisory transaction lock so concurrent app instances do not race.
- Checks the live schema before applying each migration (feature detection).
- Executes each migration inside a single transaction and rolls back on failure.
- Stops application startup with a clear error if a migration cannot be applied.

Credentials: `SQL_ADMIN_USER` / `SQL_ADMIN_PASSWORD` when configured, otherwise
the application's `SQL_USER` / `SQL_PASSWORD`. The selected role must have
`ALTER` / `UPDATE` / `CREATE` privileges on the affected objects.

No manual SQL execution is required for normal upgrades.

## Migration inventory

| File | Purpose |
|---|---|
| `0001_nullable_pit_financials.sql` | Makes optional PIT financial metric columns nullable so incomplete fundamental rows can be stored without inventing zeros. |
| `0002_auditable_strategy_status.sql` | Adds auditable strategy lifecycle fields and append-only status history. |
| `0003_backtest_capacity_diagnostics.sql` | Adds research capacity diagnostics to experiments. |
| `0004_futures_contract_provenance.sql` | Records the actual futures contract behind continuous-futures bars. |
| `0005_paper_trade_pair_execution_accounting.sql` | Adds auditable two-leg execution details and incomplete-PnL safeguards for paper trades. |
| `0006_finite_positive_adjusted_close.sql` | Rejects non-positive and non-finite adjusted closes on new/updated market bars while leaving legacy rows visible to the data-quality audit (`NOT VALID`). |
| `0007_research_experiment_request_hash.sql` | Separates duplicate-request identity from the result hash that includes cumulative multiple-testing trials. |
| `0008_screener_research_toggle.sql` | Adds the persisted research-strategy screener toggle and marks research-only signals. |
| `0009_calibrated_screener_strength.sql` | Makes screener signal strength nullable, preserves existing calibrated percentiles, and clears legacy heuristic values. |

Detection logic lives in `migrate.ts` and checks the live schema before applying
each migration. Future migrations should prefer an explicit version table (see
project roadmap) instead of expanding feature detection further.


### 0008 — persistent research-strategy screener toggle

Creates the singleton `screener_settings` row store with `include_archived_strategies=false` by default and adds `screener_signals.research_only`. Existing operational signals remain `false`; archived hypotheses remain closed and are only evaluated when the explicit setting is enabled.
