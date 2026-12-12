import { describe, expect, it } from 'bun:test';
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
    expect(atr).not.toBeNull();
    expect(atr!).toBeGreaterThan(1.9);
    expect(atr!).toBeLessThan(2.1);
  });

  it('sizes a Long position in whole lots and calculates stop/target prices', () => {
    const plan = buildSignalRiskPlan(base);
    expect(plan.status).toBe('READY');
    expect(plan.primaryQuantity).toBe(5000);
    expect(plan.stopLossPrice).toBeLessThan(100);
    expect(plan.takeProfitPrice).toBeGreaterThan(100);
    expect(plan.maxLossRub).toBeGreaterThan(0);
    expect(plan.grossRewardRub).toBeGreaterThan(plan.maxLossRub);
    expect(plan.estimatedCostsRub).toBe(1000);
  });

  it('reverses price levels for Short positions', () => {
    const plan = buildSignalRiskPlan({ ...base, direction: 'Short' });
    expect(plan.status).toBe('READY');
    expect(plan.stopLossPrice).toBeGreaterThan(100);
    expect(plan.takeProfitPrice).toBeLessThan(100);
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
    expect(plan.status).toBe('READY');
    expect(plan.primaryQuantity).toBe(5000);
    expect(plan.pairQuantity).toBe(50);
    expect(plan.primaryDirection).toBe('Long');
    expect(plan.pairDirection).toBe('Short');
    expect(plan.grossExposureRub).toBe(1_000_000);
    expect(plan.stopLossPrice).toBeNull();
    expect(plan.takeProfitPrice).toBeNull();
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
    expect(plan.status).toBe('READY');
    expect(plan.primaryQuantity! % 10).toBe(0);
    expect(plan.pairQuantity! % 10).toBe(0);
    expect(plan.primaryNotionalRub!).toBeGreaterThan(0);
    expect(plan.pairNotionalRub!).toBeGreaterThan(plan.primaryNotionalRub!);
    expect(plan.primaryDirection).toBe('Short');
    expect(plan.pairDirection).toBe('Long');
    expect(plan.stopLossPrice).toBeNull();
  });

  it('does not fabricate a plan when ATR or stop/target parameters are missing', () => {
    const plan = buildSignalRiskPlan({
      ...base,
      primaryBars: bars(100).slice(0, 10),
    });
    expect(plan.status).toBe('UNAVAILABLE');
    expect(plan.maxLossRub).toBeNull();
    expect(plan.reason).toContain('Stop-Loss');
  });
});
