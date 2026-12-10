/**
 * @file Валидатор исторических баров OHLCV: проверка торговых будней, границ листинга,
 * корректности OHLC, нулевого оборота и аномальных скачков цены.
 */

import { isMoexTradingDay, isTradingWeekday, nextMoexTradingDay } from './moexCalendar.ts';

export { isMoexTradingDay, isTradingWeekday, nextMoexTradingDay };

/** Проверяет жёсткую целостность OHLC в уже сохранённой записи (включая NaN/Infinity). */
export function isValidPersistedOhlc(
  bar: Pick<RawBarInput, 'open' | 'high' | 'low' | 'close' | 'adjClose'>
): boolean {
  return (
    [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) &&
    bar.adjClose !== undefined &&
    Number.isFinite(bar.adjClose) &&
    bar.open > 0 &&
    bar.high > 0 &&
    bar.low > 0 &&
    bar.close > 0 &&
    bar.adjClose > 0 &&
    bar.high >= bar.low
  );
}

/** Валидирует рыночный бар перед сохранением и маркировкой качества. */
export interface RawBarInput {
  secid: string;
  tradeDate: string;
  timeframe?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  adjClose?: number;
  volume: number;
  turnoverRub: number;
  openInterest?: number | null;
}

/** Результат проверки бара с флагом качества (`OK`, `DATA_WARNING`, `EXCLUDED`). */
export interface ValidationOutcome {
  isValid: boolean;
  qualityFlag: 'OK' | 'DATA_WARNING' | 'EXCLUDED';
  warnings: string[];
  errors: string[];
}

/** Период обращения инструмента для защиты от survivorship bias. */
export interface InstrumentPeriodMeta {
  secid?: string;
  listingStartDate?: string;
  delistingDate?: string | null;
  /** External exchanges use weekday validation; MOEX instruments use the MOEX session calendar. */
  calendar?: 'moex' | 'weekday';
}

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Валидирует рыночный бар: критические ошибки переводят бар в `EXCLUDED`,
 * некритичные аномалии (нулевой оборот, скачок >42%, нарушение High/Low) — в `DATA_WARNING`.
 */
export function validateMarketBar(
  bar: RawBarInput,
  prevClose: number | null,
  instrumentMeta?: InstrumentPeriodMeta
): ValidationOutcome {
  const warnings: string[] = [];
  const errors: string[] = [];

  const isTradingDate = instrumentMeta?.calendar === 'weekday'
    ? isTradingWeekday(bar.tradeDate)
    : isMoexTradingDay(bar.tradeDate);
  if (!DATE_REGEX.test(bar.tradeDate) || !isTradingDate) {
    errors.push(`Некорректная дата торгов: ${bar.tradeDate}`);
  }

  if (instrumentMeta) {
    if (instrumentMeta.listingStartDate && bar.tradeDate < instrumentMeta.listingStartDate) {
      errors.push(`Дата ${bar.tradeDate} до начала торгов инструмента (${instrumentMeta.listingStartDate})`);
    }
    if (instrumentMeta.delistingDate && bar.tradeDate > instrumentMeta.delistingDate) {
      errors.push(`Дата ${bar.tradeDate} после даты делистинга (${instrumentMeta.delistingDate})`);
    }
  }

  if (
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close) ||
    bar.open <= 0 ||
    bar.high <= 0 ||
    bar.low <= 0 ||
    bar.close <= 0
  ) {
    errors.push(`Невалидные или неположительные цены OHLC для ${bar.secid} на ${bar.tradeDate}`);
  }

  if (bar.high < bar.low || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) {
    warnings.push(`Нарушено соотношение High/Low относительно Open/Close на ${bar.tradeDate}`);
  }

  if (!Number.isFinite(bar.volume) || bar.volume < 0 || !Number.isFinite(bar.turnoverRub) || bar.turnoverRub < 0) {
    errors.push(`Отрицательный объём или оборот для ${bar.secid} на ${bar.tradeDate}`);
  }

  if (bar.volume === 0 || bar.turnoverRub === 0) {
    warnings.push(`Нулевой торговый оборот на ${bar.tradeDate}`);
  }

  if (prevClose !== null && prevClose > 0 && bar.close > 0) {
    const dailyJump = Math.abs(bar.close / prevClose - 1);
    if (dailyJump > 0.42) {
      warnings.push(`Аномальное изменение цены ${(dailyJump * 100).toFixed(1)}% за сессию ${bar.tradeDate}`);
    }
  }

  if (errors.length > 0) {
    return {
      isValid: false,
      qualityFlag: 'EXCLUDED',
      warnings,
      errors,
    };
  }

  if (warnings.length > 0) {
    return {
      isValid: true,
      qualityFlag: 'DATA_WARNING',
      warnings,
      errors: [],
    };
  }

  return {
    isValid: true,
    qualityFlag: 'OK',
    warnings: [],
    errors: [],
  };
}

/** Единичное замечание или подтверждение по итогам аудита качества данных. */
export interface DataAuditFinding {
  secid: string;
  check: string;
  severity: 'OK' | 'WARNING' | 'ERROR';
  details: string;
}

/** Сводный отчёт полного аудита репозитория исторических данных. */
export interface FullDataAuditReport {
  checkedAt: string;
  totalBarsChecked: number;
  instrumentsChecked: number;
  ohlcErrorsCount: number;
  calendarGapWarnings: number;
  survivorshipViolations: number;
  pitLookaheadViolations: number;
  duplicateCount: number;
  overallStatus: 'PASSED' | 'PASSED_WITH_WARNINGS' | 'FAILED';
  findings: DataAuditFinding[];
}

