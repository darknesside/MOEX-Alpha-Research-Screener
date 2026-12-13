/** Shared H7 level-regression and Engle–Granger statistics. */
type Regression = { coefficients: number[]; standardErrors: number[]; residuals: number[]; sse: number };

function solveLinearSystem(matrix: number[][], vector: number[]): number[] | null {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const scale = a[col][col];
    for (let j = col; j <= n; j++) a[col][j] /= scale;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      for (let j = col; j <= n; j++) a[row][j] -= factor * a[col][j];
    }
  }
  return a.map((row) => row[n]);
}

function invertMatrix(matrix: number[][]): number[][] | null {
  const n = matrix.length;
  const inverse: number[][] = [];
  for (let col = 0; col < n; col++) {
    const unit = Array.from({ length: n }, (_, i) => i === col ? 1 : 0);
    const solved = solveLinearSystem(matrix, unit);
    if (!solved) return null;
    inverse.push(solved);
  }
  return Array.from({ length: n }, (_, row) => inverse.map((col) => col[row]));
}

export function ols(y: number[], columns: number[][]): Regression | null {
  const n = y.length;
  const k = columns.length;
  if (n <= k + 2 || columns.some((column) => column.length !== n)) return null;
  const xtx = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => columns[i].reduce((sum, x, t) => sum + x * columns[j][t], 0))
  );
  const xty = columns.map((column) => column.reduce((sum, x, t) => sum + x * y[t], 0));
  const coefficients = solveLinearSystem(xtx, xty);
  const inv = invertMatrix(xtx);
  if (!coefficients || !inv) return null;
  const residuals = y.map((value, t) => value - columns.reduce((sum, column, j) => sum + column[t] * coefficients[j], 0));
  const sse = residuals.reduce((sum, value) => sum + value * value, 0);
  const variance = sse / (n - k);
  const standardErrors = inv.map((row, i) => Math.sqrt(Math.max(0, row[i] * variance)));
  return { coefficients, standardErrors, residuals, sse };
}

export function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export function std(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1));
}

function macKinnonEgCriticalValues(sampleSize: number): { onePct: number; fivePct: number; tenPct: number } {
  // MacKinnon (2010), N=2 I(1) variables, first-stage regression with intercept/no trend.
  // Response surface: c(infinity) + c1/T + c2/T^2 + c3/T^3.
  const coefficients = [
    [-3.89644, -10.9519, -33.527, 0],
    [-3.33613, -6.1101, -6.823, 0],
    [-3.04445, -4.2412, -2.720, 0],
  ];
  const invN = 1 / Math.max(1, sampleSize);
  const values = coefficients.map(([c0, c1, c2, c3]) => c0 + c1 * invN + c2 * invN ** 2 + c3 * invN ** 3);
  return { onePct: values[0], fivePct: values[1], tenPct: values[2] };
}

export function engleGrangerAdf(residuals: number[], maxLag = 5) {
  const n = residuals.length;
  const differences = residuals.slice(1).map((value, i) => value - residuals[i]);
  const maxAllowedLag = Math.min(maxLag, Math.max(0, Math.floor((n - 12) / 5)));
  let best: { lag: number; statistic: number; aic: number } | null = null;

  for (let lag = 0; lag <= maxAllowedLag; lag++) {
    const y: number[] = [];
    const laggedLevel: number[] = [];
    const laggedDiffs: number[][] = Array.from({ length: lag }, () => []);
    // Hold the effective sample constant across lag candidates (as in standard ADF autolag selection).
    for (let t = maxAllowedLag + 1; t < n; t++) {
      y.push(differences[t - 1]);
      laggedLevel.push(residuals[t - 1]);
      for (let j = 1; j <= lag; j++) laggedDiffs[j - 1].push(differences[t - 1 - j]);
    }
    // Residual ADF regression has no intercept; the first-stage EG regression already had one.
    const regression = ols(y, [laggedLevel, ...laggedDiffs]);
    if (!regression || regression.sse <= 0) continue;
    const se = regression.standardErrors[0];
    if (!(se > 0)) continue;
    const statistic = regression.coefficients[0] / se;
    const aic = y.length * Math.log(regression.sse / y.length) + 2 * (lag + 1);
    if (!best || aic < best.aic) best = { lag, statistic, aic };
  }

  if (!best) return null;
  const criticalValues = macKinnonEgCriticalValues(n);
  return {
    statistic: Number(best.statistic.toFixed(4)),
    selectedLag: best.lag,
    sampleSize: n,
    criticalValues,
    rejectsNoCointegrationAt5Pct: best.statistic < criticalValues.fivePct,
    rejectsNoCointegrationAt10Pct: best.statistic < criticalValues.tenPct,
    criticalValueMethod: 'MacKinnon 2010 finite-sample response surface; EG N=2, first-stage c',
  };
}

export function fitLevelHedgeRatio(logA: number[], logB: number[]) {
  const regression = ols(logA, [Array(logA.length).fill(1), logB]);
  if (!regression) return null;
  return {
    intercept: regression.coefficients[0],
    beta: regression.coefficients[1],
    residuals: regression.residuals,
  };
}



/**
 * Estimate discrete-time OU/AR(1) mean-reversion speed from a spread series.
 * The regression is Δs[t] = a + λ·s[t-1] + ε[t], with φ = 1 + λ.
 * Half-life is reported for stationary AR(1) dynamics (|φ| < 1); negative φ
 * represents oscillatory mean reversion and uses the decay of |φ|.
 */
export function estimateOuHalfLife(spread: number[], minObservations = 20) {
  if (
    !Number.isInteger(minObservations) ||
    minObservations < 4 ||
    spread.length < minObservations ||
    !spread.every(Number.isFinite)
  ) {
    return { lambda: null, arCoefficient: null, halfLifeSessions: null, status: 'insufficient_history' as const };
  }

  const lagged = spread.slice(0, -1);
  const delta = spread.slice(1).map((value, index) => value - spread[index]);
  const regression = ols(delta, [Array(lagged.length).fill(1), lagged]);
  if (!regression || !Number.isFinite(regression.coefficients[1])) {
    return { lambda: null, arCoefficient: null, halfLifeSessions: null, status: 'singular' as const };
  }

  const lambda = regression.coefficients[1];
  const arCoefficient = 1 + lambda;
  const lambdaStandardError = regression.standardErrors[1];
  const tStatistic = lambdaStandardError > 0 ? lambda / lambdaStandardError : null;
  // A point estimate just below one is not enough: a unit-root process can
  // produce that result by sampling noise. Use an approximate 5% Dickey-Fuller
  // critical value with an intercept rather than a standard-normal t cutoff.
  const statisticallyMeanReverting = tStatistic !== null && tStatistic < -2.86;
  // Negative AR coefficients are still stationary when |φ| < 1; they
  // describe alternating/oscillatory convergence rather than divergence.
  const absoluteArCoefficient = Math.abs(arCoefficient);
  const halfLifeSessions = statisticallyMeanReverting &&
      absoluteArCoefficient > 0 && absoluteArCoefficient < 1
    ? Math.log(0.5) / Math.log(absoluteArCoefficient)
    : null;

  return {
    lambda: Number(lambda.toFixed(6)),
    arCoefficient: Number(arCoefficient.toFixed(6)),
    tStatistic: tStatistic === null ? null : Number(tStatistic.toFixed(4)),
    halfLifeSessions: halfLifeSessions !== null && Number.isFinite(halfLifeSessions)
      ? Number(halfLifeSessions.toFixed(2))
      : null,
    status: halfLifeSessions !== null && Number.isFinite(halfLifeSessions)
      ? 'estimated' as const
      : 'not_mean_reverting' as const,
  };
}


/** Consecutive-session monitor for a frozen-beta H7 spread. */
export function updateH7HalfLifeExitState(
  spread: number[],
  entryHalfLifeSessions: number | null,
  consecutiveDeteriorationSessions: number,
  deteriorationMultiple = 2,
  confirmationSessions = 3
) {
  const validBaseline = entryHalfLifeSessions !== null &&
    Number.isFinite(entryHalfLifeSessions) && entryHalfLifeSessions > 0;
  if (!validBaseline) {
    return {
      estimate: null,
      consecutiveDeteriorationSessions: 0,
      shouldExit: false,
    };
  }

  const estimate = estimateOuHalfLife(spread);
  if (estimate.status === 'insufficient_history' || estimate.status === 'singular') {
    return {
      estimate,
      consecutiveDeteriorationSessions: 0,
      shouldExit: false,
    };
  }

  const deteriorated = estimate.status === 'not_mean_reverting' ||
    (estimate.halfLifeSessions !== null &&
      estimate.halfLifeSessions >= entryHalfLifeSessions * deteriorationMultiple);
  const nextCount = deteriorated ? consecutiveDeteriorationSessions + 1 : 0;
  return {
    estimate,
    consecutiveDeteriorationSessions: nextCount,
    shouldExit: nextCount >= confirmationSessions,
  };
}


/** Build a contiguous, point-in-time log spread using the position's frozen hedge ratio. */
export function buildH7SpreadHistory(
  barBySecidDate: Map<string, Map<string, { isValid: boolean; adjClose: number }>>,
  dates: string[],
  secid: string,
  pairSecid: string,
  asOfDate: string,
  hedgeRatio: number,
  window = 60
): number[] {
  const endIdx = dates.indexOf(asOfDate);
  if (endIdx < 0 || !Number.isFinite(hedgeRatio) || hedgeRatio <= 0 ||
      !Number.isInteger(window) || window < 20) return [];

  const startIdx = Math.max(0, endIdx - window + 1);
  const primary = barBySecidDate.get(secid);
  const paired = barBySecidDate.get(pairSecid);
  if (!primary || !paired) return [];

  let spread: number[] = [];
  for (let index = startIdx; index <= endIdx; index++) {
    const date = dates[index];
    const a = primary.get(date);
    const b = paired.get(date);
    if (!a?.isValid || !b?.isValid ||
        !Number.isFinite(a.adjClose) || !Number.isFinite(b.adjClose) ||
        a.adjClose <= 0 || b.adjClose <= 0) {
      spread = [];
      continue;
    }
    spread.push(Math.log(a.adjClose) - hedgeRatio * Math.log(b.adjClose));
  }
  return spread;
}
