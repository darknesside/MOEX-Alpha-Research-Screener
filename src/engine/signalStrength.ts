/**
 * Point-in-time empirical signal-strength calibration.
 *
 * The percentile describes how extreme the current diagnostic value is relative
 * to prior observations for the same strategy. It is not a probability of profit.
 */

export interface HistoricalDiagnosticObservation {
  date: string;
  value: number;
}

export type DiagnosticExtremenessTransform = 'absolute' | 'distance_from_one' | 'lower_tail' | 'identity';

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString().slice(0, 10) === value;
}

function applyTransform(
  value: number,
  transform: DiagnosticExtremenessTransform
): number {
  switch (transform) {
    case 'distance_from_one':
      return Math.abs(value - 1);
    case 'lower_tail':
      return -value;
    case 'identity':
      return value;
    case 'absolute':
    default:
      return Math.abs(value);
  }
}

export interface EmpiricalPercentileResult {
  percentile: number | null;
  sampleSize: number;
  minimumSampleSize: number;
  method: 'midrank';
}

/**
 * Computes a midrank percentile after applying the strategy-specific extremeness
 * transform. Only observations strictly earlier than signalDate are eligible,
 * so the current observation and all future observations are excluded.
 *
 * Midrank handles ties deterministically:
 * (count(values < current) + 0.5 * count(values === current)) / n.
 */
export function calculateHistoricalExtremenessPercentile(
  currentValue: number,
  observations: HistoricalDiagnosticObservation[],
  signalDate: string,
  minimumSampleSize = 100,
  transform: DiagnosticExtremenessTransform = 'absolute'
): EmpiricalPercentileResult {
  const minSize = Number.isInteger(minimumSampleSize) && minimumSampleSize > 0
    ? minimumSampleSize
    : 100;

  if (!Number.isFinite(currentValue) || !isValidIsoDate(signalDate)) {
    return { percentile: null, sampleSize: 0, minimumSampleSize: minSize, method: 'midrank' };
  }

  const eligible = observations
    .filter((item) =>
      item &&
      typeof item.date === 'string' &&
      isValidIsoDate(item.date) &&
      item.date < signalDate &&
      Number.isFinite(item.value)
    )
    .map((item) => applyTransform(item.value, transform));

  if (eligible.length < minSize) {
    return {
      percentile: null,
      sampleSize: eligible.length,
      minimumSampleSize: minSize,
      method: 'midrank',
    };
  }

  const current = applyTransform(currentValue, transform);
  let less = 0;
  let equal = 0;
  for (const value of eligible) {
    if (value < current) less++;
    else if (value === current) equal++;
  }

  const percentile = ((less + 0.5 * equal) / eligible.length) * 100;
  return {
    percentile: Number(percentile.toFixed(2)),
    sampleSize: eligible.length,
    minimumSampleSize: minSize,
    method: 'midrank',
  };
}
