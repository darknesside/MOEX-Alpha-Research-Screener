/**
 * @file Middleware контекста рабочего пространства (единый пользовательский профиль исследования).
 */
import { Request, Response, NextFunction } from 'express';

/** Расширенный Express-запрос с прикреплённым профилем рабочего пространства. */
export interface AuthRequest extends Request {
  user?: {
    uid: string;
    email: string;
    name?: string;
  };
}

/** Прикрепляет идентификатор исследовательского рабочего пространства к входящему запросу. */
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
