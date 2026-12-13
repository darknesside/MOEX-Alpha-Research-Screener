/**
 * Retry wrapper for idempotent database reads only.
 * Never use this helper for writes or transactions: retrying those can duplicate effects.
 */
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED',
  '57P01', '57P02', '57P03', '53300',
  '08000', '08001', '08003', '08004', '08006',
]);

export function isTransientDatabaseError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < 8 && current && !visited.has(current); depth++) {
    visited.add(current);
    if (typeof current === 'object') {
      const item = current as { code?: unknown; message?: unknown; cause?: unknown; originalError?: unknown; driverError?: unknown };
      if (typeof item.code === 'string' && TRANSIENT_CODES.has(item.code)) return true;
      if (typeof item.message === 'string' &&
        /connection.{0,40}(terminated|closed|reset|refused|timeout)|(?:timeout|timed out).{0,40}(?:connect|connection)|socket hang up|server closed the connection/i.test(item.message)) {
        return true;
      }
      current = item.cause ?? item.originalError ?? item.driverError;
    } else if (typeof current === 'string') {
      if (/connection.{0,40}(terminated|closed|reset|refused|timeout)|(?:timeout|timed out).{0,40}(?:connect|connection)|socket hang up|server closed the connection/i.test(current)) return true;
      break;
    } else {
      break;
    }
  }
  return false;
}

/** Retries an idempotent read after brief PostgreSQL connection failures. */
export async function withDatabaseReadRetry<T>(
  read: () => Promise<T>,
  operation: string,
  delaysMs: readonly number[] = [250, 750],
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (!isTransientDatabaseError(error) || attempt >= delaysMs.length) throw error;
      console.warn(`[database] Transient connection failure during ${operation}; retry ${attempt + 1}/${delaysMs.length}.`);
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
    }
  }
}
