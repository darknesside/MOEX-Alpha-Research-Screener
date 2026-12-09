/**
 * Hourly H1 research diagnostics.
 *
 * This deliberately does NOT emit executable trading signals: dividend PV,
 * order-book execution and contract-level roll identity are not yet available
 * in the hourly dataset. It measures synchronized basis dislocations and
 * applies a conservative indicative two-leg cost hurdle only.
 */
import type { MarketDataset, BarPoint } from './marketCache.ts';

export interface HourlyH1Options {
  lookbackBars?: number;
  zScoreThreshold?: number;
  minHourlyTurnoverRub?: number;
  commissionBpsPerSide?: number;
  slippageBpsPerSide?: number;
  futuresFeeRubPerContractSide?: number;
}

export interface HourlyH1PairDiagnostic {
  secid: string;
  pairSecid: string;
  timestamp: string;
  spotPrice: number;
  futurePricePerShare: number;
  basisPct: number;
  rollingMeanBasisPct: number;
  basisDeviationBps: number;
  zScore: number;
  averageSpotTurnoverRub: number;
  averageFutureTurnoverRub: number;
  estimatedTwoLegRoundTripCostBps: number;
  status: 'RESEARCH_CANDIDATE' | 'FILTERED_COSTS' | 'FILTERED_LIQUIDITY';
  limitations: string[];
}

export interface HourlyH1Diagnostics {
  generatedAt: string;
  timeframe: '1h';
  mode: 'research_only';
  latestBarAt: string | null;
  dataAgeMinutes: number | null;
  candidatePairs: number;
  synchronizedPairs: number;
  insufficientHistoryPairs: number;
  liquidityFilteredPairs: number;
  zScoreThresholdPassed: number;
  costFilteredPairs: number;
  researchCandidates: number;
  estimatedRoundTripCostBpsPerLeg: number;
  pairs: HourlyH1PairDiagnostic[];
  limitations: string[];
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function standardDeviation(values: number[], center: number): number {
  if (values.length < 2) return 0;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - center) ** 2, 0) / (values.length - 1));
}

function averageTurnover(bars: BarPoint[]): number {
  return mean(bars.map((bar) => Number.isFinite(bar.turnoverRub) ? Math.max(0, bar.turnoverRub) : 0));
}

export function evaluateHourlyH1Diagnostics(
  dataset: MarketDataset,
  options: HourlyH1Options = {},
  now = new Date()
): HourlyH1Diagnostics {
  const lookbackBars = Math.max(20, Math.min(240, Math.floor(options.lookbackBars ?? 48)));
  const zThreshold = Math.max(0.5, options.zScoreThreshold ?? 2);
  const minTurnover = Math.max(0, options.minHourlyTurnoverRub ?? 20_000_000);
  const commission = Math.max(0, options.commissionBpsPerSide ?? 3.45);
  const slippage = Math.max(0, options.slippageBpsPerSide ?? 3);
  const futuresFee = Math.max(0, options.futuresFeeRubPerContractSide ?? 1.5);
  const maps = dataset.hourlyBarBySecidTime;
  const instruments = dataset.instrumentsBySecid;
  const limitations = [
    'Исследовательская диагностика, не торговый сигнал и не команда на исполнение.',
    'Внутридневная fair value пока не корректирует базис на PIT-дивиденды.',
    'Издержки ориентировочные: комиссия, проскальзывание и сбор за фьючерс; стакан и market impact не моделируются.',
    'В часовой склейке пока нет идентификатора конкретного квартального контракта для точного моделирования ролловера.',
  ];
  const pairs: HourlyH1PairDiagnostic[] = [];
  let candidatePairs = 0;
  let synchronizedPairs = 0;
  let insufficientHistoryPairs = 0;
  let liquidityFilteredPairs = 0;
  let zScoreThresholdPassed = 0;
  let costFilteredPairs = 0;
  let latestBarAt: string | null = null;

  for (const future of instruments.values()) {
      if (future.assetType !== 'future' || !future.underlyingSecid) continue;
      const spot = instruments.get(future.underlyingSecid);
      if (!spot || spot.assetType !== 'stock' && spot.assetType !== 'pref') continue;
      candidatePairs++;
      const futureMap = maps?.get(future.secid);
      const spotMap = maps?.get(spot.secid);
      if (!futureMap || !spotMap) {
        insufficientHistoryPairs++;
        continue;
      }

      const timestamps = Array.from(futureMap.keys())
        .filter((timestamp) => spotMap.has(timestamp))
        .sort();
      if (timestamps.length > 0) {
        synchronizedPairs++;
        const lastTimestamp = timestamps[timestamps.length - 1];
        if (!latestBarAt || lastTimestamp > latestBarAt) latestBarAt = lastTimestamp;
      }
      if (timestamps.length < lookbackBars + 1) {
        insufficientHistoryPairs++;
        continue;
      }

      const historyTimes = timestamps.slice(-(lookbackBars + 1));
      const basisHistory: number[] = [];
      const spotHistory: BarPoint[] = [];
      const futureHistory: BarPoint[] = [];
      let invalid = false;
      for (const timestamp of historyTimes) {
        const spotBar = spotMap.get(timestamp)!;
        const futureBar = futureMap.get(timestamp)!;
        if (!spotBar.isValid || !futureBar.isValid || spotBar.close <= 0 ||
          futureBar.close <= 0 || future.lotSize <= 0) {
          invalid = true;
          break;
        }
        basisHistory.push((futureBar.close / future.lotSize / spotBar.close - 1) * 100);
        spotHistory.push(spotBar);
        futureHistory.push(futureBar);
      }
      if (invalid || basisHistory.length !== lookbackBars + 1) {
        insufficientHistoryPairs++;
        continue;
      }

      const currentBasis = basisHistory[basisHistory.length - 1];
      const reference = basisHistory.slice(0, -1);
      const rollingMean = mean(reference);
      const sd = standardDeviation(reference, rollingMean);
      if (sd <= 1e-8) {
        insufficientHistoryPairs++;
        continue;
      }
      const deviationPct = currentBasis - rollingMean;
      const zScore = deviationPct / sd;
      if (Math.abs(zScore) < zThreshold) continue;
      zScoreThresholdPassed++;

      const recentSpotTurn = averageTurnover(spotHistory.slice(-5));
      const recentFutureTurn = averageTurnover(futureHistory.slice(-5));
      const spotPrice = spotHistory[spotHistory.length - 1].close;
      const futurePricePerShare = futureHistory[futureHistory.length - 1].close / future.lotSize;
      const futureContractNotional = futureHistory[futureHistory.length - 1].close;
      const futureFeeBpsPerSide = futureContractNotional > 0
        ? (futuresFee / futureContractNotional) * 10_000
        : 0;
      // Two legs, each opened and closed: four commission/slippage sides in total.
      const estimatedCostBps = 4 * (commission + slippage) + 2 * futureFeeBpsPerSide;
      const basisDeviationBps = Math.abs(deviationPct) * 100;
      const latestSpotTurn = spotHistory[spotHistory.length - 1].turnoverRub;
      const latestFutureTurn = futureHistory[futureHistory.length - 1].turnoverRub;
      const liquidityOk = latestSpotTurn > 0 && latestFutureTurn > 0 &&
        recentSpotTurn >= minTurnover && recentFutureTurn >= minTurnover;
      let status: HourlyH1PairDiagnostic['status'];
      if (!liquidityOk) {
        liquidityFilteredPairs++;
        status = 'FILTERED_LIQUIDITY';
      } else if (basisDeviationBps <= estimatedCostBps) {
        costFilteredPairs++;
        status = 'FILTERED_COSTS';
      } else {
        status = 'RESEARCH_CANDIDATE';
      }

      pairs.push({
        secid: spot.secid,
        pairSecid: future.secid,
        timestamp: historyTimes[historyTimes.length - 1],
        spotPrice: Number(spotPrice.toFixed(4)),
        futurePricePerShare: Number(futurePricePerShare.toFixed(4)),
        basisPct: Number(currentBasis.toFixed(4)),
        rollingMeanBasisPct: Number(rollingMean.toFixed(4)),
        basisDeviationBps: Number(basisDeviationBps.toFixed(2)),
        zScore: Number(zScore.toFixed(2)),
        averageSpotTurnoverRub: Math.round(recentSpotTurn),
        averageFutureTurnoverRub: Math.round(recentFutureTurn),
        estimatedTwoLegRoundTripCostBps: Number(estimatedCostBps.toFixed(2)),
        status,
        limitations,
      });
  }

  const dataAgeMinutes = latestBarAt
    ? Math.max(0, Math.round((now.getTime() - Date.parse(latestBarAt.replace(' ', 'T'))) / 60_000))
    : null;

  return {
    generatedAt: now.toISOString(),
    timeframe: '1h',
    mode: 'research_only',
    latestBarAt,
    dataAgeMinutes,
    candidatePairs,
    synchronizedPairs,
    insufficientHistoryPairs,
    liquidityFilteredPairs,
    zScoreThresholdPassed,
    costFilteredPairs,
    researchCandidates: pairs.filter((pair) => pair.status === 'RESEARCH_CANDIDATE').length,
    estimatedRoundTripCostBpsPerLeg: Number((2 * (commission + slippage)).toFixed(2)),
    pairs: pairs.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore)),
    limitations,
  };
}
