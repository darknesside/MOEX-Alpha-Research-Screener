/**
 * @file Торговый календарь Московской биржи (официальные праздничные неторговые дни РФ,
 * расчёт следующей рабочей сессии TQBR/FORTS, точная дата экспирации квартальных
 * фьючерсов FORTS — 3-й четверг марта, июня, сентября и декабря — и хронология периодов МСФО).
 */

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Официальные неторговые праздничные даты MOEX (ММ-ДД), подтверждённые по реальному календарю `IMOEX`.
 * Примечание: с 2023 года MOEX работает в январские дни 3–6 и 8 января (закрыта 1, 2 и 7 января).
 */
const MOEX_FIXED_HOLIDAYS_MMDD = new Set<string>([
  '01-01',
  '01-02',
  '02-23',
  '03-08',
  '05-01',
  '05-09',
  '06-12',
  '11-04',
  '12-31',
]);

/**
 * Годовые исключения для фондового и срочного рынков MOEX.
 * В 2026 году биржа проводит дополнительные сессии по выходным и в некоторые
 * государственные праздники; даты взяты из официального календаря MOEX.
 * Списки должны обновляться при публикации расписания следующего года.
 */
const MOEX_2026_NON_TRADING_DATES = new Set<string>([
  '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04',
  '2026-01-07', '2026-01-10', '2026-01-11',
  '2026-02-14', '2026-02-15',
  '2026-03-07', '2026-03-08', '2026-03-21', '2026-03-22',
  '2026-05-09', '2026-05-10',
  '2026-06-20', '2026-06-21',
  '2026-08-01', '2026-08-02', '2026-08-15', '2026-08-16',
  '2026-09-12', '2026-09-13',
  '2026-10-24', '2026-10-25',
  '2026-12-05', '2026-12-06', '2026-12-31',
]);

const MOEX_2026_TRADING_DATES = new Set<string>([
  '2026-02-23',
  '2026-05-01',
  '2026-06-12',
  '2026-11-04',
]);

/** Парсит дату формата `YYYY-MM-DD` строго в UTC с защитой от переполнения календаря (например `2024-02-30`). */
export function parseIsoUtcDate(dateStr: string): Date | null {
  if (!ISO_DATE_REGEX.test(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt;
}

/** Проверяет, что дата в формате `YYYY-MM-DD` является корректным будним днём (пн–пт). */
export function isTradingWeekday(dateStr: string): boolean {
  const dt = parseIsoUtcDate(dateStr);
  if (!dt) return false;
  const day = dt.getUTCDay();
  return day !== 0 && day !== 6;
}

/** Проверяет, является ли дата официальным государственным неторговым праздником РФ на MOEX. */
export function isMoexNonTradingHoliday(dateStr: string): boolean {
  const dt = parseIsoUtcDate(dateStr);
  if (!dt) return false;
  // Для 2026 года используем опубликованные MOEX исключения вместо общего списка праздников.
  if (dt.getUTCFullYear() === 2026) {
    if (MOEX_2026_TRADING_DATES.has(dateStr)) return false;
    if (MOEX_2026_NON_TRADING_DATES.has(dateStr)) return true;
  }
  const mmdd = dateStr.slice(5);
  if (MOEX_FIXED_HOLIDAYS_MMDD.has(mmdd)) return true;
  // 7 января (Рождество): на MOEX с 2023 года является неторговым днём
  if (mmdd === '01-07' && dt.getUTCFullYear() >= 2023) return true;
  return false;
}

/** Проверяет, является ли дата торговым днём фондового рынка MOEX с учётом годового расписания. */
export function isMoexTradingDay(dateStr: string): boolean {
  const dt = parseIsoUtcDate(dateStr);
  if (!dt) return false;
  if (dt.getUTCFullYear() === 2026) {
    if (MOEX_2026_NON_TRADING_DATES.has(dateStr)) return false;
    // В 2026 году дополнительные сессии фондового рынка проводятся по обычным выходным.
    if (!isTradingWeekday(dateStr)) return true;
    if (MOEX_2026_TRADING_DATES.has(dateStr)) return true;
  }
  return isTradingWeekday(dateStr) && !isMoexNonTradingHoliday(dateStr);
}

/** Возвращает следующую торговую дату MOEX строго после `dateStr`, пропуская выходные и праздники РФ. */
export function nextMoexTradingDay(dateStr: string): string {
  const base = parseIsoUtcDate(dateStr);
  if (!base) {
    const dt = new Date(`${dateStr}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) return dateStr;
    dt.setUTCDate(dt.getUTCDate() + 1);
    return dt.toISOString().slice(0, 10);
  }
  const dt = new Date(base.getTime());
  for (let i = 0; i < 15; i++) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const iso = dt.toISOString().slice(0, 10);
    if (isMoexTradingDay(iso)) return iso;
  }
  return dt.toISOString().slice(0, 10);
}

/** Возвращает точную дату третьего четверга месяца (`month1Based` от 1 до 12) в формате `YYYY-MM-DD`. */
export function getThirdThursdayOfMonth(year: number, month1Based: number): string {
  for (let day = 15; day <= 21; day++) {
    const dt = new Date(Date.UTC(year, month1Based - 1, day));
    if (dt.getUTCDay() === 4) {
      return dt.toISOString().slice(0, 10);
    }
  }
  return `${year}-${String(month1Based).padStart(2, '0')}-18`;
}

const FORTS_EXPIRY_MONTHS = [3, 6, 9, 12];

/** Возвращает ближайшую (текущую или следующую, `>= dateStr`) дату квартальной экспирации FORTS (3-й четверг). */
export function getNextQuarterlyFortsExpiry(dateStr: string): string {
  const dt = parseIsoUtcDate(dateStr);
  if (!dt) return `${dateStr.slice(0, 4)}-12-17`;
  const year = dt.getUTCFullYear();
  for (const y of [year, year + 1]) {
    for (const m of FORTS_EXPIRY_MONTHS) {
      const expIso = getThirdThursdayOfMonth(y, m);
      if (expIso >= dateStr) return expIso;
    }
  }
  return getThirdThursdayOfMonth(year + 1, 3);
}

/** Возвращает предыдущую квартальную дату экспирации FORTS (`< dateStr`). */
export function getPrevQuarterlyFortsExpiry(dateStr: string): string {
  const dt = parseIsoUtcDate(dateStr);
  if (!dt) return '2021-12-16';
  const year = dt.getUTCFullYear();
  for (const y of [year, year - 1]) {
    for (let idx = FORTS_EXPIRY_MONTHS.length - 1; idx >= 0; idx--) {
      const expIso = getThirdThursdayOfMonth(y, FORTS_EXPIRY_MONTHS[idx]);
      if (expIso < dateStr) return expIso;
    }
  }
  return getThirdThursdayOfMonth(year - 1, 12);
}

/**
 * Вычисляет число календарных дней от `dateStr` до ближайшей квартальной экспирации FORTS
 * (с учётом переноса на следующий квартальный цикл, если до текущей экспирации < 3 дней).
 */
export function calcDaysToQuarterlyFortsExpiry(dateStr: string): number {
  const dt = parseIsoUtcDate(dateStr);
  if (!dt) return 45;
  const year = dt.getUTCFullYear();
  for (const y of [year, year + 1]) {
    for (const m of FORTS_EXPIRY_MONTHS) {
      const expIso = getThirdThursdayOfMonth(y, m);
      const expMs = Date.parse(`${expIso}T00:00:00Z`);
      const diffDays = Math.round((expMs - dt.getTime()) / 86400_000);
      if (diffDays >= 3) {
        return Math.min(105, diffDays);
      }
    }
  }
  return 45;
}

/**
 * Присваивает числовой хронологический ранг периоду отчётности МСФО (`2022Y`, `2025Q3`, `2026-LTM`),
 * чтобы более ранние отчёты (например, отредактированный `2022Y`) не перекрывали более свежий `2023Y`.
 */
export function pitPeriodRank(reportPeriod: string): number {
  const clean = reportPeriod.trim().toUpperCase();
  const yMatch = clean.match(/^(\d{4})Y$/);
  if (yMatch) return Number(yMatch[1]) * 10 + 4.5;

  const fyMatch = clean.match(/^(\d{4})[- ]?FY$/);
  if (fyMatch) return Number(fyMatch[1]) * 10 + 4.5;

  const h1Match = clean.match(/^(\d{4})[- ]?H1$/);
  if (h1Match) return Number(h1Match[1]) * 10 + 2;

  const m9Match = clean.match(/^(\d{4})[- ]?9M$/);
  if (m9Match) return Number(m9Match[1]) * 10 + 3;

  const qMatch = clean.match(/^(\d{4})[- ]?Q([1-4])/);
  if (qMatch) return Number(qMatch[1]) * 10 + Number(qMatch[2]);

  const ltmMatch = clean.match(/^(\d{4})[- ]?LTM$/);
  if (ltmMatch) return Number(ltmMatch[1]) * 10 + 6;

  const yearOnly = clean.match(/^(\d{4})\b/);
  if (yearOnly) return Number(yearOnly[1]) * 10 + 4;

  return 0;
}
