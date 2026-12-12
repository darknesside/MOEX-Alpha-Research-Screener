-- The only persisted screener strength is the PIT-calibrated historical extremeness percentile.
-- Legacy heuristic values are not comparable across H1-H7 and must not survive as if they were calibrated.
ALTER TABLE screener_signals
  ALTER COLUMN signal_strength DROP NOT NULL;

UPDATE screener_signals
SET signal_strength = NULL
WHERE signal_strength IS NOT NULL;
