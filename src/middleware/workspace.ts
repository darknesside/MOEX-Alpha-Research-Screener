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
 * Attach the one configured local workspace to every request.
 * This is intentionally not authentication: deploy behind a private network,
 * VPN, or reverse-proxy access control if the service must not be public.
 */
export function requireWorkspace(
  req: WorkspaceRequest,
  _res: Response,
  next: NextFunction
): void {
  req.user = {
    uid: 'default-workspace',
    email: 'local@moex-alpha',
    name: 'MOEX Alpha',
  };
  next();
}
