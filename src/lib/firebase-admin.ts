/**
 * @file Серверная инициализация Firebase Admin SDK для работы с токенами проекта.
 */
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json';

if (!getApps().length) {
  initializeApp({
    projectId: firebaseConfig.projectId,
  });
}

/** Серверный экземпляр Firebase Admin Auth. */
export const adminAuth = getAuth();
