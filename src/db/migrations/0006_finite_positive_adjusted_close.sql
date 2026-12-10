-- Reject invalid adjusted prices for new and updated market bars.
-- NOT VALID preserves legacy rows for the data-quality audit to identify and report;
-- PostgreSQL still enforces the constraint for every new or updated row.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.market_bars'::regclass
      AND conname = 'market_bars_adj_close_positive_finite_check'
  ) THEN
    ALTER TABLE public.market_bars
      ADD CONSTRAINT market_bars_adj_close_positive_finite_check
      CHECK (
        adj_close > 0
        AND adj_close <> 'NaN'::double precision
        AND adj_close <> 'Infinity'::double precision
        AND adj_close <> '-Infinity'::double precision
      ) NOT VALID;
  END IF;
END $$;
