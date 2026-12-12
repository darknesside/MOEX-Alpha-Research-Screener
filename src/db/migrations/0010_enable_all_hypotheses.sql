-- Reopen H1–H7 for ongoing research without erasing their prior decisions or evidence.
-- The old lifecycle state is written to the immutable audit history before the strategy is updated.
WITH archived_hypotheses AS (
  SELECT code, status, recommended_status, status_evidence_experiment_code,
         is_closed, closed_reason
  FROM strategies
  WHERE code IN ('H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7')
    AND (is_closed = true OR status = 'Archived')
)
INSERT INTO strategy_status_history (
  strategy_code, previous_status, new_status, recommended_status,
  experiment_code, note, user_uid
)
SELECT
  a.code,
  a.status,
  'Research',
  COALESCE(a.recommended_status, 'Research'),
  a.status_evidence_experiment_code,
  'Migration 0010: reopened archived hypothesis for continuous evaluation. Previous is_closed='
    || a.is_closed::text || '; previous closed_reason=' || COALESCE(a.closed_reason, '(none)'),
  'system-migration-0010'
FROM archived_hypotheses a
WHERE NOT EXISTS (
  SELECT 1
  FROM strategy_status_history h
  WHERE h.strategy_code = a.code
    AND h.user_uid = 'system-migration-0010'
    AND h.note LIKE 'Migration 0010: reopened archived hypothesis%'
);

UPDATE strategies
SET status = 'Research',
    recommended_status = 'Research',
    is_closed = false,
    closed_reason = NULL,
    updated_at = NOW()
WHERE code IN ('H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7')
  AND (is_closed = true OR status = 'Archived');
