/**
 * @file Клиентская инициализация Firebase SDK и провайдера Google OAuth.
 */
import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
/** Экземпляр клиентской аутентификации Firebase. */
export const auth = getAuth(app);
/** Провайдер входа через Google-аккаунт. */
export const googleAuthProvider = new GoogleAuthProvider();
