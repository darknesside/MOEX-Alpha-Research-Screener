const SMARTLAB_HTTP_404 = /HTTP 404 from smart-lab\.ru(?:\/|\b)/i;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Smart-Lab uses 404 for tickers/sections where it publishes no page; this is a data gap, not an outage. */
export function isSmartLabPageUnavailable(error: unknown): boolean {
  return SMARTLAB_HTTP_404.test(errorMessage(error));
}

/** Do not spend a retry on a stable missing page; retry transient/network/server failures once. */
export function shouldRetrySmartLabFetch(error: unknown): boolean {
  return !isSmartLabPageUnavailable(error);
}

/** Keep expected 404s visible as unavailable-source diagnostics, separate from operational warnings. */
export function recordSmartLabFetchIssue(
  label: string,
  error: unknown,
  warnings: string[],
  unavailable: string[],
  warningCount?: { value: number },
): void {
  const detail = `${label}: ${errorMessage(error)}`;
  if (isSmartLabPageUnavailable(error)) {
    unavailable.push(detail);
    return;
  }
  if (warningCount) warningCount.value += 1;
  if (warnings.length < 30) warnings.push(detail);
}

/** Format expected missing Smart-Lab pages as informational coverage, never as an operational warning. */
export function formatSmartLabUnavailableNote(unavailable: string[]): string | null {
  if (unavailable.length === 0) return null;
  return `Smart-Lab: ${unavailable.length} страниц/разделов вернули HTTP 404 (данные не опубликованы для этих тикеров): ${unavailable.slice(0, 3).join(' | ')}`;
}
