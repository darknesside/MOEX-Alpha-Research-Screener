export interface OosEvidenceMetrics {
  totalTrades: number;
  trainMeanTradeReturnPct?: number;
  testNetReturnPct?: number;
  testMeanTradeReturnPct?: number;
  testSharpeRatio?: number;
  testTrades?: number;
}

/**
 * Re-checks persisted metrics at the approval boundary instead of trusting
 * a stored checklist flag on its own.
 */
export function hasCompleteOosEvidence(metrics: OosEvidenceMetrics): boolean {
  return (
    Number.isFinite(metrics.totalTrades) &&
    metrics.totalTrades >= 40 &&
    typeof metrics.testTrades === 'number' &&
    Number.isFinite(metrics.testTrades) &&
    metrics.testTrades >= 15 &&
    typeof metrics.trainMeanTradeReturnPct === 'number' &&
    Number.isFinite(metrics.trainMeanTradeReturnPct) &&
    metrics.trainMeanTradeReturnPct > 0 &&
    typeof metrics.testNetReturnPct === 'number' &&
    Number.isFinite(metrics.testNetReturnPct) &&
    metrics.testNetReturnPct > 0 &&
    typeof metrics.testMeanTradeReturnPct === 'number' &&
    Number.isFinite(metrics.testMeanTradeReturnPct) &&
    metrics.testMeanTradeReturnPct > 0 &&
    typeof metrics.testSharpeRatio === 'number' &&
    Number.isFinite(metrics.testSharpeRatio) &&
    metrics.testSharpeRatio > 0.2
  );
}
