import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getStrategyConstructionProfile,
  STRATEGY_CONSTRUCTION_PROFILES,
  STRATEGY_CONSTRUCTION_LABELS,
  RETURN_ENGINE_LABELS,
} from '../src/engine/strategyConstructionTaxonomy.ts';

describe('strategy construction taxonomy', () => {
  it('classifies all current H1-H7 strategies exactly once', () => {
    assert.deepEqual(
      STRATEGY_CONSTRUCTION_PROFILES.map((profile) => profile.strategyCode).sort(),
      ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'],
    );
  });

  it('uses valid labels and non-empty economic descriptions', () => {
    for (const profile of STRATEGY_CONSTRUCTION_PROFILES) {
      assert.ok(STRATEGY_CONSTRUCTION_LABELS[profile.construction]);
      assert.ok(profile.engines.length > 0);
      assert.ok(profile.engines.every((engine) => RETURN_ENGINE_LABELS[engine]));
      assert.ok(profile.hedgeDescription.length > 20);
      assert.ok(profile.residualRisks.length > 0);
      assert.ok(profile.classificationNote.length > 20);
    }
  });

  it('does not equate market neutrality with no risk', () => {
    for (const code of ['H1', 'H2', 'H7']) {
      const profile = getStrategyConstructionProfile(code);
      assert.ok(profile);
      assert.ok(profile.residualRisks.length >= 3);
    }
  });

  it('returns undefined for an unknown strategy', () => {
    assert.equal(getStrategyConstructionProfile('H8'), undefined);
  });
});
