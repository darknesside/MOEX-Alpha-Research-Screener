/**
 * @file Движок исторического бэктестинга (Out-of-Sample, Purge/Embargo, Walk-Forward),
 * расчёт статистических тестов (Deflated Sharpe Ratio, p-value перестановок),
 * стресс-сценариев издержек/брокеров и 2D Grid-Search оптимизатора параметров.
 */
import crypto from 'node:crypto';
import {
  BacktestMetrics,
  BacktestOutput,
  BacktestRequest,
  BestTradeRemovalStat,
  ConfirmationChecklist,
  CostStressPoint,
  ExitReason,
  GridSearchAxisKey,
  GridSearchCell,
  GridSearchOutput,
  GridSearchRequest,
  StrategyParamSchema,
  StrategyStatus,
  TickerStat,
  TradeRecord,
  YearlyStat,
} from '../types/quant.ts';
import { MarketDataset, getKeyRateForDate } from './marketCache.ts';
import { getNextQuarterlyFortsExpiry } from './moexCalendar.ts';
import { evaluateSignalsWithStats } from './signalEngine.ts';
import { BROKER_TARIFFS, calcBrokerRoundTripCommissionBps } from './brokerTariffs.ts';

interface InternalTrade extends TradeRecord {
  slotWeight: number;
}

/** Рассчитывает проскальзывание на одну сторону сделки (б.п.) по модели (`fixed`, `liquidity`, `stress`). */
export function computeSlippageBpsPerSide(
  model: 'fixed' | 'liquidity' | 'stress',
  baseBps: number,
  avgTurnoverRub: number
): number {
  if (model === 'fixed') return baseBps;
  if (model === 'stress') return baseBps * 2.0;
  const ratio = avgTurnoverRub > 0 ? 3e9 / avgTurnoverRub : 2.5;
  const mult = Math.max(0.75, Math.min(3.0, Math.sqrt(ratio)));
  return Number((baseBps * mult).toFixed(2));
}

/**
 * Определяет годовую ставку фондирования (РЕПО для шортов/короткой ноги) на дату `dateStr`:
 * в режиме `cbr_dynamic` складывает историческую ключевую ставку ЦБ РФ и спред брокера.
 */
export function resolveEffectiveFundingRatePct(
  dataset: MarketDataset,
  dateStr: string,
  fundingMode: BacktestRequest['fundingMode'],
  fixedRateAnnualPct: number,
  brokerBorrowSpreadPct: number
): number {
  if (fundingMode === 'fixed') {
    return Math.max(0, fixedRateAnnualPct);
  }
  const keyRate = getKeyRateForDate(dataset, dateStr);
  if (keyRate === null) return Math.max(0, fixedRateAnnualPct);
  return Math.max(0, Number((keyRate + brokerBorrowSpreadPct).toFixed(2)));
}

function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

function normalInv(p: number): number {
  const clamped = Math.max(1e-6, Math.min(1 - 1e-6, p));
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (clamped < pLow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - clamped));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

function computeStatisticalTests(
  testTrades: InternalTrade[],
  paramsHash: string,
  regimeFilteredCount: number,
  dividendFilteredCount: number,
  atrFilteredCount: number,
  allTrades: InternalTrade[],
  fundingMode: BacktestRequest['fundingMode'],
  latestKeyRatePct: number | null,
  trialsCount?: number
) {
  const returns = testTrades.map((t) => t.netReturnPct);
  const n = returns.length;
  const multipleTestingTrials = Math.max(1, Math.round(trialsCount ?? 6));
  const avgFundingCostBps =
    allTrades.length > 0
      ? Number((allTrades.reduce((s, t) => s + t.fundingCostBps, 0) / allTrades.length).toFixed(2))
      : 0;

  const borrowedTrades = allTrades.filter((t) => (t.appliedFundingRatePct ?? 0) > 0 && t.fundingCostBps > 0);
  const avgAppliedFundingRatePct =
    borrowedTrades.length > 0
      ? Number(
          (
            borrowedTrades.reduce((s, t) => s + (t.appliedFundingRatePct ?? 0), 0) / borrowedTrades.length
          ).toFixed(2)
        )
      : latestKeyRatePct ?? 0;

  const stopLossExits = allTrades.filter(
    (t) => t.exitReason === 'STOP_LOSS' || t.exitReason === 'GAP_STOP'
  ).length;
  const takeProfitExits = allTrades.filter(
    (t) => t.exitReason === 'TAKE_PROFIT' || t.exitReason === 'GAP_TAKE'
  ).length;

  if (n < 5) {
    return {
      deflatedSharpeRatio: 0,
      permutationPValue: 1,
      multipleTestingTrials,
      regimeFilteredCount,
      dividendFilteredCount,
      atrFilteredCount,
      stopLossExits,
      takeProfitExits,
      avgFundingCostBps,
      avgAppliedFundingRatePct,
      fundingMode: fundingMode ?? 'cbr_dynamic',
      latestKeyRatePct,
    };
  }

  const meanVal = returns.reduce((a, b) => a + b, 0) / n;
  const variance = returns.reduce((acc, r) => acc + (r - meanVal) ** 2, 0) / Math.max(1, n - 1);
  const sd = Math.sqrt(Math.max(1e-9, variance));
  const srTrade = meanVal / sd;

  let m3 = 0;
  let m4 = 0;
  for (const r of returns) {
    const z = (r - meanVal) / sd;
    m3 += z ** 3;
    m4 += z ** 4;
  }
  const skew = Math.max(-3, Math.min(3, m3 / n));
  const kurt = Math.max(1.5, Math.min(12, m4 / n));

  const gamma = 0.5772156649;
  const stdTrials = 0.12;
  const srZero =
    stdTrials *
    ((1 - gamma) * normalInv(1 - 1 / multipleTestingTrials) +
      gamma * normalInv(1 - 1 / (multipleTestingTrials * Math.E)));
  const srVarianceFactor = Math.max(
    1e-6,
    (1 - skew * srTrade + ((kurt - 1) / 4) * srTrade * srTrade) / Math.max(1, n - 1)
  );
  const dsrRaw = normalCdf((srTrade - srZero) / Math.sqrt(srVarianceFactor));

  let state = (parseInt(paramsHash.slice(0, 8), 16) || 1337) >>> 0;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const permutations = 250;
  let geCount = 0;
  for (let p = 0; p < permutations; p++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += nextRand() >= 0.5 ? returns[i] : -returns[i];
    }
    if (sum / n >= meanVal) geCount++;
  }
  const permutationPValue = Number(((geCount + 1) / (permutations + 1)).toFixed(4));

  return {
    deflatedSharpeRatio: Number(Math.max(0, Math.min(1, dsrRaw)).toFixed(3)),
    permutationPValue,
    multipleTestingTrials,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
    stopLossExits,
    takeProfitExits,
    avgFundingCostBps,
    avgAppliedFundingRatePct,
    fundingMode: fundingMode ?? 'cbr_dynamic',
    latestKeyRatePct,
  };
}

function calcMetrics(trades: InternalTrade[], totalSessionCount: number): BacktestMetrics {
  if (trades.length === 0) {
    return {
      totalReturnPct: 0,
      netReturnPct: 0,
      meanTradeReturnPct: 0,
      medianTradeReturnPct: 0,
      winRatePct: 0,
      profitFactor: 0,
      sharpeRatio: 0,
      sortinoRatio: 0,
      maxDrawdownPct: 0,
      tradesCount: 0,
      turnoverPct: 0,
      exposurePct: 0,
    };
  }

  let grossEq = 1.0;
  let netEq = 1.0;
  let peak = 1.0;
  let maxDd = 0;

  const netRets = trades.map((t) => t.netReturnPct);

  let wins = 0;
  let sumWins = 0;
  let sumLosses = 0;
  let totalHoldDays = 0;
  let sumWeights = 0;
  let weightedHold = 0;

  for (const t of trades) {
    const w = t.slotWeight ?? 0.15;
    grossEq *= 1 + (t.grossReturnPct / 100) * w;
    netEq *= 1 + (t.netReturnPct / 100) * w;
    if (netEq > peak) peak = netEq;
    const dd = (netEq / peak - 1) * 100;
    if (dd < maxDd) maxDd = dd;

    if (t.netReturnPct > 0) {
      wins++;
      sumWins += t.netReturnPct;
    } else {
      sumLosses += Math.abs(t.netReturnPct);
    }
    totalHoldDays += t.holdingDays;
    sumWeights += w;
    weightedHold += t.holdingDays * w;
  }

  const sorted = [...netRets].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const meanNet = netRets.reduce((a, b) => a + b, 0) / netRets.length;

  const variance =
    netRets.length > 1
      ? netRets.reduce((acc, r) => acc + (r - meanNet) ** 2, 0) / (netRets.length - 1)
      : 0;
  const sd = Math.sqrt(variance);

  const downsideRets = netRets.filter((r) => r < 0);
  const downVar =
    downsideRets.length > 0
      ? downsideRets.reduce((acc, r) => acc + r * r, 0) / netRets.length
      : 0;
  const downSd = Math.sqrt(downVar);

  const spanYears = Math.max(0.25, totalSessionCount / 252);
  const empiricalTradesPerYear = Math.max(1, Math.min(252, trades.length / spanYears));
  const sharpe = sd > 1e-6 ? (meanNet / sd) * Math.sqrt(empiricalTradesPerYear) : 0;
  const sortino = downSd > 1e-6 ? (meanNet / downSd) * Math.sqrt(empiricalTradesPerYear) : sharpe;

  const grossTotal = (grossEq - 1) * 100;
  const netTotal = (netEq - 1) * 100;
  const turnoverPct = sumWeights * 2 * 100;
  const exposurePct = Math.min(100, (weightedHold / Math.max(1, totalSessionCount)) * 100);

  return {
    totalReturnPct: Number(grossTotal.toFixed(2)),
    netReturnPct: Number(netTotal.toFixed(2)),
    meanTradeReturnPct: Number(meanNet.toFixed(3)),
    medianTradeReturnPct: Number(median.toFixed(3)),
    winRatePct: Number(((wins / trades.length) * 100).toFixed(1)),
    profitFactor: Number((sumLosses > 0 ? sumWins / sumLosses : sumWins > 0 ? 3.5 : 0).toFixed(2)),
    sharpeRatio: Number(sharpe.toFixed(2)),
    sortinoRatio: Number(sortino.toFixed(2)),
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    tradesCount: trades.length,
    turnoverPct: Number(turnoverPct.toFixed(0)),
    exposurePct: Number(exposurePct.toFixed(1)),
  };
}

/** Вычисляет детерминированный SHA-256 хэш конфигурации бэктеста для защиты от повторных прогонов. */
export function hashBacktestParams(req: BacktestRequest): string {
  const canonical = JSON.stringify({
    strategyCode: req.strategyCode,
    params: req.params,
    dateFrom: req.dateFrom,
    dateTo: req.dateTo,
    trainEndDate: req.trainEndDate,
    commissionBuyBps: req.commissionBuyBps,
    commissionSellBps: req.commissionSellBps,
    exchangeFeeBps: req.exchangeFeeBps,
    futuresContractFeeRub: req.futuresContractFeeRub,
    fundingMode: req.fundingMode ?? 'cbr_dynamic',
    fundingRateAnnualPct: req.fundingRateAnnualPct ?? 18.0,
    brokerBorrowSpreadPct: req.brokerBorrowSpreadPct ?? 2.5,
    slippageModel: req.slippageModel,
    slippageBps: req.slippageBps,
    runWalkForward: req.runWalkForward !== false,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 14);
}

function resolveThresholdPct(
  mode: StrategyParamSchema['stopLossMode'],
  value: number | undefined,
  atrPct: number | null
): number | null {
  if (!mode || mode === 'none' || !value || value <= 0) return null;
  if (mode === 'pct') return value;
  const baseAtr = atrPct && atrPct > 0 ? atrPct : 2.0;
  return Number((baseAtr * value).toFixed(3));
}

function executeTradeCore(
  dataset: MarketDataset,
  req: BacktestRequest,
  relevantDates: string[]
): {
  trades: InternalTrade[];
  regimeFilteredCount: number;
  dividendFilteredCount: number;
  atrFilteredCount: number;
} {
  const holdingDays = Math.max(1, req.params.holdingDays);
  const fixedRateAnnualPct = Math.max(0, req.fundingRateAnnualPct ?? 18.0);
  const fundingMode = req.fundingMode ?? 'cbr_dynamic';
  const brokerBorrowSpreadPct = Math.max(0, req.brokerBorrowSpreadPct ?? 2.5);

  const trades: InternalTrade[] = [];
  const activeUntilIndex = new Map<string, number>();

  let regimeFilteredCount = 0;
  let dividendFilteredCount = 0;
  let atrFilteredCount = 0;

  for (let i = 0; i < relevantDates.length - holdingDays - 1; i++) {
    const signalDate = relevantDates[i];
    const entryDate = relevantDates[i + 1];
    const maxExitIdx = i + holdingDays;
    const maxExitDate = relevantDates[maxExitIdx];

    // Purge/Embargo rule: never allow a TRAIN trade to exit inside TEST window
    if (signalDate <= req.trainEndDate && maxExitDate > req.trainEndDate) {
      continue;
    }

    const evalRes = evaluateSignalsWithStats(dataset, req.strategyCode, req.params, signalDate);
    regimeFilteredCount += evalRes.regimeFilteredCount;
    dividendFilteredCount += evalRes.dividendFilteredCount;
    atrFilteredCount += evalRes.atrFilteredCount;

    for (const sig of evalRes.signals) {
      const lockKey =
        req.strategyCode === 'H7' && sig.pairSecid ? `${sig.secid}|${sig.pairSecid}` : sig.secid;
      const busyUntil = activeUntilIndex.get(lockKey) ?? -1;
      if (i <= busyUntil) continue;

      const spotMap = dataset.barBySecidDate.get(sig.secid);
      const entryBar = spotMap?.get(entryDate);
      if (!entryBar || entryBar.open <= 0) continue;

      const entryAdjFactor = entryBar.close > 0 ? entryBar.adjClose / entryBar.close : 1;
      const entryPrice = entryBar.open * entryAdjFactor;
      if (entryPrice <= 0) continue;

      const stopPct = resolveThresholdPct(req.params.stopLossMode, req.params.stopLossValue, sig.atrPct);
      const takePct = resolveThresholdPct(req.params.takeProfitMode, req.params.takeProfitValue, sig.atrPct);

      // For H1 futures carry, force exit strictly before the FORTS 3rd-Thursday expiry to prevent phantom roll jumps
      let effectiveMaxExitIdx = maxExitIdx;
      if (req.strategyCode === 'H1') {
        const nextFortsExp = getNextQuarterlyFortsExpiry(entryDate);
        if (entryDate < nextFortsExp) {
          while (effectiveMaxExitIdx > i + 1 && relevantDates[effectiveMaxExitIdx] >= nextFortsExp) {
            effectiveMaxExitIdx--;
          }
        }
      }

      let actualExitIdx = effectiveMaxExitIdx;
      let exitDate = relevantDates[effectiveMaxExitIdx];
      let exitReason: ExitReason = 'HOLDING_EXPIRY';
      let grossReturnPct = 0;
      let exitPrice = entryPrice;
      let pairEntryPrice: number | null = null;
      let pairExitPrice: number | null = null;
      const hedgeRatio = sig.hedgeRatio ?? null;

      if (sig.direction === 'Pair / Spread' && sig.pairSecid) {
        const pairMap = dataset.barBySecidDate.get(sig.pairSecid);
        const pairMeta = dataset.instrumentsBySecid.get(sig.pairSecid);
        const pairEntryBar = pairMap?.get(entryDate);
        if (!pairEntryBar || !pairMeta || pairEntryBar.open <= 0) continue;

        const pairInAdj = pairEntryBar.close > 0 ? pairEntryBar.adjClose / pairEntryBar.close : 1;
        pairEntryPrice = pairEntryBar.open * pairInAdj;
        if (pairEntryPrice <= 0) continue;

        const isH7 = req.strategyCode === 'H7';
        const h = hedgeRatio ?? 1;
        const wA = 1 / (1 + h);
        const wB = h / (1 + h);
        const sign = isH7 ? (sig.deviationValue > 0 ? -1 : 1) : sig.deviationValue > 0 ? 1 : -1;
        const basisEntryPct = isH7
          ? 0
          : ((pairEntryPrice / pairMeta.lotSize) / entryPrice - 1) * 100;

        let resolved = false;
        for (let dIdx = i + 1; dIdx <= effectiveMaxExitIdx; dIdx++) {
          const curDate = relevantDates[dIdx];
          const sBar = spotMap?.get(curDate);
          const pBar = pairMap?.get(curDate);
          if (!sBar || !pBar || sBar.close <= 0 || pBar.close <= 0) continue;

          const sPrice = sBar.adjClose;
          const pPrice = pBar.adjClose;

          const stepGross = isH7
            ? sign * (wA * (sPrice / entryPrice - 1) - wB * (pPrice / pairEntryPrice - 1)) * 100
            : sign * (basisEntryPct - ((pPrice / pairMeta.lotSize) / sPrice - 1) * 100);

          if (stopPct !== null && stepGross <= -stopPct) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = sPrice;
            pairExitPrice = pPrice;
            grossReturnPct = stepGross;
            exitReason = 'STOP_LOSS';
            resolved = true;
            break;
          }
          if (takePct !== null && stepGross >= takePct) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = sPrice;
            pairExitPrice = pPrice;
            grossReturnPct = stepGross;
            exitReason = 'TAKE_PROFIT';
            resolved = true;
            break;
          }
          if (dIdx === effectiveMaxExitIdx) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = sPrice;
            pairExitPrice = pPrice;
            grossReturnPct = stepGross;
            exitReason = 'HOLDING_EXPIRY';
            resolved = true;
          }
        }
        if (!resolved) continue;
      } else if (sig.direction === 'Long' || sig.direction === 'Short') {
        const isLong = sig.direction === 'Long';
        const stopPrice =
          stopPct !== null
            ? isLong
              ? entryPrice * (1 - stopPct / 100)
              : entryPrice * (1 + stopPct / 100)
            : null;
        const takePrice =
          takePct !== null
            ? isLong
              ? entryPrice * (1 + takePct / 100)
              : entryPrice * (1 - takePct / 100)
            : null;

        let resolved = false;
        for (let dIdx = i + 1; dIdx <= effectiveMaxExitIdx; dIdx++) {
          const curDate = relevantDates[dIdx];
          const curBar = spotMap?.get(curDate);
          if (!curBar || curBar.close <= 0 || curBar.open <= 0) continue;

          const adjF = curBar.adjClose / curBar.close;
          const barOpen = curBar.open * adjF;
          const barHigh = curBar.high * adjF;
          const barLow = curBar.low * adjF;
          const barClose = curBar.adjClose;

          // Gap protection on days after entry
          if (dIdx > i + 1) {
            if (stopPrice !== null && (isLong ? barOpen <= stopPrice : barOpen >= stopPrice)) {
              actualExitIdx = dIdx;
              exitDate = curDate;
              exitPrice = barOpen;
              exitReason = 'GAP_STOP';
              resolved = true;
              break;
            }
            if (takePrice !== null && (isLong ? barOpen >= takePrice : barOpen <= takePrice)) {
              actualExitIdx = dIdx;
              exitDate = curDate;
              exitPrice = barOpen;
              exitReason = 'GAP_TAKE';
              resolved = true;
              break;
            }
          }

          // Conservative intraday OHLC check: Stop-Loss checked BEFORE Take-Profit
          if (stopPrice !== null && (isLong ? barLow <= stopPrice : barHigh >= stopPrice)) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = stopPrice;
            exitReason = 'STOP_LOSS';
            resolved = true;
            break;
          }
          if (takePrice !== null && (isLong ? barHigh >= takePrice : barLow <= takePrice)) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = takePrice;
            exitReason = 'TAKE_PROFIT';
            resolved = true;
            break;
          }

          if (dIdx === effectiveMaxExitIdx) {
            actualExitIdx = dIdx;
            exitDate = curDate;
            exitPrice = barClose;
            exitReason = 'HOLDING_EXPIRY';
            resolved = true;
          }
        }
        if (!resolved || exitPrice <= 0) continue;

        grossReturnPct = isLong
          ? (exitPrice / entryPrice - 1) * 100
          : (entryPrice / exitPrice - 1) * 100;
      } else {
        continue;
      }

      const legsMultiplier = sig.direction === 'Pair / Spread' ? 2 : 1;
      const entryCommissionBps = Number(
        (sig.direction === 'Short'
          ? req.commissionSellBps
          : sig.direction === 'Pair / Spread'
          ? req.commissionBuyBps + req.commissionSellBps
          : req.commissionBuyBps
        ).toFixed(2)
      );
      const exitCommissionBps = Number(
        (sig.direction === 'Short'
          ? req.commissionBuyBps
          : sig.direction === 'Pair / Spread'
          ? req.commissionBuyBps + req.commissionSellBps
          : req.commissionSellBps
        ).toFixed(2)
      );
      const futuresFeeBps =
        sig.direction === 'Pair / Spread' && req.strategyCode === 'H1'
          ? Number(((req.futuresContractFeeRub / 25000) * 10000).toFixed(2))
          : 0;
      const otherCostsBps = Number((req.exchangeFeeBps * 2 * legsMultiplier + futuresFeeBps).toFixed(2));
      const commPerRoundTripBps = entryCommissionBps + exitCommissionBps + otherCostsBps;

      // Short borrow / REPO overnight funding cost (using real historical CBR Key Rate when cbr_dynamic)
      const calendarDays = Math.max(
        1,
        Math.round((Date.parse(`${exitDate}T00:00:00Z`) - Date.parse(`${entryDate}T00:00:00Z`)) / 86400_000)
      );
      const appliedFundingRatePct = resolveEffectiveFundingRatePct(
        dataset,
        entryDate,
        fundingMode,
        fixedRateAnnualPct,
        brokerBorrowSpreadPct
      );

      let borrowFraction = 0;
      if (sig.direction === 'Short') {
        borrowFraction = 1.0;
      } else if (sig.direction === 'Pair / Spread') {
        if (req.strategyCode === 'H7') {
          const h = hedgeRatio ?? 1;
          borrowFraction = sig.deviationValue > 0 ? 1 / (1 + h) : h / (1 + h);
        } else if (sig.deviationValue < 0) {
          borrowFraction = 1.0;
        }
      }

      const fundingCostBps =
        borrowFraction > 0
          ? Number(((appliedFundingRatePct / 365) * 100 * calendarDays * borrowFraction).toFixed(2))
          : 0;

      const slipPerSide = computeSlippageBpsPerSide(
        req.slippageModel,
        req.slippageBps,
        sig.avgTurnoverRub
      );
      const entrySlippageBps = Number((slipPerSide * legsMultiplier).toFixed(2));
      const exitSlippageBps = Number((slipPerSide * legsMultiplier).toFixed(2));
      const slipTotalBps = entrySlippageBps + exitSlippageBps;
      const netReturnPct = grossReturnPct - (commPerRoundTripBps + slipTotalBps + fundingCostBps) / 100;

      let slotWeight = 0.15;
      if (req.params.volatilitySizing && sig.atrPct && sig.atrPct > 0) {
        slotWeight = Math.max(0.07, Math.min(0.25, 0.15 * (2.2 / Math.max(0.8, sig.atrPct))));
      }

      const actualHoldingDays = Math.max(1, actualExitIdx - (i + 1) + 1);

      trades.push({
        secid: sig.secid,
        pairSecid: sig.pairSecid,
        strategyCode: req.strategyCode,
        direction: sig.direction,
        signalDate,
        entryDate,
        exitDate,
        holdingDays: actualHoldingDays,
        entryPrice: Number(entryPrice.toFixed(2)),
        exitPrice: Number(exitPrice.toFixed(2)),
        pairEntryPrice: pairEntryPrice !== null ? Number(pairEntryPrice.toFixed(2)) : null,
        pairExitPrice: pairExitPrice !== null ? Number(pairExitPrice.toFixed(2)) : null,
        hedgeRatio,
        exitReason,
        atrPctAtEntry: sig.atrPct,
        appliedFundingRatePct,
        signalStrength: sig.signalStrength,
        deviationValue: sig.deviationValue,
        grossReturnPct: Number(grossReturnPct.toFixed(3)),
        entryCommissionBps,
        exitCommissionBps,
        entrySlippageBps,
        exitSlippageBps,
        fundingCostBps,
        otherCostsBps,
        commissionBpsTotal: Number(commPerRoundTripBps.toFixed(2)),
        slippageBpsTotal: Number(slipTotalBps.toFixed(2)),
        netReturnPct: Number(netReturnPct.toFixed(3)),
        split: signalDate <= req.trainEndDate ? 'TRAIN' : 'TEST',
        slotWeight,
      });

      activeUntilIndex.set(lockKey, actualExitIdx);
    }
  }

  return {
    trades,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
  };
}

/**
 * Возвращает полный список сделок канонического движка бэктеста для заданного запроса
 * (используется в детальной карточке сигнала, чтобы аналогичные сделки 1:1 совпадали с Бэктест-лабораторией).
 */
export function runCanonicalBacktestTrades(
  dataset: MarketDataset,
  req: BacktestRequest
): TradeRecord[] {
  const relevantDates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const { trades } = executeTradeCore(dataset, req, relevantDates);
  return trades.map(({ slotWeight: _w, ...rest }) => rest);
}

/**
 * Выполняет полный исторический бэктест стратегии на загруженном датасете:
 * разделение TRAIN/TEST с правилом Purge/Embargo, контроль Stop-Loss/Take-Profit, расчёт всех метрик и чеклиста подтверждения.
 */
export function runBacktestOnDataset(
  dataset: MarketDataset,
  req: BacktestRequest
): BacktestOutput {
  const stratMeta = dataset.strategiesList.find((s) => s.code === req.strategyCode);
  const strategyVersion = stratMeta?.version ?? 'v1.0';
  const paramsHash = hashBacktestParams(req);

  const relevantDates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const { trades, regimeFilteredCount, dividendFilteredCount, atrFilteredCount } = executeTradeCore(
    dataset,
    req,
    relevantDates
  );

  const trainTrades = trades.filter((t) => t.split === 'TRAIN');
  const testTrades = trades.filter((t) => t.split === 'TEST');

  const trainSessions = relevantDates.filter((d) => d <= req.trainEndDate).length;
  const testSessions = relevantDates.filter((d) => d > req.trainEndDate).length;

  const trainMetrics = calcMetrics(trainTrades, trainSessions);
  const testMetrics = calcMetrics(testTrades, testSessions);

  // Rolling Walk-Forward Validation
  const walkForwardFolds: NonNullable<BacktestOutput['walkForwardFolds']> = [];
  if (req.runWalkForward !== false && relevantDates.length >= 310) {
    const trainWindow = 250;
    const testWindow = 125;
    const step = 125;
    let foldIdx = 1;
    for (let s = 0; s + trainWindow + 40 < relevantDates.length; s += step) {
      const trainStart = relevantDates[s];
      const trainEnd = relevantDates[s + trainWindow - 1];
      const testStart = relevantDates[s + trainWindow];
      const testEndIdx = Math.min(relevantDates.length - 1, s + trainWindow + testWindow - 1);
      const testEnd = relevantDates[testEndIdx];
      const foldTestSessions = testEndIdx - (s + trainWindow) + 1;

      const fTrain = trades.filter((t) => t.signalDate >= trainStart && t.exitDate <= trainEnd);
      const fTest = trades.filter((t) => t.signalDate >= testStart && t.exitDate <= testEnd);
      const mTrain = calcMetrics(fTrain, trainWindow);
      const mTest = calcMetrics(fTest, foldTestSessions);

      walkForwardFolds.push({
        foldIndex: foldIdx++,
        trainPeriod: `${trainStart} — ${trainEnd}`,
        testPeriod: `${testStart} — ${testEnd}`,
        trainSharpe: mTrain.sharpeRatio,
        testSharpe: mTest.sharpeRatio,
        testNetReturnPct: mTest.netReturnPct,
        tradesCount: fTest.length,
      });
    }
  }

  const latestKeyRate =
    dataset.keyRateSeries.length > 0
      ? dataset.keyRateSeries[dataset.keyRateSeries.length - 1].ratePct
      : null;

  const statisticalTests = computeStatisticalTests(
    testTrades,
    paramsHash,
    regimeFilteredCount,
    dividendFilteredCount,
    atrFilteredCount,
    trades,
    req.fundingMode ?? 'cbr_dynamic',
    latestKeyRate,
    req.multipleTestingTrials
  );

  // Yearly breakdown
  const byYear = new Map<string, InternalTrade[]>();
  for (const t of trades) {
    const y = t.entryDate.slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y)!.push(t);
  }
  const yearlyBreakdown: YearlyStat[] = Array.from(byYear.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([year, list]) => {
      const m = calcMetrics(list, 250);
      return {
        year,
        tradesCount: list.length,
        grossReturnPct: m.totalReturnPct,
        netReturnPct: m.netReturnPct,
        winRatePct: m.winRatePct,
        sharpeRatio: m.sharpeRatio,
      };
    });

  // Ticker breakdown
  const byTicker = new Map<string, InternalTrade[]>();
  for (const t of trades) {
    const key = t.strategyCode === 'H7' && t.pairSecid ? `${t.secid}/${t.pairSecid}` : t.secid;
    if (!byTicker.has(key)) byTicker.set(key, []);
    byTicker.get(key)!.push(t);
  }
  const tickerBreakdown: TickerStat[] = Array.from(byTicker.entries())
    .map(([secid, list]) => {
      const m = calcMetrics(list, relevantDates.length);
      return {
        secid,
        tradesCount: list.length,
        netReturnPct: m.netReturnPct,
        meanTradeReturnPct: m.meanTradeReturnPct,
        winRatePct: m.winRatePct,
      };
    })
    .sort((a, b) => b.netReturnPct - a.netReturnPct);

  // Direction breakdown
  const byDir = new Map<string, InternalTrade[]>();
  for (const t of trades) {
    if (!byDir.has(t.direction)) byDir.set(t.direction, []);
    byDir.get(t.direction)!.push(t);
  }
  const directionBreakdown = Array.from(byDir.entries()).map(([direction, list]) => {
    const m = calcMetrics(list, relevantDates.length);
    return {
      direction,
      tradesCount: list.length,
      netReturnPct: m.netReturnPct,
      winRatePct: m.winRatePct,
    };
  });

  // Cost sensitivity stress scenarios
  const stressScenarios = [
    { bps: 3.45, label: 'Базовая 3.45 б.п.' },
    { bps: 5, label: 'Стресс 5 б.п.' },
    { bps: 10, label: 'Стресс 10 б.п.' },
    { bps: 15, label: 'Стресс 15 б.п.' },
  ];
  const costSensitivity: CostStressPoint[] = stressScenarios.map((sc) => {
    const adjusted = trades.map((t) => {
      const legs = t.direction === 'Pair / Spread' ? 2 : 1;
      const newComm = sc.bps * 2 * legs;
      const newNet = t.grossReturnPct - (newComm + t.slippageBpsTotal + t.fundingCostBps) / 100;
      return { ...t, netReturnPct: newNet };
    });
    const m = calcMetrics(adjusted, relevantDates.length);
    return {
      commissionPerSideBps: sc.bps,
      label: sc.label,
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      sharpeRatio: m.sharpeRatio,
      profitable: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  const hasPairTrades = trades.some((t) => t.direction === 'Pair / Spread');
  const brokerComparison = BROKER_TARIFFS.map((tariff) => {
    const adjusted = trades.map((t) => {
      const isPair = t.direction === 'Pair / Spread';
      const roundTripCommBps = calcBrokerRoundTripCommissionBps(tariff, isPair);
      const newNet = t.grossReturnPct - (roundTripCommBps + t.slippageBpsTotal + t.fundingCostBps) / 100;
      return { ...t, netReturnPct: newNet };
    });
    const m = calcMetrics(adjusted, relevantDates.length);
    return {
      tariffId: tariff.id,
      broker: tariff.broker,
      tariffName: tariff.tariffName,
      roundTripBps: calcBrokerRoundTripCommissionBps(tariff, hasPairTrades),
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      sharpeRatio: m.sharpeRatio,
      profitable: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // Without Best 1, 3, 5 trades
  const sortedByNetDesc = [...trades].sort((a, b) => b.netReturnPct - a.netReturnPct);
  const withoutBestTrades: BestTradeRemovalStat[] = [1, 3, 5].map((k) => {
    const trimmed = sortedByNetDesc.slice(k);
    const m = calcMetrics(trimmed, relevantDates.length);
    return {
      removedCount: k,
      netReturnPct: m.netReturnPct,
      meanTradeReturnPct: m.meanTradeReturnPct,
      stillPositive: m.netReturnPct > 0 && m.meanTradeReturnPct > 0,
    };
  });

  // Equity curve
  let eqNet = 100;
  let eqGross = 100;
  const equityCurve: Array<{ date: string; netEquity: number; grossEquity: number; split: 'TRAIN' | 'TEST' }> = [
    { date: req.dateFrom, netEquity: 100, grossEquity: 100, split: 'TRAIN' },
  ];
  const tradesSortedByExit = [...trades].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  for (const t of tradesSortedByExit) {
    const w = t.slotWeight ?? 0.15;
    eqNet *= 1 + (t.netReturnPct / 100) * w;
    eqGross *= 1 + (t.grossReturnPct / 100) * w;
    equityCurve.push({
      date: t.exitDate,
      netEquity: Number(eqNet.toFixed(2)),
      grossEquity: Number(eqGross.toFixed(2)),
      split: t.split,
    });
  }

  // Return distribution histogram
  const buckets = [
    { label: '< -3%', min: -Infinity, max: -3 },
    { label: '-3..-1%', min: -3, max: -1 },
    { label: '-1..0%', min: -1, max: 0 },
    { label: '0..1%', min: 0, max: 1 },
    { label: '1..3%', min: 1, max: 3 },
    { label: '> 3%', min: 3, max: Infinity },
  ];
  const returnHistogram = buckets.map((b) => ({
    bucket: b.label,
    count: trades.filter((t) => t.netReturnPct >= b.min && t.netReturnPct < b.max).length,
  }));

  // 8 Confirmation Checklist Criteria
  const totalNet = trainMetrics.netReturnPct + testMetrics.netReturnPct;
  const topTickerShare =
    tickerBreakdown.length > 0 && totalNet > 0
      ? tickerBreakdown[0].netReturnPct / Math.max(1, totalNet)
      : 1;
  const positiveYears = yearlyBreakdown.filter((y) => y.netReturnPct > 0).length;

  const confirmationChecklist: ConfirmationChecklist = {
    positiveNetExpectancy: trainMetrics.meanTradeReturnPct > 0 && testMetrics.meanTradeReturnPct > 0,
    sufficientTrades: trades.length >= 40 && testTrades.length >= 15,
    positiveOosResult: testMetrics.netReturnPct > 0 && testMetrics.sharpeRatio > 0.2,
    noSingleTickerDependency: tickerBreakdown.length >= 3 && topTickerShare < 0.55,
    noSingleYearDependency: yearlyBreakdown.length >= 2 && positiveYears >= Math.ceil(yearlyBreakdown.length * 0.6),
    survivesCostStress: costSensitivity[1]?.profitable ?? false,
    survivesBestTradeRemoval: withoutBestTrades[1]?.stillPositive ?? false,
    noOverfittingGap:
      trainMetrics.sharpeRatio > 0
        ? testMetrics.sharpeRatio >= trainMetrics.sharpeRatio * 0.45
        : testMetrics.sharpeRatio > 0,
  };

  let recommendedStatus: StrategyStatus = 'Research';
  if (stratMeta?.isClosed) {
    recommendedStatus = 'Archived';
  } else if (trades.length < 15) {
    recommendedStatus = 'Data Blocked';
  } else if (!confirmationChecklist.positiveNetExpectancy || !confirmationChecklist.positiveOosResult) {
    recommendedStatus = 'Failed';
  } else {
    const passedCount = Object.values(confirmationChecklist).filter(Boolean).length;
    if (passedCount >= 7) recommendedStatus = 'Promising';
    else if (passedCount >= 5) recommendedStatus = 'Research';
    else recommendedStatus = 'Failed';
  }

  const isNegativeResult =
    testMetrics.netReturnPct <= 0 ||
    testMetrics.meanTradeReturnPct <= 0 ||
    recommendedStatus === 'Failed' ||
    recommendedStatus === 'Archived';

  const experimentCode = `EXP-${req.strategyCode}-${paramsHash.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`;

  const cleanedTrades: TradeRecord[] = trades.slice(-40).reverse().map(({ slotWeight: _w, ...rest }) => rest);

  return {
    experimentCode,
    strategyCode: req.strategyCode,
    strategyVersion,
    params: req.params,
    paramsHash,
    dateFrom: req.dateFrom,
    dateTo: req.dateTo,
    trainEndDate: req.trainEndDate,
    instrumentsCount: new Set(trades.map((t) => t.secid)).size,
    tradesCount: trades.length,
    trainMetrics,
    testMetrics,
    yearlyBreakdown,
    tickerBreakdown,
    directionBreakdown,
    costSensitivity,
    brokerComparison,
    withoutBestTrades,
    walkForwardFolds,
    statisticalTests,
    confirmationChecklist,
    recommendedStatus,
    isNegativeResult,
    equityCurve,
    returnHistogram,
    sampleTrades: cleanedTrades,
  };
}

const AXIS_LABELS: Record<GridSearchAxisKey, string> = {
  zScoreThreshold: 'Порог Z-score',
  lookbackDays: 'Окно расчёта (дней)',
  holdingDays: 'Удержание (сессий)',
  stopLossValue: 'Stop-Loss (значение)',
  takeProfitValue: 'Take-Profit (значение)',
};

function applyAxisValue(params: StrategyParamSchema, key: GridSearchAxisKey, val: number): StrategyParamSchema {
  const next = { ...params };
  if (key === 'zScoreThreshold') next.zScoreThreshold = Number(val.toFixed(2));
  else if (key === 'lookbackDays') next.lookbackDays = Math.max(15, Math.round(val));
  else if (key === 'holdingDays') next.holdingDays = Math.max(1, Math.round(val));
  else if (key === 'stopLossValue') {
    next.stopLossValue = Number(val.toFixed(2));
    if (!next.stopLossMode || next.stopLossMode === 'none') next.stopLossMode = 'atr';
  } else if (key === 'takeProfitValue') {
    next.takeProfitValue = Number(val.toFixed(2));
    if (!next.takeProfitMode || next.takeProfitMode === 'none') next.takeProfitMode = 'atr';
  }
  return next;
}

/**
 * Запускает двухмерный Grid-Search оптимизатор по двум параметрам (до 6x6 = 36 ячеек),
 * оценивает OOS-соотношение Sharpe TEST/TRAIN, выявляет переобучение и выбирает лучшую устойчивую ячейку.
 */
export function runGridSearchOptimization(
  dataset: MarketDataset,
  req: GridSearchRequest
): GridSearchOutput {
  const startMs = Date.now();
  const xValues = req.xAxis.values.slice(0, 6);
  const yValues = req.yAxis.values.slice(0, 6);
  const relevantDates = dataset.allDates.filter(
    (d) => d >= req.baseRequest.dateFrom && d <= req.baseRequest.dateTo
  );
  const trainSessions = relevantDates.filter((d) => d <= req.baseRequest.trainEndDate).length;
  const testSessions = relevantDates.filter((d) => d > req.baseRequest.trainEndDate).length;

  const cells: GridSearchCell[] = [];

  for (const yVal of yValues) {
    for (const xVal of xValues) {
      let cellParams = applyAxisValue(req.baseRequest.params, req.xAxis.key, xVal);
      cellParams = applyAxisValue(cellParams, req.yAxis.key, yVal);

      const cellReq: BacktestRequest = {
        ...req.baseRequest,
        params: cellParams,
        runWalkForward: false,
      };

      const { trades } = executeTradeCore(dataset, cellReq, relevantDates);
      const trainTrades = trades.filter((t) => t.split === 'TRAIN');
      const testTrades = trades.filter((t) => t.split === 'TEST');

      const mTrain = calcMetrics(trainTrades, trainSessions);
      const mTest = calcMetrics(testTrades, testSessions);

      const oosRatio =
        mTrain.sharpeRatio > 0.05
          ? Number((mTest.sharpeRatio / mTrain.sharpeRatio).toFixed(2))
          : mTest.sharpeRatio > 0
          ? 1.0
          : 0;

      const isOverfit =
        (mTrain.sharpeRatio > 0.4 && (mTest.sharpeRatio < mTrain.sharpeRatio * 0.4 || mTest.netReturnPct <= 0)) ||
        mTest.tradesCount < 8;

      cells.push({
        xVal,
        yVal,
        trainSharpe: mTrain.sharpeRatio,
        testSharpe: mTest.sharpeRatio,
        trainNetReturnPct: mTrain.netReturnPct,
        testNetReturnPct: mTest.netReturnPct,
        trainTradesCount: trainTrades.length,
        testTradesCount: testTrades.length,
        totalTradesCount: trades.length,
        testWinRatePct: mTest.winRatePct,
        testMaxDrawdownPct: mTest.maxDrawdownPct,
        oosRatio,
        isOverfit,
        isBest: false,
        params: cellParams,
      });
    }
  }

  // Pick optimal cell prioritizing robust non-overfit OOS Sharpe with adequate sample size
  const eligible = cells.filter((c) => !c.isOverfit && c.testTradesCount >= 12 && c.testNetReturnPct > 0);
  const pool = eligible.length > 0 ? eligible : cells.filter((c) => c.testTradesCount >= 5);
  let bestCell: GridSearchCell | null = null;
  const searchPool = pool.length > 0 ? pool : cells;
  for (const c of searchPool) {
    if (
      !bestCell ||
      c.testSharpe > bestCell.testSharpe ||
      (c.testSharpe === bestCell.testSharpe && c.testNetReturnPct > bestCell.testNetReturnPct)
    ) {
      bestCell = c;
    }
  }
  if (bestCell) {
    bestCell.isBest = true;
  }

  return {
    strategyCode: req.baseRequest.strategyCode,
    xAxis: {
      key: req.xAxis.key,
      label: AXIS_LABELS[req.xAxis.key],
      values: xValues,
    },
    yAxis: {
      key: req.yAxis.key,
      label: AXIS_LABELS[req.yAxis.key],
      values: yValues,
    },
    cells,
    bestCell,
    elapsedMs: Date.now() - startMs,
    cacheHit: dataset.cacheHit,
    cacheVersion: dataset.version,
  };
}
