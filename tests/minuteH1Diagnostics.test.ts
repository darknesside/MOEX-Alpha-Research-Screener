import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMinuteH1Diagnostics } from '../src/engine/minuteH1Diagnostics.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

function withMinuteH1History() {
  const dataset = createTestMarketDataset({ sessionsCount: 60 });
  const spotMap = new Map<string, ReturnType<typeof makeBar>>();
  const futureMap = new Map<string, ReturnType<typeof makeBar>>();
  for (let i = 0; i < 61; i++) {
    const timestamp = new Date(Date.UTC(2026, 11, 9, 8, i))
      .toISOString().slice(0, 19).replace('T', ' ');
    const spot = 280 + Math.sin(i * 0.1);
    const basisPct = i === 60 ? 2.8 : 2 + Math.sin(i * 0.7) * 0.015;
    spotMap.set(timestamp, makeBar(timestamp, spot, {
      turnoverRub: 1_000_000,
    }));
    const futureBar = makeBar(timestamp, spot * 100 * (1 + basisPct / 100), {
      turnoverRub: 1_000_000,
    });
    futureBar.contractSecid = 'SBRFZ6';
    futureMap.set(timestamp, futureBar);
  }
  dataset.eventsBySecid.set('SBER', [{
    eventType: 'dividend',
    exDate: '2026-12-15',
    announcementDate: '2026-12-08',
    valueNumeric: 1,
    currency: 'RUB',
    description: 'PIT dividend fixture',
  }]);
  const minuteMaps = new Map([
    ['SBER', spotMap],
    ['SBRF-FUT', futureMap],
  ]);
  return { dataset, minuteMaps };
}

describe('minute H1 research diagnostics', () => {
  it('detects a synchronized minute basis dislocation after costs and PIT adjustments', () => {
    const { dataset, minuteMaps } = withMinuteH1History();
    const result = evaluateMinuteH1Diagnostics(dataset, minuteMaps, {
      lookbackBars: 60,
      zScoreThreshold: 2,
      minMinuteTurnoverRub: 100_000,
    }, new Date('2026-12-09T09:01:00Z'));

    assert.equal(result.mode, 'research_only');
    assert.equal(result.timeframe, '1m');
    assert.equal(result.synchronizedPairs, 1);
    // MOEX timestamps are Moscow local time (UTC+3), independent of host timezone.
    assert.equal(result.dataAgeMinutes, 181);
    assert.equal(result.zScoreThresholdPassed, 1);
    assert.equal(result.researchCandidates, 1);
    assert.equal(result.pairs[0].status, 'RESEARCH_CANDIDATE');
    assert.equal(result.pairs[0].knownDividendCount, 1);
    assert.ok(result.pairs[0].estimatedTwoLegRoundTripCostBps > 25);
    assert.ok(result.pairs[0].basisDeviationBps > result.pairs[0].estimatedTwoLegRoundTripCostBps);
    assert.ok(result.limitations.some((item) => item.includes('realtime')));
  });


  it('rejects minute history when quarterly contract provenance is missing', () => {
    const { dataset, minuteMaps } = withMinuteH1History();
    for (const bar of minuteMaps.get('SBRF-FUT')!.values()) {
      bar.contractSecid = null;
    }
    const result = evaluateMinuteH1Diagnostics(dataset, minuteMaps, {
      lookbackBars: 60,
      zScoreThreshold: 2,
      minMinuteTurnoverRub: 100_000,
    }, new Date('2026-12-09T09:01:00Z'));

    assert.equal(result.synchronizedPairs, 1);
    assert.equal(result.insufficientHistoryPairs, 1);
    assert.equal(result.researchCandidates, 0);
  });

  it('ignores futures outside the explicitly loaded minute universe', () => {
    const dataset = createTestMarketDataset({ sessionsCount: 60 });
    dataset.instrumentsBySecid.set('VTBR-FUT', {
      secid: 'VTBR-FUT',
      name: 'VTBR future',
      shortName: 'VTBR Fut',
      assetType: 'future',
      sector: 'Финансы',
      currency: 'RUB',
      lotSize: 100,
      underlyingSecid: 'VTBR',
      expiryDate: null,
      listingStartDate: '2022-01-03',
      delistingDate: null,
      isActive: true,
      avgDailyTurnoverRub: 1_000_000,
    });
    const { minuteMaps } = withMinuteH1History();
    // Only SBER / SBRF-FUT are included in the requested minute universe.
    const result = evaluateMinuteH1Diagnostics(dataset, minuteMaps, {
      lookbackBars: 60,
      zScoreThreshold: 2,
      minMinuteTurnoverRub: 100_000,
    }, new Date('2026-12-09T09:01:00Z'));

    assert.equal(result.candidatePairs, 1);
    assert.equal(result.insufficientHistoryPairs, 0);
  });

  it('does not fabricate minute candidates when minute history is missing', () => {
    const dataset = createTestMarketDataset({ sessionsCount: 60 });
    const result = evaluateMinuteH1Diagnostics(dataset, new Map([
      ['SBER', new Map()],
      ['SBRF-FUT', new Map()],
    ]));
    assert.equal(result.timeframe, '1m');
    assert.equal(result.candidatePairs, 1);
    assert.equal(result.synchronizedPairs, 0);
    assert.equal(result.researchCandidates, 0);
    assert.equal(result.latestBarAt, null);
  });
});
