import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runCanonicalBacktestTrades } from '../src/engine/backtestEngine.ts';
import { runPortfolioSimulation } from '../src/engine/portfolioSimulator.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

describe('backtest / portfolio holding-period parity', () => {
  it('uses the same entry session, planned exit session, and holdingDays for H2', () => {
    const ds = createTestMarketDataset({
      sessionsCount: 90,
      customSeries: {
        SBER: (idx, date) => {
          const base = 280 + Math.sin(idx * 0.3) * 1.5;
          const shock = idx % 12 === 0 ? -15 : 0;
          return makeBar(date, base + shock, { turnoverRub: 8_000_000_000 });
        },
        LKOH: (idx, date) => {
          const base = 7200 + Math.sin(idx * 0.3) * 40;
          const shock = idx % 14 === 0 ? 450 : 0;
          return makeBar(date, base + shock, { turnoverRub: 6_000_000_000 });
        },
      },
    });

    const h2 = ds.strategiesList.find((strategy) => strategy.code === 'H2');
    assert.ok(h2, 'H2 strategy fixture must exist');
    h2.defaultParams = {
      ...(h2.defaultParams as Record<string, unknown>),
      lookbackDays: 20,
      zScoreThreshold: 1.5,
      holdingDays: 5,
      minTurnoverRub: 300_000_000,
      benchmarkMode: 'sector_index',
      allowShort: true,
      stopLossMode: 'none',
      takeProfitMode: 'none',
    };

    const params = h2.defaultParams as {
      lookbackDays: number;
      zScoreThreshold: number;
      holdingDays: number;
      minTurnoverRub: number;
      benchmarkMode: 'sector_index';
      allowShort: boolean;
      stopLossMode: 'none';
      takeProfitMode: 'none';
    };
    const dateFrom = ds.allDates[0];
    const dateTo = ds.allDates[ds.allDates.length - 1];

    const backtestTrades = runCanonicalBacktestTrades(ds, {
      strategyCode: 'H2',
      params,
      dateFrom,
      dateTo,
      trainEndDate: dateFrom,
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      futuresContractFeeRub: 0,
      slippageModel: 'fixed',
      slippageBps: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      brokerBorrowSpreadPct: 0,
    });

    const portfolio = runPortfolioSimulation(ds, {
      name: 'Holding period parity',
      initialCapitalRub: 100_000_000,
      positionSizePct: 10,
      maxSingleStockPct: 100,
      maxStrategyPct: 100,
      maxConcurrentPositions: 20,
      maxAdvParticipationPct: 100,
      commissionBps: 0,
      commissionBuyBps: 0,
      commissionSellBps: 0,
      exchangeFeeBps: 0,
      fundingMode: 'fixed',
      fundingRateAnnualPct: 0,
      brokerBorrowSpreadPct: 0,
      slippageBps: 0,
      strategyCodes: ['H2'],
      dateFrom,
      dateTo,
    });

    const closedPortfolioTrades = portfolio.trades.filter(
      (trade) => trade.strategyCode === 'H2' && trade.status === 'CLOSED'
    );
    assert.ok(backtestTrades.length > 0, 'Backtest must produce H2 trades');
    assert.ok(closedPortfolioTrades.length > 0, 'Portfolio simulation must close H2 trades');

    const backtestByEntry = new Map(
      backtestTrades.map((trade) => [`${trade.secid}|${trade.entryDate}`, trade])
    );
    let compared = 0;
    for (const portfolioTrade of closedPortfolioTrades) {
      const backtestTrade = backtestByEntry.get(`${portfolioTrade.secid}|${portfolioTrade.entryDate}`);
      if (!backtestTrade) continue;

      assert.equal(
        portfolioTrade.exitDate,
        backtestTrade.exitDate,
        `Exit date differs for ${portfolioTrade.secid} entered ${portfolioTrade.entryDate}`
      );
      assert.equal(
        portfolioTrade.holdingDays,
        backtestTrade.holdingDays,
        `Holding sessions differ for ${portfolioTrade.secid} entered ${portfolioTrade.entryDate}`
      );
      compared++;
    }

    assert.ok(compared > 0, 'At least one identical H2 entry must be compared across both engines');
  });
});
