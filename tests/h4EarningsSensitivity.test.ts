import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateH4EarningsSensitivity } from '../src/engine/h4EarningsSensitivity.ts';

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

  it('rejects invalid P/E inputs', () => {
    assert.equal(calculateH4EarningsSensitivity(0, 20, 5), null);
    assert.equal(calculateH4EarningsSensitivity(10, 20, 0), null);
  });
});
