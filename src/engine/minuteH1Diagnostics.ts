/**
 * Minute H1 research diagnostics.
 *
 * This deliberately does NOT emit executable trading signals: dividend PV,
 * order-book execution and contract-level roll identity are not yet available
 * in the minute dataset. It measures synchronized basis dislocations and
 * applies a conservative indicative two-leg cost hurdle only.
 */
import { getKeyRateForDate } from './marketCache.ts';
import type { MarketDataset, BarPoint } from './marketCache.ts';
import { calculateH1DividendAdjustedFairBasis, getKnownForwardDividends } from './h1DividendFairValue.ts';
import { calcDaysToQuarterlyFortsExpiry, getNextQuarterlyFortsExpiry } from './moexCalendar.ts';

export interface MinuteH1Options {
  lookbackBars?: number;
  zScoreThreshold?: number;
  minMinuteTurnoverRub?: number;
  commissionBpsPerSide?: number;
  slippageBpsPerSide?: number;
  futuresFeeRubPerContractSide?: number;
}

export interface MinuteH1PairDiagnostic {
  secid: string;
  pairSecid: string;
  timestamp: string;
  spotPrice: number;
  futurePricePerShare: number;
  basisPct: number;
  fairBasisPct: number;
  excessBasisPct: number;
  rollingMeanExcessBasisPct: number;
  knownDividendCount: number;
  rateFallbackUsed: boolean;
  basisDeviationBps: number;
  zScore: number;
  averageSpotTurnoverRub: number;
  averageFutureTurnoverRub: number;
  estimatedTwoLegRoundTripCostBps: number;
  status: 'RESEARCH_CANDIDATE' | 'FILTERED_COSTS' | 'FILTERED_LIQUIDITY';
  limitations: string[];
}

export interface MinuteH1Diagnostics {
  generatedAt: string;
  timeframe: '1m';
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
  pairs: MinuteH1PairDiagnostic[];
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

export function evaluateMinuteH1Diagnostics(
  dataset: MarketDataset,
  minuteBarsBySecidTime: Map<string, Map<string, BarPoint>>,
  options: MinuteH1Options = {},
  now = new Date()
): MinuteH1Diagnostics {
  const lookbackBars = Math.max(30, Math.min(600, Math.floor(options.lookbackBars ?? 60)));
  const zThreshold = Math.max(0.5, options.zScoreThreshold ?? 2);
  const minTurnover = Math.max(0, options.minMinuteTurnoverRub ?? 100_000);
  const commission = Math.max(0, options.commissionBpsPerSide ?? 3.45);
  const slippage = Math.max(0, options.slippageBpsPerSide ?? 3);
  const futuresFee = Math.max(0, options.futuresFeeRubPerContractSide ?? 1.5);
  const maps = minuteBarsBySecidTime;
  const instruments = dataset.instrumentsBySecid;
  const limitations = [
    'MOEX ISS может отдавать минутные свечи с задержкой; это не realtime feed.',
    'Исследовательская минутная диагностика, не торговый сигнал и не команда на исполнение.',
    'PIT-дивиденды учитываются по announcementDate источника; исходная временная метка объявления может быть недоступна.',
    'Издержки ориентировочные: комиссия, проскальзывание и сбор за фьючерс; стакан и market impact не моделируются.',
    'Сигналы не рассчитываются через границу смены квартального контракта; после ролловера требуется полный lookback внутри новой серии.',
  ];
  const pairs: MinuteH1PairDiagnostic[] = [];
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
      // The caller supplies map entries for the explicitly configured minute
      // universe, including empty maps for pairs with zero returned bars.
      // Ignore other daily/hourly futures rather than reporting them as missing
      // minute history.
      if (!maps.has(future.secid) || !maps.has(spot.secid)) continue;
      candidatePairs++;
      const futureMap = maps.get(future.secid)!;
      const spotMap = maps.get(spot.secid)!;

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

      // Use a contiguous window from the latest known quarterly contract only.
      // Never calculate an intraday basis z-score across a synthetic roll boundary.
      const latestTimestamp = timestamps[timestamps.length - 1];
      const latestContract = futureMap.get(latestTimestamp)?.contractSecid ?? null;
      const historyTimes: string[] = [];
      if (latestContract) {
        for (let idx = timestamps.length - 1; idx >= 0; idx--) {
          const timestamp = timestamps[idx];
          const contract = futureMap.get(timestamp)?.contractSecid ?? null;
          if (!contract || contract !== latestContract) break;
          historyTimes.push(timestamp);
          if (historyTimes.length >= lookbackBars + 1) break;
        }
        historyTimes.reverse();
      }
      if (historyTimes.length < lookbackBars + 1) {
        insufficientHistoryPairs++;
        continue;
      }
      const excessBasisHistory: number[] = [];
      const spotHistory: BarPoint[] = [];
      const futureHistory: BarPoint[] = [];
      let invalid = false;
      let currentFairBasisPct = 0;
      let currentKnownDividendCount = 0;
      let currentRateFallbackUsed = false;
      for (const timestamp of historyTimes) {
        const spotBar = spotMap.get(timestamp)!;
        const futureBar = futureMap.get(timestamp)!;
        if (!spotBar.isValid || !futureBar.isValid || spotBar.close <= 0 ||
          futureBar.close <= 0 || future.lotSize <= 0) {
          invalid = true;
          break;
        }
        const valuationDate = timestamp.slice(0, 10);
        const annualRatePct = getKeyRateForDate(dataset, valuationDate);
        const rateFallbackUsed = annualRatePct === null;
        const effectiveRatePct = annualRatePct ?? 16;
        const expiryDate = getNextQuarterlyFortsExpiry(valuationDate);
        const daysToExpiry = calcDaysToQuarterlyFortsExpiry(valuationDate);
        const dividendData = getKnownForwardDividends(
          dataset,
          spot.secid,
          valuationDate,
          expiryDate,
          spot.currency
        );
        if (dividendData.conflictingDividendDates > 0) {
          invalid = true;
          break;
        }
        const fairValue = calculateH1DividendAdjustedFairBasis({
          spotPrice: spotBar.close,
          annualRatePct: effectiveRatePct,
          daysToExpiry,
          dividends: dividendData.knownDividends.map((event) => ({
            amountPerShare: event.valueNumeric,
            daysToExDate: Math.max(0, Math.round(
              (Date.parse(`${event.exDate}T00:00:00Z`) - Date.parse(`${valuationDate}T00:00:00Z`)) / 86_400_000
            )),
          })),
        });
        if (!fairValue) {
          invalid = true;
          break;
        }
        const rawBasisPct = (futureBar.close / future.lotSize / spotBar.close - 1) * 100;
        excessBasisHistory.push(rawBasisPct - fairValue.dividendAdjustedFairBasisPct);
        spotHistory.push(spotBar);
        futureHistory.push(futureBar);
        currentFairBasisPct = fairValue.dividendAdjustedFairBasisPct;
        currentKnownDividendCount = dividendData.knownDividends.length;
        currentRateFallbackUsed = rateFallbackUsed;
      }
      if (invalid || excessBasisHistory.length !== lookbackBars + 1) {
        insufficientHistoryPairs++;
        continue;
      }

      const currentExcessBasis = excessBasisHistory[excessBasisHistory.length - 1];
      const reference = excessBasisHistory.slice(0, -1);
      const rollingMean = mean(reference);
      const sd = standardDeviation(reference, rollingMean);
      if (sd <= 1e-8) {
        insufficientHistoryPairs++;
        continue;
      }
      const deviationPct = currentExcessBasis - rollingMean;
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
      let status: MinuteH1PairDiagnostic['status'];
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
        basisPct: Number(((futureHistory[futureHistory.length - 1].close / future.lotSize / spotPrice - 1) * 100).toFixed(4)),
        fairBasisPct: Number(currentFairBasisPct.toFixed(4)),
        excessBasisPct: Number(currentExcessBasis.toFixed(4)),
        rollingMeanExcessBasisPct: Number(rollingMean.toFixed(4)),
        knownDividendCount: currentKnownDividendCount,
        rateFallbackUsed: currentRateFallbackUsed,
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
    ? Math.max(0, Math.round((now.getTime() - Date.parse(`${latestBarAt.replace(' ', 'T')}+03:00`)) / 60_000))
    : null;

  return {
    generatedAt: now.toISOString(),
    timeframe: '1m',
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
