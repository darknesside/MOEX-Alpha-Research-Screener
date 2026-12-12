CREATE TABLE IF NOT EXISTS optimizer_runs (
  id SERIAL PRIMARY KEY,
  run_code TEXT NOT NULL UNIQUE,
  strategy_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN ('QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED')),
  algorithm_version TEXT NOT NULL,
  request_json JSONB NOT NULL,
  total_candidates INTEGER NOT NULL DEFAULT 0 CHECK (total_candidates >= 0),
  completed_candidates INTEGER NOT NULL DEFAULT 0 CHECK (completed_candidates >= 0),
  current_phase TEXT NOT NULL DEFAULT 'QUEUED',
  heartbeat_at TIMESTAMP,
  error_message TEXT,
  user_uid TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMP,
  CHECK (completed_candidates <= total_candidates OR total_candidates = 0)
);

CREATE INDEX IF NOT EXISTS optimizer_runs_user_created_idx
  ON optimizer_runs (user_uid, created_at DESC);
CREATE INDEX IF NOT EXISTS optimizer_runs_status_heartbeat_idx
  ON optimizer_runs (status, heartbeat_at);

CREATE TABLE IF NOT EXISTS optimizer_candidates (
  id SERIAL PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES optimizer_runs(id) ON DELETE CASCADE,
  candidate_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  phase TEXT NOT NULL CHECK (phase IN ('BROAD', 'REFINEMENT', 'FINAL_TEST')),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'EXCLUDED', 'FAILED')),
  params_json JSONB NOT NULL,
  train_metrics JSONB,
  walk_forward_metrics JSONB,
  test_metrics JSONB,
  diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
  exclusion_reason TEXT,
  error_message TEXT,
  elapsed_ms INTEGER CHECK (elapsed_ms IS NULL OR elapsed_ms >= 0),
  started_at TIMESTAMP,
  completed_at TIMESTAMP,
  CONSTRAINT optimizer_candidates_run_key_uidx UNIQUE (run_id, candidate_key)
);

CREATE INDEX IF NOT EXISTS optimizer_candidates_run_phase_status_idx
  ON optimizer_candidates (run_id, phase, status);
