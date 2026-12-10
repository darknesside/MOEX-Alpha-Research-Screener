-- Persist the opt-in that allows archived hypotheses to appear as research-only signals.
CREATE TABLE IF NOT EXISTS screener_settings (
  id serial PRIMARY KEY,
  include_archived_strategies boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE screener_signals
  ADD COLUMN IF NOT EXISTS research_only boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS screener_signals_active_research_idx
  ON screener_signals (is_active, research_only);
