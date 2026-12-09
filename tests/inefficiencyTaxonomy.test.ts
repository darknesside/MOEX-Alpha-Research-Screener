import { describe, expect, it } from 'bun:test';
import {
  getInefficiencyMechanism,
  getStrategyInefficiencyProfile,
  INEFFICIENCY_MECHANISMS,
  STRATEGY_INEFFICIENCY_PROFILES,
} from '../src/engine/inefficiencyTaxonomy.ts';

describe('strategy inefficiency taxonomy', () => {
  it('covers all seven research strategies', () => {
    expect(STRATEGY_INEFFICIENCY_PROFILES.map((profile) => profile.strategyCode).sort())
      .toEqual(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']);
  });

  it('references existing primary and alternative mechanisms', () => {
    for (const profile of STRATEGY_INEFFICIENCY_PROFILES) {
      expect(getInefficiencyMechanism(profile.primaryMechanismId)).toBeDefined();
      for (const mechanismId of profile.alternativeMechanismIds) {
        expect(getInefficiencyMechanism(mechanismId)).toBeDefined();
      }
    }
  });

  it('keeps causal claims explicitly at hypothesis level until evidence is collected', () => {
    expect(INEFFICIENCY_MECHANISMS.every((mechanism) => mechanism.evidence === 'HYPOTHESIS')).toBe(true);
    for (const mechanism of INEFFICIENCY_MECHANISMS) {
      expect(mechanism.confirmingEvidence.length).toBeGreaterThan(0);
      expect(mechanism.falsification.length).toBeGreaterThan(0);
      expect(mechanism.payer.length).toBeGreaterThan(0);
    }
  });

  it('returns no profile for unknown strategy codes', () => {
    expect(getStrategyInefficiencyProfile('H8')).toBeUndefined();
  });
});
