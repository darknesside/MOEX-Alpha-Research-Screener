-- Incomplete closed pairs have no defensible realized PnL until the missing
-- actual execution fill is recovered. Keep both accounting fields NULL.
ALTER TABLE paper_trades
  ALTER COLUMN net_pnl_rub DROP NOT NULL,
  ALTER COLUMN net_return_pct DROP NOT NULL;
