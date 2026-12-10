import { APP_VERSION_INFO } from '../version.ts';

const buildDate = new Date(APP_VERSION_INFO.buildTime).toLocaleString('ru-RU', {
  dateStyle: 'short',
  timeStyle: 'short',
});

export function BuildVersion() {
  return (
    <div
      className="mt-3 pt-3 border-t border-slate-200 text-[10px] leading-4 text-slate-400"
      title={`Ветка: ${APP_VERSION_INFO.branch}\nКоммит: ${APP_VERSION_INFO.commit}\nВремя сборки: ${new Date(APP_VERSION_INFO.buildTime).toLocaleString('ru-RU')}`}
      aria-label={`Версия ${APP_VERSION_INFO.version}, коммит ${APP_VERSION_INFO.commit}, ветка ${APP_VERSION_INFO.branch}`}
    >
      <div className="font-semibold text-slate-500">Версия {APP_VERSION_INFO.version}</div>
      <div className="font-mono">Коммит {APP_VERSION_INFO.commit}</div>
      <div>Ветка: {APP_VERSION_INFO.branch}</div>
      <div>Сборка: {buildDate}</div>
    </div>
  );
}
