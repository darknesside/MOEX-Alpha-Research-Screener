import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildInstrumentCoverageDiagnostics } from '../src/engine/instrumentCoverage.ts';
import { createTestMarketDataset } from './helpers/datasetFixture.ts';
import { StrategyParamSchema } from '../src/types/quant.ts';

const params: StrategyParamSchema = {
  lookbackDays: 20,
  zScoreThreshold: 1.8,
  holdingDays: 5,
  minTurnoverRub: 300_000_000,
  allowUnverifiedPitResearch: false,
};

describe('Диагностика покрытия инструментов H1–H7', () => {
  it('сводит вселенную к оценённым и исключённым объектам с одной основной причиной', () => {
    const dataset = createTestMarketDataset({ sessionsCount: 70 });
    const date = dataset.allDates[dataset.allDates.length - 1];
    const paramsByStrategy = Object.fromEntries(
      ['H1','H2','H3','H4','H5','H6','H7'].map(code => [code, { ...params }])
    );
    const result = buildInstrumentCoverageDiagnostics(dataset, date, paramsByStrategy, {
      H1: 0, H2: 0, H3: 0, H4: 0, H5: 0, H6: 0, H7: 0,
    });

    assert.deepEqual(result.map(row => row.strategyCode), ['H1','H2','H3','H4','H5','H6','H7']);
    for (const row of result) {
      assert.equal(row.universeCount, row.evaluatedCount + row.excludedCount);
      assert.equal(row.exclusions.length, row.excludedCount);
      assert.equal(
        Object.values(row.exclusionReasonCounts).reduce((sum, count) => sum + (count ?? 0), 0),
        row.excludedCount,
      );
      assert.equal(row.countRule, 'one_primary_reason_per_universe_item');
      for (const item of row.exclusions) {
        assert.ok(item.reasonCode);
        assert.ok(item.reason && item.reason.length > 0);
        assert.equal(item.evaluated, false);
      }
    }
  });

  it('различает неприменимые типы активов и блокировку H4 по неподтверждённой PIT-истории', () => {
    const dataset = createTestMarketDataset({ sessionsCount: 70 });
    const date = dataset.allDates[dataset.allDates.length - 1];
    const paramsByStrategy = Object.fromEntries(
      ['H1','H2','H3','H4','H5','H6','H7'].map(code => [code, { ...params }])
    );
    const result = buildInstrumentCoverageDiagnostics(dataset, date, paramsByStrategy, {});
    const h4 = result.find(row => row.strategyCode === 'H4')!;
    assert.ok(h4.exclusions.some(item => item.reasonCode === 'MISSING_PIT_HISTORY'));
    assert.ok(h4.exclusions.some(item => item.reasonCode === 'NOT_APPLICABLE'));
  });
});
