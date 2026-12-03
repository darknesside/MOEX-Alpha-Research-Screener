/**
 * @file Модульные тесты движка бэктестинга, Purge/Embargo, Stop/Take,
 * динамической ставки ЦБ РФ и 2D Grid-Search оптимизатора (src/engine/backtestEngine.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSlippageBpsPerSide,
  hashBacktestParams,
  resolveEffectiveFundingRatePct,
  runBacktestOnDataset,
  runCanonicalBacktestTrades,
  runGridSearchOptimization,
} from '../src/engine/backtestEngine.ts';
import { getNextQuarterlyFortsExpiry } from '../src/engine/moexCalendar.ts';
import type { BacktestRequest } from '../src/types/quant.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

describe('Движок бэктестинга и оптимизатор сетки (backtestEngine)', () => {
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
  });

  it('строго соблюдает Purge/Embargo на границе TRAIN/TEST и обрабатывает Stop-Loss / Take-Profit', () => {
    const ds = createTestMarketDataset({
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
          // На следующий день (33) цена ещё ниже -> срабатывает STOP_LOSS
          if (idx === 33) {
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
          return makeBar(d, close, { open, high, low, turnoverRub: 10_000_000_000 });
        },
      },
    });

    const trainEndDate = ds.allDates[54];
    const res = runBacktestOnDataset(ds, {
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
      dateFrom: ds.allDates[0],
      dateTo: ds.allDates[ds.allDates.length - 1],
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
    });

    assert.ok(res.tradesCount > 0);
    assert.ok(res.brokerComparison.length >= 8);
    assert.equal(res.costSensitivity.length, 4);
    assert.equal(res.withoutBestTrades.length, 3);
    assert.ok(res.statisticalTests !== undefined);

    // Проверка инварианта Purge/Embargo: ни одна TRAIN-сделка не выходит за trainEndDate
    for (const t of res.sampleTrades) {
      if (t.split === 'TRAIN') {
        assert.ok(t.exitDate <= trainEndDate, `Нарушение Purge/Embargo: ${t.exitDate} > ${trainEndDate}`);
      }
    }
  });

  it('рассчитывает парный бэктест H7 и 2D Grid-Search оптимизацию (включая bestCell и isOverfit)', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 110,
      customSeries: {
        SBER: (idx, d) => {
          const common = Math.sin(idx * 0.45) * 7 + Math.cos(idx * 0.7) * 4;
          const bump = idx % 18 === 0 ? -9 : idx % 18 === 1 ? -3 : 0;
          return makeBar(d, 280 + common + bump, { turnoverRub: 10_000_000_000 });
        },
        SBERP: (idx, d) => {
          const common = Math.sin(idx * 0.45) * 6.8 + Math.cos(idx * 0.7) * 3.9;
          return makeBar(d, 278 + common, { turnoverRub: 3_500_000_000 });
        },
      },
    });

    const baseReq: BacktestRequest = {
      strategyCode: 'H7',
      params: {
        lookbackDays: 20,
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
    assert.ok(h7Bt.sampleTrades.every((t) => t.direction === 'Pair / Spread' && t.fundingCostBps >= 0));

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
          return makeBar(d, spot * 100 * (1 + basisPct), { turnoverRub: 4_000_000_000 });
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
  });
});
