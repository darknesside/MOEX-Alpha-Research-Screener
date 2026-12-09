-- Preserve both legs' actual exit fills and distinguish complete from incomplete realized PnL.
-- Legacy pair trades without a recorded second-leg entry remain closed but are not counted
-- as realized PnL until the user supplies the actual historical fill.
ALTER TABLE paper_trades
  ADD COLUMN IF NOT EXISTS pair_exit_price double precision,
  ADD COLUMN IF NOT EXISTS pair_entry_price_source text,
  ADD COLUMN IF NOT EXISTS pnl_quality text NOT NULL DEFAULT 'EXACT';

UPDATE paper_trades
SET pair_entry_price_source = 'ACTUAL_CAPTURED'
WHERE pair_entry_price IS NOT NULL
  AND pair_entry_price_source IS NULL;

UPDATE paper_trades
SET pnl_quality = 'INCOMPLETE'
WHERE status = 'CLOSED'
  AND direction = 'Pair / Spread'
  AND pair_entry_price IS NULL;

ALTER TABLE paper_trades
  ADD CONSTRAINT paper_trades_pair_exit_price_positive
    CHECK (pair_exit_price IS NULL OR pair_exit_price > 0),
  ADD CONSTRAINT paper_trades_pnl_quality_valid
    CHECK (pnl_quality IN ('EXACT', 'INCOMPLETE'));

-- Incomplete closed pairs must carry NULL PnL rather than a misleading numeric zero.
ALTER TABLE paper_trades
  ALTER COLUMN net_pnl_rub DROP NOT NULL,
  ALTER COLUMN net_return_pct DROP NOT NULL;
