-- Persist capacity, OOS annual signal counts and custom commission stress results per experiment.
ALTER TABLE research_experiments
  ADD COLUMN IF NOT EXISTS research_diagnostics jsonb NOT NULL DEFAULT '{}'::jsonb;
