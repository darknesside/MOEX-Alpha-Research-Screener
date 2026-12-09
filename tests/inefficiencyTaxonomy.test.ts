import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getInefficiencyMechanism,
  getStrategyInefficiencyProfile,
  INEFFICIENCY_MECHANISMS,
  STRATEGY_INEFFICIENCY_PROFILES,
} from '../src/engine/inefficiencyTaxonomy.ts';

describe('strategy inefficiency taxonomy', () => {
  it('covers all seven research strategies', () => {
    assert.deepEqual(STRATEGY_INEFFICIENCY_PROFILES.map((profile) => profile.strategyCode).sort(), ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']);
  });

  it('references existing primary and alternative mechanisms', () => {
    for (const profile of STRATEGY_INEFFICIENCY_PROFILES) {
      assert.ok(getInefficiencyMechanism(profile.primaryMechanismId));
      for (const mechanismId of profile.alternativeMechanismIds) {
        assert.ok(getInefficiencyMechanism(mechanismId));
      }
    }
  });

  it('keeps causal claims explicitly at hypothesis level until evidence is collected', () => {
    assert.ok(INEFFICIENCY_MECHANISMS.every((mechanism) => mechanism.evidence === 'HYPOTHESIS'));
    for (const mechanism of INEFFICIENCY_MECHANISMS) {
      assert.ok(mechanism.confirmingEvidence.length > 0);
      assert.ok(mechanism.falsification.length > 0);
      assert.ok(mechanism.payer.length > 0);
    }
  });

  it('returns no profile for unknown strategy codes', () => {
    assert.equal(getStrategyInefficiencyProfile('H8'), undefined);
  });
});
