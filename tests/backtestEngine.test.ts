/**
 * @file Модульные тесты движка бэктестинга, Purge/Embargo, Stop/Take,
 * динамической ставки ЦБ РФ и 2D Grid-Search оптимизатора (src/engine/backtestEngine.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateDeflatedSharpeRatio,
  computeBlockSignFlipPValue,
  expectedMaxSharpeZ,
  estimateEffectiveSampleSize,
  computeSlippageBpsPerSide,
  hashBacktestParams,
  hashBacktestParamsLegacy,
  resolveEffectiveFundingRatePct,
  runBacktestOnDataset,
  recommendBacktestStatus,
  runCanonicalBacktestTrades,
  runGridSearchOptimization,
  selectBestGridSearchCell,
} from '../src/engine/backtestEngine.ts';
import { getNextQuarterlyFortsExpiry } from '../src/engine/moexCalendar.ts';
import { runPortfolioSimulation } from '../src/engine/portfolioSimulator.ts';
import { evaluateSignalsWithStats } from '../src/engine/signalEngine.ts';
import type { BacktestRequest, GridSearchCell } from '../src/types/quant.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

describe('Движок бэктестинга и оптимизатор сетки (backtestEngine)', () => {
  it('рассчитывает DSR с согласованной стандартной ошибкой Sharpe и числом испытаний', () => {
    assert.equal(expectedMaxSharpeZ(1), 0);
    assert.ok(expectedMaxSharpeZ(36) > expectedMaxSharpeZ(6));
    const one = calculateDeflatedSharpeRatio(0.08, 0, 3, 100, 1);
    const six = calculateDeflatedSharpeRatio(0.08, 0, 3, 100, 6);
    const thirtySix = calculateDeflatedSharpeRatio(0.08, 0, 3, 100, 36);
    assert.ok(one > six && six > thirtySix);
    assert.ok(Math.abs(calculateDeflatedSharpeRatio(0, 0, 3, 100, 1) - 0.5) < 1e-5);
    assert.equal(calculateDeflatedSharpeRatio(1, 10, 1, 100, 6), 0);
  });


  it('оценивает эффективный размер выборки по календарному дневному ряду с HAC-коррекцией', () => {
    const sparseCalendarReturns = Array.from({ length: 100 }, (_, i) => (i % 10 === 0 ? 0.01 : 0));
    assert.equal(estimateEffectiveSampleSize(sparseCalendarReturns, 2), 100,
      'нулевые дни без позиции остаются валидными календарными наблюдениями');

    const positivelyAutocorrelated: number[] = [];
    let previous = 0;
    for (let i = 0; i < 100; i++) {
      previous = 0.85 * previous + Math.sin(i * 1.7);
      positivelyAutocorrelated.push(previous);
    }
    assert.ok(estimateEffectiveSampleSize(positivelyAutocorrelated, 5) < 100,
      'положительная автокорреляция должна уменьшать эффективный размер выборки');
    assert.equal(estimateEffectiveSampleSize([1, -1, 1, -1, 1, -1], 2), 6,
      'отрицательная автокорреляция не должна искусственно увеличивать N_eff');
    assert.equal(estimateEffectiveSampleSize([1, Number.NaN, 2, 3], 2), 0);
  });

  it('воспроизводит блочный sign-flip тест и валидирует входной ряд', () => {
    const returns = Array.from({ length: 120 }, (_, i) =>
      0.001 + Math.sin(i * 0.7) * 0.002 + Math.cos(i * 0.13) * 0.001
    );
    const first = computeBlockSignFlipPValue(returns, 5, 12345, 999);
    assert.equal(computeBlockSignFlipPValue(returns, 5, 12345, 999), first);
    assert.ok(first >= 0 && first <= 1);
    assert.equal(computeBlockSignFlipPValue([1, Number.NaN], 2, 1), 1);
  });

  it('не присваивает Promising без минимального размера выборки', () => {
    const checklist = {
      positiveNetExpectancy: true,
      sufficientTrades: false,
      positiveOosResult: true,
      noSingleTickerDependency: true,
      noSingleYearDependency: true,
      survivesCostStress: true,
      survivesBestTradeRemoval: true,
      noOverfittingGap: true,
    };
    assert.equal(recommendBacktestStatus(false, 39, checklist), 'Research',
      'семь остальных критериев не могут компенсировать недостаток сделок');
    assert.equal(recommendBacktestStatus(false, 40, { ...checklist, sufficientTrades: true }), 'Promising');
    assert.equal(recommendBacktestStatus(false, 14, { ...checklist, sufficientTrades: true }), 'Data Blocked');
    assert.equal(recommendBacktestStatus(true, 100, { ...checklist, sufficientTrades: true }), 'Promising',
      'legacy archive status must not override the evidence from a new experiment');
  });

  it('выбирает Grid Search только по TRAIN и не зависит от TEST/OOS-метрик', () => {
    const makeCell = (overrides: Partial<GridSearchCell> = {}): GridSearchCell => ({
      xVal: 1,
      yVal: 5,
      trainSharpe: 1.2,
      testSharpe: 0.1,
      trainNetReturnPct: 4,
      testNetReturnPct: -10,
      trainTradesCount: 16,
      testTradesCount: 2,
      totalTradesCount: 18,
      trainStopLossExits: 0,
      trainTakeProfitExits: 0,
      testStopLossExits: 0,
      testTakeProfitExits: 0,
      testWinRatePct: 20,
      testMaxDrawdownPct: -30,
      oosRatio: 0.08,
      isOverfit: true,
      isBest: false,
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 },
      ...overrides,
    });

    const lowerTrain = makeCell({ xVal: 2, trainSharpe: 0.7, trainNetReturnPct: 2, trainTradesCount: 20 });
    const higherTrain = makeCell({ xVal: 3, trainSharpe: 1.4, trainNetReturnPct: 5, trainTradesCount: 18 });
    const firstRun = [lowerTrain, higherTrain];
    const selectedFirst = selectBestGridSearchCell(firstRun);
    assert.equal(selectedFirst?.xVal, 3, 'выбор должен следовать TRAIN score');

    const changedTest = [
      makeCell({ xVal: 2, trainSharpe: 0.7, trainNetReturnPct: 2, trainTradesCount: 20, testSharpe: 9, testNetReturnPct: 90, testMaxDrawdownPct: 0, testTradesCount: 500, oosRatio: 9, isOverfit: false }),
      makeCell({ xVal: 3, trainSharpe: 1.4, trainNetReturnPct: 5, trainTradesCount: 18, testSharpe: -9, testNetReturnPct: -90, testMaxDrawdownPct: -99, testTradesCount: 0, oosRatio: -9, isOverfit: true }),
    ];
    const selectedChangedTest = selectBestGridSearchCell(changedTest);
    assert.equal(selectedChangedTest?.xVal, selectedFirst?.xVal, 'перестановка TEST/OOS-метрик не должна менять выбранные параметры');
    assert.equal(changedTest.filter((cell) => cell.isBest).length, 1);
  });

  it('не выбирает Grid Search кандидата при менее чем пяти TRAIN-сделках', () => {
    const sparse = [{
      xVal: 1, yVal: 1, trainSharpe: 10, testSharpe: 100,
      trainNetReturnPct: 100, testNetReturnPct: 100,
      trainTradesCount: 4, testTradesCount: 100,
      totalTradesCount: 104, trainStopLossExits: 0, trainTakeProfitExits: 0,
      testStopLossExits: 0, testTakeProfitExits: 0, testWinRatePct: 100,
      testMaxDrawdownPct: 0, oosRatio: 10, isOverfit: false,
      isBest: false,
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 },
    }] satisfies GridSearchCell[];
    assert.equal(selectBestGridSearchCell(sparse), null);
    assert.equal(sparse[0].isBest, false);
  });

  it('перебирает нативные параметры H5/H6 и действительно активирует ATR Stop-Loss / Take-Profit', () => {
    const ds = createTestMarketDataset({ sessionsCount: 85 });
    const baseRequest: BacktestRequest = {
      strategyCode: 'H5',
      params: {
        lookbackDays: 20,
        zScoreThreshold: 1.8,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        bbPeriod: 20,
        bbStdDev: 2,
      },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[50],
      commissionBuyBps: 3,
      commissionSellBps: 3,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 1.5,
      slippageModel: 'liquidity',
      slippageBps: 3,
    };

    const h5Grid = runGridSearchOptimization(ds, {
      baseRequest,
      xAxis: { key: 'bbPeriod', values: [14, 20] },
      yAxis: { key: 'bbStdDev', values: [1.5, 2] },
    });
    assert.equal(h5Grid.cells.length, 4);
    assert.deepEqual(new Set(h5Grid.cells.map((cell) => cell.params.bbPeriod)), new Set([14, 20]));
    assert.deepEqual(new Set(h5Grid.cells.map((cell) => cell.params.bbStdDev)), new Set([1.5, 2]));

    const h6Grid = runGridSearchOptimization(ds, {
      baseRequest: { ...baseRequest, strategyCode: 'H6' },
      xAxis: { key: 'turnoverRatioThreshold', values: [1.2, 1.5] },
      yAxis: { key: 'consecutiveDays', values: [2, 3] },
    });
    assert.equal(h6Grid.cells.length, 4);
    assert.deepEqual(new Set(h6Grid.cells.map((cell) => cell.params.consecutiveDays)), new Set([2, 3]));

    const exitGrid = runGridSearchOptimization(ds, {
      baseRequest,
      xAxis: { key: 'stopLossValue', values: [1, 2] },
      yAxis: { key: 'takeProfitValue', values: [2, 3] },
    });
    assert.equal(exitGrid.cells.length, 4);
    assert.ok(exitGrid.cells.every((cell) => cell.params.stopLossMode === 'atr'));
    assert.ok(exitGrid.cells.every((cell) => cell.params.takeProfitMode === 'atr'));
    assert.ok(exitGrid.cells.every((cell) =>
      Number.isInteger(cell.trainStopLossExits) && Number.isInteger(cell.trainTakeProfitExits) &&
      Number.isInteger(cell.testStopLossExits) && Number.isInteger(cell.testTakeProfitExits) &&
      cell.trainStopLossExits + cell.trainTakeProfitExits <= cell.trainTradesCount &&
      cell.testStopLossExits + cell.testTakeProfitExits <= cell.testTradesCount
    ));
  });

  it('рассчитывает проскальзывание, ставку фондирования (fixed vs cbr_dynamic) и детерминированный SHA-256 хэш', () => {
    assert.equal(computeSlippageBpsPerSide('fixed', 3.0, 5e8), 3.0);
    assert.equal(computeSlippageBpsPerSide('stress', 3.0, 5e8), 6.0);
    const liqLow = computeSlippageBpsPerSide('liquidity', 3.0, 4e8);
    const liqHigh = computeSlippageBpsPerSide('liquidity', 3.0, 12e9);
    assert.ok(liqLow > liqHigh);

    const ds = createTestMarketDataset({
      keyRateSeries: [
        { date: '2024-01-03', ratePct: 16.0 },
        { date: '2024-03-01', ratePct: 21.0 },
      ],
    });
    assert.equal(resolveEffectiveFundingRatePct(ds, '2024-02-01', 'cbr_dynamic', 18, 2.5), 18.5);
    assert.equal(resolveEffectiveFundingRatePct(ds, '2024-03-15', 'cbr_dynamic', 18, 2.5), 23.5);
    assert.equal(resolveEffectiveFundingRatePct(ds, '2024-03-15', 'fixed', 14.0, 2.5), 14.0);

    const baseReq: BacktestRequest = {
      strategyCode: 'H2',
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[Math.floor(ds.allDates.length / 2)],
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      futuresContractFeeRub: 0.55,
      slippageModel: 'liquidity',
      slippageBps: 3.0,
    };
    const h1 = hashBacktestParams(baseReq);
    const h2 = hashBacktestParams({ ...baseReq });
    const h3 = hashBacktestParams({ ...baseReq, slippageBps: 4.5 });
    assert.equal(h1.length, 14);
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
    assert.equal(
      hashBacktestParamsLegacy(baseReq),
      hashBacktestParamsLegacy({ ...baseReq, multipleTestingTrials: 12, commissionStressMaxBps: 40 }),
      'legacy hash must remain compatible with experiments created before result options were added'
    );

    const effectiveDefaults = hashBacktestParams({
      ...baseReq,
      multipleTestingTrials: 1,
      commissionStressMaxBps: 15,
      commissionStressStepBps: 2.5,
      marketImpactCoefficientBps: 10,
    });
    assert.equal(effectiveDefaults, h1, 'omitted options must hash like their effective defaults');
    assert.equal(hashBacktestParams({ ...baseReq, multipleTestingTrials: Number.NaN }), h1);
    assert.equal(hashBacktestParams({ ...baseReq, multipleTestingTrials: Number.POSITIVE_INFINITY }), h1);

    const resultAffectingOverrides: Partial<BacktestRequest>[] = [
      { multipleTestingTrials: 12 },
      { commissionStressMaxBps: 20 },
      { commissionStressStepBps: 1.0 },
      { initialCapitalRub: 5_000_000 },
      { marketImpactCoefficientBps: 15 },
    ];
    for (const override of resultAffectingOverrides) {
      assert.notEqual(
        hashBacktestParams({ ...baseReq, ...override }),
        h1,
        `result-affecting option must change paramsHash: ${Object.keys(override)[0]}`
      );
    }
  });

  it('строго соблюдает Purge/Embargo на границе TRAIN/TEST и обрабатывает Stop-Loss / Take-Profit', () => {
    const makeDataset = (invalidBarIndex: number | null) => createTestMarketDataset({
      sessionsCount: 110,
      customSeries: {
        SBER: (idx, d) => {
          let close = 280 + Math.sin(idx * 0.35) * 2;
          let open = close;
          let low = close * 0.995;
          let high = close * 1.005;
          // Резкое падение на 32-й и 75-й сессиях для генерации Long-сигнала
          if (idx === 32 || idx === 75) {
            close -= 18;
          }
          // Keep the entry session (33) valid and trigger the stop on the following session (34).
          // The second dataset marks only that exit session invalid.
          if (idx === 34) {
            open = 262;
            low = 250;
            close = 255;
          }
          // После 75-й сессии (76) цена улетает вверх -> срабатывает TAKE_PROFIT
          if (idx === 76) {
            open = 265;
            high = 285;
            close = 280;
          }
          return makeBar(d, close, {
            open, high, low, turnoverRub: 10_000_000_000,
            // The baseline remains valid; the second run invalidates the actual stop-loss bar.
            isValid: idx !== invalidBarIndex,
          });
        },
      },
    });

    const baseline = makeDataset(null);
    const trainEndDate = baseline.allDates[54];
    const req: BacktestRequest = {
      strategyCode: 'H2',
      params: {
        lookbackDays: 20,
        zScoreThreshold: 1.4,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        benchmarkMode: 'equal_weight_basket',
        allowShort: true,
        stopLossMode: 'pct',
        stopLossValue: 2.5,
        takeProfitMode: 'pct',
        takeProfitValue: 3.0,
        volatilitySizing: true,
      },
      dateFrom: baseline.allDates[0],
      dateTo: baseline.allDates[baseline.allDates.length - 1],
      trainEndDate,
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      futuresContractFeeRub: 0.55,
      fundingMode: 'cbr_dynamic',
      fundingRateAnnualPct: 18.0,
      brokerBorrowSpreadPct: 2.5,
      slippageModel: 'liquidity',
      slippageBps: 3.0,
    };

    const baselineTrades = runCanonicalBacktestTrades(baseline, req);
    const stopTrade = baselineTrades.find((trade) => trade.exitReason === 'STOP_LOSS' || trade.exitReason === 'GAP_STOP');
    assert.ok(stopTrade, 'baseline fixture must produce a stop-loss trade');
    const invalidBarIndex = baseline.allDates.indexOf(stopTrade.exitDate);
    assert.ok(invalidBarIndex > 0, 'stop-loss exit must map to a dataset session');
    const ds = makeDataset(invalidBarIndex);
    const res = runBacktestOnDataset(ds, req);
    const invalidRunTrades = runCanonicalBacktestTrades(ds, req);

    assert.ok(res.tradesCount > 0);
    const invalidSessionTrade = invalidRunTrades.find((trade) => trade.signalDate === stopTrade.signalDate);
    assert.ok(invalidSessionTrade, 'the baseline signal must remain present when its exit bar is invalid');
    assert.notEqual(invalidSessionTrade.exitDate, stopTrade.exitDate,
      'an invalid OHLC bar must not trigger a stop-loss exit');
    assert.ok(res.brokerComparison.length >= 8);
    assert.equal(res.costSensitivity.length, 7, 'default commission sensitivity spans 0..15 bps in 2.5 bps steps');
    assert.equal(res.withoutBestTrades.length, 3);
    assert.ok(res.statisticalTests !== undefined);
    assert.equal(
      (res.testTickerBreakdown ?? []).reduce((sum, stat) => sum + stat.tradesCount, 0),
      res.testMetrics.tradesCount,
      'OOS ticker breakdown must contain only TEST trades'
    );

    // Проверка инварианта Purge/Embargo: ни одна TRAIN-сделка не выходит за trainEndDate
    for (const t of res.sampleTrades) {
      if (t.split === 'TRAIN') {
        assert.ok(t.exitDate <= trainEndDate, `Нарушение Purge/Embargo: ${t.exitDate} > ${trainEndDate}`);
      }
    }
  });

  it('изолирует состояние каждого rolling Walk-Forward fold и воспроизводит независимую симуляцию', () => {
    const ds = createTestMarketDataset({ sessionsCount: 500 });
    const req: BacktestRequest = {
      strategyCode: 'H2',
      params: {
        lookbackDays: 20,
        zScoreThreshold: 1.4,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        benchmarkMode: 'equal_weight_basket',
        allowShort: true,
      },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[249],
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      brokerBorrowSpreadPct: 0,
      slippageModel: 'fixed',
      slippageBps: 0,
    };

    const first = runBacktestOnDataset(ds, req).walkForwardFolds ?? [];
    const repeated = runBacktestOnDataset(ds, req).walkForwardFolds ?? [];
    assert.deepEqual(repeated, first, 'результаты фолдов должны быть детерминированными');
    assert.equal(first.length, 2, '500 сессий должны сформировать два rolling fold');

    for (let foldIdx = 0; foldIdx < first.length; foldIdx++) {
      const startIdx = foldIdx * 125;
      const trainEndIdx = startIdx + 249;
      const testStartIdx = trainEndIdx + 1;
      const testEndIdx = Math.min(ds.allDates.length - 1, startIdx + 374);
      const executionEndIdx = Math.min(ds.allDates.length - 1, testEndIdx + req.params.holdingDays + 1);
      const independentTrades = runCanonicalBacktestTrades(ds, {
        ...req,
        dateFrom: ds.allDates[startIdx],
        dateTo: ds.allDates[executionEndIdx],
        trainEndDate: ds.allDates[trainEndIdx],
      });
      const expectedTestTrades = independentTrades.filter(
        (trade) =>
          trade.signalDate >= ds.allDates[testStartIdx] &&
          trade.signalDate <= ds.allDates[testEndIdx] &&
          trade.exitDate <= ds.allDates[testEndIdx]
      );

      assert.ok(expectedTestTrades.length > 0, `fold ${foldIdx + 1} должен содержать тестовые сделки`);
      assert.equal(
        first[foldIdx].tradesCount,
        expectedTestTrades.length,
        `fold ${foldIdx + 1} должен совпадать с независимой симуляцией без состояния предыдущих фолдов`
      );
    }
  });


  it('closes deteriorating H7 mean reversion at the same session in BacktestLab and portfolio simulation', () => {
    const commonWalk: number[] = [];
    const stationarySpread: number[] = [];
    let randomState = 20261213;
    const noise = () => {
      randomState = (1664525 * randomState + 1013904223) >>> 0;
      return (randomState / 0x100000000 - 0.5) * 2;
    };
    let walk = 0;
    let spread = 0;
    for (let idx = 0; idx < 150; idx++) {
      walk += noise() * 0.025;
      spread = 0.3 * spread + noise() * 0.006;
      commonWalk.push(walk);
      stationarySpread.push(spread);
    }
    const ds = createTestMarketDataset({
      sessionsCount: 150,
      customSeries: {
        SBER: (idx, d) => {
          const bump = idx >= 70 && idx % 12 === 0 ? -9 : idx >= 70 && idx % 12 === 1 ? -3 : 0;
          return makeBar(d, 280 * Math.exp(1.4 * commonWalk[idx] + stationarySpread[idx]) + bump, {
            turnoverRub: 10_000_000_000,
          });
        },
        SBERP: (idx, d) => makeBar(d, 278 * Math.exp(commonWalk[idx]), {
          turnoverRub: 3_500_000_000,
        }),
      },
    });
    const params = {
      lookbackDays: 45,
      zScoreThreshold: 1.5,
      holdingDays: 45,
      minTurnoverRub: 300_000_000,
      pairUniverse: 'ord_pref' as const,
    };
    const entrySignal = ds.allDates
      .slice(55, 95)
      .flatMap((date) => evaluateSignalsWithStats(ds, 'H7', params, date).signals)
      .find((signal) =>
        signal.pairSecid !== null &&
        typeof signal.hedgeRatio === 'number' && signal.hedgeRatio > 0 &&
        typeof signal.paramsSnapshot.entryHalfLifeSessions === 'number' &&
        signal.paramsSnapshot.entryHalfLifeSessions > 0
      );
    assert.ok(entrySignal, 'fixture must produce an H7 entry with a valid baseline half-life');

    const entryIdx = ds.allDates.indexOf(entrySignal.signalDate) + 1;
    assert.ok(entryIdx > 0 && entryIdx + 30 < ds.allDates.length,
      'selected H7 entry must leave enough sessions for the deterioration monitor');
    const primaryMap = ds.barBySecidDate.get(entrySignal.secid)!;
    const pairMap = ds.barBySecidDate.get(entrySignal.pairSecid!)!;
    const entryPrimary = primaryMap.get(ds.allDates[entryIdx])!;
    const entryPair = pairMap.get(ds.allDates[entryIdx])!;
    const beta = entrySignal.hedgeRatio!;
    const initialSpread = Math.log(entryPrimary.adjClose) - beta * Math.log(entryPair.adjClose);

    // Keep the signal and its entry baseline intact, then replace only future spread
    // observations with a persistent non-mean-reverting drift.
    for (let idx = entryIdx + 1; idx < ds.allDates.length; idx++) {
      const date = ds.allDates[idx];
      const pairBar = pairMap.get(date);
      assert.ok(pairBar?.isValid && pairBar.adjClose > 0, 'pair leg must remain valid in the synthetic regime');
      const driftedSpread = initialSpread + (idx - entryIdx) * 0.006 +
        Math.sin((idx - entryIdx) * 1.7) * 0.002;
      const primaryPrice = Math.exp(driftedSpread + beta * Math.log(pairBar.adjClose));
      primaryMap.set(date, makeBar(date, primaryPrice, { turnoverRub: 10_000_000_000 }));
    }

    const request: BacktestRequest = {
      strategyCode: 'H7',
      params,
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[54],
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      brokerBorrowSpreadPct: 0,
      slippageModel: 'fixed',
      slippageBps: 0,
    };
    const backtestTrade = runCanonicalBacktestTrades(ds, request).find((trade) =>
      trade.signalDate === entrySignal.signalDate &&
      trade.entryDate === ds.allDates[entryIdx] &&
      trade.secid === entrySignal.secid &&
      trade.pairSecid === entrySignal.pairSecid
    );
    assert.ok(backtestTrade, 'BacktestLab must execute the selected H7 signal');
    assert.equal(backtestTrade.exitReason, 'MEAN_REVERSION_SLOWDOWN',
      'synthetic non-mean-reverting regime must trigger the dedicated H7 exit');

    const h7Meta = ds.strategiesList.find((strategy) => strategy.code === 'H7')!;
    h7Meta.defaultParams = params;
    const portfolio = runPortfolioSimulation(ds, {
      name: 'H7 half-life exit parity',
      initialCapitalRub: 10_000_000,
      positionSizePct: 5,
      maxSingleStockPct: 80,
      maxStrategyPct: 80,
      maxConcurrentPositions: 10,
      maxAdvParticipationPct: 5,
      commissionBps: 0,
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      brokerBorrowSpreadPct: 0,
      slippageBps: 0,
      strategyCodes: ['H7'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });
    const portfolioTrade = portfolio.trades.find((trade) =>
      trade.status === 'CLOSED' &&
      trade.signalDate === entrySignal.signalDate &&
      trade.entryDate === backtestTrade.entryDate &&
      trade.secid === entrySignal.secid &&
      trade.pairSecid === entrySignal.pairSecid
    );
    assert.ok(portfolioTrade, 'portfolio simulator must execute and close the same H7 position');
    assert.equal(portfolioTrade.exitReason, 'MEAN_REVERSION_SLOWDOWN');
    assert.equal(portfolioTrade.exitDate, backtestTrade.exitDate,
      'both engines must confirm deterioration on the same third consecutive session');
    assert.ok(Math.abs(portfolioTrade.exitPrice - backtestTrade.exitPrice) < 1e-8,
      'both engines must execute the slowdown exit at the same primary-leg close');
    assert.ok(Math.abs((portfolioTrade.pairExitPrice ?? 0) - (backtestTrade.pairExitPrice ?? 0)) < 1e-8,
      'both engines must execute the slowdown exit at the same paired-leg close');
  });

  it('рассчитывает парный бэктест H7 и 2D Grid-Search оптимизацию (включая bestCell и isOverfit)', () => {
    const commonWalk: number[] = [];
    const stationarySpread: number[] = [];
    let randomState = 20261204;
    const noise = () => {
      randomState = (1664525 * randomState + 1013904223) >>> 0;
      return (randomState / 0x100000000 - 0.5) * 2;
    };
    let walk = 0;
    let spread = 0;
    for (let idx = 0; idx < 110; idx++) {
      walk += noise() * 0.025;
      spread = 0.3 * spread + noise() * 0.006;
      commonWalk.push(walk);
      stationarySpread.push(spread);
    }
    const ds = createTestMarketDataset({
      sessionsCount: 110,
      customSeries: {
        SBER: (idx, d) => {
          const bump = idx >= 70 && idx % 12 === 0 ? -9 : idx >= 70 && idx % 12 === 1 ? -3 : 0;
          return makeBar(d, 280 * Math.exp(1.4 * commonWalk[idx] + stationarySpread[idx]) + bump, { turnoverRub: 10_000_000_000 });
        },
        SBERP: (idx, d) => makeBar(d, 278 * Math.exp(commonWalk[idx]), { turnoverRub: 3_500_000_000 }),
      },
    });

    const baseReq: BacktestRequest = {
      strategyCode: 'H7',
      params: {
        lookbackDays: 45,
        zScoreThreshold: 1.5,
        holdingDays: 5,
        minTurnoverRub: 300_000_000,
        pairUniverse: 'ord_pref',
      },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[55],
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      futuresContractFeeRub: 0.55,
      fundingMode: 'cbr_dynamic',
      brokerBorrowSpreadPct: 2.5,
      slippageModel: 'liquidity',
      slippageBps: 3.0,
    };

    const h7Bt = runBacktestOnDataset(ds, baseReq);
    assert.ok(h7Bt.tradesCount > 0);

    // Portfolio simulation reads strategy defaults from dataset metadata rather than BacktestRequest.params.
    const h7Meta = ds.strategiesList.find((strategy) => strategy.code === 'H7')!;
    h7Meta.defaultParams = baseReq.params;

    // Compare the same H7 execution in BacktestLab and portfolio simulation:
    // both engines must use the same leg weights, transaction costs and short-leg funding.
    const h7Portfolio = runPortfolioSimulation(ds, {
      name: 'H7 Backtest parity',
      initialCapitalRub: 10_000_000,
      positionSizePct: 10,
      maxSingleStockPct: 80,
      maxStrategyPct: 80,
      maxConcurrentPositions: 10,
      maxAdvParticipationPct: 5,
      commissionBps: 3.0,
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      fundingMode: 'cbr_dynamic',
      brokerBorrowSpreadPct: 2.5,
      skipDividendCutoffDays: 2,
      slippageBps: 3.0,
      strategyCodes: ['H7'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });
    const h7ParityTrade = h7Bt.sampleTrades.find((trade) =>
      h7Portfolio.trades.some((portfolioTrade) =>
        portfolioTrade.status === 'CLOSED' &&
        portfolioTrade.signalDate === trade.signalDate &&
        portfolioTrade.entryDate === trade.entryDate &&
        portfolioTrade.exitDate === trade.exitDate &&
        portfolioTrade.secid === trade.secid &&
        portfolioTrade.pairSecid === trade.pairSecid &&
        portfolioTrade.direction === 'Pair / Spread'
      )
    );
    assert.ok(h7ParityTrade, 'At least one H7 backtest trade must have a matching portfolio execution');
    const h7PortfolioTrade = h7Portfolio.trades.find((trade) =>
      trade.status === 'CLOSED' &&
      trade.signalDate === h7ParityTrade!.signalDate &&
      trade.entryDate === h7ParityTrade!.entryDate &&
      trade.exitDate === h7ParityTrade!.exitDate &&
      trade.secid === h7ParityTrade!.secid &&
      trade.pairSecid === h7ParityTrade!.pairSecid
    )!;
    assert.equal(Math.sign(h7PortfolioTrade.grossPnlRub), Math.sign(h7ParityTrade.grossReturnPct));
    assert.ok(
      Math.abs((h7PortfolioTrade.grossPnlRub / h7PortfolioTrade.notionalRub) * 100 - h7ParityTrade.grossReturnPct) < 0.05,
      'H7 gross PnL must use matching hedge weights in BacktestLab and portfolio execution'
    );
    assert.ok(
      Math.abs(
        (h7PortfolioTrade.commissionRub / h7PortfolioTrade.notionalRub) * 10000 -
        h7ParityTrade.commissionBpsTotal
      ) < 0.1,
      'H7 commissions must be normalized on the same two leg notionals'
    );
    assert.ok(h7PortfolioTrade.fundingCostRub > 0);
    assert.ok(h7ParityTrade.fundingCostBps > 0);

    // If one H7 leg is untradeable on the scheduled expiry, both engines must
    // keep the pair open and close it on the next jointly valid session.
    const baselineH7Trades = runCanonicalBacktestTrades(ds, baseReq);
    const delayedExitCandidate = baselineH7Trades.find((trade) =>
      trade.exitReason === 'HOLDING_EXPIRY' &&
      ds.allDates.indexOf(trade.exitDate) < ds.allDates.length - 1 &&
      h7Portfolio.trades.some((portfolioTrade) =>
        portfolioTrade.status === 'CLOSED' &&
        portfolioTrade.exitReason === 'HOLDING_EXPIRY' &&
        portfolioTrade.signalDate === trade.signalDate &&
        portfolioTrade.entryDate === trade.entryDate &&
        portfolioTrade.secid === trade.secid &&
        portfolioTrade.pairSecid === trade.pairSecid &&
        portfolioTrade.exitDate === trade.exitDate
      )
    );
    assert.ok(delayedExitCandidate, 'H7 fixture must contain a matched scheduled-expiry trade before the final session');

    const plannedExitIdx = ds.allDates.indexOf(delayedExitCandidate.exitDate);
    const missingPairExitBar = ds.barBySecidDate.get(delayedExitCandidate.pairSecid!)?.get(delayedExitCandidate.exitDate);
    assert.ok(missingPairExitBar, 'the selected H7 pair leg must have a bar on scheduled expiry');
    missingPairExitBar.isValid = false;

    const delayedBacktestTrade = runCanonicalBacktestTrades(ds, baseReq).find((trade) =>
      trade.signalDate === delayedExitCandidate.signalDate &&
      trade.entryDate === delayedExitCandidate.entryDate &&
      trade.secid === delayedExitCandidate.secid &&
      trade.pairSecid === delayedExitCandidate.pairSecid
    );
    assert.ok(delayedBacktestTrade, 'BacktestLab must retain the H7 trade after a missing scheduled-exit bar');

    const delayedPortfolio = runPortfolioSimulation(ds, {
      name: 'H7 delayed exit parity',
      initialCapitalRub: 10_000_000,
      positionSizePct: 10,
      maxSingleStockPct: 80,
      maxStrategyPct: 80,
      maxConcurrentPositions: 10,
      maxAdvParticipationPct: 5,
      commissionBps: 3.0,
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      fundingMode: 'cbr_dynamic',
      brokerBorrowSpreadPct: 2.5,
      skipDividendCutoffDays: 2,
      slippageBps: 3.0,
      strategyCodes: ['H7'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });
    const delayedPortfolioTrade = delayedPortfolio.trades.find((trade) =>
      trade.status === 'CLOSED' &&
      trade.signalDate === delayedExitCandidate.signalDate &&
      trade.entryDate === delayedExitCandidate.entryDate &&
      trade.secid === delayedExitCandidate.secid &&
      trade.pairSecid === delayedExitCandidate.pairSecid
    );
    assert.ok(delayedPortfolioTrade, 'Portfolio simulator must close the delayed H7 position when both legs become tradable');

    const nextJointlyValidDate = ds.allDates.slice(plannedExitIdx + 1).find((date) => {
      const spotBar = ds.barBySecidDate.get(delayedExitCandidate.secid)?.get(date);
      const pairBar = ds.barBySecidDate.get(delayedExitCandidate.pairSecid!)?.get(date);
      return Boolean(spotBar?.isValid && pairBar?.isValid);
    });
    assert.ok(nextJointlyValidDate);
    assert.equal(delayedBacktestTrade.exitDate, nextJointlyValidDate);
    assert.equal(delayedPortfolioTrade.exitDate, nextJointlyValidDate);
    assert.equal(delayedBacktestTrade.exitReason, 'HOLDING_EXPIRY');
    assert.equal(delayedPortfolioTrade.exitReason, 'HOLDING_EXPIRY');
    assert.ok(
      Math.abs(
        (delayedPortfolioTrade.grossPnlRub / delayedPortfolioTrade.notionalRub) * 100 -
        delayedBacktestTrade.grossReturnPct
      ) < 0.05,
      'Delayed H7 exit must preserve gross PnL parity between BacktestLab and portfolio execution'
    );
    assert.ok(
      Math.abs(
        (delayedPortfolioTrade.commissionRub / delayedPortfolioTrade.notionalRub) * 10000 -
        delayedBacktestTrade.commissionBpsTotal
      ) < 0.1,
      'Delayed H7 exit must preserve normalized commission parity between both engines'
    );
    assert.ok((h7Bt.rawSignalsCount ?? 0) >= h7Bt.tradesCount, 'Сгенерированные сигналы должны считаться отдельно от исполненных сделок');
    assert.ok((h7Bt.testRawSignalsCount ?? 0) >= 0);
    assert.ok(h7Bt.yearlyBreakdown.every((year) => year.signalsCount >= 0 && year.signalsPerMonth >= 0));
    assert.deepEqual((h7Bt.testCostSensitivity ?? []).map((point) => point.commissionPerSideBps), [0, 2.5, 5, 7.5, 10, 12.5, 15]);
    assert.ok((h7Bt.capacityScenarios ?? []).some((scenario) => scenario.participationPct === 5 && scenario.sampleTrades > 0));
    assert.ok((h7Bt.capacityScenarios ?? []).every((scenario) => (scenario.estimatedCapitalRub === null || scenario.estimatedCapitalRub > 0) && (scenario.capacityAdjustedNetReturnPct === null || Number.isFinite(scenario.capacityAdjustedNetReturnPct))));
    assert.ok(h7Bt.sampleTrades.every((t) => t.direction === 'Pair / Spread' && t.fundingCostBps >= 0));
    assert.ok(
      (h7Bt.testTickerBreakdown ?? []).every((stat) => stat.secid.includes('/')),
      'H7 OOS evidence must be grouped by exact pair, not by a single leg'
    );
    assert.equal(
      (h7Bt.testTickerBreakdown ?? []).reduce((sum, stat) => sum + stat.tradesCount, 0),
      h7Bt.testMetrics.tradesCount
    );

    const grid = runGridSearchOptimization(ds, {
      baseRequest: baseReq,
      xAxis: { key: 'zScoreThreshold', values: [1.3, 1.6, 1.9] },
      yAxis: { key: 'holdingDays', values: [3, 6] },
    });

    assert.equal(grid.strategyCode, 'H7');
    assert.equal(grid.cells.length, 6);
    assert.equal(grid.cells.filter((c) => c.isBest).length, grid.bestCell ? 1 : 0);
    assert.ok(typeof grid.elapsedMs === 'number' && grid.elapsedMs >= 0);
  });

  it('ограничивает выход сделок H1 до квартальной экспирации FORTS и учитывает multipleTestingTrials в DSR', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 110,
      startDate: '2024-01-03',
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280 + Math.sin(idx * 0.4) * 1.2, { turnoverRub: 10_000_000_000 }),
        'SBRF-FUT': (idx, d) => {
          const spot = 280 + Math.sin(idx * 0.4) * 1.2;
          const basisPct = idx === 48 || idx === 78 ? 0.085 : 0.02 + Math.sin(idx * 0.5) * 0.002;
          const bar = makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
          bar.contractSecid = d < '2024-03-21' ? 'SBRFH4' : 'SBRFM4';
          return bar;
        },
      },
    });

    const h1Req: BacktestRequest = {
      strategyCode: 'H1',
      params: { lookbackDays: 20, zScoreThreshold: 1.4, holdingDays: 10, minTurnoverRub: 300_000_000 },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[55],
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 1.5,
      futuresContractFeeRub: 0.55,
      slippageModel: 'liquidity',
      slippageBps: 3.0,
      multipleTestingTrials: 12,
    };

    const bt = runBacktestOnDataset(ds, h1Req);
    const canonicalTrades = runCanonicalBacktestTrades(ds, h1Req);
    assert.ok(canonicalTrades.length > 0);
    assert.equal(bt.tradesCount, canonicalTrades.length);

    for (const tr of canonicalTrades) {
      const exp = getNextQuarterlyFortsExpiry(tr.entryDate);
      assert.ok(tr.exitDate < exp, `Сделка H1 ${tr.entryDate} -> ${tr.exitDate} пересекла экспирацию ${exp}`);
    }
    assert.equal(bt.statisticalTests?.multipleTestingTrials, 12);
    assert.equal(bt.statisticalTests?.multipleTestingTrialsSource, 'explicit');
  });
});

describe('Контрольные тесты P0/P1 backtestEngine vs portfolioSimulator', () => {
  it('считает линейную доходность Short (+50% на 100->50 и -50% на 100->150) и передаёт effectiveSampleSize/blockSize', () => {
    // 100 -> 50 на закрытии сделки Short должно давать ~+50% валовой доходности (а не +100%)
    const dsWin = createTestMarketDataset({
      sessionsCount: 70,
      customSeries: {
        SBER: (idx, d) => {
          let close = 100;
          let open = 100;
          if (idx === 35) close = 115;
          if (idx === 36) {
            open = 100;
            close = 100;
          }
          if (idx === 37) {
            open = 50;
            close = 50;
          }
          return makeBar(d, close, { open, turnoverRub: 10_000_000_000 });
        },
        SBERP: (_idx, d) => makeBar(d, 100, { turnoverRub: 3_500_000_000 }),
        VTBR: (_idx, d) => makeBar(d, 100, { turnoverRub: 4_000_000_000 }),
        MOEXFN: (_idx, d) => makeBar(d, 9800, { turnoverRub: 15_000_000_000 }),
      },
    });
    const btWin = runCanonicalBacktestTrades(dsWin, {
      strategyCode: 'H2',
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 2, minTurnoverRub: 300_000_000, benchmarkMode: 'sector_index', allowShort: true },
      dateFrom: dsWin.allDates[0],
      dateTo: dsWin.allDates[dsWin.allDates.length - 1],
      trainEndDate: dsWin.allDates[25],
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      slippageModel: 'fixed',
      slippageBps: 0,
    });
    const shortWin = btWin.find((t) => t.secid === 'SBER' && t.direction === 'Short' && t.entryPrice === 100 && t.exitPrice === 50);
    assert.ok(shortWin, 'Ожидалась короткая сделка 100 -> 50');
    assert.equal(shortWin.grossReturnPct, 50);

    // The final valid signal is retained when its holding window exits exactly
    // on the last session included in the requested backtest range.
    const finalWindowTrades = runCanonicalBacktestTrades(dsWin, {
      strategyCode: 'H2',
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 2, minTurnoverRub: 300_000_000, benchmarkMode: 'sector_index', allowShort: true },
      dateFrom: dsWin.allDates[0],
      dateTo: dsWin.allDates[37],
      trainEndDate: dsWin.allDates[25],
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      slippageModel: 'fixed',
      slippageBps: 0,
    });
    assert.ok(
      finalWindowTrades.some((trade) =>
        trade.secid === 'SBER' &&
        trade.direction === 'Short' &&
        trade.signalDate === dsWin.allDates[35] &&
        trade.entryDate === dsWin.allDates[36] &&
        trade.exitDate === dsWin.allDates[37]
      ),
      'сигнал на третьей с конца дате должен закрываться на последней дате окна'
    );

    // 100 -> 150 для Short должно давать -50% (а не -33.33%)
    const dsLoss = createTestMarketDataset({
      sessionsCount: 70,
      customSeries: {
        SBER: (idx, d) => {
          let close = 100;
          let open = 100;
          if (idx === 35) close = 115;
          if (idx === 36) {
            open = 100;
            close = 100;
          }
          if (idx === 37) {
            open = 150;
            close = 150;
          }
          return makeBar(d, close, { open, turnoverRub: 10_000_000_000 });
        },
        SBERP: (_idx, d) => makeBar(d, 100, { turnoverRub: 3_500_000_000 }),
        VTBR: (_idx, d) => makeBar(d, 100, { turnoverRub: 4_000_000_000 }),
        MOEXFN: (_idx, d) => makeBar(d, 9800, { turnoverRub: 15_000_000_000 }),
      },
    });
    const btLoss = runCanonicalBacktestTrades(dsLoss, {
      strategyCode: 'H2',
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 2, minTurnoverRub: 300_000_000, benchmarkMode: 'sector_index', allowShort: true },
      dateFrom: dsLoss.allDates[0],
      dateTo: dsLoss.allDates[dsLoss.allDates.length - 1],
      trainEndDate: dsLoss.allDates[25],
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      slippageModel: 'fixed',
      slippageBps: 0,
    });
    const shortLoss = btLoss.find((t) => t.secid === 'SBER' && t.direction === 'Short' && t.entryPrice === 100 && t.exitPrice === 150);
    assert.ok(shortLoss, 'Ожидалась короткая сделка 100 -> 150');
    assert.equal(shortLoss.grossReturnPct, -50);
  });

  it('гарантирует одинаковый знак и экономический P&L H1 в backtestEngine и portfolioSimulator при Z > 0 и Z < 0', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 95,
      startDate: '2024-01-03',
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280 + Math.sin(idx * 0.35) * 1.1, { turnoverRub: 10_000_000_000 }),
        'SBRF-FUT': (idx, d) => {
          const spot = 280 + Math.sin(idx * 0.35) * 1.1;
          // На idx=35 сильный положительный перекос (+8% базис), на idx=62 сильный отрицательный (-3% базис)
          let basisPct = 0.02 + Math.sin(idx * 0.4) * 0.002;
          if (idx === 35) basisPct = 0.085;
          if (idx === 62) basisPct = -0.035;
          const bar = makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
          bar.contractSecid = idx < 37 ? 'SBRFH4' : 'SBRFM4';
          return bar;
        },
      },
    });

    const h1Meta = ds.strategiesList.find((s) => s.code === 'H1')!;
    h1Meta.defaultParams = {
      ...(h1Meta.defaultParams as Record<string, unknown>),
      lookbackDays: 20,
      zScoreThreshold: 1.5,
      holdingDays: 10,
      minTurnoverRub: 300_000_000,
      skipDividendCutoffDays: 2,
    };

    const btTrades = runCanonicalBacktestTrades(ds, {
      strategyCode: 'H1',
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 10, minTurnoverRub: 300_000_000, skipDividendCutoffDays: 2 },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[45],
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 1.5,
      futuresContractFeeRub: 0.55,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 18.0,
      slippageModel: 'fixed',
      slippageBps: 2.0,
    });

    const port = runPortfolioSimulation(ds, {
      name: 'H1 Parity Check',
      initialCapitalRub: 10_000_000,
      positionSizePct: 10,
      maxSingleStockPct: 50,
      maxStrategyPct: 80,
      maxConcurrentPositions: 5,
      maxAdvParticipationPct: 5,
      commissionBps: 3.0,
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 1.5,
      futuresContractFeeRub: 0.55,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 18.0,
      skipDividendCutoffDays: 2,
      slippageBps: 2.0,
      strategyCodes: ['H1'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });

    const posBt = btTrades.find((t) => t.deviationValue > 1.5 && t.exitReason === 'CONTRACT_ROLL');
    const negBt = btTrades.find((t) => t.deviationValue < -1.5 && t.fundingCostBps > 0);
    assert.ok(posBt, 'Должен присутствовать H1-трейд с Z > 0');
    assert.ok(negBt, 'Должен присутствовать H1-трейд с Z < 0 и положительным РЕПО-фондированием');
    assert.equal(posBt.exitDate, ds.allDates[36], 'H1 backtest must close at the last close before a contract roll');
    // Для Z > 0 (Long Spot + Short Fut) заимствование акций = 0 -> fundingCostBps === 0
    assert.equal(posBt.fundingCostBps, 0);
    assert.equal(posBt.appliedFundingRatePct, 0, 'Без заёмной позиции фактически применённая ставка должна быть 0%.');
    // Для Z < 0 (Short Spot + Long Fut) РЕПО-фондирование > 0
    assert.ok(negBt.fundingCostBps > 0);

    const posPort = port.trades.find(
      (t) =>
        t.signalDate === posBt.signalDate &&
        t.entryDate === posBt.entryDate &&
        t.secid === 'SBER' &&
        t.deviationValue > 1.5 &&
        t.entryPrice === posBt.entryPrice &&
        t.pairEntryPrice === posBt.pairEntryPrice &&
        Number(t.deviationValue.toFixed(2)) === Number(posBt.deviationValue.toFixed(2))
    );
    const negPort = port.trades.find(
      (t) =>
        t.signalDate === negBt.signalDate &&
        t.entryDate === negBt.entryDate &&
        t.secid === 'SBER' &&
        t.deviationValue < -1.5 &&
        t.entryPrice === negBt.entryPrice &&
        t.pairEntryPrice === negBt.pairEntryPrice &&
        Number(t.deviationValue.toFixed(2)) === Number(negBt.deviationValue.toFixed(2))
    );
    assert.ok(posPort && negPort, 'Оба H1-сигнала должны присутствовать в портфельной симуляции');
    assert.equal(posPort.exitReason, 'CONTRACT_ROLL');
    assert.equal(posPort.exitDate, ds.allDates[36], 'Portfolio must use the last common close before a contract roll');
    assert.equal(Math.sign(posPort.grossPnlRub), Math.sign(posBt.grossReturnPct));
    assert.equal(Math.sign(negPort.grossPnlRub), Math.sign(negBt.grossReturnPct));
    assert.ok(
      Math.abs((posPort.grossPnlRub / posPort.notionalRub) * 100 - posBt.grossReturnPct) < 0.02,
      'H1 positive-basis BacktestLab PnL must use the same one-contract/stock-lot economics as portfolio execution'
    );
    assert.ok(
      Math.abs((negPort.grossPnlRub / negPort.notionalRub) * 100 - negBt.grossReturnPct) < 0.02,
      'H1 negative-basis BacktestLab PnL must use the same one-contract/stock-lot economics as portfolio execution'
    );
    assert.ok(
      Math.abs(
        (posPort.commissionRub / posPort.notionalRub) * 10000 - posBt.commissionBpsTotal
      ) < 0.05,
      'H1 positive-basis commissions must be normalized on the same discrete leg notionals'
    );
    assert.ok(
      Math.abs(
        (negPort.commissionRub / negPort.notionalRub) * 10000 - negBt.commissionBpsTotal
      ) < 0.05,
      'H1 negative-basis commissions must be normalized on the same discrete leg notionals'
    );
    assert.equal(posPort.fundingCostRub, 0);
    assert.ok(negPort.fundingCostRub > 0);

    const btSummary = runBacktestOnDataset(ds, {
      strategyCode: 'H1',
      params: { lookbackDays: 20, zScoreThreshold: 1.5, holdingDays: 5, minTurnoverRub: 300_000_000 },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
      trainEndDate: ds.allDates[45],
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 1.5,
      futuresContractFeeRub: 0.55,
      slippageModel: 'fixed',
      slippageBps: 2.0,
    });
    assert.equal(btSummary.statisticalTests?.multipleTestingTrials, 1);
    assert.equal(btSummary.statisticalTests?.multipleTestingTrialsSource, 'default_single_trial');
    assert.ok(typeof btSummary.statisticalTests?.effectiveSampleSize === 'number');
    assert.ok(typeof btSummary.statisticalTests?.bootstrapBlockSizeDays === 'number');
  });
});
