import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateH1DividendAdjustedFairBasis } from '../src/engine/h1DividendFairValue.ts';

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
