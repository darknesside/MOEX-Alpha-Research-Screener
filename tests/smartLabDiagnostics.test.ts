import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSmartLabUnavailableNote,
  isSmartLabPageUnavailable,
  recordSmartLabFetchIssue,
  shouldRetrySmartLabFetch,
} from '../src/engine/smartLabDiagnostics.ts';

describe('Smart-Lab fetch diagnostics', () => {
  it('formats unavailable pages as a separate informational note', () => {
    assert.equal(formatSmartLabUnavailableNote([]), null);
    assert.equal(
      formatSmartLabUnavailableNote(['SBER: HTTP 404 from smart-lab.ru/page/']),
      'Smart-Lab: 1 страниц/разделов вернули HTTP 404 (данные не опубликованы для этих тикеров): SBER: HTTP 404 from smart-lab.ru/page/',
    );
  });

  it('classifies a Smart-Lab HTTP 404 as an unavailable page, not an outage', () => {
    const error = new Error('HTTP 404 from smart-lab.ru/q/SBERP/dividend/');
    assert.equal(isSmartLabPageUnavailable(error), true);
    assert.equal(shouldRetrySmartLabFetch(error), false);
  });

  it('keeps network and server failures as operational warnings eligible for retry', () => {
    for (const message of [
      'HTTP 500 from smart-lab.ru/q/SBER/dividend/',
      'Request timeout (15000ms) for smart-lab.ru',
      'socket hang up',
    ]) {
      const error = new Error(message);
      assert.equal(isSmartLabPageUnavailable(error), false);
      assert.equal(shouldRetrySmartLabFetch(error), true);
    }
  });

  it('routes expected 404 diagnostics to unavailable and other failures to warnings', () => {
    const warnings: string[] = [];
    const unavailable: string[] = [];
    recordSmartLabFetchIssue(
      'Smart-Lab dividends SBERP',
      new Error('HTTP 404 from smart-lab.ru/q/SBERP/dividend/'),
      warnings,
      unavailable,
    );
    recordSmartLabFetchIssue(
      'Smart-Lab dividends SBER',
      new Error('HTTP 503 from smart-lab.ru/q/SBER/dividend/'),
      warnings,
      unavailable,
    );

    assert.deepEqual(warnings, [
      'Smart-Lab dividends SBER: HTTP 503 from smart-lab.ru/q/SBER/dividend/',
    ]);
    assert.deepEqual(unavailable, [
      'Smart-Lab dividends SBERP: HTTP 404 from smart-lab.ru/q/SBERP/dividend/',
    ]);
  });

  it('caps warning details but preserves the full unavailable-page count', () => {
    const warnings: string[] = [];
    const unavailable: string[] = [];
    const warningCount = { value: 0 };
    for (let index = 0; index < 35; index++) {
      recordSmartLabFetchIssue('page', new Error('HTTP 404 from smart-lab.ru/page/'), warnings, unavailable, warningCount);
      recordSmartLabFetchIssue('page', new Error('HTTP 503 from smart-lab.ru/page/'), warnings, unavailable, warningCount);
    }
    assert.equal(unavailable.length, 35);
    assert.equal(warnings.length, 30);
    assert.equal(warningCount.value, 35);
  });
});
