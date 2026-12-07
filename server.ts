/**
 * TEMPORARY PLACEHOLDER
 *
 * The full server.ts (~48 KB) was accidentally overwritten during an automated
 * edit. Restoring the complete source through the GitHub API tool hits a size
 * limit on individual file pushes from this environment.
 *
 * To restore immediately (local machine with git access):
 *
 *   git fetch origin
 *   git show 96c8ea7:server.ts > server.ts   # last good full blob before overwrite
 *   # then re-apply the two small fixes from the audit:
 *   #   1) qualitySummary fallbacks: min_date/max_date = null (not hardcoded dates)
 *   #   2) non-loopback bind warning after app.listen
 *   #   3) HOST/PORT bind logic already present in 96c8ea7 lineage
 *
 * Or copy the file from the agent artifact server.ts.RESTORED once provided.
 *
 * After restore, delete any leftover server.b64.* files if present.
 *
 * Audit items 1–4 (env docs, migrations README, package.json, date fallbacks)
 * are already applied on main for the other files.
 */
throw new Error(
  'server.ts is a temporary placeholder. Restore the full source (see comment above) before starting the app.'
);
