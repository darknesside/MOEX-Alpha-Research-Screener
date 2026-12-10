# Development workflow

This repository uses a single active integration branch. Do not create stacked feature branches or one pull request per small iteration.

## Branch policy

- `main` is the stable baseline.
- At any moment there is at most one active working branch: `work/current` (or its explicitly recorded successor).
- All implementation iterations are committed to that branch in small, reviewable commits.
- Do not branch from another feature branch. Do not use a pull request head as the base for unrelated work.
- Do not open a draft PR for each iteration. Keep work on the active branch until the complete workstream is ready for one review.
- A new working branch may be created only after the previous workstream has been integrated into `main` or explicitly abandoned.

## Iteration protocol

For every iteration:

1. State the single objective and acceptance criteria before editing.
2. Inspect the active branch and working tree; preserve user changes and local data.
3. Make one cohesive code change. Avoid unrelated cleanup.
4. Run only the focused tests for the changed behavior.
5. Record the exact commands and results. Do not claim tests passed unless their output was observed.
6. Commit the change to the active working branch.
7. Update the work log with status, commit, tests, and the next single task.

Do not start the next iteration while the current one has an unresolved failure.

## Pull request policy

- One workstream produces one PR, targeting `main`.
- Before opening it, confirm the branch is based on current `main`, inspect the complete diff, check migrations and generated files, and run the relevant test set.
- Keep the PR draft until acceptance criteria and review checklist are satisfied.
- Never merge, close, retarget, or delete an existing PR/branch merely to make the PR list look tidy. First verify that every unique change is either present in the active branch/main or intentionally discarded.
- Close superseded PRs only after comparing their unique diff against the integrated commit and recording where each change went.
- Do not stack PRs. If a dependency is unavoidable, integrate the prerequisite first, then rebase the one active branch on updated `main`.

## Required PR checklist

- [ ] This PR is the only active workstream PR.
- [ ] Target is `main`; no feature-branch base.
- [ ] Diff contains only the stated objective.
- [ ] No unrelated or duplicate migrations; migration ordering is verified.
- [ ] Focused tests passed; command and result are recorded.
- [ ] Existing user data, local configuration, and backups are preserved.
- [ ] Superseded PRs have been audited; no unique change was silently lost.

## Recovery rule

If multiple open branches or PRs appear, stop creating branches. Build an inventory of each PR's base/head and unique file-level diff, choose one canonical active branch, then port changes one at a time with tests. Do not bulk-merge or close branches as a cleanup shortcut.
