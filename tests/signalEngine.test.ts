/**
 * @file Модульные тесты движка генерации сигналов H1–H7, ATR, оборота,
 * фильтрации по ставке ЦБ РФ, индексу RVI, дивидендной отсечке и PIT-ограничению (src/engine/signalEngine.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAtrPct,
  getAvgTurnover,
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

  it('считает ликвидность только по валидным барам и не подменяет отсутствующий оборот нейтральным значением', () => {
    const ds = createTestMarketDataset({ sessionsCount: 60 });
    const bars = ds.barsBySecid.get('SBER')!;
    const expectedValid = bars.slice(40, 60).filter((bar) => bar.isValid);
    const expectedAvg = expectedValid.reduce((sum, bar) => sum + bar.turnoverRub, 0) / expectedValid.length;
    bars[45].isValid = false;
    assert.equal(getAvgTurnover(bars, 59, 20),
      bars.slice(40, 60).filter((bar) => bar.isValid)
        .reduce((sum, bar) => sum + bar.turnoverRub, 0) /
      bars.slice(40, 60).filter((bar) => bar.isValid).length);
    assert.ok(expectedAvg > 0);

    const historical = bars.slice(19, 59);
    for (const bar of historical) bar.isValid = false;
    assert.equal(getTurnoverRatio40d(bars, 59), 0);
    bars[59].isValid = false;
    assert.equal(getTurnoverRatio40d(bars, 59), 0);
    assert.equal(getAvgTurnover(bars, 59, 20), 0);
  });

  it('возвращает полную воронку отсева для стратегии H2', () => {
    const ds = createTestMarketDataset({ sessionsCount: 60 });
    const result = evaluateSignalsWithStats(
      ds,
      'H2',
      { lookbackDays: 20, zScoreThreshold: 1.8, holdingDays: 5, minTurnoverRub: 500_000_000 },
      ds.allDates[55]
    );
    assert.ok(result.candidateCount > 0);
    assert.ok(result.validDataCount >= 0);
    assert.ok(result.insufficientHistoryCount >= 0);
    assert.ok(result.liquidityFilteredCount >= 0);
    assert.ok(result.dividendFilteredCount >= 0);
    assert.ok(result.atrFilteredCount >= 0);
    assert.ok(result.modelDataFilteredCount >= 0);
    assert.ok(result.zScoreEvaluatedCount >= result.thresholdPassedCount);
    assert.equal(result.thresholdPassedCount, result.signals.length);
  });

  it('генерирует сигнал H1 с учётом теоретического carry по ключевой ставке ЦБ РФ', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280 + Math.sin(idx * 0.5) * 1.2, { turnoverRub: 10_000_000_000 }),
        'SBRF-FUT': (idx, d) => {
          const spot = 280 + Math.sin(idx * 0.5) * 1.2;
          const basisPct = idx === 55 ? 0.085 : 0.02 + Math.sin(idx * 0.6) * 0.002;
          const bar = makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
          bar.contractSecid = 'SBRFH4';
          return bar;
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
    const h1Evaluation = evaluateSignalsWithStats(ds, 'H1', { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 }, sigDate);
    assert.ok(h1Evaluation.diagnosticObservations.some((item) => item.secid === 'SBER' && item.pairSecid === 'SBRF-FUT' && item.transform === 'absolute'));

    // Legacy continuous futures bars without an exact quarterly ID must be
    // excluded and reported separately from generic insufficient history.
    for (const bar of ds.barsBySecid.get('SBRF-FUT') ?? []) bar.contractSecid = null;
    const rejected = evaluateSignalsWithStats(
      ds,
      'H1',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 },
      sigDate
    );
    assert.equal(rejected.signals.some((signal) => signal.pairSecid === 'SBRF-FUT'), false);
    assert.ok(rejected.contractProvenanceFilteredCount > 0);
  });

  it('не подменяет отсутствующие секторные данные нулевой доходностью', () => {
    const ds = createTestMarketDataset({ sessionsCount: 60 });
    for (const secid of [...ds.barBySecidDate.keys()]) {
      if (secid.startsWith('MOEX') || secid === 'IMOEX') ds.barBySecidDate.delete(secid);
    }
    const result = evaluateSignalsWithStats(
      ds,
      'H2',
      {
        lookbackDays: 20,
        zScoreThreshold: 1.5,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        benchmarkMode: 'sector_index',
      },
      ds.allDates[55]
    );
    assert.ok(result.modelDataFilteredCount > 0);
    assert.equal(result.zScoreEvaluatedCount, 0);
    assert.equal(result.signals.length, 0);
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
    assert.equal(longSber.paramsSnapshot.sectorClassificationPIT, false);
    assert.equal(longSber.paramsSnapshot.historicalMarketCapWeightsAvailable, false);
    assert.ok(longSber.riskNotes.some((note) => note.includes('не Point-in-Time')));
    const h2Evaluation = evaluateSignalsWithStats(ds, 'H2', { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, benchmarkMode: 'equal_weight_basket', allowShort: true }, ds.allDates[55]);
    assert.ok(h2Evaluation.diagnosticObservations.some((item) => item.secid === 'SBER' && item.strategyCode === 'H2'));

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
    // Contradictory PIT row: the effective date is earlier, but publication is after the signal date.
    // It must not be visible to the historical signal.
    pitList.push({
      secid: 'LKOH',
      reportPeriod: '2025-Q2-FUTURE-PUBLICATION',
      standard: 'МСФО',
      publicationDate: futureDate,
      effectiveTradeDate: ds.allDates[45],
      isRestatement: false,
      pe: 2.0,
      evEbitda: 1.0,
      pb: 0.5,
      evSales: 0.3,
      fcfYield: 20,
      debtEbitda: 0.1,
      roe: 30,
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
    const h3Evaluation = evaluateSignalsWithStats(ds, 'H3', { lookbackDays: 25, zScoreThreshold: 1.4, holdingDays: 5, minTurnoverRub: 300_000_000, factorCode: 'AUTO_EXPORT' }, sigDate);
    assert.ok(h3Evaluation.diagnosticObservations.some((item) => item.secid === 'LKOH' && item.strategyCode === 'H3'));

    const h4Default = evaluateSignalsWithStats(
      ds,
      'H4',
      { lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    assert.equal(h4Default.signals.some((signal) => signal.secid === 'LKOH'), false);
    assert.ok(h4Default.modelDataFilteredCount > 0, 'unversioned PIT candidates must be explicitly filtered by default');

    const h4 = evaluateSignalsForDate(
      ds,
      'H4',
      {
        allowUnverifiedPitResearch: true, lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    const lkohH4 = h4.find((s) => s.secid === 'LKOH');
    assert.ok(lkohH4);
    assert.equal(lkohH4.direction, 'Long');
    assert.equal(lkohH4.paramsSnapshot.pitDateSemantics, 'SMARTLAB_REPORT_DATE_UNVERIFIED');
    assert.equal(lkohH4.paramsSnapshot.pitSourceVersioned, false);
    const h4Evaluation = evaluateSignalsWithStats(ds, 'H4', { allowUnverifiedPitResearch: true, lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 }, sigDate);
    assert.ok(h4Evaluation.diagnosticObservations.some((item) => item.secid === 'LKOH' && item.strategyCode === 'H4'));
    assert.equal(lkohH4.paramsSnapshot.strictPitVerified, false);
    assert.equal(lkohH4.paramsSnapshot.epsAssumedUnchangedSinceReport, true);
    assert.equal(lkohH4.paramsSnapshot.pitReportingFrequency, 'nine_month');
    assert.ok(typeof lkohH4.paramsSnapshot.pitSnapshotsAfterDeduplication === 'number');
    assert.ok(lkohH4.riskNotes.some((note) => note.includes('Дата «Дата отчёта» не подтверждает момент публичного раскрытия')));
    assert.ok(lkohH4.riskNotes.some((note) => note.includes('строгий PIT не подтверждён')));
    assert.ok(lkohH4.riskNotes.some((note) => note.includes('неизменной EPS')));
    // Будущий PIT-снимок не должен протекать в сигнал на sigDate
    assert.notEqual(lkohH4.paramsSnapshot.pitPeriod, '2025-Q1-FUTURE');

    // Если последний актуальный PIT-отчёт убыточный (pe <= 0), H4 не должен генерировать Long-сигнал
    pitList.push({
      secid: 'LKOH',
      reportPeriod: '2025-LOSS',
      standard: 'МСФО',
      publicationDate: ds.allDates[49],
      effectiveTradeDate: ds.allDates[50],
      isRestatement: false,
      pe: -1.5,
      evEbitda: 0,
      pb: 1.0,
      evSales: 0.8,
      fcfYield: 12,
      debtEbitda: 0.5,
      roe: -10,
    });
    pitList.sort((a, b) => a.effectiveTradeDate.localeCompare(b.effectiveTradeDate));
    const h4Loss = evaluateSignalsForDate(
      ds,
      'H4',
      {
        allowUnverifiedPitResearch: true, lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    assert.equal(h4Loss.some((s) => s.secid === 'LKOH'), false);
  });


  it('исключает невалидные исторические бары акции, сырьевого фактора и FX из H3', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        LKOH: (idx, d) => {
          const base = 7200 + Math.sin(idx * 0.35) * 40;
          const px = idx === 53 ? 6500 : idx === 54 ? 5800 : idx === 55 ? 5100 : base;
          return makeBar(d, px, { turnoverRub: 7_500_000_000 });
        },
        BRENT: (idx, d) => makeBar(d, 80 + Math.sin(idx * 0.35) * 0.9, { turnoverRub: 0 }),
        USDRUB: (idx, d) => makeBar(d, 90 + Math.sin(idx * 0.35) * 0.6, { turnoverRub: 0 }),
      },
    });
    const sigDate = ds.allDates[55];
    const params = {
      lookbackDays: 25,
      zScoreThreshold: 1.4,
      holdingDays: 5,
      minTurnoverRub: 300_000_000,
      factorCode: 'AUTO_EXPORT',
    };

    const invalidate = (secid: string, predicate: (index: number) => boolean) => {
      (ds.barsBySecid.get(secid) ?? []).forEach((bar, index) => {
        if (predicate(index)) bar.isValid = false;
      });
    };

    invalidate('BRENT', () => true);
    let result = evaluateSignalsWithStats(ds, 'H3', params, sigDate);
    assert.equal(result.signals.some((signal) => signal.secid === 'LKOH'), false);
    assert.ok(result.modelDataFilteredCount > 0);

    (ds.barsBySecid.get('BRENT') ?? []).forEach((bar) => { bar.isValid = true; });
    invalidate('USDRUB', () => true);
    result = evaluateSignalsWithStats(ds, 'H3', params, sigDate);
    assert.equal(result.signals.some((signal) => signal.secid === 'LKOH'), false);
    assert.ok(result.modelDataFilteredCount > 0);

    (ds.barsBySecid.get('USDRUB') ?? []).forEach((bar) => { bar.isValid = true; });
    invalidate('LKOH', (index) => index < 55);
    result = evaluateSignalsWithStats(ds, 'H3', params, sigDate);
    assert.equal(result.signals.some((signal) => signal.secid === 'LKOH'), false);
    assert.ok(result.modelDataFilteredCount > 0);
  });

  it('генерирует сигналы H5, H6 и H7 (парный спред с режимами all и ord_pref)', () => {
    const commonWalk: number[] = [];
    const stationarySpread: number[] = [];
    let randomState = 20261204;
    const noise = () => {
      randomState = (1664525 * randomState + 1013904223) >>> 0;
      return (randomState / 0x100000000 - 0.5) * 2;
    };
    let walk = 0;
    let spread = 0;
    for (let idx = 0; idx < 60; idx++) {
      walk += noise() * 0.025;
      spread = 0.62 * spread + noise() * 0.012;
      commonWalk.push(walk);
      stationarySpread.push(spread);
    }
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => {
          // Common I(1)-like component plus stationary spread; current shock tests entry Z-score.
          const div = idx === 55 ? -20 : 0;
          const turn = idx >= 54 ? 10_000_000_000 * 3.0 : 10_000_000_000;
          return makeBar(d, 280 * Math.exp(1.4 * commonWalk[idx] + stationarySpread[idx]) + div, { turnoverRub: turn });
        },
        SBERP: (idx, d) => {
          return makeBar(d, 278 * Math.exp(commonWalk[idx]), { turnoverRub: 3_500_000_000 });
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
    const h5Evaluation = evaluateSignalsWithStats(ds, 'H5', { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, bbPeriod: 20, bbStdDev: 1.5 }, d55);
    assert.ok(h5Evaluation.diagnosticObservations.some((item) => item.secid === 'SBER' && item.strategyCode === 'H5'));

    const h6 = evaluateSignalsForDate(
      ds,
      'H6',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, turnoverRatioThreshold: 1.5 },
      d55
    );
    const h6Sber = h6.find((s) => s.secid === 'SBER');
    assert.ok(h6Sber);
    assert.equal(h6Sber.paramsSnapshot.consecutiveDays, 2);
    const h6ThreeDay = evaluateSignalsForDate(
      ds,
      'H6',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, turnoverRatioThreshold: 1.5, consecutiveDays: 3 },
      d55
    );
    assert.equal(h6ThreeDay.some((s) => s.secid === 'SBER'), false,
      'H6 must require the configured number of consecutive high-turnover sessions');
    const h6Evaluation = evaluateSignalsWithStats(ds, 'H6', { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, turnoverRatioThreshold: 1.5 }, d55);
    assert.ok(h6Evaluation.diagnosticObservations.some((item) => item.secid === 'SBER' && item.transform === 'distance_from_one'));

    const h7All = evaluateSignalsForDate(
      ds,
      'H7',
      { lookbackDays: 55, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, pairUniverse: 'all' },
      d55
    );
    const sberPair = h7All.find((s) => s.secid === 'SBER' && s.pairSecid === 'SBERP');
    assert.ok(sberPair);
    assert.ok(sberPair.hedgeRatio !== null && sberPair.hedgeRatio! >= 0.55 && sberPair.hedgeRatio! <= 1.65);
    assert.equal(sberPair.paramsSnapshot.hedgeRatioMethod, 'rolling_level_ols_with_engle_granger_adf');
    assert.equal(sberPair.paramsSnapshot.cointegrationValidated, true);
    const h7Evaluation = evaluateSignalsWithStats(ds, 'H7', { lookbackDays: 55, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, pairUniverse: 'all' }, d55);
    assert.ok(h7Evaluation.diagnosticObservations.some((item) => item.secid === 'SBER' && item.pairSecid === 'SBERP' && item.strategyCode === 'H7'));

    const h7OrdPref = evaluateSignalsForDate(
      ds,
      'H7',
      { lookbackDays: 55, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, pairUniverse: 'ord_pref' },
      d55
    );
    assert.equal(h7OrdPref.some((s) => s.secid === 'LKOH'), false);
  });


  it('отсекает H2/H3 наблюдения, если внутри расчётного окна пропущена сессия', () => {
    const h2ds = createTestMarketDataset({ sessionsCount: 60 });
    const sberBars = h2ds.barsBySecid.get('SBER')!;
    const removedSber = sberBars.splice(53, 1)[0];
    h2ds.barBySecidDate.get('SBER')!.delete(removedSber.tradeDate);
    const sberIndex = h2ds.barIdxMapBySecid.get('SBER')!;
    sberIndex.clear();
    sberBars.forEach((bar, index) => sberIndex.set(bar.tradeDate, index));
    const h2 = evaluateSignalsWithStats(
      h2ds, 'H2',
      { lookbackDays: 20, zScoreThreshold: 1.0, holdingDays: 5, minTurnoverRub: 300_000_000, benchmarkMode: 'sector_index' },
      h2ds.allDates[55]
    );
    assert.equal(h2.signals.some((signal) => signal.secid === 'SBER'), false);
    assert.ok(h2.temporalGapFilteredCount > 0);

    const h3ds = createTestMarketDataset({ sessionsCount: 60 });
    const brentBars = h3ds.barsBySecid.get('BRENT')!;
    const removedBrent = brentBars.splice(53, 1)[0];
    h3ds.barBySecidDate.get('BRENT')!.delete(removedBrent.tradeDate);
    const brentIndex = h3ds.barIdxMapBySecid.get('BRENT')!;
    brentIndex.clear();
    brentBars.forEach((bar, index) => brentIndex.set(bar.tradeDate, index));
    const h3 = evaluateSignalsWithStats(
      h3ds, 'H3',
      { lookbackDays: 20, zScoreThreshold: 1.0, holdingDays: 5, minTurnoverRub: 300_000_000, factorCode: 'BRENT' },
      h3ds.allDates[55]
    );
    assert.equal(h3.signals.some((signal) => signal.secid === 'LKOH'), false);
    assert.ok(h3.temporalGapFilteredCount > 0);

    const fxDs = createTestMarketDataset({ sessionsCount: 60 });
    const fxBars = fxDs.barsBySecid.get('USDRUB')!;
    const removedFx = fxBars.splice(55, 1)[0];
    fxDs.barBySecidDate.get('USDRUB')!.delete(removedFx.tradeDate);
    const fxIndex = fxDs.barIdxMapBySecid.get('USDRUB')!;
    fxIndex.clear();
    fxBars.forEach((bar, index) => fxIndex.set(bar.tradeDate, index));
    const staleFx = evaluateSignalsWithStats(
      fxDs, 'H3',
      { lookbackDays: 20, zScoreThreshold: 1.0, holdingDays: 5, minTurnoverRub: 300_000_000, factorCode: 'BRENT' },
      fxDs.allDates[55]
    );
    assert.equal(staleFx.signals.some((signal) => signal.secid === 'LKOH'), false);
    assert.ok(staleFx.staleFxObservationCount > 0);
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
      { eventType: 'dividend', exDate: ds.allDates[56], announcementDate: ds.allDates[54], valueNumeric: 33.3, currency: 'RUB', description: 'Дивиденд Сбера' },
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

    // Событие, объявленное только после исторической даты сигнала, не должно влиять на PIT-фильтр.
    ds.eventsBySecid.set('SBER', [
      { eventType: 'dividend', exDate: ds.allDates[56], announcementDate: ds.allDates[56], valueNumeric: 33.3, currency: 'RUB', description: 'Позднее объявленный дивиденд' },
    ]);
    const resFutureAnnouncement = evaluateSignalsWithStats(
      ds,
      'H2',
      { lookbackDays: 20, zScoreThreshold: 1.0, holdingDays: 5, minTurnoverRub: 300_000_000, skipDividendCutoffDays: 3 },
      d55
    );
    assert.equal(resFutureAnnouncement.dividendFilteredCount, 0);
  });

  it('обрабатывает Net Cash в H4 (EV/EBITDA < 0 при нулевом долге), отсекает отрицательную EBITDA и устаревшие отчёты > 550 дн.', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        LKOH: (idx, d) => {
          let px = 7200 + Math.sin(idx * 0.35) * 40;
          if (idx === 53) px = 6500;
          if (idx === 54) px = 5800;
          if (idx === 55) px = 5100;
          return makeBar(d, px, { turnoverRub: 7_500_000_000 });
        },
      },
    });
    const sigDate = ds.allDates[55];

    // 1. Net Cash (EV/EBITDA < 0, debtEbitda <= 0) + хронологически более свежий период 2024Y,
    // даже если у 2022Y effectiveTradeDate на 1 день позже (как у SNGS на Smart-Lab)
    ds.pitBySecid.set('LKOH', [
      {
        secid: 'LKOH',
        reportPeriod: '2024Y',
        standard: 'МСФО',
        publicationDate: ds.allDates[15],
        effectiveTradeDate: ds.allDates[16],
        isRestatement: false,
        pe: 6.1,
        evEbitda: -1.4,
        pb: 0.9,
        evSales: 0.4,
        fcfYield: 14.0,
        debtEbitda: -0.35,
        roe: 16.0,
      },
      {
        secid: 'LKOH',
        reportPeriod: '2022Y',
        standard: 'МСФО',
        publicationDate: ds.allDates[18],
        effectiveTradeDate: ds.allDates[19],
        isRestatement: false,
        pe: 8.5,
        evEbitda: 4.0,
        pb: 1.5,
        evSales: 1.0,
        fcfYield: 6.0,
        debtEbitda: 1.1,
        roe: 12.0,
      },
    ]);

    const netCashH4 = evaluateSignalsForDate(
      ds,
      'H4',
      {
        allowUnverifiedPitResearch: true, lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    const lkohNetCash = netCashH4.find((s) => s.secid === 'LKOH');
    assert.ok(lkohNetCash);
    assert.equal(lkohNetCash.paramsSnapshot.pitPeriod, '2024Y');
    assert.ok(lkohNetCash.riskNotes.some((n) => n.includes('Net Cash')));

    // 2. Отрицательная EBITDA (evEbitda < 0, debtEbitda > 0) -> исключается
    ds.pitBySecid.set('LKOH', [
      {
        secid: 'LKOH',
        reportPeriod: '2024Y',
        standard: 'МСФО',
        publicationDate: ds.allDates[15],
        effectiveTradeDate: ds.allDates[16],
        isRestatement: false,
        pe: 6.1,
        evEbitda: -3.2,
        pb: 0.9,
        evSales: 0.4,
        fcfYield: 14.0,
        debtEbitda: 2.1,
        roe: 16.0,
      },
    ]);
    const negEbitdaH4 = evaluateSignalsForDate(
      ds,
      'H4',
      {
        allowUnverifiedPitResearch: true, lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    assert.equal(negEbitdaH4.some((s) => s.secid === 'LKOH'), false);

    // 3. Устаревший отчёт > 550 дней до sigDate -> исключается
    ds.pitBySecid.set('LKOH', [
      {
        secid: 'LKOH',
        reportPeriod: '2021Y',
        standard: 'МСФО',
        publicationDate: '2022-04-28',
        effectiveTradeDate: '2022-04-29',
        isRestatement: false,
        pe: 5.5,
        evEbitda: 2.1,
        pb: 0.8,
        evSales: 0.5,
        fcfYield: 15.0,
        debtEbitda: 0.2,
        roe: 20.0,
      },
    ]);
    const staleH4 = evaluateSignalsForDate(
      ds,
      'H4',
      {
        allowUnverifiedPitResearch: true, lookbackDays: 25, zScoreThreshold: 1.2, holdingDays: 10, minTurnoverRub: 300_000_000 },
      sigDate
    );
    assert.equal(staleH4.some((s) => s.secid === 'LKOH'), false);
  });

  it('поддерживает turnover_weighted_basket в H2 с обратной совместимостью алиаса cap_weight_basket', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => {
          let px = 280 + Math.sin(idx * 0.3) * 1.5;
          if (idx === 53) px *= 0.97;
          if (idx === 54) px *= 0.94;
          if (idx === 55) px *= 0.90;
          return makeBar(d, px, { turnoverRub: 10_000_000_000 });
        },
        SBERP: (idx, d) => makeBar(d, 278 + Math.sin(idx * 0.3) * 1.5, { turnoverRub: 3_500_000_000 }),
        VTBR: (idx, d) => makeBar(d, 85 + Math.sin(idx * 0.3) * 0.4, { turnoverRub: 4_000_000_000 }),
      },
    });
    const sigDate = ds.allDates[55];
    const sigNew = evaluateSignalsForDate(
      ds,
      'H2',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, benchmarkMode: 'turnover_weighted_basket' },
      sigDate
    );
    const sigLegacy = evaluateSignalsForDate(
      ds,
      'H2',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000, benchmarkMode: 'cap_weight_basket' },
      sigDate
    );
    assert.ok(sigNew.some((s) => s.secid === 'SBER' && s.direction === 'Long'));
    assert.equal(sigNew.length, sigLegacy.length);
    assert.equal(sigNew[0].deviationValue, sigLegacy[0].deviationValue);
  });

  it('соблюдает allowShort=false в H1 и учитывает PIT-известные дивиденды в fairBasisPct без ложных скачков', () => {
    // 1. Отрицательный Z-score в H1 (Reverse Cash & Carry) допускается при allowShort=true и блокируется при allowShort=false
    const revDs = createTestMarketDataset({
      sessionsCount: 60,
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280 + Math.sin(idx * 0.5) * 1.2, { turnoverRub: 10_000_000_000 }),
        'SBRF-FUT': (idx, d) => {
          const spot = 280 + Math.sin(idx * 0.5) * 1.2;
          const basisPct = idx === 55 ? -0.055 : 0.02 + Math.sin(idx * 0.6) * 0.002;
          const bar = makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
          bar.contractSecid = 'SBRFH4';
          return bar;
        },
      },
    });
    const revDate = revDs.allDates[55];
    const allowed = evaluateSignalsForDate(
      revDs,
      'H1',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 4, minTurnoverRub: 300_000_000, allowShort: true },
      revDate
    );
    assert.ok(allowed.some((s) => s.secid === 'SBER' && s.deviationValue < -1.5));

    const cashAndCarryOnly = evaluateSignalsForDate(
      revDs,
      'H1',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 4, minTurnoverRub: 300_000_000, allowShort: false },
      revDate
    );
    assert.equal(cashAndCarryOnly.some((s) => s.secid === 'SBER'), false);

    // 2. PIT-известный будущий дивиденд снижает fairBasisPct в H1 на всём окне расчёта
    const divDs = createTestMarketDataset({
      startDate: '2024-02-15',
      sessionsCount: 70,
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280 + Math.sin(idx * 0.4) * 1.0, { turnoverRub: 10_000_000_000 }),
        'SBRF-FUT': (idx, d) => {
          const spot = 280 + Math.sin(idx * 0.4) * 1.0;
          // Рынок торгует с дисконтом -5% из-за дивиденда 20 ₽; на 55-й день базис расширяется до -1.5%
          const basisPct = idx === 55 ? -0.015 : -0.05 + Math.sin(idx * 0.6) * 0.002;
          const bar = makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
          bar.contractSecid = 'SBRFM4';
          return bar;
        },
      },
    });
    const d55 = divDs.allDates[55];
    divDs.eventsBySecid.set('SBER', [
      {
        eventType: 'dividend',
        exDate: '2024-06-03',
        announcementDate: divDs.allDates[0],
        valueNumeric: 20,
        currency: 'RUB',
        description: 'Объявленный дивиденд SBER',
      },
    ]);
    const divSigs = evaluateSignalsForDate(
      divDs,
      'H1',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 4, minTurnoverRub: 300_000_000, allowShort: false },
      d55
    );
    const divHit = divSigs.find((s) => s.secid === 'SBER');
    assert.ok(divHit);
    assert.equal(divHit.paramsSnapshot.knownForwardDividendsCount, 1);
    assert.ok(Number(divHit.paramsSnapshot.pvDividendPct) > 5);
    assert.ok(Number(divHit.paramsSnapshot.dividendAdjustedFairBasisPct) < 0);

    // 3. Если дивиденд появился внутри окна (на d55) и сдвинул fairBasis >1%, H1 не выдаёт ложный Z-скачок
    divDs.eventsBySecid.set('SBER', [
      {
        eventType: 'dividend',
        exDate: '2024-06-03',
        announcementDate: d55,
        valueNumeric: 20,
        currency: 'RUB',
        description: 'Только что объявленный дивиденд SBER',
      },
    ]);
    // Пусть на d55 фактический базис полностью справедлив (-4.9%), без реального расширения
    const barSpot55 = divDs.barBySecidDate.get('SBER')!.get(d55)!;
    const futBars = divDs.barsBySecid.get('SBRF-FUT')!;
    futBars[55] = makeBar(d55, barSpot55.adjClose * 100 * 0.951, { turnoverRub: 4_000_000_000 });
    futBars[55].contractSecid = 'SBRFM4';
    divDs.barBySecidDate.get('SBRF-FUT')!.set(d55, futBars[55]);

    const stepStats = evaluateSignalsWithStats(
      divDs,
      'H1',
      { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 4, minTurnoverRub: 300_000_000, allowShort: false },
      d55
    );
    assert.equal(stepStats.signals.some((s) => s.secid === 'SBER'), false);
    assert.ok(stepStats.insufficientHistoryCount > 0);
  });
});
