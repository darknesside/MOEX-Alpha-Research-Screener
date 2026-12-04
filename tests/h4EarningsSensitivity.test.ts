import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateH4EarningsSensitivity, deduplicateH4PitSnapshots, getH4PitPeriodFrequency } from '../src/engine/h4EarningsSensitivity.ts';

describe('H4 PIT earnings sensitivity', () => {
  it('calculates the EPS decline that removes the P/E discount and stress scenarios', () => {
    const result = calculateH4EarningsSensitivity(10, 20, 5, 1.35);
    assert.ok(result);
    assert.equal(result.thresholdPe, 13.25);
    assert.equal(result.currentPeZ, -2);
    assert.equal(result.passesCurrentH4PeThreshold, true);
    assert.equal(result.earningsDeclineToEraseDiscountPct, 24.5);
    assert.equal(result.earningsScenarios.find((scenario) => scenario.earningsChangePct === -20)?.passesH4PeThreshold, true);
    assert.equal(result.earningsScenarios.find((scenario) => scenario.earningsChangePct === -30)?.passesH4PeThreshold, false);
  });

  it('does not report an EPS decline threshold when the P/E discount is already absent', () => {
    const result = calculateH4EarningsSensitivity(18, 20, 5, 1.35);
    assert.ok(result);
    assert.equal(result.passesCurrentH4PeThreshold, false);
    assert.equal(result.earningsDeclineToEraseDiscountPct, 0);
  });

  it('deduplicates PIT report versions and compares like-for-like reporting frequencies', () => {
    const snapshot = (reportPeriod: string, publicationDate: string, effectiveTradeDate: string, pe: number, standard = 'IFRS') => ({
      secid: 'TEST', reportPeriod, standard, publicationDate, effectiveTradeDate,
      isRestatement: false, pe, evEbitda: 4, pb: 1, evSales: 1, fcfYield: 8, debtEbitda: 1, roe: 12,
    });
    const rows = deduplicateH4PitSnapshots([
      snapshot('2023Y', '2024-03-20', '2024-03-21', 8),
      snapshot('2023Y', '2024-04-10', '2024-04-11', 7),
      snapshot('2024Q1', '2024-05-15', '2024-05-16', 9),
      snapshot('2024Q2', '2024-08-15', '2024-08-16', 10),
    ]);
    assert.equal(rows.length, 3);
    assert.equal(rows.find((row) => row.reportPeriod === '2023Y')?.pe, 7);
    assert.equal(getH4PitPeriodFrequency('2024Y'), 'annual');
    assert.equal(getH4PitPeriodFrequency('2024Q2'), 'quarterly');
    assert.equal(getH4PitPeriodFrequency('LTM'), 'ltm');
  });

  it('rejects invalid P/E inputs', () => {
    assert.equal(calculateH4EarningsSensitivity(0, 20, 5), null);
    assert.equal(calculateH4EarningsSensitivity(10, 20, 0), null);
  });
});
