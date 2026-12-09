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
| `0002_auditable_strategy_status.sql` | Adds `strategies.recommended_status`, `strategies.status_evidence_experiment_code`, `research_experiments.confirmation_checklist`, and the append-only `strategy_status_history` table; backfills a non-evidenced initial history row for existing strategies. |
| `0007_flag_anomalous_h1_trade_prices.sql` | Marks closed H1 pair trades with a greater-than-50% move in either leg as `INCOMPLETE` and clears realized PnL pending manual price verification. |
| `0008_paper_trade_execution_details.sql` | Stores per-leg entry/exit timestamps (ISO-8601 with timezone) and executed quantities for the primary and paired instruments. |

Detection logic lives in `migrate.ts` (column nullability for 0001; missing columns / history table / legacy backfill for 0002). Future migrations should prefer an explicit version table (see project roadmap) instead of expanding feature detection further.
