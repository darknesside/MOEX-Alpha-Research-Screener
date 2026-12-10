-- Store auditable execution details for both legs of H1/H7 paper trades.
ALTER TABLE public.paper_trades
  ADD COLUMN IF NOT EXISTS planned_pair_entry_price DOUBLE PRECISION,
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

-- Preserve already reconciled rows. Legacy pair trades without both fills or
-- quantities remain explicitly incomplete and are excluded from realized PnL.
UPDATE public.paper_trades
SET pnl_quality = CASE
  WHEN direction <> 'Pair / Spread' THEN 'EXACT'
  WHEN pair_secid IS NOT NULL
    AND planned_pair_entry_price > 0
    AND pair_entry_price > 0
    AND pair_exit_price > 0
    AND primary_quantity > 0
    AND pair_quantity > 0
    AND primary_quantity = floor(primary_quantity)
    AND pair_quantity = floor(pair_quantity)
    AND deviation_value IS NOT NULL
    AND (strategy_code <> 'H7' OR hedge_ratio > 0)
    AND notional_rub > 0
    THEN 'EXACT'
  ELSE 'INCOMPLETE'
END;

UPDATE public.paper_trades
SET net_pnl_rub = NULL,
    net_return_pct = NULL
WHERE direction = 'Pair / Spread'
  AND status = 'CLOSED'
  AND pnl_quality = 'INCOMPLETE';

ALTER TABLE public.paper_trades
  ALTER COLUMN net_pnl_rub DROP NOT NULL,
  ALTER COLUMN net_return_pct DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.paper_trades'::regclass
      AND conname = 'paper_trades_pnl_quality_check'
  ) THEN
    ALTER TABLE public.paper_trades
      ADD CONSTRAINT paper_trades_pnl_quality_check
      CHECK (pnl_quality IN ('EXACT', 'INCOMPLETE'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.paper_trades'::regclass
      AND conname = 'paper_trades_pair_prices_positive_check'
  ) THEN
    ALTER TABLE public.paper_trades
      ADD CONSTRAINT paper_trades_pair_prices_positive_check
      CHECK (
        (planned_pair_entry_price IS NULL OR planned_pair_entry_price > 0) AND
        (pair_entry_price IS NULL OR pair_entry_price > 0) AND
        (pair_exit_price IS NULL OR pair_exit_price > 0)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.paper_trades'::regclass
      AND conname = 'paper_trades_pair_quantities_positive_check'
  ) THEN
    ALTER TABLE public.paper_trades
      ADD CONSTRAINT paper_trades_pair_quantities_positive_check
      CHECK (
        (primary_quantity IS NULL OR (primary_quantity > 0 AND primary_quantity = floor(primary_quantity))) AND
        (pair_quantity IS NULL OR (pair_quantity > 0 AND pair_quantity = floor(pair_quantity)))
      );
  END IF;
END $$;
