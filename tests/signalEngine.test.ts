/**
 * @file Модульные тесты движка генерации сигналов H1–H7, ATR, оборота,
 * фильтрации по ставке ЦБ РФ, индексу RVI, дивидендной отсечке и PIT-ограничению (src/engine/signalEngine.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAtrPct,
  evaluateSignalsForDate,
  evaluateSignalsWithStats,
  getTurnoverRatio40d,
} from '../src/engine/signalEngine.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

describe('Движок сигналов H1–H7 и защитные фильтры (signalEngine)', () => {
  it('рассчитывает ATR(14)% и отношение дневного оборота к 40-дневному среднему', () => {
    const ds = createTestMarketDataset({ sessionsCount: 60 });
    const bars = ds.barsBySecid.get('SBER')!;
    assert.equal(computeAtrPct(bars, 10, 14), null);
    const atr = computeAtrPct(bars, 45, 14);
    assert.ok(atr !== null && atr > 0 && atr < 10);

    assert.equal(getTurnoverRatio40d(bars, 20), 1.0);
    // Увеличим оборот в 3 раза на 45-й сессии
    bars[45] = makeBar(bars[45].tradeDate, bars[45].close, { turnoverRub: 30_000_000_000 });
    const ratio = getTurnoverRatio40d(bars, 45);
    assert.ok(Math.abs(ratio - 3.0) < 0.05);
  });

  it('генерирует сигнал H1 с учётом теоретического carry по ключевой ставке ЦБ РФ', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280 + Math.sin(idx * 0.5) * 1.2, { turnoverRub: 10_000_000_000 }),
        'SBRF-FUT': (idx, d) => {
          const spot = 280 + Math.sin(idx * 0.5) * 1.2;
          const basisPct = idx === 55 ? 0.085 : 0.02 + Math.sin(idx * 0.6) * 0.002;
          return makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
        },
      },
    });
    const sigDate = ds.allDates[55];
    const sigs = evaluateSignalsForDate(
      ds,
      'H1',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 },
      sigDate
    );
    const sberFutSig = sigs.find((s) => s.secid === 'SBER' && s.pairSecid === 'SBRF-FUT');
    assert.ok(sberFutSig);
    assert.equal(sberFutSig.direction, 'Pair / Spread');
    assert.ok(sberFutSig.deviationValue > 1.5);
    assert.ok(typeof sberFutSig.paramsSnapshot.keyRatePct === 'number');
    assert.ok(typeof sberFutSig.paramsSnapshot.fairBasisPct === 'number');
  });

  it('генерирует сигнал H2 (Long и Short) и соблюдает флаг allowShort=false', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => {
          let px = 280 + Math.sin(idx * 0.3) * 1.5;
          // Плавное ускорение вверх на 26..28 сессиях -> Short на 28-й сессии (вне окна 55-го дня)
          if (idx === 26) px *= 1.02;
          if (idx === 27) px *= 1.045;
          if (idx === 28) px *= 1.075;
          // Плавное ускорение вниз на 53..55 сессиях -> Long на 55-й сессии
          if (idx === 53) px *= 0.975;
          if (idx === 54) px *= 0.945;
          if (idx === 55) px *= 0.91;
          return makeBar(d, px, { turnoverRub: 10_000_000_000 });
        },
        SBERP: (idx, d) => makeBar(d, 278 + Math.sin(idx * 0.3) * 1.5, { turnoverRub: 3_500_000_000 }),
        VTBR: (idx, d) => makeBar(d, 85 + Math.sin(idx * 0.3) * 0.4, { turnoverRub: 4_000_000_000 }),
        MOEXFN: (idx, d) => makeBar(d, 9800 + Math.sin(idx * 0.3) * 50, { turnoverRub: 15_000_000_000 }),
      },
    });

    const longSignals = evaluateSignalsForDate(
      ds,
      'H2',
      {
        lookbackDays: 20,
        zScoreThreshold: 1.5,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        benchmarkMode: 'equal_weight_basket',
        allowShort: true,
      },
      ds.allDates[55]
    );
    const longSber = longSignals.find((s) => s.secid === 'SBER');
    assert.ok(longSber);
    assert.equal(longSber.direction, 'Long');

    const shortAllowed = evaluateSignalsForDate(
      ds,
      'H2',
      {
        lookbackDays: 20,
        zScoreThreshold: 1.5,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        benchmarkMode: 'sector_index',
        allowShort: true,
      },
      ds.allDates[28]
    );
    assert.ok(shortAllowed.some((s) => s.secid === 'SBER' && s.direction === 'Short'));

    const shortBlocked = evaluateSignalsForDate(
      ds,
      'H2',
      {
        lookbackDays: 20,
        zScoreThreshold: 1.5,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        benchmarkMode: 'sector_index',
        allowShort: false,
      },
      ds.allDates[28]
    );
    assert.equal(shortBlocked.some((s) => s.secid === 'SBER' && s.direction === 'Short'), false);
  });

  it('генерирует сигнал H3 (сырьевой фактор BRENT+USDRUB) и H4 (PIT P/E без look-ahead)', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        LKOH: (idx, d) => {
          const base = 7200 + Math.sin(idx * 0.35) * 40;
          let px = base;
          if (idx === 53) px = 6500;
          if (idx === 54) px = 5800;
          if (idx === 55) px = 5100; // Снижает implied P/E < 5.0 для H4 и создаёт отрицательный спред для H3
          return makeBar(d, px, { turnoverRub: 7_500_000_000 });
        },
        BRENT: (idx, d) => makeBar(d, 80 + Math.sin(idx * 0.35) * 0.9, { turnoverRub: 0 }),
        USDRUB: (idx, d) => makeBar(d, 90 + Math.sin(idx * 0.35) * 0.6, { turnoverRub: 0 }),
      },
    });
    // Добавим в PIT-снимок для LKOH будущую отчётность, которая ещё НЕ вступила в силу на 55-й день
    const futureDate = ds.allDates[58];
    const pitList = ds.pitBySecid.get('LKOH')!;
    pitList.push({
      secid: 'LKOH',
      reportPeriod: '2025-Q1-FUTURE',
      standard: 'МСФО',
      publicationDate: ds.allDates[57],
      effectiveTradeDate: futureDate,
      isRestatement: false,
      pe: 12.0,
      evEbitda: 6.0,
      pb: 2.0,
      evSales: 1.2,
      fcfYield: 10,
      debtEbitda: 0.4,
      roe: 18,
    });

    const sigDate = ds.allDates[55];
    const h3 = evaluateSignalsForDate(
      ds,
      'H3',
      { lookbackDays: 25, zScoreThreshold: 1.4, holdingDays: 5, minTurnoverRub: 300_000_000, factorCode: 'AUTO_EXPORT' },
      sigDate
    );
    const lkohH3 = h3.find((s) => s.secid === 'LKOH');
    assert.ok(lkohH3);
    assert.equal(lkohH3.pairSecid, 'BRENT+USDRUB');
    assert.equal(lkohH3.direction, 'Long');

    const h4 = evaluateSignalsForDate(
      ds,
      'H4',
      { lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    const lkohH4 = h4.find((s) => s.secid === 'LKOH');
    assert.ok(lkohH4);
    assert.equal(lkohH4.direction, 'Long');
    // Будущий PIT-снимок не должен протекать в сигнал на sigDate
    assert.notEqual(lkohH4.paramsSnapshot.pitPeriod, '2025-Q1-FUTURE');
  });

  it('генерирует сигналы H5, H6 и H7 (парный спред с режимами all и ord_pref)', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => {
          // Общий фактор обеспечивает высокую коинтеграцию/корреляцию со SBERP (> 0.7)
          const common = Math.sin(idx * 0.45) * 8 + Math.cos(idx * 0.75) * 5;
          const div = idx === 54 ? -4 : idx === 55 ? -9.5 : 0;
          const turn = idx >= 54 ? 10_000_000_000 * 3.0 : 10_000_000_000;
          return makeBar(d, 280 + common + div, { turnoverRub: turn });
        },
        SBERP: (idx, d) => {
          const common = Math.sin(idx * 0.45) * 7.8 + Math.cos(idx * 0.75) * 4.8;
          return makeBar(d, 278 + common, { turnoverRub: 3_500_000_000 });
        },
        LKOH: (idx, d) => {
          const common = Math.sin(idx * 0.45) * 160 + Math.cos(idx * 0.75) * 100;
          const div = idx === 55 ? 260 : 0;
          return makeBar(d, 7200 + common + div, { turnoverRub: 7_500_000_000 });
        },
        ROSN: (idx, d) => {
          const common = Math.sin(idx * 0.45) * 12 + Math.cos(idx * 0.75) * 7.5;
          return makeBar(d, 560 + common, { turnoverRub: 4_200_000_000 });
        },
      },
    });
    const d55 = ds.allDates[55];

    const h5 = evaluateSignalsForDate(
      ds,
      'H5',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, bbPeriod: 20, bbStdDev: 1.5 },
      d55
    );
    assert.ok(h5.some((s) => s.secid === 'SBER' && s.direction === 'Long'));

    const h6 = evaluateSignalsForDate(
      ds,
      'H6',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, turnoverRatioThreshold: 1.5 },
      d55
    );
    assert.ok(h6.some((s) => s.secid === 'SBER'));

    const h7All = evaluateSignalsForDate(
      ds,
      'H7',
      { lookbackDays: 25, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, pairUniverse: 'all' },
      d55
    );
    const sberPair = h7All.find((s) => s.secid === 'SBER' && s.pairSecid === 'SBERP');
    assert.ok(sberPair);
    assert.ok(sberPair.hedgeRatio !== null && sberPair.hedgeRatio! >= 0.55 && sberPair.hedgeRatio! <= 1.65);

    const h7OrdPref = evaluateSignalsForDate(
      ds,
      'H7',
      { lookbackDays: 25, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, pairUniverse: 'ord_pref' },
      d55
    );
    assert.equal(h7OrdPref.some((s) => s.secid === 'LKOH'), false);
  });

  it('применяет фильтры рыночного режима (RVI), дивидендной отсечки и макс. ATR%', () => {
    const ds = createTestMarketDataset({ sessionsCount: 60 });
    const d55 = ds.allDates[55];

    // 1. Завысим RVI выше порога
    ds.barBySecidDate.get('RVI')!.set(d55, makeBar(d55, 55.0, { turnoverRub: 0 }));
    const resRvi = evaluateSignalsWithStats(
      ds,
      'H2',
      { lookbackDays: 20, zScoreThreshold: 1.0, holdingDays: 5, minTurnoverRub: 300_000_000, useRegimeFilter: true, maxRviThreshold: 35 },
      d55
    );
    assert.equal(resRvi.regimeFilteredCount, 1);
    assert.equal(resRvi.signals.length, 0);

    // Сбросим RVI в норму и проверим дивидендную отсечку и фильтр ATR
    ds.barBySecidDate.get('RVI')!.set(d55, makeBar(d55, 20.0, { turnoverRub: 0 }));
    ds.eventsBySecid.set('SBER', [
      { eventType: 'dividend', exDate: ds.allDates[56], valueNumeric: 33.3, description: 'Дивиденд Сбера' },
    ]);

    const resDivAtr = evaluateSignalsWithStats(
      ds,
      'H2',
      {
        lookbackDays: 20,
        zScoreThreshold: 1.0,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        skipDividendCutoffDays: 3,
        maxAtrPct: 0.2, // жёсткий потолок ATR
      },
      d55
    );
    assert.ok(resDivAtr.dividendFilteredCount >= 1);
    assert.ok(resDivAtr.atrFilteredCount >= 1);
    assert.equal(resDivAtr.signals.length, 0);
  });
});
