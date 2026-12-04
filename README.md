# MOEX Alpha Research Screener

Локальная исследовательская платформа по акциям и связанным инструментам Московской биржи:
ежедневный скринер гипотез **H1–H7**, исторические бэктесты (TRAIN/TEST), 2D grid-search,
портфельный симулятор, paper trading, аудит качества данных и опциональные Telegram-дайджесты.

Ориентирована на **однопользовательскую локальную работу** (один workspace, без логина).
Локально сервер слушает `127.0.0.1`; в hosted preview (если платформа задаёт `PORT`) — `0.0.0.0` для доступа через reverse proxy.

---

## Требования

- **Node.js 22+** (или Bun — в CI используется Bun)
- **PostgreSQL** 14+
- npm / bun

---

## Быстрый старт

```bash
git clone https://github.com/darknesside/MOEX-Alpha-Research-Screener.git
cd MOEX-Alpha-Research-Screener

cp .env.example .env
# отредактируйте .env: SQL_* и при необходимости PORT / TELEGRAM_BOT_TOKEN

# создайте БД и пользователя (пример)
# createuser moex_alpha
# createdb -O moex_alpha moex_alpha

npm install          # или: bun install
npm run dev          # http://127.0.0.1:3000
```

При старте сервер:
1. применяет SQL-миграции (advisory lock);
2. при необходимости сидирует справочник инструментов и кэш;
3. поднимает Express + Vite (dev) или статику `dist/` (production);
4. запускает ежедневный планировщик EOD.

---

## Переменные окружения

См. полный список в [`.env.example`](.env.example).

| Переменная | Обязательна | Назначение |
|---|---|---|
| `SQL_HOST` / `SQL_USER` / `SQL_PASSWORD` / `SQL_DB_NAME` | да | PostgreSQL |
| `SQL_ADMIN_USER` / `SQL_ADMIN_PASSWORD` | нет | права ALTER для миграций |
| `PORT` | нет (3000) | порт HTTP; при заданном `PORT` сервер слушает `0.0.0.0` для hosted preview |
| `HOST` | нет | явный адрес bind; например `127.0.0.1` для loopback или `0.0.0.0` для preview |
| `APP_URL` | рекомендуется | базовый URL приложения |
| `TELEGRAM_BOT_TOKEN` | нет | рассылка дайджеста |
| `GEMINI_API_KEY` | нет | опциональные AI-вызовы |
| `TEST_BASE_URL` | нет | включить HTTP integration-тесты |

Файл `.env` в `.gitignore` — не коммитьте секреты.

---

## Скрипты

| Команда | Описание |
|---|---|
| `npm run dev` | dev-сервер (tsx + Vite middleware) |
| `npm run build` | production-сборка фронта в `dist/` |
| `npm start` | запуск сервера через tsx (после build — со статикой) |
| `npm run lint` | `tsc --noEmit` |
| `npm test` | unit/component-тесты |
| `npm run test:integration` | HTTP-тесты (нужен уже запущенный сервер и `TEST_BASE_URL`) |

Интеграционные тесты по умолчанию **пропускаются**, пока не задан `TEST_BASE_URL`.

```bash
# в одном терминале
npm run dev

# в другом
TEST_BASE_URL=http://127.0.0.1:3000 npm run test:integration
```

---

## Архитектура (кратко)

```
server.ts                 Express API + Vite SPA, планировщик
src/
  engine/
    moexClient.ts         HTTPS allowlist + Russian Trusted CA
    dataCollector.ts      sync ISS / seed / data quality
    marketCache.ts        in-memory MarketDataset
    signalEngine.ts       сигналы H1–H7
    screenerService.ts    ежедневный скринер + Telegram text
    backtestEngine.ts     TRAIN/TEST, walk-forward, grid-search
    portfolioSimulator.ts мультистратегический портфель
    tradeAccounting.ts    комиссии, slippage, funding/РЕПО
    brokerTariffs.ts      тарифы брокеров
    moexCalendar.ts       торговый календарь, expiry FORTS
    schedulerService.ts   EOD cycle
  db/                     Drizzle schema + migrations
  components/             UI: Screener, Backtest Lab, Portfolio, …
  types/quant.ts          общие контракты
tests/                    unit + integration
```

**Гипотезы (стратегии):**

| Код | Суть |
|---|---|
| H1 | Базис акция / фьючерс |
| H2 | Реверсия к сектору (index / equal-weight basket) |
| H3 | Фактор сырьё + USDRUB |
| H4 | Point-in-Time P/E (МСФО) |
| H5 / H6 | Закрытые исследовательские гипотезы |
| H7 | Парный трейдинг (ао/ап и отраслевые пары) |

Бэктест пишет все эксперименты (включая отрицательные) в `research_experiments`,
считает cost sensitivity, removal of best trades и confirmation checklist.

---

## База данных

Схема в `src/db/schema.ts`. Миграции из `src/db/migrations/` применяются
автоматически при старте (`runDatabaseMigrations`). Подробности —
`src/db/migrations/README.md`.

Для локальной разработки достаточно одной БД и роли с правами на таблицы
и `ALTER` (или отдельных admin-учёток в env).

---

## CI

Workflow `.github/workflows/daily-screener.yml` на push/PR и по cron:

- `bun install --frozen-lockfile`
- `bun run lint`
- `bun run test`
- `bun run build`

Живой sync с MOEX ISS и отправка Telegram в GitHub Actions **не выполняются**
(нет секретов БД/токена и это намеренно для локального сценария).
Планировщик и sync работают на вашей машине при `npm run dev` / `npm start`.

---

## Безопасность (локальный режим)

- По умолчанию локальный запуск биндится на `127.0.0.1`; hosted-среда с `PORT` — на `0.0.0.0` (можно переопределить через `HOST`). Не публикуйте приложение в интернете без аутентификации и дополнительной защиты.
- Мутации (POST/PATCH/DELETE) отклоняются при cross-site `Origin` / `Sec-Fetch-Site`; за доверенным reverse proxy сравнение выполняется с `X-Forwarded-Host`.
- Встроенный Vite middleware работает без HMR WebSocket: обычное обновление страницы остаётся доступным, горячая перезагрузка отключена.
- Внешние HTTP-запросы только на allowlist-хосты (`iss.moex.com`, `www.cbr.ru`, …)
  с проверкой TLS (включая Russian Trusted Root CA для ISS).
- Один локальный workspace (`default-workspace`), без multi-user auth.

Не выставляйте порт наружу без reverse-proxy и дополнительной защиты.

---

## Лицензия и дисклеймер

Исследовательский инструмент. Не является инвестиционной рекомендацией.
Проверяйте данные, издержки и режимы рынка самостоятельно перед любыми решениями.
