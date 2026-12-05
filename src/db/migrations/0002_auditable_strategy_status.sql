-- Separate the model's current recommendation from the manually approved strategy status.
ALTER TABLE strategies
  ADD COLUMN IF NOT EXISTS recommended_status text;

-- Existing status values are preserved as the initial recommendation for a non-destructive rollout.
UPDATE strategies
SET recommended_status = status
WHERE recommended_status IS NULL;

ALTER TABLE strategies
  ALTER COLUMN recommended_status SET DEFAULT 'Research',
  ALTER COLUMN recommended_status SET NOT NULL,
  ADD COLUMN IF NOT EXISTS status_evidence_experiment_code text;

ALTER TABLE research_experiments
  ADD COLUMN IF NOT EXISTS confirmation_checklist jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS strategy_status_history (
  id serial PRIMARY KEY,
  strategy_code text NOT NULL,
  previous_status text NOT NULL,
  new_status text NOT NULL,
  recommended_status text NOT NULL,
  experiment_code text,
  note text NOT NULL,
  user_uid text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS strategy_status_history_code_created_idx
  ON strategy_status_history (strategy_code, created_at);

-- Record the pre-migration state without pretending that legacy OOS labels have verifiable evidence.
INSERT INTO strategy_status_history (
  strategy_code, previous_status, new_status, recommended_status,
  experiment_code, note, user_uid
)
SELECT
  code, status, status, recommended_status, NULL,
  'Initial state carried forward by migration; historical approval evidence is unavailable.',
  'system-migration'
FROM strategies s
WHERE NOT EXISTS (
  SELECT 1
  FROM strategy_status_history h
  WHERE h.strategy_code = s.code
    AND h.user_uid = 'system-migration'
    AND h.note = 'Initial state carried forward by migration; historical approval evidence is unavailable.'
);
