-- Persist execution-level details for each leg of a paper trade.
-- Timestamps are ISO-8601 text with an explicit timezone (the UI records Moscow time).
ALTER TABLE paper_trades
  ADD COLUMN IF NOT EXISTS primary_entry_at text,
  ADD COLUMN IF NOT EXISTS pair_entry_at text,
  ADD COLUMN IF NOT EXISTS primary_exit_at text,
  ADD COLUMN IF NOT EXISTS pair_exit_at text,
  ADD COLUMN IF NOT EXISTS primary_quantity double precision,
  ADD COLUMN IF NOT EXISTS pair_quantity double precision;

ALTER TABLE paper_trades
  ADD CONSTRAINT paper_trades_primary_quantity_positive
    CHECK (primary_quantity IS NULL OR primary_quantity > 0),
  ADD CONSTRAINT paper_trades_pair_quantity_positive
    CHECK (pair_quantity IS NULL OR pair_quantity > 0);
