# Quant Contract: Grid Search and Holdout Evaluation

**Status:** approved implementation contract  
**Effective from:** implementation of TRAIN-only Grid Search selection

## Purpose

Prevent test-set leakage during parameter optimization. A dataset partition used to select parameters cannot also serve as an independent estimate of the selected strategy's out-of-sample performance.

## Data partitions

- **TRAIN** ends at `baseRequest.trainEndDate` and is the only partition permitted to influence parameter selection.
- **TEST** begins after `trainEndDate` and is a holdout partition. Its metrics are calculated and displayed for post-selection evaluation only.

## Parameter selection

For every grid cell, the engine may calculate both TRAIN and TEST metrics, but selection must use TRAIN fields only.

1. Primary candidate pool: cells with at least **12 TRAIN trades** and positive TRAIN net return.
2. Fallback candidate pool, used only when the primary pool is empty: cells with at least **5 TRAIN trades**.
3. If no cell has at least 5 TRAIN trades, return `bestCell = null`. Do not fall back to TEST or select an under-sampled cell.
4. Rank candidates using TRAIN Sharpe, TRAIN net return and TRAIN trade count only.
5. TEST Sharpe, TEST net return, TEST drawdown, TEST trade count, OOS ratio and `isOverfit` must not affect eligibility, ranking, fallback selection or tie-breaking.

## Holdout evaluation and diagnostics

- TEST metrics remain available on every grid cell for inspection after the selected parameters have been determined.
- `isOverfit` and `oosRatio` remain diagnostic fields; they are not selection filters.
- A weak or negative TEST result must not cause the optimizer to select a different cell. It is evidence that the TRAIN-selected candidate did not generalize.
- Grid Search selection is not itself proof of a profitable or deployable strategy. The TEST result remains a single holdout estimate and should be treated as such.

## Purge / embargo

TRAIN trades must not exit after `trainEndDate`. Existing Purge/Embargo behavior remains in force and is not relaxed by this contract.

## Walk-forward terminology

Rolling folds that evaluate fixed parameters are rolling temporal performance evaluation, not walk-forward optimization. A true walk-forward optimization must re-select parameters using only the training portion of each fold before evaluating that fold's unseen test portion.

## Rolling fold isolation

- Every rolling fold is simulated independently over its own TRAIN+TEST date range; execution state and instrument locks are reset at the beginning of each fold.
- TRAIN positions are subject to the existing purge rule and must exit no later than that fold's TRAIN end. No open TRAIN position is carried into TEST.
- TEST trades are counted only when their signal date is within the fold's TEST window and their exit date is no later than the fold's TEST end. Trailing market bars may be loaded only to resolve trades; they do not extend the measured TEST period.
- Fold metrics use fold-local date indexes and fold-local trades, not trades or state from the full-history simulation.
- Parameters remain fixed across folds. This is rolling fixed-parameter temporal evaluation, not walk-forward parameter optimization.
- This contract governs the evaluation logic; historical strategy results must be rerun against the relevant market dataset before relying on revised fold metrics.


## Change control

Changes to partition boundaries, eligibility thresholds, score inputs, fallback behavior, or holdout semantics are methodology changes and require an explicit Quant Contract update and user approval.

## Statistical validation: DSR and block sign-flip

- DSR is calculated on the daily TEST Sharpe ratio. The expected-maximum Sharpe threshold and observed Sharpe uncertainty use the same standard error: the skewness/kurtosis-adjusted Sharpe variance divided by effective sample size minus one. A fixed assumed annual volatility must not be mixed into this threshold.
- One trial has zero expected-maximum selection premium. If no explicit `multipleTestingTrials` is supplied, the engine defaults to one; it must not silently assume six or 36.
- The backtest API counts previously saved experiments for the strategy. When a Grid Search cell is applied, the UI adds the actual number of evaluated cells; a standalone backtest adds one current trial. This is an operational cumulative proxy, not a complete record of unsaved grid searches, experiments outside the app, or research performed in other tools. Those unrecorded trials are not captured and can make DSR optimistic. If no trial history is available to a direct engine caller, DSR is conditional on one trial and must not be represented as fully deflated.
- Effective sample size is estimated from the full daily TEST calendar return series, including valid zero-exposure sessions, using a truncated Bartlett/Newey–West long-run variance inflation factor. Positive autocorrelation reduces N_eff; negative autocorrelation is conservatively clipped at zero and cannot increase N_eff above the number of calendar observations. The former arbitrary 50%-of-calendar lower bound based on active-day counts is not used. This remains an approximation, not an exact independent-observation count. The method is exposed as `daily_hac_bartlett`; short samples are labeled `insufficient_sample`.
- The block statistic is a one-sided circular block sign-flip randomization test, not an unrestricted permutation test or bootstrap. It preserves within-block order and assumes block-level sign symmetry; it does not establish independence between blocks. Its p-value is exploratory evidence, not standalone proof of strategy validity.
- Historical strategy results must be recalculated before relying on revised DSR or block-test values.

## Backtest status recommendation and OOS confirmation

The automatic backtest recommendation is distinct from the strategy registry lifecycle status.

- `Archived` is returned for a closed strategy; `Data Blocked` is returned below 15 total trades.
- `Promising` requires positive TRAIN and TEST net expectancy, positive TEST net return with Sharpe above 0.2, at least 40 trades overall and at least 15 TEST trades, plus at least 7 of the 8 checklist criteria. The sufficient-trades condition is a hard gate and cannot be offset by passing other checklist items.
- If the positive expectancy / positive TEST gate fails, the recommendation is `Failed`. Otherwise, at least 5 passed checklist items yields `Research`; fewer yields `Failed`.
- The following robustness criteria are TEST-only: instrument concentration, year stability, commission stress at 5 bps per side, and removal of the three best TEST trades. TRAIN trades must not contribute to these four checks.
- Instrument concentration uses TEST-only instrument/pair returns. The largest positive instrument/pair contribution must be below 55% of the sum of positive TEST instrument/pair contributions, with at least three TEST instruments/pairs.
- Year stability requires at least two calendar years represented by TEST trades; at least 60% (rounded up) of those TEST years must have positive net mark-to-market return.
- The existing all-history commission sensitivity and best-trade-removal outputs remain diagnostic views; the checklist uses separate TEST-only calculations.
- `Promising` is not `OOS Confirmed`. The latter remains a separate registry lifecycle status and is not assigned automatically by a single backtest. DSR and block sign-flip p-values remain statistical diagnostics, not hidden status gates.
- A revised status evaluates the current run only. Existing saved historical experiment statuses and metrics must be rerun/recomputed against the relevant market dataset before being relied upon.
