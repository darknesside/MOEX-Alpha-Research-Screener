-- Applied automatically at startup by src/db/migrate.ts before the HTTP server accepts traffic.
-- Legacy values below were synthetic parser defaults (0 / 1), not observed fundamentals.
ALTER TABLE pit_financials
  ALTER COLUMN ev_ebitda DROP NOT NULL,
  ALTER COLUMN pb DROP NOT NULL,
  ALTER COLUMN ev_sales DROP NOT NULL,
  ALTER COLUMN fcf_yield DROP NOT NULL,
  ALTER COLUMN debt_ebitda DROP NOT NULL,
  ALTER COLUMN roe DROP NOT NULL,
  ALTER COLUMN revenue_growth_pct DROP NOT NULL,
  ALTER COLUMN net_income_growth_pct DROP NOT NULL,
  ALTER COLUMN shares_outstanding DROP NOT NULL;

UPDATE pit_financials
SET ev_sales = NULL,
    shares_outstanding = NULL,
    ev_ebitda = CASE WHEN ev_ebitda = 0 THEN NULL ELSE ev_ebitda END,
    pb = CASE WHEN pb = 0 THEN NULL ELSE pb END,
    fcf_yield = CASE WHEN fcf_yield = 0 THEN NULL ELSE fcf_yield END,
    debt_ebitda = CASE WHEN debt_ebitda = 0 THEN NULL ELSE debt_ebitda END,
    roe = CASE WHEN roe = 0 THEN NULL ELSE roe END,
    revenue_growth_pct = CASE WHEN revenue_growth_pct = 0 THEN NULL ELSE revenue_growth_pct END,
    net_income_growth_pct = CASE WHEN net_income_growth_pct = 0 THEN NULL ELSE net_income_growth_pct END;
