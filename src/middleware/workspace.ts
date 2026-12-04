/**
 * @file Local single-workspace context for deployments without user login.
 */
import { Request, Response, NextFunction } from 'express';

export interface WorkspaceRequest extends Request {
  user?: {
    uid: string;
    email: string;
    name?: string;
  };
}

/**
 * Reject browser-originated cross-site mutations to protect the local service
 * from drive-by requests. Requests without Origin remain usable by local CLI tools.
 */
function isSameOriginMutation(req: Request): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return true;
  if (req.get('sec-fetch-site') === 'cross-site') return false;

  const origin = req.get('origin');
  if (!origin) return true;

  try {
    // A trusted reverse proxy can expose a public preview host while forwarding
    // requests to Express with an internal Host header.
    const forwardedHost = req.app.get('trust proxy')
      ? req.get('x-forwarded-host')?.split(',')[0]?.trim()
      : undefined;
    const requestHost = forwardedHost || req.get('host');
    return Boolean(requestHost) && new URL(origin).host === requestHost;
  } catch {
    return false;
  }
}

/** Attach the one local workspace to every request; no login or session required. */
export function attachWorkspace(
  req: WorkspaceRequest,
  res: Response,
  next: NextFunction
): void {
  if (!isSameOriginMutation(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }

  req.user = {
    uid: 'default-workspace',
    email: 'local@moex-alpha',
    name: 'MOEX Alpha',
  };
  next();
}
