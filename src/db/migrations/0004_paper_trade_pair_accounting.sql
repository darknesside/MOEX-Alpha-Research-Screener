-- Persist the execution inputs required for correct H1/H7 pair accounting.
-- Nullable by design: legacy trades did not store these values and must not be
-- assigned invented defaults during migration.
ALTER TABLE paper_trades
  ADD COLUMN IF NOT EXISTS pair_entry_price double precision,
  ADD COLUMN IF NOT EXISTS deviation_value double precision,
  ADD COLUMN IF NOT EXISTS hedge_ratio double precision;

ALTER TABLE paper_trades
  ADD CONSTRAINT paper_trades_pair_entry_price_positive
    CHECK (pair_entry_price IS NULL OR pair_entry_price > 0),
  ADD CONSTRAINT paper_trades_hedge_ratio_positive
    CHECK (hedge_ratio IS NULL OR hedge_ratio > 0);
