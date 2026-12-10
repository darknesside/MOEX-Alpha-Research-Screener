-- Store actual execution details for both legs of H1/H7 paper trades.
ALTER TABLE paper_trades
  ADD COLUMN IF NOT EXISTS pair_entry_price DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS pair_exit_price DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS primary_entry_at TEXT,
  ADD COLUMN IF NOT EXISTS pair_entry_at TEXT,
  ADD COLUMN IF NOT EXISTS primary_exit_at TEXT,
  ADD COLUMN IF NOT EXISTS pair_exit_at TEXT,
  ADD COLUMN IF NOT EXISTS primary_quantity DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS pair_quantity DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS pair_entry_price_source TEXT,
  ADD COLUMN IF NOT EXISTS pnl_quality TEXT NOT NULL DEFAULT 'INCOMPLETE',
  ADD COLUMN IF NOT EXISTS deviation_value DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS hedge_ratio DOUBLE PRECISION;

-- Pair PnL written by the legacy endpoint could contain only the primary leg.
-- Keep it out of realized statistics until both actual fills and quantities are recovered.
UPDATE paper_trades
SET pnl_quality = CASE WHEN direction = 'Pair / Spread' THEN 'INCOMPLETE' ELSE 'EXACT' END;

UPDATE paper_trades
SET net_pnl_rub = NULL,
    net_return_pct = NULL
WHERE direction = 'Pair / Spread'
  AND status = 'CLOSED';

ALTER TABLE paper_trades
  ALTER COLUMN net_pnl_rub DROP NOT NULL,
  ALTER COLUMN net_return_pct DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'paper_trades_pnl_quality_check') THEN
    ALTER TABLE paper_trades
      ADD CONSTRAINT paper_trades_pnl_quality_check
      CHECK (pnl_quality IN ('EXACT', 'INCOMPLETE'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'paper_trades_pair_prices_positive_check') THEN
    ALTER TABLE paper_trades
      ADD CONSTRAINT paper_trades_pair_prices_positive_check
      CHECK (
        (pair_entry_price IS NULL OR pair_entry_price > 0) AND
        (pair_exit_price IS NULL OR pair_exit_price > 0)
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'paper_trades_pair_quantities_positive_check') THEN
    ALTER TABLE paper_trades
      ADD CONSTRAINT paper_trades_pair_quantities_positive_check
      CHECK (
        (primary_quantity IS NULL OR primary_quantity > 0) AND
        (pair_quantity IS NULL OR pair_quantity > 0)
      );
  END IF;
END $$;
