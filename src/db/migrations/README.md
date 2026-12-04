# Database migrations

Application-owned SQL migrations in this directory are applied automatically at server startup, before the HTTP listener accepts traffic.

The migration runner:
- takes a PostgreSQL advisory transaction lock so multiple application instances do not race;
- checks the live schema before applying a migration;
- executes each migration inside a transaction;
- stops application startup with a clear error if the migration cannot be applied.

For `0001_nullable_pit_financials.sql`, the runner uses `SQL_ADMIN_USER` / `SQL_ADMIN_PASSWORD` when configured, otherwise it falls back to the application's `SQL_USER` / `SQL_PASSWORD`. The selected database role must have ALTER and UPDATE privileges on `public.pit_financials`.

No manual SQL execution is required. If startup reports a permission error, configure the database admin credentials in the deployment's server-side secrets; do not expose them to the browser.
