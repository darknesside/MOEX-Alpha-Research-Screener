-- H1 is a short-horizon stock/futures convergence trade. A >50% move in either
-- leg between recorded fills is treated as a likely price-scale/corporate-action
-- anomaly and must be manually verified before realized PnL can be trusted.
UPDATE paper_trades
SET pnl_quality = 'INCOMPLETE',
    net_pnl_rub = NULL,
    net_return_pct = NULL
WHERE status = 'CLOSED'
  AND strategy_code = 'H1'
  AND direction = 'Pair / Spread'
  AND actual_entry_price > 0
  AND actual_exit_price > 0
  AND pair_entry_price > 0
  AND pair_exit_price > 0
  AND (
    ABS(actual_exit_price / actual_entry_price - 1) > 0.5
    OR ABS(pair_exit_price / pair_entry_price - 1) > 0.5
  )
  AND (
    pnl_quality IS DISTINCT FROM 'INCOMPLETE'
    OR net_pnl_rub IS NOT NULL
    OR net_return_pct IS NOT NULL
  );
