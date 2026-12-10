-- Preserve the actual quarterly FORTS contract behind continuous futures bars.
ALTER TABLE market_bars
  ADD COLUMN IF NOT EXISTS contract_secid TEXT;

CREATE INDEX IF NOT EXISTS market_bars_contract_date_idx
  ON market_bars (contract_secid, trade_date)
  WHERE contract_secid IS NOT NULL;
