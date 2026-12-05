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
    Number.isFinite(metrics.testTrades) &&
    Number(metrics.testTrades) >= 15 &&
    Number.isFinite(metrics.trainMeanTradeReturnPct) &&
    Number(metrics.trainMeanTradeReturnPct) > 0 &&
    Number.isFinite(metrics.testNetReturnPct) &&
    Number(metrics.testNetReturnPct) > 0 &&
    Number.isFinite(metrics.testMeanTradeReturnPct) &&
    Number(metrics.testMeanTradeReturnPct) > 0 &&
    Number.isFinite(metrics.testSharpeRatio) &&
    Number(metrics.testSharpeRatio) > 0.2
  );
}
