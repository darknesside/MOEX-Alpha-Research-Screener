/**
 * @file Модульные тесты мультилинейного портфельного симулятора (src/engine/portfolioSimulator.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateJensenAlphaMetrics, calculatePortfolioRiskAdjustedMetrics, getH7LegNotionalRub, getMarkAgeCalendarDays, getPortfolioGrossExposureRub, getPortfolioMarginUsedRub, getPortfolioStockNotionalForSecid, hasCompletePortfolioExitBars, hasPositiveFiniteEquity, resolvePortfolioSlippageBps, resolvePortfolioStrategyParams, runPortfolioSimulation } from '../src/engine/portfolioSimulator.ts';
import { getBacktestTradeLockKeys, resolveBacktestExitSlippageBps } from '../src/engine/backtestEngine.ts';
import { calcTradeExecutionCosts } from '../src/engine/tradeAccounting.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

describe('Портфельный симулятор (portfolioSimulator)', () => {
  it('lets per-strategy optimizer overrides win over global portfolio controls but never enables unverified H4 PIT', () => {
    const merged = resolvePortfolioStrategyParams(
      {
        lookbackDays: 30, zScoreThreshold: 2, holdingDays: 5, minTurnoverRub: 100_000_000,
        allowUnverifiedPitResearch: true, skipDividendCutoffDays: 1, useRegimeFilter: false,
        maxRviThreshold: 35, maxAtrPct: 5,
      },
      { skipDividendCutoffDays: 3, useRegimeFilter: true, maxRviThreshold: 45, maxAtrPct: 8 },
      { skipDividendCutoffDays: 7, useRegimeFilter: false, maxRviThreshold: 30, maxAtrPct: 2, allowUnverifiedPitResearch: true },
    );
    assert.equal(merged.skipDividendCutoffDays, 7);
    assert.equal(merged.useRegimeFilter, false);
    assert.equal(merged.maxRviThreshold, 30);
    assert.equal(merged.maxAtrPct, 2);
    assert.equal(merged.allowUnverifiedPitResearch, false);
  });

  it('calculates gross exposure using both H1 legs and enforces a 100% portfolio cap', () => {
    assert.equal(getPortfolioGrossExposureRub([
      { notionalRub: 400_000, futuresNotionalRub: 350_000 },
      { notionalRub: 250_000, futuresNotionalRub: null },
      // H7 notionalRub already represents the combined gross notional of both weighted stock legs.
      { notionalRub: 1_000_000, futuresNotionalRub: null },
    ]), 2_000_000);

    const ds = createTestMarketDataset({ sessionsCount: 70 });
    const out = runPortfolioSimulation(ds, {
      name: 'Gross exposure cap', initialCapitalRub: 1_000_000, positionSizePct: 60,
      maxSingleStockPct: 100, maxStrategyPct: 100, maxConcurrentPositions: 10,
      maxAdvParticipationPct: 10, maxGrossExposurePct: 100,
      commissionBps: 0, slippageBps: 0, strategyCodes: ['H2'],
      dateFrom: ds.allDates[0], dateTo: ds.allDates[ds.allDates.length - 1],
    });
    assert.ok((out.summaryMetrics.maxGrossExposurePct ?? 0) <= 100.1);
    assert.ok(out.equityCurve.every((point) => (point.grossExposurePct ?? 0) <= 100.1));
  });

  it('rejects leverage until explicit financing and margin accounting are implemented', () => {
    const ds = createTestMarketDataset({ sessionsCount: 20 });
    assert.throws(() => runPortfolioSimulation(ds, {
      name: 'Unsupported leverage', initialCapitalRub: 1_000_000, positionSizePct: 10,
      maxSingleStockPct: 20, maxStrategyPct: 50, maxConcurrentPositions: 2,
      maxAdvParticipationPct: 2, maxGrossExposurePct: 125,
      commissionBps: 0, slippageBps: 0, strategyCodes: ['H2'],
      dateFrom: ds.allDates[0], dateTo: ds.allDates[ds.allDates.length - 1],
    }), /плечо пока не поддерживается/);
  });

  it('calculates annualized Jensen alpha and CAPM beta from aligned daily excess returns', () => {
    const riskFreeAnnualPct = 12;
    const riskFreeDaily = Math.pow(1 + riskFreeAnnualPct / 100, 1 / 252) - 1;
    const benchmarkExcess = [-0.02, -0.01, 0.01, 0.02];
    const expectedBeta = 1.5;
    const expectedDailyAlpha = 0.001;
    const benchmarkReturns = benchmarkExcess.map((value) => riskFreeDaily + value);
    const portfolioReturns = benchmarkExcess.map(
      (value) => riskFreeDaily + expectedDailyAlpha + expectedBeta * value
    );

    const result = calculateJensenAlphaMetrics(
      portfolioReturns,
      benchmarkReturns,
      [riskFreeAnnualPct, riskFreeAnnualPct, riskFreeAnnualPct, riskFreeAnnualPct]
    );

    assert.ok(result.beta !== null);
    assert.ok(result.alphaPct !== null);
    assert.ok(Math.abs(result.beta - expectedBeta) < 1e-10);
    assert.ok(Math.abs(result.alphaPct - expectedDailyAlpha * 252 * 100) < 1e-8);
  });

  it('returns unavailable CAPM metrics for zero benchmark variance or insufficient/misaligned data', () => {
    assert.deepEqual(
      calculateJensenAlphaMetrics([0.01, 0.02], [0.01, 0.01], [14, 14]),
      { alphaPct: null, beta: null }
    );
    assert.deepEqual(
      calculateJensenAlphaMetrics([0.01], [0.02], [14]),
      { alphaPct: null, beta: null }
    );
    assert.deepEqual(
      calculateJensenAlphaMetrics([0.01, 0.02], [0.02], [14, 14]),
      { alphaPct: null, beta: null }
    );
    assert.deepEqual(
      calculateJensenAlphaMetrics([0.01, 0.02], [0.02, 0.03], [14, Number.NaN]),
      { alphaPct: null, beta: null }
    );
  });
  it('calculates Sharpe and Sortino from aligned daily excess returns with explicit annualization', () => {
    const riskFreeAnnualPct = 12;
    const riskFreeDaily = Math.pow(1 + riskFreeAnnualPct / 100, 1 / 252) - 1;
    const excessReturns = [-0.01, 0, 0.01, 0.02];
    const portfolioReturns = excessReturns.map((value) => riskFreeDaily + value);
    const meanExcess = excessReturns.reduce((sum, value) => sum + value, 0) / excessReturns.length;
    const sampleVariance = excessReturns.reduce((sum, value) => sum + (value - meanExcess) ** 2, 0) /
      (excessReturns.length - 1);
    const downsideVariance = excessReturns.reduce((sum, value) => sum + Math.min(value, 0) ** 2, 0) /
      excessReturns.length;

    const result = calculatePortfolioRiskAdjustedMetrics(
      portfolioReturns,
      [riskFreeAnnualPct, riskFreeAnnualPct, riskFreeAnnualPct, riskFreeAnnualPct]
    );

    assert.ok(result.sharpeRatio !== null);
    assert.ok(result.sortinoRatio !== null);
    assert.ok(Math.abs(result.sharpeRatio - (meanExcess / Math.sqrt(sampleVariance)) * Math.sqrt(252)) < 1e-10);
    assert.ok(Math.abs(result.sortinoRatio - (meanExcess / Math.sqrt(downsideVariance)) * Math.sqrt(252)) < 1e-10);
  });

  it('marks Sharpe and Sortino unavailable for missing rates, short samples, zero volatility and no downside', () => {
    assert.deepEqual(
      calculatePortfolioRiskAdjustedMetrics([0.01], [14]),
      { sharpeRatio: null, sortinoRatio: null }
    );
    assert.deepEqual(
      calculatePortfolioRiskAdjustedMetrics([0.01, 0.02], [14]),
      { sharpeRatio: null, sortinoRatio: null }
    );
    assert.deepEqual(
      calculatePortfolioRiskAdjustedMetrics([0.01, 0.01, 0.01], [14, 14, 14]),
      { sharpeRatio: null, sortinoRatio: null }
    );
    const noDownside = calculatePortfolioRiskAdjustedMetrics(
      [0.02, 0.03, 0.04],
      [0, 0, 0]
    );
    assert.ok(noDownside.sharpeRatio !== null);
    assert.equal(noDownside.sortinoRatio, null);
    assert.deepEqual(
      calculatePortfolioRiskAdjustedMetrics([0.01, 0.02], [14, Number.NaN]),
      { sharpeRatio: null, sortinoRatio: null }
    );
  });

  it('reports carried-forward mark age without inventing a replacement price', () => {
    assert.equal(getMarkAgeCalendarDays('2026-12-01', '2026-12-01'), 0);
    assert.equal(getMarkAgeCalendarDays('2026-12-01', '2026-12-05'), 4);
    assert.equal(getMarkAgeCalendarDays(null, '2026-12-05'), null);
    assert.equal(getMarkAgeCalendarDays('2026-12-06', '2026-12-05'), null);
  });
  it('locks each H7 leg independently to prevent overlapping trades that share a stock', () => {
    assert.deepEqual(getBacktestTradeLockKeys('H7', 'SBER', 'LKOH'), ['SBER', 'LKOH']);
    assert.deepEqual(getBacktestTradeLockKeys('H7', 'GAZP', 'SBER'), ['GAZP', 'SBER']);
    assert.deepEqual(getBacktestTradeLockKeys('H1', 'SBER', 'SBER-6.26'), ['SBER']);
    assert.deepEqual(getBacktestTradeLockKeys('H2', 'SBER', 'MOEXFN'), ['SBER']);
  });
  it('rejects non-positive or non-finite equity before sizing new positions', () => {
    assert.equal(hasPositiveFiniteEquity(1), true);
    assert.equal(hasPositiveFiniteEquity(0), false);
    assert.equal(hasPositiveFiniteEquity(-1), false);
    assert.equal(hasPositiveFiniteEquity(Number.NaN), false);
    assert.equal(hasPositiveFiniteEquity(Number.POSITIVE_INFINITY), false);
  });
  it('counts reserved capital for long, short, and spread positions in margin usage', () => {
    assert.equal(getPortfolioMarginUsedRub([
      { marginLockedRub: 100_000 },
      { marginLockedRub: 250_000 },
      { marginLockedRub: 350_000 },
    ]), 700_000);
    assert.equal(getPortfolioMarginUsedRub([{ marginLockedRub: -10 }, { marginLockedRub: 0 }]), 0);
  });
  it('weights each H7 stock leg by hedge ratio when enforcing single-stock concentration', () => {
    const positions = [
      { secid: 'SBER', pairSecid: 'LKOH', strategyCode: 'H7', hedgeRatio: 1, notionalRub: 1_000_000 },
      { secid: 'GAZP', pairSecid: 'SBER', strategyCode: 'H7', hedgeRatio: 2, notionalRub: 600_000 },
      { secid: 'SBER', pairSecid: 'SBER-6.26', strategyCode: 'H1', hedgeRatio: null, notionalRub: 700_000 },
      { secid: 'LKOH', pairSecid: null, strategyCode: 'H2', hedgeRatio: null, notionalRub: 200_000 },
    ];

    assert.equal(getH7LegNotionalRub(600_000, 2, 'primary'), 200_000);
    assert.equal(getH7LegNotionalRub(600_000, 2, 'pair'), 400_000);
    assert.equal(getPortfolioStockNotionalForSecid(positions, 'SBER'), 1_600_000);
    assert.equal(getPortfolioStockNotionalForSecid(positions, 'LKOH'), 700_000);
    assert.equal(getPortfolioStockNotionalForSecid(positions, 'SBER-6.26'), 0);
  });
  it('симулирует исполнение портфеля, считает комиссии/фондирование и соблюдает лимиты риска и ликвидности', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 90,
      customSeries: {
        SBER: (idx, d) => {
          const base = 280 + Math.sin(idx * 0.3) * 1.5;
          const shock = idx % 12 === 0 ? -15 : 0;
          return makeBar(d, base + shock, { turnoverRub: 8_000_000_000 });
        },
        LKOH: (idx, d) => {
          const base = 7200 + Math.sin(idx * 0.3) * 40;
          const shock = idx % 14 === 0 ? 450 : 0; // Отрицательный Z -> Short
          return makeBar(d, base + shock, { turnoverRub: 6_000_000_000 });
        },
      },
    });

    const out = runPortfolioSimulation(ds, {
      name: 'Тестовый портфель',
      initialCapitalRub: 10_000_000,
      positionSizePct: 15,
      maxSingleStockPct: 20,
      maxStrategyPct: 50,
      maxConcurrentPositions: 4,
      maxAdvParticipationPct: 2.0,
      commissionBps: 6.0,
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      fundingMode: 'cbr_dynamic',
      fundingRateAnnualPct: 18.0,
      brokerBorrowSpreadPct: 2.5,
      slippageBps: 3.0,
      strategyCodes: ['H2', 'H7', 'H5'], // H5 должна быть проигнорирована, т.к. isClosed=true
      strategyParams: { H2: { holdingDays: 7 } },
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });

    assert.equal(out.name, 'Тестовый портфель');
    assert.ok(out.executedTradesCount > 0);
    assert.equal(out.trades.length, out.executedTradesCount);
    const totalAttrTrades = out.strategyAttribution.reduce((s, a) => s + a.tradesCount, 0);
    assert.equal(totalAttrTrades, out.executedTradesCount);
    assert.ok(out.equityCurve.length > 5);
    assert.equal(out.equityCurve[out.equityCurve.length - 1].date, ds.allDates[ds.allDates.length - 1]);
    assert.ok(typeof out.equityCurve[0].benchmarkRub === 'number' && out.equityCurve[0].benchmarkRub > 0);
    assert.ok(out.summaryMetrics.finalCapitalRub > 0);
    assert.ok(out.summaryMetrics.totalCommissionsRub > 0);
    assert.ok(out.summaryMetrics.totalSlippageRub > 0);
    assert.ok(Number.isFinite(out.summaryMetrics.benchmarkReturnPct));
    assert.ok(Number.isFinite(out.summaryMetrics.alphaPct));
    assert.ok(Number.isFinite(out.summaryMetrics.beta));

    const h2Trades = out.trades.filter((tr) => tr.strategyCode === 'H2' && tr.status === 'CLOSED');
    assert.ok(h2Trades.length > 0, 'Ожидались закрытые сделки H2 для проверки срока удержания');
    for (const tr of h2Trades) {
      assert.equal(tr.holdingDays, 7, 'Per-strategy holdingDays override must control the scheduled exit');
    }

    for (const tr of out.trades) {
      assert.ok(tr.secid);
      assert.ok(tr.entryPrice > 0);
      assert.ok(tr.exitPrice > 0);
      assert.ok(tr.notionalRub > 0);
      assert.ok(tr.status === 'CLOSED' || tr.status === 'OPEN');
    }

    // Закрытая гипотеза H5 не должна иметь исполненных сделок
    const h5Attr = out.strategyAttribution.find((s) => s.strategyCode === 'H5');
    assert.equal(h5Attr?.tradesCount ?? 0, 0);

    // Проверка срабатывания лимита ликвидности ADV при крошечном maxAdvParticipationPct
    const illiquidOut = runPortfolioSimulation(ds, {
      name: 'Жёсткий лимит ADV',
      initialCapitalRub: 100_000_000,
      positionSizePct: 20,
      maxSingleStockPct: 30,
      maxStrategyPct: 60,
      maxConcurrentPositions: 6,
      maxAdvParticipationPct: 0.0001, // 0.0001% от ADV -> пропуск всех заявок по ликвидности
      commissionBps: 3.45,
      slippageBps: 3.0,
      strategyCodes: ['H2'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });
    assert.equal(illiquidOut.executedTradesCount, 0);
    assert.equal(illiquidOut.trades.length, 0);
    assert.ok(illiquidOut.skippedDueToLiquidity > 0);
  });

  it('never inherits the H4 unverified-PIT research opt-in from persisted strategy defaults', () => {
    const ds = createTestMarketDataset({ sessionsCount: 45 });
    const h4 = ds.strategiesList.find((strategy) => strategy.code === 'H4');
    assert.ok(h4);
    h4.defaultParams = {
      ...(h4.defaultParams as Record<string, unknown>),
      allowUnverifiedPitResearch: true,
    };

    const out = runPortfolioSimulation(ds, {
      name: 'H4 PIT safety',
      initialCapitalRub: 1_000_000,
      positionSizePct: 10,
      maxSingleStockPct: 20,
      maxStrategyPct: 50,
      maxConcurrentPositions: 4,
      maxAdvParticipationPct: 2,
      commissionBps: 6,
      slippageBps: 3,
      strategyCodes: ['H4'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });

    assert.equal(out.executedTradesCount, 0);
    assert.equal(out.trades.length, 0);
  });

  it('uses turnover-sensitive liquidity slippage for both legs and the less-liquid leg controls H7', () => {
    const illiquid = createTestMarketDataset({
      sessionsCount: 30,
      customSeries: {
        SBER: (_idx, d) => makeBar(d, 280, { turnoverRub: 100_000_000 }),
        SBERP: (_idx, d) => makeBar(d, 278, { turnoverRub: 250_000_000 }),
      },
    });
    const liquid = createTestMarketDataset({
      sessionsCount: 30,
      customSeries: {
        SBER: (_idx, d) => makeBar(d, 280, { turnoverRub: 10_000_000_000 }),
        SBERP: (_idx, d) => makeBar(d, 278, { turnoverRub: 4_000_000_000 }),
      },
    });
    const illiquidBps = resolvePortfolioSlippageBps(illiquid, 'H7', 'SBER', 'SBERP', illiquid.allDates[29], 3);
    const liquidBps = resolvePortfolioSlippageBps(liquid, 'H7', 'SBER', 'SBERP', liquid.allDates[29], 3);
    assert.equal(illiquidBps, 9);
    assert.equal(liquidBps, 2.6);
    assert.ok(illiquidBps > liquidBps);

    const exitBps = resolveBacktestExitSlippageBps(
      illiquid, 'H7', 'SBER', 'SBERP', illiquid.allDates[29], 'liquidity', 3
    );
    assert.equal(exitBps, resolvePortfolioSlippageBps(
      illiquid, 'H7', 'SBER', 'SBERP', illiquid.allDates[29], 3, true
    ), 'Backtest and portfolio must use the same prior-session exit liquidity');

    const splitSlippage = calcTradeExecutionCosts({
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      deviationValue: 1,
      hedgeRatio: 1,
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      slippageBpsPerSide: 3,
      exitSlippageBpsPerSide: exitBps,
    });
    assert.equal(splitSlippage.entrySlippageBps, 3);
    assert.equal(splitSlippage.exitSlippageBps, 9);
  });

  it('does not execute scheduled exits without fresh prices for every position leg', () => {
    const ds = createTestMarketDataset({ sessionsCount: 30 });
    const date = ds.allDates[20];

    assert.equal(hasCompletePortfolioExitBars(ds, 'H2', 'SBER', null, date), true);
    assert.equal(hasCompletePortfolioExitBars(ds, 'H7', 'SBER', 'SBERP', date), true);
    assert.equal(
      hasCompletePortfolioExitBars(ds, 'H2', 'SBER', 'MOEXFN', date),
      true,
      'H2 benchmark metadata is not a second traded leg'
    );

    ds.barBySecidDate.get('SBER')!.delete(date);
    assert.equal(hasCompletePortfolioExitBars(ds, 'H2', 'SBER', null, date), false);
    assert.equal(hasCompletePortfolioExitBars(ds, 'H7', 'SBER', 'SBERP', date), false);

    ds.barBySecidDate.get('SBER')!.set(date, makeBar(date, 280));
    ds.barBySecidDate.get('SBERP')!.delete(date);
    assert.equal(
      hasCompletePortfolioExitBars(ds, 'H7', 'SBER', 'SBERP', date),
      false,
      'A pair must not be closed using a stale price for its missing leg'
    );

    const invalidSpot = makeBar(date, 280);
    invalidSpot.isValid = false;
    ds.barBySecidDate.get('SBER')!.set(date, invalidSpot);
    assert.equal(
      hasCompletePortfolioExitBars(ds, 'H2', 'SBER', null, date),
      false,
      'A present but invalid primary bar is not an executable exit price'
    );
    assert.equal(
      hasCompletePortfolioExitBars(ds, 'H7', 'SBER', 'SBERP', date),
      false,
      'A pair exit requires a valid primary bar'
    );

    ds.barBySecidDate.get('SBER')!.set(date, makeBar(date, 280));
    const invalidPair = makeBar(date, 278);
    invalidPair.isValid = false;
    ds.barBySecidDate.get('SBERP')!.set(date, invalidPair);
    assert.equal(
      hasCompletePortfolioExitBars(ds, 'H7', 'SBER', 'SBERP', date),
      false,
      'A present but invalid second-leg bar is not an executable exit price'
    );

    const nonFiniteSpot = makeBar(date, 280);
    nonFiniteSpot.adjClose = Number.NaN;
    ds.barBySecidDate.get('SBER')!.set(date, nonFiniteSpot);
    assert.equal(
      hasCompletePortfolioExitBars(ds, 'H2', 'SBER', null, date),
      false,
      'A bar with a non-finite adjusted close is not an executable exit price'
    );
  });

  it('excludes the unfinished current session from intraday-exit slippage estimates', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 30,
      customSeries: {
        SBER: (idx, d) => makeBar(d, 280, {
          turnoverRub: idx === 29 ? 100_000_000_000 : 100_000_000,
        }),
        SBERP: (idx, d) => makeBar(d, 278, {
          turnoverRub: idx === 29 ? 100_000_000_000 : 250_000_000,
        }),
      },
    });

    const date = ds.allDates[29];
    const withCurrentSession = resolvePortfolioSlippageBps(ds, 'H7', 'SBER', 'SBERP', date, 3);
    const intradayEstimate = resolvePortfolioSlippageBps(ds, 'H7', 'SBER', 'SBERP', date, 3, true);

    assert.ok(
      intradayEstimate > withCurrentSession,
      'Intraday execution must not benefit from the full turnover that accumulated after the fill'
    );
    assert.equal(intradayEstimate, 9, 'Prior-session liquidity should control both legs');
  });

  it('начисляет ежедневное фондирование РЕПО на открытые Short-позиции (OPEN_AT_END) и считает ликвидационную стоимость', () => {
    // На idx = 50 создадим резкий скачок вверх, чтобы сработал Short, а horizon = 12 оставит сделку открытой на dateTo (idx = 56)
    const ds = createTestMarketDataset({
      sessionsCount: 57,
      customSeries: {
        SBER: (idx, d) => {
          const base = 280;
          const bump = idx === 49 ? 8 : idx === 50 ? 25 : 0;
          return makeBar(d, base + bump, { turnoverRub: 10_000_000_000 });
        },
        SBERP: (_idx, d) => makeBar(d, 278, { turnoverRub: 3_500_000_000 }),
        VTBR: (_idx, d) => makeBar(d, 85, { turnoverRub: 4_000_000_000 }),
        MOEXFN: (_idx, d) => makeBar(d, 9800, { turnoverRub: 15_000_000_000 }),
      },
    });
    // Изменим holdingDays для H2 на 15, чтобы позиция точно осталась OPEN на дату окончания
    const h2 = ds.strategiesList.find((s) => s.code === 'H2')!;
    h2.defaultParams = {
      ...(h2.defaultParams as Record<string, unknown>),
      lookbackDays: 20,
      zScoreThreshold: 1.5,
      holdingDays: 15,
      benchmarkMode: 'sector_index',
      allowShort: true,
    };

    const out = runPortfolioSimulation(ds, {
      name: 'Open End Valuation',
      initialCapitalRub: 10_000_000,
      positionSizePct: 20,
      maxSingleStockPct: 40,
      maxStrategyPct: 60,
      maxConcurrentPositions: 4,
      maxAdvParticipationPct: 5,
      commissionBps: 5.0,
      commissionBuyBps: 5.0,
      commissionSellBps: 5.0,
      exchangeFeeBps: 3.0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 24.0,
      slippageBps: 5.0,
      strategyCodes: ['H2'],
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
    });

    const openShorts = out.trades.filter((t) => t.status === 'OPEN' && t.direction === 'Short');
    assert.ok(openShorts.length > 0, 'Ожидалась открытая на конец теста Short-позиция');
    assert.ok(openShorts[0].fundingCostRub > 0, 'У открытой Short-позиции должно быть начислено РЕПО-фондирование');
    assert.ok((out.summaryMetrics.estimatedLiquidationCostRub ?? 0) > 0);
    assert.ok(
      (out.summaryMetrics.liquidationCapitalRub ?? Infinity) < out.summaryMetrics.finalCapitalRub,
      'Ликвидационная стоимость с учётом закрытия должна быть строго меньше MTM-капитала'
    );
  });
});
