/**
 * @file Модульные тесты валидатора исторических баров OHLCV и фильтра листинга (src/engine/dataValidator.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isTradingWeekday, isValidPersistedOhlc, validateMarketBar } from '../src/engine/dataValidator.ts';
import {
  getNextQuarterlyFortsExpiry,
  getThirdThursdayOfMonth,
  isMoexTradingDay,
  nextMoexTradingDay,
  pitPeriodRank,
} from '../src/engine/moexCalendar.ts';

describe('Валидатор рыночных данных (dataValidator)', () => {
  it('detects non-finite and structurally invalid persisted OHLC and adjusted close values', () => {
    const valid = { open: 100, high: 110, low: 90, close: 105, adjClose: 105 };
    assert.equal(isValidPersistedOhlc(valid), true);
    assert.equal(isValidPersistedOhlc({ ...valid, close: Number.NaN }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, high: Number.POSITIVE_INFINITY }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, low: 0 }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, high: 80 }), false);

    assert.equal(isValidPersistedOhlc({ ...valid, adjClose: Number.NaN }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, adjClose: Number.POSITIVE_INFINITY }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, adjClose: Number.NEGATIVE_INFINITY }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, adjClose: 0 }), false);
    assert.equal(isValidPersistedOhlc({ ...valid, adjClose: -1 }), false);
    assert.equal(isValidPersistedOhlc({ open: 100, high: 110, low: 90, close: 105 }), false);
  });


  it('корректно определяет будние торговые дни и отсекает выходные/невалидные даты', () => {
    assert.equal(isTradingWeekday('2024-01-03'), true); // Среда
    assert.equal(isTradingWeekday('2024-01-06'), false); // Суббота
    assert.equal(isTradingWeekday('2024-01-07'), false); // Воскресенье
    assert.equal(isTradingWeekday('2024-13-45'), false); // Несуществующий месяц/день
    assert.equal(isTradingWeekday('2024-02-30'), false); // Несуществующий день февраля
    assert.equal(isTradingWeekday('invalid-date'), false);
  });

  it('возвращает OK для корректного бара без аномалий', () => {
    const res = validateMarketBar(
      {
        secid: 'SBER',
        tradeDate: '2024-03-14',
        open: 290,
        high: 295,
        low: 288,
        close: 293,
        volume: 10_000_000,
        turnoverRub: 2_930_000_000,
      },
      290,
      { secid: 'SBER', listingStartDate: '2022-01-03', delistingDate: null }
    );
    assert.equal(res.isValid, true);
    assert.equal(res.qualityFlag, 'OK');
    assert.equal(res.errors.length, 0);
    assert.equal(res.warnings.length, 0);
  });

  it('помечает бар флагом EXCLUDED при выходном дне, неположительных ценах, отрицательном объёме и нарушении дат листинга', () => {
    const weekend = validateMarketBar(
      { secid: 'SBER', tradeDate: '2024-03-16', open: 290, high: 295, low: 288, close: 293, volume: 100, turnoverRub: 29300 },
      290
    );
    assert.equal(weekend.isValid, false);
    assert.equal(weekend.qualityFlag, 'EXCLUDED');

    const holiday = validateMarketBar(
      { secid: 'SBER', tradeDate: '2024-02-23', open: 290, high: 295, low: 288, close: 293, volume: 100, turnoverRub: 29300 },
      290
    );
    assert.equal(holiday.isValid, false, 'Государственный праздник не должен приниматься как торговая сессия');
    assert.equal(holiday.qualityFlag, 'EXCLUDED');

    const foreignMarketHoliday = validateMarketBar(
      { secid: 'BZ=F', tradeDate: '2024-02-23', open: 80, high: 81, low: 79, close: 80.5, volume: 100, turnoverRub: 8050 },
      80,
      { calendar: 'weekday' }
    );
    assert.equal(foreignMarketHoliday.isValid, true, 'Календарь MOEX не должен блокировать бары иностранных рынков');

    const badPrice = validateMarketBar(
      { secid: 'SBER', tradeDate: '2024-03-14', open: 0, high: 295, low: 288, close: 293, volume: 100, turnoverRub: 29300 },
      290
    );
    assert.equal(badPrice.isValid, false);
    assert.equal(badPrice.qualityFlag, 'EXCLUDED');

    const preListing = validateMarketBar(
      { secid: 'YDEX', tradeDate: '2024-03-14', open: 3800, high: 3850, low: 3750, close: 3820, volume: 100, turnoverRub: 382000 },
      null,
      { secid: 'YDEX', listingStartDate: '2024-07-24', delistingDate: null }
    );
    assert.equal(preListing.isValid, false);
    assert.equal(preListing.qualityFlag, 'EXCLUDED');

    const postDelisting = validateMarketBar(
      { secid: 'TCSG', tradeDate: '2024-12-02', open: 2600, high: 2650, low: 2580, close: 2610, volume: 100, turnoverRub: 261000 },
      null,
      { secid: 'TCSG', listingStartDate: '2022-01-03', delistingDate: '2024-11-27' }
    );
    assert.equal(postDelisting.isValid, false);
    assert.equal(postDelisting.qualityFlag, 'EXCLUDED');

    const negVol = validateMarketBar(
      { secid: 'SBER', tradeDate: '2024-03-14', open: 290, high: 295, low: 288, close: 293, volume: -10, turnoverRub: 1000 },
      290
    );
    assert.equal(negVol.isValid, false);
    assert.equal(negVol.qualityFlag, 'EXCLUDED');
  });

  it('помечает бар флагом DATA_WARNING при нулевом обороте, скачке > 42% или несоответствии OHLC', () => {
    const zeroTurn = validateMarketBar(
      { secid: 'RVI', tradeDate: '2024-03-14', open: 22, high: 23, low: 21, close: 22.5, volume: 0, turnoverRub: 0 },
      22
    );
    assert.equal(zeroTurn.isValid, true);
    assert.equal(zeroTurn.qualityFlag, 'DATA_WARNING');

    const bigJump = validateMarketBar(
      { secid: 'SBER', tradeDate: '2024-03-14', open: 420, high: 430, low: 415, close: 425, volume: 1000, turnoverRub: 425000 },
      250 // скачок +70%
    );
    assert.equal(bigJump.isValid, true);
    assert.equal(bigJump.qualityFlag, 'DATA_WARNING');

    const badOhlc = validateMarketBar(
      { secid: 'SBER', tradeDate: '2024-03-14', open: 290, high: 285, low: 288, close: 293, volume: 1000, turnoverRub: 293000 },
      290
    );
    assert.equal(badOhlc.isValid, true);
    assert.equal(badOhlc.qualityFlag, 'DATA_WARNING');
  });

  it('учитывает календарь торговых сессий MOEX 2026, экспирации FORTS и хронологию PIT', () => {
    assert.equal(isMoexTradingDay('2024-01-03'), true);

    // Дополнительные праздничные сессии фондового и срочного рынков.
    for (const date of ['2026-02-23', '2026-05-01', '2026-06-12', '2026-11-04']) {
      assert.equal(isMoexTradingDay(date), true, date);
    }

    // Рабочие выходные и закрытые даты по официальному календарю MOEX.
    assert.equal(isMoexTradingDay('2026-02-14'), false);
    assert.equal(isMoexTradingDay('2026-02-21'), true);
    assert.equal(isMoexTradingDay('2026-05-10'), false);
    assert.equal(isMoexTradingDay('2026-05-11'), true);
    assert.equal(isMoexTradingDay('2026-11-28'), false);
    assert.equal(isMoexTradingDay('2026-11-29'), false);
    // После изменения расписания сессии 5–6 декабря проводятся.
    assert.equal(isMoexTradingDay('2026-12-05'), true);
    assert.equal(isMoexTradingDay('2026-12-06'), true);
    assert.equal(isMoexTradingDay('2026-12-31'), false);

    // Следующая сессия может приходиться на праздничный день или выходной.
    assert.equal(nextMoexTradingDay('2026-04-30'), '2026-05-01');
    assert.equal(nextMoexTradingDay('2026-06-11'), '2026-06-12');
    assert.equal(nextMoexTradingDay('2026-02-20'), '2026-02-21');
    assert.equal(nextMoexTradingDay('2026-05-08'), '2026-05-11');
    assert.equal(nextMoexTradingDay('2026-11-27'), '2026-11-30');
    assert.equal(nextMoexTradingDay('2026-12-04'), '2026-12-05');

    // Третий четверг кварталов 2024 и 2026 гг.
    assert.equal(getThirdThursdayOfMonth(2024, 3), '2024-03-21');
    assert.equal(getThirdThursdayOfMonth(2026, 6), '2026-06-18');
    assert.equal(getNextQuarterlyFortsExpiry('2026-06-18'), '2026-06-18');
    assert.equal(getNextQuarterlyFortsExpiry('2026-06-19'), '2026-09-17');

    // Порядок периодов МСФО (2023Y старше 2022Y, 2026Q2 старше 2026Q1)
    assert.ok(pitPeriodRank('2023Y') > pitPeriodRank('2022Y'));
    assert.ok(pitPeriodRank('2026Q2') > pitPeriodRank('2026Q1'));
  });
});
