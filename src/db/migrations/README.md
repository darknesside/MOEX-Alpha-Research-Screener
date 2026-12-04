# Database migrations

Apply SQL migrations in this directory to the PostgreSQL database before deploying the matching application changes.

For `0001_nullable_pit_financials.sql`, run it once against the application database using a role with ALTER/UPDATE privileges. The migration is intentionally separate from application startup so the web process does not silently mutate production schema.
