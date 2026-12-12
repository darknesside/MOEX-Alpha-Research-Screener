-- Persist the last independently validated optimizer parameter set separately from manual defaults.
ALTER TABLE strategies
  ADD COLUMN IF NOT EXISTS optimized_params JSONB,
  ADD COLUMN IF NOT EXISTS optimized_experiment_code TEXT,
  ADD COLUMN IF NOT EXISTS optimized_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS optimizer_status TEXT NOT NULL DEFAULT 'NEVER_RUN',
  ADD COLUMN IF NOT EXISTS optimizer_message TEXT;

CREATE INDEX IF NOT EXISTS strategies_optimizer_status_idx
  ON strategies (optimizer_status);
