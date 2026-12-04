import type { Request, RequestHandler } from 'express';

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
}

/** In-memory per-IP and per-session rate limit for public compute endpoints. */
export function createRateLimiter({ windowMs, maxRequests }: RateLimitOptions): RequestHandler {
  const windows = new Map<string, { count: number; resetAt: number }>();

  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.ip ?? 'unknown'}:${(req as Request & { user?: { uid: string } }).user?.uid ?? 'anonymous'}`;
    let entry = windows.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      windows.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, maxRequests - entry.count);
    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > maxRequests) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      res.status(429).json({ error: 'Слишком много вычислительных запросов. Попробуйте позже.' });
      return;
    }

    if (windows.size > 10_000) {
      for (const [storedKey, storedEntry] of windows) {
        if (storedEntry.resetAt <= now) windows.delete(storedKey);
      }
      if (windows.size > 10_000) {
        const oldestKey = windows.keys().next().value;
        if (oldestKey) windows.delete(oldestKey);
      }
    }
    next();
  };
}

interface ConcurrencyOptions {
  maxConcurrent: number;
  maxConcurrentPerSession: number;
}

/** Bounds in-flight compute requests globally and per anonymous workspace. */
export function createConcurrencyLimiter({
  maxConcurrent,
  maxConcurrentPerSession,
}: ConcurrencyOptions): RequestHandler {
  const activeBySession = new Map<string, number>();
  let activeTotal = 0;

  return (req, res, next) => {
    const uid = (req as Request & { user?: { uid: string } }).user?.uid ?? req.ip ?? 'anonymous';
    const activeForSession = activeBySession.get(uid) ?? 0;

    if (activeTotal >= maxConcurrent || activeForSession >= maxConcurrentPerSession) {
      res.setHeader('Retry-After', '5');
      res.status(429).json({ error: 'Слишком много одновременных вычислений. Дождитесь завершения текущего запроса.' });
      return;
    }

    activeTotal += 1;
    activeBySession.set(uid, activeForSession + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeTotal = Math.max(0, activeTotal - 1);
      const nextCount = (activeBySession.get(uid) ?? 1) - 1;
      if (nextCount <= 0) activeBySession.delete(uid);
      else activeBySession.set(uid, nextCount);
    };

    res.once('finish', release);
    res.once('close', release);
    next();
  };
}
