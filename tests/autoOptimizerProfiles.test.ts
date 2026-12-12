import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAutoOptimizerPhaseParams,
  getAutoOptimizerAllowedAxes,
  getAutoOptimizerBlockReason,
  getAutoOptimizerCandidateCount,
  getAutoOptimizerDeploymentBlockReason,
  getAutoOptimizerPhases,
} from '../src/engine/autoOptimizerProfiles.ts';

describe('Strategy-aware automatic optimizer profiles', () => {
  it('defines a deterministic signal grid and active ATR-exit grid for every H1-H7 hypothesis', () => {
    for (const strategyCode of ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']) {
      const phases = getAutoOptimizerPhases(strategyCode);
      assert.equal(phases.length, 2, `${strategyCode} must have signal and risk phases`);
      assert.equal(phases[0].id, 'signal');
      assert.equal(phases[1].id, 'risk');
      assert.equal(phases[0].xAxis.values.length, 3);
      assert.equal(phases[0].yAxis.values.length, 3);
      assert.equal(phases[1].xAxis.key, 'stopLossValue');
      assert.equal(phases[1].yAxis.key, 'takeProfitValue');
      assert.equal(phases[1].xAxis.values.length, 3);
      assert.equal(phases[1].yAxis.values.length, 3);
      assert.equal(getAutoOptimizerCandidateCount(strategyCode), 18);
    }
  });

  it('activates ATR stop-loss and take-profit modes before the risk phase', () => {
    const base = {
      lookbackDays: 40,
      zScoreThreshold: 1.8,
      holdingDays: 4,
      minTurnoverRub: 300_000_000,
      stopLossMode: 'none' as const,
      stopLossValue: 2,
      takeProfitMode: 'none' as const,
      takeProfitValue: 3,
    };
    const signalParams = applyAutoOptimizerPhaseParams('signal', base);
    assert.equal(signalParams.stopLossMode, 'none');
    assert.equal(signalParams.takeProfitMode, 'none');

    const riskParams = applyAutoOptimizerPhaseParams('risk', base);
    assert.equal(riskParams.stopLossMode, 'atr');
    assert.equal(riskParams.takeProfitMode, 'atr');
    assert.equal(riskParams.stopLossValue, 2);
    assert.equal(riskParams.takeProfitValue, 3);
    assert.equal(base.stopLossMode, 'none', 'phase application must not mutate its input');
  });

  it('uses strategy-native parameters rather than generic Z-score axes for H5 and H6', () => {
    const h5 = getAutoOptimizerPhases('H5')[0];
    assert.equal(h5.xAxis.key, 'bbPeriod');
    assert.equal(h5.yAxis.key, 'bbStdDev');

    const h6 = getAutoOptimizerPhases('H6')[0];
    assert.equal(h6.xAxis.key, 'turnoverRatioThreshold');
    assert.equal(h6.yAxis.key, 'consecutiveDays');
  });

  it('restricts manual grid axes to parameters consumed by the selected strategy', () => {
    assert.equal(getAutoOptimizerAllowedAxes('H5').has('bbPeriod'), true);
    assert.equal(getAutoOptimizerAllowedAxes('H5').has('zScoreThreshold'), false);
    assert.equal(getAutoOptimizerAllowedAxes('H6').has('consecutiveDays'), true);
    assert.equal(getAutoOptimizerAllowedAxes('H6').has('bbStdDev'), false);
    assert.equal(getAutoOptimizerAllowedAxes('H2').has('lookbackDays'), true);
    assert.equal(getAutoOptimizerAllowedAxes('H2').has('takeProfitValue'), true);
  });

  it('does not silently enable H4 research on unversioned PIT data', () => {
    const reason = getAutoOptimizerBlockReason('H4', {
      lookbackDays: 180,
      zScoreThreshold: 1.7,
      holdingDays: 5,
      minTurnoverRub: 300_000_000,
      allowUnverifiedPitResearch: false,
    });
    assert.ok(reason?.includes('H4'));
    assert.equal(getAutoOptimizerBlockReason('H4', {
      lookbackDays: 180,
      zScoreThreshold: 1.7,
      holdingDays: 5,
      minTurnoverRub: 300_000_000,
      allowUnverifiedPitResearch: true,
    }), null);
    assert.equal(getAutoOptimizerBlockReason('H2', {
      lookbackDays: 40,
      zScoreThreshold: 1.8,
      holdingDays: 5,
      minTurnoverRub: 300_000_000,
    }), null);
  });

  it('blocks activation when TRAIN or independent TEST evidence is weak and always keeps H4 research-only', () => {
    const valid = { trainTradesCount: 20, trainNetReturnPct: 4, testTradesCount: 12, testNetReturnPct: 2, testSharpe: 0.8, isOverfit: false };
    assert.equal(getAutoOptimizerDeploymentBlockReason('H2', valid), null);
    assert.match(getAutoOptimizerDeploymentBlockReason('H2', { ...valid, trainNetReturnPct: -1 }) ?? '', /TRAIN/);
    assert.match(getAutoOptimizerDeploymentBlockReason('H2', { ...valid, testNetReturnPct: -1 }) ?? '', /TEST/);
    assert.match(getAutoOptimizerDeploymentBlockReason('H2', { ...valid, testTradesCount: 2 }) ?? '', /TEST/);
    assert.match(getAutoOptimizerDeploymentBlockReason('H2', { ...valid, isOverfit: true }) ?? '', /переобуч/);
    assert.match(getAutoOptimizerDeploymentBlockReason('H4', valid) ?? '', /PIT/);
    assert.match(getAutoOptimizerDeploymentBlockReason('H1', null) ?? '', /TRAIN/);
  });

  it('rejects unknown strategy codes instead of inventing a generic profile', () => {
    assert.throws(() => getAutoOptimizerPhases('H8'), /не поддерживает стратегию H8/);
  });
});
