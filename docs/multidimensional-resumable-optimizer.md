# Multidimensional resumable optimizer

## Scope

Replace the current sequential pair of 3x3 grids with a durable, strategy-aware, coarse-to-fine research optimizer for H1-H7. This work is independent of frozen PR #59.

## Non-negotiable research contract

1. Search material parameters consumed by the selected strategy. Do not include inert dimensions.
2. Start with deterministic broad coverage, then refine several promising TRAIN/WF regions.
3. Rank candidates using TRAIN and Walk-Forward folds contained inside TRAIN. The external TEST interval is absent from candidate-search requests.
4. Use identical execution assumptions for every candidate: 3.45 bp broker commission per side, 3 bp fixed slippage per side, RUB 1.5 FORTS fee per futures contract, CBR historical funding plus 2.5% annual borrow spread, and a 10 bp square-root impact coefficient for capacity diagnostics. Turnover filters and capacity/impact diagnostics are explicit; they are not a hard per-order ADV participation cap.
5. Persist every generated candidate outcome, including losing and zero-trade results and execution failures.
6. Persist run state and candidate checkpoints server-side. Repeated deterministic generation fills missing candidate rows by unique candidate key. Completed candidate results are retained on resume.
7. Parameter selection never implies deployment. H4 is always research-only while PIT history is not revision-versioned. No candidate is auto-activated.

## Parameter-space rules

Parameter dimensions are strategy-aware and based on engine parameter reads:
- H1: common signal/risk dimensions plus z-score.
- H2: common dimensions, z-score and benchmark mode; unsupported cap-weight mode is excluded.
- H3: common dimensions, z-score and supported commodity-factor codes.
- H4: common dimensions and z-score; every candidate is forced into unverified-PIT research mode.
- H5: Bollinger period/deviation; z-score is excluded.
- H6: turnover ratio/consecutive sessions; z-score is excluded.
- H7: pair universe and z-score. Pair SL/TP dimensions are excluded until synchronized OHLC execution for both legs is validated.

The broad phase uses a deterministic low-discrepancy sequence, not a full Cartesian product. Refinement samples neighborhoods around multiple distinct high-scoring TRAIN/WF regions. Candidate budgets and per-dimension bounds are explicit. Each phase accepts up to 25,000 candidates; the default run requests 10,000 broad candidates plus 10,000 refinement candidates (20,000 total), with up to 50,000 search candidates available when explicitly configured. Finalist TEST is additional and capped at 100.

## Durable job model

PostgreSQL stores optimizer runs and per-candidate results separately from ordinary backtest experiments. Run state includes strategy, request/cost assumptions, phase, counters, heartbeat, timestamps and errors. Candidate state includes deterministic key, params, phase, status, TRAIN metrics, Walk-Forward metrics, finalist TEST metrics, diagnostics and duration.

Run states: QUEUED, RUNNING, PAUSED, COMPLETED, FAILED, CANCELLED. Candidate states: PENDING, RUNNING, COMPLETED, EXCLUDED, FAILED. The API is workspace-scoped. The worker currently targets the local single-process deployment; multi-instance worker and finalist-TEST concurrency still require validation.

## Statistical selection and holdout

- Search backtests end exactly at `trainEndDate`; external TEST dates are not available to TRAIN/WF scoring or refinement.
- Walk-Forward folds are generated from that TRAIN-only date window.
- Candidate ranking uses TRAIN Sharpe and aggregate Walk-Forward performance. Candidates without at least one WF fold containing trades are ineligible for refinement and finalist TEST. TEST metrics are not part of the score type or refinement input.
- After broad search and refinement are frozen, only the configured finalists are evaluated on the original full request; their external TEST metrics are stored separately.
- The final TEST result is not read by subsequent candidate ranking. If a process stops before the TEST result is persisted, that incomplete finalist evaluation may be repeated on resume.
- The exact attempted candidate count is passed to the finalist statistical-testing calculation.
- A formal persisted "TEST sealed" marker and poison-fixture test remain outstanding.

## Execution and exclusions

Candidate execution reuses the existing backtest accounting. The fixed assumptions are held constant across all candidates. The engine's turnover filters and capacity/impact scenarios are reported, but should not be represented as a hard ADV participation cap. The portfolio simulator also enforces a separate hard gross-exposure cap (default 100% of current equity), counts both H1 legs, and reports peak gross exposure. Leverage above 100% is deliberately rejected until explicit broker margin, borrowing-base and incremental financing-cost accounting are implemented; existing short-borrow/REPO funding is not reused as a generic leverage rate. Missing factor data, unavailable futures underlyings, invalid bars, insufficient history and pair-leg mismatches remain governed by the existing signal/backtest filters and diagnostics. H7 SL/TP tuning is disabled pending a validated joint-leg execution model.

## User interface

Backtest Lab now exposes a multidimensional run for the selected H1-H7 strategy:
- configurable broad (10–25,000), refinement (0–25,000) and finalist (1–100) budgets; default 20,000 search candidates;
- live phase, completed/total, throughput, elapsed time and ETA;
- pause, resume and cancel controls;
- persisted candidate journal with full parameter snapshots and TRAIN/WF/TEST metrics;
- separate finalist TEST progress.

The older quick H1-H7 sweep remains a separate legacy research action. Neither optimizer path activates parameters automatically.

## Acceptance tests

1. Parameter-space definitions exclude inert or unsupported dimensions.
2. Candidate generation is deterministic and produces unique parameter keys.
3. Search requests end at the TRAIN boundary; external TEST cannot enter search ranking/refinement.
4. Walk-Forward folds remain inside TRAIN and obey the engine's purge/embargo logic.
5. Losing, zero-trade and failed candidate outcomes remain persisted.
6. Resume fills interrupted candidate generation and requeues incomplete candidate work without deleting completed outcomes.
7. Candidate claims are transactional; multi-instance and final-TEST concurrency still need dedicated tests.
8. Progress counters and finalist TEST progress reflect persisted states.
9. Cost assumptions are identical across candidates and saved with the run request.
10. H4 cannot be activated by the optimizer; no candidate is automatically deployed.
12. New entries are rejected when their addition would exceed the configured gross-exposure cap; realized peak exposure is reported separately and can temporarily exceed the cap after market losses. Leverage is rejected until financing and margin costs are fully modeled.
11. End-to-end tests cover create/status/pause/resume/cancel/restart and the TEST holdout boundary.

## Implementation status

- [x] Strategy-aware candidate dimensions and deterministic broad/refinement generators.
- [x] Unit tests for deterministic coverage, strategy-specific dimensions, H4 research-only behavior, H7 unsupported risk dimensions, TRAIN-only request boundaries and WF eligibility.
- [x] PostgreSQL run/candidate schema and migration.
- [x] Workspace-scoped create/list/status/pause/resume/cancel API and startup recovery.
- [x] Server worker with TRAIN-only search, TRAIN-contained Walk-Forward scoring, deterministic refinement and finalist-only external TEST.
- [x] Backtest Lab progress, controls and candidate journal.
- [x] GitHub Actions quality gate passed on code commit `6dab87dcd2dddb909c2d0304be9d5c8176a16a75` (type-check, unit tests and production build).
- [ ] Re-run quality gate on the latest head after WF-eligibility and final integration-test additions.
- [ ] Run migrations and a real small optimizer job on the user's Windows/PostgreSQL installation.
- [ ] Exercise pause/resume/cancel/restart and verify single-process recovery; add multi-instance/final-TEST concurrency tests.
- [ ] Complete the final per-strategy parameter-range and exclusion audit, including empirical runtime/candidate throughput benchmarks at 10k–50k budgets.

This branch is still a draft and is not ready to merge or run at production scale. CI success does not replace local PostgreSQL migration and real-job verification.

## Delivery sequence

1. Strategy-owned parameter schemas and deterministic candidate generator. (Implemented.)
2. PostgreSQL schema and durable run/candidate persistence. (Implemented.)
3. Server worker/API lifecycle and resume semantics. (Implemented; integration validation remains.)
4. TRAIN + TRAIN-contained Walk-Forward selection and finalist-only TEST. (Implemented; sealed-marker and concurrency tests remain.)
5. UI progress, journal and resume controls. (Implemented.)
6. Integration tests, migration checks, latest full test/lint/build and PR review. (In progress.)

Do not modify frozen PR #59 or use its branch as a base.
