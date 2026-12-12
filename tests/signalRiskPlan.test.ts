import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSignalRiskPlan, calculateRiskPlanAtrPct } from '../src/engine/signalRiskPlan.ts';

const bars = (close: number) => Array.from({ length: 15 }, (_, i) => ({
  high: close + 1,
  low: close - 1,
  close,
  adjClose: close,
  isValid: true,
}));

const base = {
  strategyCode: 'H2',
  direction: 'Long',
  deviationValue: 2,
  closePrice: 100,
  expectedCostBps: 20,
  holdingDays: 4,
  paramsSnapshot: {
    stopLossMode: 'atr',
    stopLossValue: 1.5,
    takeProfitMode: 'atr',
    takeProfitValue: 2.5,
  },
  primary: { secid: 'TEST', assetType: 'stock', lotSize: 10 },
  pair: null,
  primaryBars: bars(100),
  pairBars: [],
  referenceNotionalRub: 500_000,
};

describe('signal risk plan', () => {
  it('calculates ATR using adjusted OHLC and returns valid percentage', () => {
    const atr = calculateRiskPlanAtrPct(bars(100));
    assert.notEqual(atr, null);
    assert.ok(atr! > 1.9);
    assert.ok(atr! < 2.1);
  });

  it('sizes a Long position in whole lots and calculates stop/target prices', () => {
    const plan = buildSignalRiskPlan(base);
    assert.equal(plan.status, 'READY');
    assert.equal(plan.primaryQuantity, 5000);
    assert.ok(plan.stopLossPrice! < 100);
    assert.ok(plan.takeProfitPrice! > 100);
    assert.ok(plan.maxLossRub! > 0);
    assert.ok(plan.grossRewardRub! > plan.maxLossRub!);
    assert.equal(plan.estimatedCostsRub, 1000);
  });

  it('reverses price levels for Short positions', () => {
    const plan = buildSignalRiskPlan({ ...base, direction: 'Short' });
    assert.equal(plan.status, 'READY');
    assert.ok(plan.stopLossPrice! > 100);
    assert.ok(plan.takeProfitPrice! < 100);
  });

  it('sizes H1 in whole futures contracts and matched stock lots', () => {
    const plan = buildSignalRiskPlan({
      ...base,
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      primary: { secid: 'SBER', assetType: 'stock', lotSize: 10 },
      pair: { secid: 'SRZ6', assetType: 'future', lotSize: 100 },
      paramsSnapshot: {
        ...base.paramsSnapshot,
        futContractNotionalRub: 10_000,
        futLotSize: 100,
      },
    });
    assert.equal(plan.status, 'READY');
    assert.equal(plan.primaryQuantity, 5000);
    assert.equal(plan.pairQuantity, 50);
    assert.equal(plan.primaryDirection, 'Long');
    assert.equal(plan.pairDirection, 'Short');
    assert.equal(plan.grossExposureRub, 1_000_000);
    assert.equal(plan.stopLossPrice, null);
    assert.equal(plan.takeProfitPrice, null);
  });

  it('sizes both H7 legs according to hedge ratio and whole lots', () => {
    const plan = buildSignalRiskPlan({
      ...base,
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      primary: { secid: 'SBER', assetType: 'stock', lotSize: 10 },
      pair: { secid: 'SBERP', assetType: 'pref', lotSize: 10 },
      paramsSnapshot: { ...base.paramsSnapshot, hedgeRatio: 2, legBPrice: 50 },
      pairBars: bars(50),
    });
    assert.equal(plan.status, 'READY');
    assert.equal(plan.primaryQuantity! % 10, 0);
    assert.equal(plan.pairQuantity! % 10, 0);
    assert.ok(plan.primaryNotionalRub! > 0);
    assert.ok(plan.pairNotionalRub! > plan.primaryNotionalRub!);
    assert.equal(plan.primaryDirection, 'Short');
    assert.equal(plan.pairDirection, 'Long');
    assert.equal(plan.stopLossPrice, null);
  });

  it('does not fabricate a plan when ATR or stop/target parameters are missing', () => {
    const plan = buildSignalRiskPlan({
      ...base,
      primaryBars: bars(100).slice(0, 10),
    });
    assert.equal(plan.status, 'UNAVAILABLE');
    assert.equal(plan.maxLossRub, null);
    assert.match(plan.reason ?? '', /Stop-Loss/);
  });
});
