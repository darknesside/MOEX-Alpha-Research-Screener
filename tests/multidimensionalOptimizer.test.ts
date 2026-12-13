import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOptimizerTrainRequest,
  generateBroadOptimizerCandidates,
  generateRefinementCandidates,
  getOptimizerDimensions,
  scorePortfolioTrain,
  rankPortfolioTrainCandidates,
} from '../src/engine/multidimensionalOptimizer.ts';

const baseParams = {
  lookbackDays: 40,
  zScoreThreshold: 1.8,
  holdingDays: 5,
  minTurnoverRub: 300_000_000,
};

describe('Multidimensional optimizer candidate generation', () => {
  it('covers common material dimensions and only strategy-specific dimensions', () => {
    const h1 = getOptimizerDimensions('H1').map((item) => item.key);
    assert.ok(h1.includes('lookbackDays'));
    assert.ok(h1.includes('zScoreThreshold'));
    assert.ok(h1.includes('holdingDays'));
    assert.ok(h1.includes('minTurnoverRub'));
    assert.ok(h1.includes('stopLossMode'));
    assert.ok(!h1.includes('bbPeriod'));
    assert.ok(!h1.includes('pairUniverse'));

    assert.ok(getOptimizerDimensions('H2').some((item) => item.key === 'benchmarkMode'));
    assert.ok(getOptimizerDimensions('H3').some((item) => item.key === 'factorCode'));
    assert.ok(getOptimizerDimensions('H5').some((item) => item.key === 'bbPeriod'));
    assert.ok(!getOptimizerDimensions('H5').some((item) => item.key === 'zScoreThreshold'));
    assert.ok(!getOptimizerDimensions('H6').some((item) => item.key === 'zScoreThreshold'));
    assert.ok(getOptimizerDimensions('H6').some((item) => item.key === 'turnoverRatioThreshold'));
    const h7 = getOptimizerDimensions('H7').map((item) => item.key);
    assert.ok(h7.includes('pairUniverse'));
    assert.ok(!h7.includes('stopLossMode'));
    assert.ok(!h7.includes('takeProfitMode'));
  });

  it('removes the external TEST interval from every search evaluation request', () => {
    const baseRequest = {
      strategyCode: 'H1', params: baseParams, dateFrom: '2022-01-03', dateTo: '2026-12-11', trainEndDate: '2024-12-31',
      commissionBuyBps: 3.45, commissionSellBps: 3.45, exchangeFeeBps: 0, futuresContractFeeRub: 1.5,
      slippageModel: 'fixed' as const, slippageBps: 3,
    };
    const trainOnly = buildOptimizerTrainRequest(baseRequest, baseParams);
    assert.equal(trainOnly.dateTo, baseRequest.trainEndDate);
    assert.equal(trainOnly.trainEndDate, baseRequest.trainEndDate);
    assert.equal(trainOnly.runWalkForward, true);
  });

  it('generates deterministic, unique broad candidates within the requested budget', () => {
    const first = generateBroadOptimizerCandidates('H2', baseParams, 250, 123);
    const second = generateBroadOptimizerCandidates('H2', baseParams, 250, 123);
    assert.equal(first.length, 250);
    assert.deepEqual(first.map((item) => item.candidateKey), second.map((item) => item.candidateKey));
    assert.equal(new Set(first.map((item) => item.candidateKey)).size, first.length);
    assert.ok(first.every((item) => item.phase === 'BROAD'));
    assert.ok(first.every((item) => [
      'sector_index',
      'equal_weight_basket',
      'turnover_weighted_basket',
    ].includes(item.params.benchmarkMode ?? '')));
    assert.ok(first.every((item) => item.params.benchmarkMode !== 'cap_weight_basket'));
  });

  it('does not inject irrelevant strategy parameters into the candidate', () => {
    const h5 = generateBroadOptimizerCandidates('H5', baseParams, 25, 7);
    assert.ok(h5.every((item) => item.params.bbPeriod !== undefined));
    assert.ok(h5.every((item) => item.params.bbStdDev !== undefined));
    assert.ok(h5.every((item) => item.params.benchmarkMode === undefined));
    assert.ok(h5.every((item) => item.params.pairUniverse === undefined));
    assert.ok(h5.every((item) => item.params.zScoreThreshold === baseParams.zScoreThreshold));
  });

  it('does not refine candidates without valid Walk-Forward evidence', () => {
    const broad = generateBroadOptimizerCandidates('H1', baseParams, 50, 23);
    const noWalkForward = broad.map((candidate) => ({ candidateKey: candidate.candidateKey, trainScore: 5, walkForwardScore: -10 }));
    const refined = generateRefinementCandidates('H1', baseParams, noWalkForward, broad, 20, 31);
    assert.equal(refined.length, 0);
  });

  it('keeps H4 explicitly in research-only mode in every generated candidate', () => {
    const h4 = generateBroadOptimizerCandidates('H4', baseParams, 20, 1);
    assert.ok(h4.every((item) => item.params.allowUnverifiedPitResearch === true));
  });

  it('refines multiple high-quality TRAIN/Walk-Forward regions without accepting TEST fields', () => {
    const broad = generateBroadOptimizerCandidates('H1', baseParams, 300, 11);
    const scores = broad.slice(0, 40).map((candidate, index) => ({
      candidateKey: candidate.candidateKey,
      trainScore: 0.5 + index / 100,
      walkForwardScore: 0.4 + index / 120,
    }));
    const refined = generateRefinementCandidates('H1', baseParams, scores, broad, 100, 91);
    assert.equal(refined.length, 100);
    assert.ok(refined.every((item) => item.phase === 'REFINEMENT'));
    assert.equal(new Set([...broad, ...refined].map((item) => item.candidateKey)).size, broad.length + refined.length);
  });

  it('rejects unknown strategies and unreasonable budgets', () => {
    assert.throws(() => getOptimizerDimensions('H8'), /не поддерживает стратегию H8/);
    assert.throws(() => generateBroadOptimizerCandidates('H1', baseParams, 25_001), /от 1 до 25 000/);
  });
});


describe('Portfolio TRAIN scoring and ranking', () => {
  it('uses liquidation return when available and penalizes drawdown', () => {
    const score = scorePortfolioTrain({
      sharpeRatio: 2,
      totalNetReturnPct: 20,
      liquidationNetReturnPct: 10,
      maxDrawdownPct: -5,
    });
    assert.ok(Math.abs(score - 1.4) < 1e-10);
    const worseDrawdown = scorePortfolioTrain({
      sharpeRatio: 2,
      totalNetReturnPct: 20,
      liquidationNetReturnPct: 10,
      maxDrawdownPct: -15,
    });
    assert.ok(worseDrawdown < score);
  });

  it('assigns a poor score to invalid return or drawdown metrics', () => {
    assert.equal(scorePortfolioTrain({
      sharpeRatio: 1, totalNetReturnPct: Number.NaN, maxDrawdownPct: -5,
    }), -100);
    assert.equal(scorePortfolioTrain({
      sharpeRatio: 1, totalNetReturnPct: 5, maxDrawdownPct: Number.POSITIVE_INFINITY,
    }), -100);
  });

  it('ranks candidates using only TRAIN and Walk-Forward inputs', () => {
    const candidates = [
      { candidateKey: 'wf', trainScore: 1, walkForwardScore: 2, portfolioScore: 0 },
      { candidateKey: 'portfolio', trainScore: 1, walkForwardScore: 1, portfolioScore: 4 },
      { candidateKey: 'train', trainScore: 5, walkForwardScore: 0, portfolioScore: 0 },
    ];
    const ranked = rankPortfolioTrainCandidates(candidates);
    assert.deepEqual(ranked.map((item) => item.candidateKey), ['portfolio', 'wf', 'train']);
    assert.deepEqual(candidates.map((item) => item.candidateKey), ['wf', 'portfolio', 'train']);
  });
});
