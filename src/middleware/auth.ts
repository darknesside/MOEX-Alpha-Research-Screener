/**
 * @file Firebase ID-token authentication for all protected API routes.
 */
import { getAuth } from 'firebase-admin/auth';
import { getApps, initializeApp } from 'firebase-admin/app';
import { Request, Response, NextFunction } from 'express';
import firebaseConfig from '../../firebase-applet-config.json';

export interface AuthRequest extends Request {
  user?: {
    uid: string;
    email: string;
    name?: string;
  };
}

const adminApp =
  getApps()[0] ??
  initializeApp({
    projectId: process.env.FIREBASE_PROJECT_ID ?? firebaseConfig.projectId,
  });

/** Rejects anonymous requests and attaches the verified Firebase identity. */
export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authorization = req.header('authorization') ?? '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: 'Требуется авторизация.' });
    return;
  }

  try {
    const decoded = await getAuth(adminApp).verifyIdToken(match[1]);
    const allowedEmails = (process.env.FIREBASE_ALLOWED_EMAILS ?? '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (process.env.NODE_ENV === 'production' && allowedEmails.length !== 1) {
      res.status(503).json({ error: 'Сервер не настроен: укажите ровно один адрес в FIREBASE_ALLOWED_EMAILS.' });
      return;
    }
    if (allowedEmails.length > 0 && (!decoded.email || !allowedEmails.includes(decoded.email.toLowerCase()))) {
      res.status(403).json({ error: 'Для этого аккаунта доступ к приложению не разрешён.' });
      return;
    }
    req.user = {
      uid: decoded.uid,
      email: decoded.email ?? '',
      name: decoded.name,
    };
    next();
  } catch {
    res.status(401).json({ error: 'Недействительный или просроченный токен авторизации.' });
  }
}
