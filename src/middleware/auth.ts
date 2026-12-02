import { Request, Response, NextFunction } from 'express';

export interface AuthRequest extends Request {
  user?: {
    uid: string;
    email: string;
    name?: string;
  };
}

export const requireAuth = (
  req: AuthRequest,
  _res: Response,
  next: NextFunction
) => {
  req.user = {
    uid: 'default-workspace',
    email: 'research@moex-alpha.local',
    name: 'MOEX Research',
  };
  next();
};
