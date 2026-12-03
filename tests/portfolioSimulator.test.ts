/**
 * @file Модульные тесты мультилинейного портфельного симулятора (src/engine/portfolioSimulator.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runPortfolioSimulation } from '../src/engine/portfolioSimulator.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

describe('Портфельный симулятор (portfolioSimulator)', () => {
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
});
