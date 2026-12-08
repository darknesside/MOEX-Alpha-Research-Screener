import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateH1DividendAdjustedFairBasis, validateH1DividendFairBasis } from '../src/engine/h1DividendFairValue.ts';
import { createTestMarketDataset } from './helpers/datasetFixture.ts';

describe('H1 dividend-adjusted fair basis', () => {
  it('reduces fair futures basis by the present value of declared dividends', () => {
    const withoutDividends = calculateH1DividendAdjustedFairBasis({
      spotPrice: 100,
      annualRatePct: 10,
      daysToExpiry: 365,
      dividends: [],
    });
    const withDividend = calculateH1DividendAdjustedFairBasis({
      spotPrice: 100,
      annualRatePct: 10,
      daysToExpiry: 365,
      dividends: [{ amountPerShare: 5, daysToExDate: 180 }],
    });

    assert.ok(withoutDividends);
    assert.ok(withDividend);
    assert.equal(withoutDividends.dividendAdjustedFairBasisPct, withoutDividends.compoundedCarryBasisPct);
    assert.ok(withDividend.pvDividendsPerShare > 0);
    assert.ok(withDividend.dividendAdjustedFairBasisPct < withDividend.compoundedCarryBasisPct);
    assert.ok(withDividend.dividendAdjustmentPct < 0);
  });


  it('deduplicates repeated PIT dividend rows and excludes conflicting ex-date amounts', () => {
    const dataset = createTestMarketDataset({ startDate: '2024-01-03', sessionsCount: 90 });
    const asOfDate = dataset.allDates[60];
    dataset.eventsBySecid.set('SBER', [
      {
        eventType: 'dividend',
        exDate: '2024-06-03',
        announcementDate: asOfDate,
        valueNumeric: 5,
        currency: 'RUB',
        description: 'SBER dividend',
      },
      {
        eventType: 'dividend',
        exDate: '2024-06-03',
        announcementDate: asOfDate,
        valueNumeric: 5,
        currency: 'RUB',
        description: 'Duplicate SBER dividend',
      },
      {
        eventType: 'dividend',
        exDate: '2024-07-01',
        announcementDate: asOfDate,
        valueNumeric: 3,
        currency: 'RUB',
        description: 'Conflicting SBER dividend A',
      },
      {
        eventType: 'dividend',
        exDate: '2024-07-01',
        announcementDate: asOfDate,
        valueNumeric: 4,
        currency: 'RUB',
        description: 'Conflicting SBER dividend B',
      },
      {
        eventType: 'dividend',
        exDate: '2024-08-01',
        announcementDate: asOfDate,
        valueNumeric: 2,
        currency: 'USD',
        description: 'Foreign-currency dividend',
      },
    ]);

    const result = validateH1DividendFairBasis(dataset, asOfDate);
    const contract = result.contracts.find((row) => row.futureSecid === 'SBRF-FUT');

    assert.ok(contract);
    assert.equal(contract.knownDividendCount, 1);
    assert.equal(contract.duplicateDividendEventsSkipped, 2);
    assert.equal(contract.conflictingDividendDates, 1);
    assert.equal(contract.excludedCurrencyEvents, 1);
    assert.equal(contract.forwardDividendEventsLoaded, 5);
    assert.equal(contract.status, 'research_only_with_dividend_conflicts');

    const daysToExDate = Math.round(
      (new Date('2024-06-03T00:00:00Z').getTime() - new Date(`${asOfDate}T00:00:00Z`).getTime()) / 86_400_000
    );
    const expectedPv = 5 / Math.pow(1 + 0.19, daysToExDate / 365);
    assert.equal(contract.fairValue?.pvDividendsPerShare, Number(expectedPv.toFixed(4)));
    assert.equal(
      result.dividendAvailabilityDateProxy,
      'Smart-Lab upcoming-dividend calendar: original announcement timestamp unavailable; PIT availability uses the date the calendar was observed (conservative proxy), not the last-cum date'
    );
  });


  it('flags when no forward dividend events are present instead of implying zero expected dividends', () => {
    const dataset = createTestMarketDataset({ startDate: '2024-01-03', sessionsCount: 90 });
    const asOfDate = dataset.allDates[60];
    const result = validateH1DividendFairBasis(dataset, asOfDate);
    const contract = result.contracts.find((row) => row.futureSecid === 'SBRF-FUT');

    assert.ok(contract);
    assert.equal(contract.forwardDividendEventsLoaded, 0);
    assert.equal(contract.knownDividendCount, 0);
    assert.equal(contract.status, 'research_only_no_forward_dividend_events');
  });

  it('returns null for invalid spot, rate, or expiry inputs', () => {
    assert.equal(calculateH1DividendAdjustedFairBasis({
      spotPrice: 0, annualRatePct: 10, daysToExpiry: 365, dividends: [],
    }), null);
    assert.equal(calculateH1DividendAdjustedFairBasis({
      spotPrice: 100, annualRatePct: -1, daysToExpiry: 365, dividends: [],
    }), null);
    assert.equal(calculateH1DividendAdjustedFairBasis({
      spotPrice: 100, annualRatePct: 10, daysToExpiry: 0, dividends: [],
    }), null);
  });
});
