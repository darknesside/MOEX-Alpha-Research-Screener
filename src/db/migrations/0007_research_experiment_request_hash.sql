-- Preserve request identity separately from the result hash, which includes
-- the cumulative multiple-testing trial count used for DSR.
ALTER TABLE research_experiments
  ADD COLUMN IF NOT EXISTS request_params_hash text;

CREATE INDEX IF NOT EXISTS research_experiments_user_request_hash_idx
  ON research_experiments (user_uid, request_params_hash)
  WHERE request_params_hash IS NOT NULL;
