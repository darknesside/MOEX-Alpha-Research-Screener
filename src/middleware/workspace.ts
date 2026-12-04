/**
 * @file Signed anonymous sessions for isolated public workspaces.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Request, Response, NextFunction } from 'express';

const COOKIE_NAME = 'moex_alpha_session';
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
const SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN?.trim();

if (!process.env.SESSION_SECRET) {
  console.warn('[security] SESSION_SECRET is not configured; anonymous sessions will be invalidated on server restart.');
}

export interface WorkspaceRequest extends Request {
  user?: { uid: string; name: string };
}

function sign(uid: string): string {
  return createHmac('sha256', SESSION_SECRET).update(uid).digest('base64url');
}

function isValidSession(value: string | undefined): string | null {
  if (!value) return null;
  const separator = value.lastIndexOf('.');
  if (separator <= 0) return null;
  const uid = value.slice(0, separator);
  const signature = value.slice(separator + 1);
  if (!/^[0-9a-f-]{36}$/i.test(uid)) return null;
  const expected = Buffer.from(sign(uid));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return uid;
}

function readCookie(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator >= 0 && part.slice(0, separator).trim() === COOKIE_NAME) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function isSameOriginMutation(req: Request): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return true;
  if (req.get('sec-fetch-site') === 'cross-site') return false;
  const origin = req.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === req.get('host');
  } catch {
    return false;
  }
}

/** Creates an opaque HttpOnly session; clients cannot select another workspace. */
export function attachWorkspace(req: WorkspaceRequest, res: Response, next: NextFunction): void {
  if (!isSameOriginMutation(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }
  const existing = isValidSession(readCookie(req));
  const uid = existing ?? randomUUID();
  if (!existing) {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    const value = encodeURIComponent(`${uid}.${sign(uid)}`);
    res.append('Set-Cookie', `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}${secure}`);
  }
  req.user = { uid, name: 'Гость' };
  next();
}

/** Server-wide maintenance/configuration guard; disabled when no token is configured. */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!ADMIN_API_TOKEN) {
    res.status(503).json({ error: 'Административный API отключён: задайте ADMIN_API_TOKEN на сервере.' });
    return;
  }
  const authorization = req.get('authorization') ?? '';
  const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const expected = Buffer.from(ADMIN_API_TOKEN);
  const actual = Buffer.from(supplied);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    res.status(403).json({ error: 'Недостаточно прав для административной операции.' });
    return;
  }
  next();
}
