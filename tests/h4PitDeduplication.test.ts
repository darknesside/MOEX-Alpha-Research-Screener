import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deduplicateH4PitSnapshots } from '../src/engine/h4EarningsSensitivity.ts';
import type { PitSnapshot } from '../src/engine/marketCache.ts';

function snapshot(overrides: Partial<PitSnapshot> & Pick<PitSnapshot, 'reportPeriod' | 'standard' | 'effectiveTradeDate' | 'publicationDate'>): PitSnapshot {
  return {
    secid: 'TEST',
    reportPeriod: '2024-Q1',
    standard: 'IFRS',
    publicationDate: '2024-05-15',
    effectiveTradeDate: '2024-05-16',
    isRestatement: false,
    pe: 10,
    evEbitda: 5,
    pb: 1,
    evSales: 1,
    fcfYield: 6,
    debtEbitda: 1,
    roe: 10,
    ...overrides,
  };
}

describe('H4 PIT history deduplication', () => {
  it('keeps only the latest available revision for each reporting period', () => {
    const result = deduplicateH4PitSnapshots([
      snapshot({ reportPeriod: '2024-Q1', effectiveTradeDate: '2024-05-16', publicationDate: '2024-05-15', pe: 10 }),
      snapshot({ reportPeriod: '2024-Q1', effectiveTradeDate: '2024-06-20', publicationDate: '2024-06-19', pe: 12, isRestatement: true }),
      snapshot({ reportPeriod: '2024-Q2', effectiveTradeDate: '2024-08-20', publicationDate: '2024-08-19', pe: 14 }),
    ]);

    assert.equal(result.length, 2);
    assert.equal(result[0].pe, 12);
    assert.equal(result[0].isRestatement, true);
    assert.equal(result[1].reportPeriod, '2024-Q2');
  });

  it('does not mix RAS and IFRS observations in one historical P/E distribution', () => {
    const result = deduplicateH4PitSnapshots([
      snapshot({ reportPeriod: '2023-Q4', standard: 'IFRS', effectiveTradeDate: '2024-03-01', publicationDate: '2024-02-29', pe: 8 }),
      snapshot({ reportPeriod: '2024-Q1', standard: 'IFRS', effectiveTradeDate: '2024-05-16', publicationDate: '2024-05-15', pe: 10 }),
      snapshot({ reportPeriod: '2024-Q1', standard: 'RAS', effectiveTradeDate: '2024-05-20', publicationDate: '2024-05-19', pe: 20 }),
      snapshot({ reportPeriod: '2024-Q2', standard: 'RAS', effectiveTradeDate: '2024-08-20', publicationDate: '2024-08-19', pe: 22 }),
    ]);

    assert.equal(result.length, 2);
    assert.ok(result.every((row) => row.standard === 'RAS'));
    assert.deepEqual(result.map((row) => row.pe), [20, 22]);
  });

  it('returns an empty series for empty PIT input', () => {
    assert.deepEqual(deduplicateH4PitSnapshots([]), []);
  });
});
