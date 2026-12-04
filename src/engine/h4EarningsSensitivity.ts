import { pitPeriodRank } from './moexCalendar.ts';
import type { MarketDataset } from './marketCache.ts';

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function sampleStd(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1));
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function calculateH4EarningsSensitivity(
  currentImpliedPe: number,
  historicalMeanPe: number,
  historicalSdPe: number,
  zThreshold = 1.35
) {
  if (!(currentImpliedPe > 0) || !(historicalSdPe > 0) || !Number.isFinite(historicalMeanPe)) return null;
  const thresholdPe = historicalMeanPe - zThreshold * historicalSdPe;
  const currentPeZ = (currentImpliedPe - historicalMeanPe) / historicalSdPe;
  const earningsDeclineToEraseDiscountPct = thresholdPe > currentImpliedPe
    ? (1 - currentImpliedPe / thresholdPe) * 100
    : 0;
  const scenarioChangesPct = [-30, -20, -10, 0, 10, 20];
  const earningsScenarios = scenarioChangesPct.map((earningsChangePct) => {
    const scenarioPe = currentImpliedPe / (1 + earningsChangePct / 100);
    return {
      earningsChangePct,
      impliedPe: Number(scenarioPe.toFixed(2)),
      peZ: Number(((scenarioPe - historicalMeanPe) / historicalSdPe).toFixed(2)),
      passesH4PeThreshold: scenarioPe <= thresholdPe,
    };
  });
  return {
    thresholdPe: Number(thresholdPe.toFixed(2)),
    currentPeZ: Number(currentPeZ.toFixed(2)),
    earningsDeclineToEraseDiscountPct: Number(earningsDeclineToEraseDiscountPct.toFixed(1)),
    passesCurrentH4PeThreshold: currentPeZ <= -zThreshold,
    earningsScenarios,
  };
}

/**
 * H4 sensitivity only: quantify how much deterioration in the latest reported
 * earnings would erase the apparent P/E discount, holding price and other
 * reported metrics constant. No values from future disclosures are used.
 */
export function validateH4EarningsSensitivity(dataset: MarketDataset, asOfDate: string, zThreshold = 1.35) {
  const rows = [];
  for (const instrument of dataset.instrumentsBySecid.values()) {
    if ((instrument.assetType !== 'stock' && instrument.assetType !== 'pref') || instrument.listingStartDate > asOfDate ||
      (instrument.delistingDate && instrument.delistingDate < asOfDate)) continue;
    const snapshots = (dataset.pitBySecid.get(instrument.secid) ?? [])
      .filter((snapshot) => snapshot.effectiveTradeDate <= asOfDate)
      .sort((a, b) => {
        const rank = pitPeriodRank(a.reportPeriod) - pitPeriodRank(b.reportPeriod);
        return rank !== 0 ? rank : a.effectiveTradeDate.localeCompare(b.effectiveTradeDate);
      });
    if (snapshots.length < 2) continue;
    const latest = snapshots[snapshots.length - 1];
    if (!(latest.pe > 0) || latest.fcfYield === null || latest.debtEbitda === null || latest.evEbitda === null) continue;
    if (latest.evEbitda < 0 && latest.debtEbitda > 0) continue;
    const ageDays = daysBetween(latest.publicationDate, asOfDate);
    if (ageDays < 0 || ageDays > 550) continue;

    const bars = dataset.barsBySecid.get(instrument.secid) ?? [];
    const todayIndex = dataset.barIdxMapBySecid.get(instrument.secid)?.get(asOfDate) ?? -1;
    if (todayIndex < 0) continue;
    const today = bars[todayIndex];
    if (!today?.isValid || !(today.adjClose > 0)) continue;

    let publicationBar = dataset.barBySecidDate.get(instrument.secid)?.get(latest.effectiveTradeDate);
    if (!publicationBar) {
      for (let index = 0; index <= todayIndex; index++) {
        const candidate = bars[index];
        if (candidate.tradeDate >= latest.effectiveTradeDate && candidate.adjClose > 0) {
          publicationBar = candidate;
          break;
        }
      }
    }
    if (!publicationBar || !(publicationBar.adjClose > 0)) continue;

    const historicalPe = snapshots.map((snapshot) => snapshot.pe).filter((pe) => Number.isFinite(pe) && pe > 0);
    if (historicalPe.length < 2) continue;
    const historicalMeanPe = mean(historicalPe);
    const historicalSdPe = Math.max(0.4, sampleStd(historicalPe));
    const currentImpliedPe = latest.pe * (today.adjClose / publicationBar.adjClose);
    const sensitivity = calculateH4EarningsSensitivity(currentImpliedPe, historicalMeanPe, historicalSdPe, zThreshold);
    if (!sensitivity) continue;

    rows.push({
      secid: instrument.secid,
      reportPeriod: latest.reportPeriod,
      publicationDate: latest.publicationDate,
      effectiveTradeDate: latest.effectiveTradeDate,
      pitAgeDays: ageDays,
      currentPrice: Number(today.adjClose.toFixed(2)),
      publicationPrice: Number(publicationBar.adjClose.toFixed(2)),
      currentImpliedPe: Number(currentImpliedPe.toFixed(2)),
      historicalMeanPe: Number(historicalMeanPe.toFixed(2)),
      historicalSdPe: Number(historicalSdPe.toFixed(2)),
      currentPeZ: sensitivity.currentPeZ,
      h4PeThreshold: sensitivity.thresholdPe,
      earningsDeclineToEraseDiscountPct: sensitivity.earningsDeclineToEraseDiscountPct,
      passesCurrentH4PeThreshold: sensitivity.passesCurrentH4PeThreshold,
      earningsScenarios: sensitivity.earningsScenarios,
    });
  }

  rows.sort((a, b) => a.currentPeZ - b.currentPeZ);
  return {
    methodology: 'PIT_latest_report_PE_price_scaled_earnings_sensitivity',
    asOfDate,
    zThreshold,
    signalRulesChanged: false,
    rows: rows.slice(0, 50),
  };
}
