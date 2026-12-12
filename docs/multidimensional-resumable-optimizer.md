# Multidimensional resumable optimizer

## Scope

Replace the current sequential pair of 3x3 grids with a durable, strategy-aware, coarse-to-fine research optimizer for H1-H7. This work is independent of frozen PR #59.

## Non-negotiable research contract

1. Search every material parameter actually consumed by the selected strategy. Never include inert or irrelevant dimensions.
2. Start with broad deterministic coverage, then refine promising TRAIN regions. The candidate generator and all phase boundaries must be deterministic and versioned.
3. Rank candidates using TRAIN and purged/embargoed Walk-Forward folds only. TEST is a sealed holdout: it is evaluated only after the search and refinement plan are frozen, and its values must never influence candidate generation, ranking, pruning, or resume decisions.
4. Use the same execution assumptions for every candidate: 3.45 bp broker commission per side, 3 bp fixed slippage per side, RUB 1.5 FORTS fee per futures contract, CBR historical funding plus 2.5% annual borrow spread, and a 10 bp square-root impact coefficient for capacity diagnostics. Turnover filters and capacity/impact diagnostics remain explicit; do not describe them as a hard per-order ADV participation cap unless the engine enforces one.
5. Persist every candidate, including failures, exclusions, zero-trade and losing outcomes, plus error/diagnostic details.
6. Persist run state and candidate checkpoints server-side. A restarted process must be able to resume a run without recomputing completed candidates. Progress must expose phase, completed/total, throughput, elapsed time and ETA.
7. Parameter selection never implies deployment. H4 is always research-only while PIT history is not revision-versioned. No candidate is auto-activated; existing explicit deployment validation remains a separate action.

## Parameter-space rules

Parameter dimensions are strategy-owned and derived from actual reads in the signal/risk engines, not from the global TypeScript interface alone. Categorical parameters (e.g. H2 benchmark, H3 factor selection, H7 pair universe, stop/take mode) are represented explicitly. Boolean switches are included only where a strategy's implementation uses them and the search has a defensible hypothesis. Position/execution assumptions are fixed across a run and are not optimizable signal parameters.

Initial broad coverage should use a deterministic low-discrepancy/stratified design rather than a full Cartesian product across every dimension. Refinement should sample neighborhoods around several top, sufficiently distinct TRAIN regions, not only one winner. A hard candidate budget and per-dimension bounds prevent combinatorial explosion; the budget is visible and configurable by code defaults, not hidden truncation.

## Durable job model

Introduce optimizer-run and optimizer-candidate persistence separate from ordinary backtest experiments:
- run identity, strategy, status, algorithm/schema version, frozen request/cost assumptions, date split, candidate budget, phase metadata, total/completed counts, timestamps, error;
- candidate identity and deterministic parameter hash, phase, params, status, TRAIN/WF metrics and diagnostics, optional TEST metrics populated only in the final holdout phase, error/exclusion reason, duration;
- unique constraints on (run_id, candidate_key) make retries idempotent.

Run states: QUEUED, RUNNING, PAUSED, COMPLETED, FAILED, CANCELLED. Candidate states: PENDING, RUNNING, COMPLETED, EXCLUDED, FAILED. Heartbeat recovery returns interrupted RUNNING candidates to PENDING. Candidate claims are guarded by a database transaction; the current worker lifecycle is designed for the local single-process deployment and still needs multi-instance/final-TEST concurrency validation.

## Statistical selection

- TRAIN is the primary ranking sample.
- Walk-Forward folds are evaluated within TRAIN with purge/embargo and aggregate stability criteria.
- Candidate refinement and pruning use TRAIN/WF only.
- Deflated Sharpe / multiple-testing accounting uses the complete number of candidates actually attempted across all phases, including failures where a statistical trial was performed.
- TEST is evaluated once for frozen finalists only. Persist a sealed marker and prohibit further search decisions from reading TEST fields.
- If the code cannot currently calculate valid Walk-Forward metrics for a candidate, mark the candidate as not eligible for refinement/selection rather than silently substituting TEST.

## Execution and exclusions

Candidate execution must preserve the existing backtest accounting. Do not fabricate trades for missing factor data, unavailable futures underlyings, unsynchronized pair legs, insufficient history, invalid bars, low liquidity, or unsupported instrument classes. Record explicit exclusion counters/reasons. Pair/futures candidates require valid synchronized legs and their normal contract provenance checks.

## User interface

- One H1-H7 optimizer action.
- Durable run list with resume action for PAUSED/FAILED/interrupted runs.
- Live progress: strategy, phase, completed/total, rate, elapsed and ETA.
- Candidate journal including negative and excluded results, filterable by strategy/phase/status.
- Finalists show TRAIN and WF evidence first; TEST results appear only after final holdout evaluation.
- H4 is visibly research-only. No automatic activation.
- Keep advanced run assumptions and per-candidate details collapsed by default.

## Acceptance tests

1. Every H1-H7 parameter-space definition references only parameters consumed and correctly executed by that strategy; H7 pair SL/TP dimensions remain excluded until joint OHLC execution is validated.
2. Candidate generation is deterministic for the same run seed/version and produces no duplicate parameter hashes.
3. Broad search and refinement never read TEST metrics; tests should use a TEST poison fixture that throws if accessed during selection.
4. Walk-Forward folds are inside TRAIN and obey purge/embargo boundaries.
5. All candidates, including losses, zero-trade, excluded and failed attempts, are persisted exactly once.
6. Resume after interruption skips completed candidates and requeues only expired/incomplete work.
7. Concurrent workers cannot claim the same candidate, and finalist TEST execution is idempotent across restarts.
8. Progress counters and ETA are monotonic and consistent with persisted candidate states.
9. Costs and liquidity constraints are identical across candidates and included in the run fingerprint.
10. H4 cannot be activated by the optimizer under any outcome; no strategy parameters are activated automatically.
11. Full tests, typecheck, lint and production build pass; API integration tests cover create/status/pause/resume/finalize.

## Implementation status

- [x] Strategy-aware candidate dimensions and deterministic broad/refinement generators.
- [x] PostgreSQL run/candidate schema and migration.
- [x] Durable repository primitives: atomic run creation, SKIP LOCKED candidate claims, result journaling, heartbeat recovery, pause/resume/cancel and terminal-state calculation.
- [ ] Server worker/API lifecycle that invokes the repository.
- [ ] TRAIN + TRAIN-contained Walk-Forward scoring, frozen finalist set and one-time TEST evaluation.
- [ ] UI progress, candidate journal and resume controls.
- [ ] Integration tests, migration checks, full test/lint/build and PR review.

The repository layer is not yet a running optimizer: no worker is wired to it, and no create/status/pause/resume API is exposed yet. Do not treat this branch as deployable until those steps and local checks are complete.

## Delivery sequence

Implement in this order within this branch:
1. Strategy-owned parameter schemas and deterministic candidate generator, with focused unit tests. (Implemented; tests still require execution.)
2. Database migration and repository layer for durable runs/candidates/checkpoints. (Implemented; migration and SQL behavior still require local verification.)
3. Server worker/API lifecycle and resume semantics.
4. TRAIN + Walk-Forward-only coarse-to-fine selection and one-time finalist TEST evaluation.
5. UI progress, journal and resume controls.
6. Integration tests, migration checks, full test/lint/build and PR review.

Do not modify PR #59 or use its branch as a base.
