/**
 * @file Точка входа фронтенда MOEX-Alpha-Research: монтирует корневой компонент App в DOM.
 */
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(<App />);
