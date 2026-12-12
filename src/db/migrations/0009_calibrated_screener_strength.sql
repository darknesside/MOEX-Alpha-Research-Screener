-- The only persisted screener strength is the PIT-calibrated historical extremeness percentile.
-- Preserve already-calibrated values from the in-progress implementation; discard legacy heuristic scores.
ALTER TABLE screener_signals
  ALTER COLUMN signal_strength DROP NOT NULL;

UPDATE screener_signals
SET signal_strength = CASE
  WHEN jsonb_typeof(params_snapshot #> '{signalStrengthCalibration,percentile}') = 'number'
    THEN (params_snapshot #>> '{signalStrengthCalibration,percentile}')::double precision
  ELSE NULL
END;
