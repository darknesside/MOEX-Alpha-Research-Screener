-- Incomplete closed pairs have no defensible realized PnL until the missing
-- actual execution fill is recovered. Keep both accounting fields NULL.
ALTER TABLE paper_trades
  ALTER COLUMN net_pnl_rub DROP NOT NULL,
  ALTER COLUMN net_return_pct DROP NOT NULL;

UPDATE paper_trades
SET pnl_quality = 'INCOMPLETE', net_pnl_rub = NULL, net_return_pct = NULL
WHERE status = 'CLOSED'
  AND direction = 'Pair / Spread'
  AND (pair_entry_price IS NULL OR pair_exit_price IS NULL);
