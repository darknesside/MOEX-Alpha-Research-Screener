import {
  PortfolioSimOutput,
  PortfolioSimRequest,
  SignalDirection,
  StrategyParamSchema,
} from '../types/quant.ts';
import { MarketDataset } from './marketCache.ts';
import { evaluateSignalsForDate } from './signalEngine.ts';

interface OpenPosition {
  secid: string;
  pairSecid: string | null;
  strategyCode: string;
  direction: SignalDirection;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  notionalRub: number;
  marginLockedRub: number;
  entryCostRub: number;
  deviationValue: number;
}

export function runPortfolioSimulation(
  dataset: MarketDataset,
  req: PortfolioSimRequest
): PortfolioSimOutput {
  const dates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const buyBps = req.commissionBuyBps ?? req.commissionBps ?? 3.45;
  const sellBps = req.commissionSellBps ?? req.commissionBps ?? 3.45;
  const exchBps = req.exchangeFeeBps ?? 0;
  const fundingRateAnnualPct = Math.max(0, req.fundingRateAnnualPct ?? 18.0);
  const skipDividendCutoffDays = req.skipDividendCutoffDays ?? 2;
  const useRegimeFilter = req.useRegimeFilter ?? false;
  const maxRviThreshold = req.maxRviThreshold ?? 40;

  let cashRub = req.initialCapitalRub;
  const openPositions: OpenPosition[] = [];

  let executedTradesCount = 0;
  let skippedDueToLiquidity = 0;
  let skippedDueToCapital = 0;
  let skippedDueToRiskLimit = 0;
  let totalCommissionsRub = 0;
  let totalFundingRub = 0;
  let totalSlippageRub = 0;
  let maxMarginUsedPct = 0;

  const strategyStats = new Map<
    string,
    { tradesCount: number; netPnlRub: number; wins: number }
  >();
  for (const sc of req.strategyCodes) {
    strategyStats.set(sc, { tradesCount: 0, netPnlRub: 0, wins: 0 });
  }

  const equityCurve: PortfolioSimOutput['equityCurve'] = [];
  const dailyReturns: number[] = [];
  let prevEquity = req.initialCapitalRub;
  let peakEquity = req.initialCapitalRub;
  let maxDrawdownPct = 0;
  let sumInvestedPct = 0;

  for (let i = 0; i < dates.length - 1; i++) {
    const today = dates[i];
    const nextSession = dates[i + 1];

    // 1. Close positions scheduled to exit today (at today's close)
    for (let pIdx = openPositions.length - 1; pIdx >= 0; pIdx--) {
      const pos = openPositions[pIdx];
      if (today >= pos.exitDate) {
        const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
        const exitPrice = spotBar?.close ?? pos.entryPrice;

        let grossReturnRatio = 0;
        if (pos.direction === 'Pair / Spread' && pos.pairSecid) {
          const futMeta = dataset.instrumentsBySecid.get(pos.pairSecid);
          const futEntry = dataset.barBySecidDate.get(pos.pairSecid)?.get(pos.entryDate);
          const futExit = dataset.barBySecidDate.get(pos.pairSecid)?.get(today);
          const spotEntry = dataset.barBySecidDate.get(pos.secid)?.get(pos.entryDate);
          if (futMeta && futEntry && futExit && spotEntry) {
            const bIn = (futEntry.open / futMeta.lotSize) / spotEntry.open - 1;
            const bOut = (futExit.close / futMeta.lotSize) / exitPrice - 1;
            const sign = pos.deviationValue > 0 ? 1 : -1;
            grossReturnRatio = sign * (bIn - bOut);
          }
        } else if (pos.direction === 'Long') {
          grossReturnRatio = exitPrice / pos.entryPrice - 1;
        } else if (pos.direction === 'Short') {
          grossReturnRatio = pos.entryPrice / exitPrice - 1;
        }

        const legs = pos.direction === 'Pair / Spread' ? 2 : 1;
        const exitCommBps =
          pos.direction === 'Short'
            ? buyBps + exchBps
            : pos.direction === 'Pair / Spread'
            ? buyBps + sellBps + exchBps * 2
            : sellBps + exchBps;
        const exitCommRub = pos.notionalRub * (exitCommBps / 10000);
        const exitSlipRub = pos.notionalRub * (req.slippageBps / 10000) * legs;

        // Short borrow / overnight REPO funding fee
        const calendarDays = Math.max(
          1,
          Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${pos.entryDate}T00:00:00Z`)) / 86400_000)
        );
        const needsStockBorrow =
          pos.direction === 'Short' || (pos.direction === 'Pair / Spread' && pos.deviationValue < 0);
        const fundingCostRub = needsStockBorrow
          ? pos.notionalRub * (fundingRateAnnualPct / 100) * (calendarDays / 365)
          : 0;

        totalCommissionsRub += exitCommRub;
        totalSlippageRub += exitSlipRub;
        totalFundingRub += fundingCostRub;

        const grossPnlRub = pos.notionalRub * grossReturnRatio;
        const netPnlRub = grossPnlRub - pos.entryCostRub - exitCommRub - exitSlipRub - fundingCostRub;

        cashRub += pos.marginLockedRub + grossPnlRub - exitCommRub - exitSlipRub - fundingCostRub;

        const st = strategyStats.get(pos.strategyCode);
        if (st) {
          st.tradesCount++;
          st.netPnlRub += netPnlRub;
          if (netPnlRub > 0) st.wins++;
        }

        openPositions.splice(pIdx, 1);
      }
    }

    // 2. Mark-to-market open positions and calculate total portfolio equity
    let openValueRub = 0;
    let marginUsedRub = 0;
    for (const pos of openPositions) {
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
      const curPrice = spotBar?.close ?? pos.entryPrice;
      let unrealizedPnl = 0;
      if (pos.direction === 'Long') {
        unrealizedPnl = pos.notionalRub * (curPrice / pos.entryPrice - 1);
      } else if (pos.direction === 'Short') {
        unrealizedPnl = pos.notionalRub * (pos.entryPrice / curPrice - 1);
      }
      openValueRub += pos.marginLockedRub + unrealizedPnl;
      if (pos.direction === 'Short' || pos.direction === 'Pair / Spread') {
        marginUsedRub += pos.marginLockedRub;
      }
    }

    const totalEquity = cashRub + openValueRub;
    if (totalEquity > peakEquity) peakEquity = totalEquity;
    const ddPct = (totalEquity / peakEquity - 1) * 100;
    if (ddPct < maxDrawdownPct) maxDrawdownPct = ddPct;

    const investedPct = totalEquity > 0 ? (openValueRub / totalEquity) * 100 : 0;
    sumInvestedPct += investedPct;
    const marginPct = totalEquity > 0 ? (marginUsedRub / totalEquity) * 100 : 0;
    if (marginPct > maxMarginUsedPct) maxMarginUsedPct = marginPct;

    if (i > 0 && prevEquity > 0) {
      dailyReturns.push(totalEquity / prevEquity - 1);
    }
    prevEquity = totalEquity;

    if (i % 3 === 0 || i === dates.length - 2) {
      equityCurve.push({
        date: today,
        equityRub: Math.round(totalEquity),
        cashRub: Math.round(cashRub),
        investedPct: Number(investedPct.toFixed(1)),
        drawdownPct: Number(ddPct.toFixed(2)),
      });
    }

    // 3. Evaluate new signals at today's close and queue entries for nextSession open
    const candidateSignals: ReturnType<typeof evaluateSignalsForDate> = [];
    for (const stratCode of req.strategyCodes) {
      const stratMeta = dataset.strategiesList.find((s) => s.code === stratCode);
      if (!stratMeta || stratMeta.isClosed) continue;
      const baseParams = stratMeta.defaultParams as StrategyParamSchema;
      const mergedParams: StrategyParamSchema = {
        ...baseParams,
        skipDividendCutoffDays,
        useRegimeFilter,
        maxRviThreshold,
      };
      const found = evaluateSignalsForDate(dataset, stratCode, mergedParams, today);
      candidateSignals.push(...found);
    }

    // Prioritize by signalStrength descending
    candidateSignals.sort((a, b) => b.signalStrength - a.signalStrength);

    for (const sig of candidateSignals) {
      if (openPositions.length >= req.maxConcurrentPositions) {
        skippedDueToRiskLimit++;
        continue;
      }

      const targetNotional = totalEquity * (req.positionSizePct / 100);
      const currentStockNotional = openPositions
        .filter((p) => p.secid === sig.secid)
        .reduce((s, p) => s + p.notionalRub, 0);
      if (currentStockNotional + targetNotional > totalEquity * (req.maxSingleStockPct / 100)) {
        skippedDueToRiskLimit++;
        continue;
      }

      const currentStratNotional = openPositions
        .filter((p) => p.strategyCode === sig.strategyCode)
        .reduce((s, p) => s + p.notionalRub, 0);
      if (currentStratNotional + targetNotional > totalEquity * (req.maxStrategyPct / 100)) {
        skippedDueToRiskLimit++;
        continue;
      }

      const maxLiquidNotional = sig.avgTurnoverRub * (req.maxAdvParticipationPct / 100);
      if (targetNotional > maxLiquidNotional) {
        skippedDueToLiquidity++;
        continue;
      }

      const marginRequired =
        sig.direction === 'Pair / Spread' ? targetNotional * 0.35 : targetNotional;
      const legs = sig.direction === 'Pair / Spread' ? 2 : 1;
      const entryCommBps =
        sig.direction === 'Short'
          ? sellBps + exchBps
          : sig.direction === 'Pair / Spread'
          ? buyBps + sellBps + exchBps * 2
          : buyBps + exchBps;
      const entryCommRub = targetNotional * (entryCommBps / 10000);
      const entrySlipRub = targetNotional * (req.slippageBps / 10000) * legs;

      if (cashRub < marginRequired + entryCommRub + entrySlipRub) {
        skippedDueToCapital++;
        continue;
      }

      const entryBar = dataset.barBySecidDate.get(sig.secid)?.get(nextSession);
      if (!entryBar || entryBar.open <= 0) continue;

      const exitIdx = Math.min(dates.length - 1, i + 1 + sig.holdingDays);
      const exitDate = dates[exitIdx];

      cashRub -= marginRequired + entryCommRub + entrySlipRub;
      totalCommissionsRub += entryCommRub;
      totalSlippageRub += entrySlipRub;

      openPositions.push({
        secid: sig.secid,
        pairSecid: sig.pairSecid,
        strategyCode: sig.strategyCode,
        direction: sig.direction,
        entryDate: nextSession,
        exitDate,
        entryPrice: entryBar.open,
        notionalRub: targetNotional,
        marginLockedRub: marginRequired,
        entryCostRub: entryCommRub + entrySlipRub,
        deviationValue: sig.deviationValue,
      });
      executedTradesCount++;
    }
  }

  const finalCapitalRub = equityCurve[equityCurve.length - 1]?.equityRub ?? req.initialCapitalRub;
  const totalNetReturnPct = (finalCapitalRub / req.initialCapitalRub - 1) * 100;
  const years = Math.max(0.25, dates.length / 252);
  const cagrPct = (Math.pow(Math.max(0.01, finalCapitalRub / req.initialCapitalRub), 1 / years) - 1) * 100;

  const meanDaily =
    dailyReturns.length > 0 ? dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length : 0;
  const varDaily =
    dailyReturns.length > 1
      ? dailyReturns.reduce((a, r) => a + (r - meanDaily) ** 2, 0) / (dailyReturns.length - 1)
      : 0;
  const sharpe = varDaily > 1e-12 ? (meanDaily / Math.sqrt(varDaily)) * Math.sqrt(252) : 0;
  const downDaily = dailyReturns.filter((r) => r < 0);
  const downVar =
    downDaily.length > 0 ? downDaily.reduce((a, r) => a + r * r, 0) / dailyReturns.length : 0;
  const sortino = downVar > 1e-12 ? (meanDaily / Math.sqrt(downVar)) * Math.sqrt(252) : sharpe;

  const strategyAttribution = Array.from(strategyStats.entries()).map(([strategyCode, s]) => ({
    strategyCode,
    tradesCount: s.tradesCount,
    netPnlRub: Math.round(s.netPnlRub),
    contributionPct: Number(((s.netPnlRub / req.initialCapitalRub) * 100).toFixed(2)),
    winRatePct: s.tradesCount > 0 ? Number(((s.wins / s.tradesCount) * 100).toFixed(1)) : 0,
  }));

  return {
    name: req.name,
    config: req,
    summaryMetrics: {
      finalCapitalRub: Math.round(finalCapitalRub),
      totalNetReturnPct: Number(totalNetReturnPct.toFixed(2)),
      cagrPct: Number(cagrPct.toFixed(2)),
      sharpeRatio: Number(sharpe.toFixed(2)),
      sortinoRatio: Number(sortino.toFixed(2)),
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
      avgCapitalUtilizationPct: Number((sumInvestedPct / Math.max(1, dates.length - 1)).toFixed(1)),
      maxMarginUsedPct: Number(maxMarginUsedPct.toFixed(1)),
      totalCommissionsRub: Math.round(totalCommissionsRub),
      totalFundingRub: Math.round(totalFundingRub),
      totalSlippageRub: Math.round(totalSlippageRub),
    },
    executedTradesCount,
    skippedDueToLiquidity,
    skippedDueToCapital,
    skippedDueToRiskLimit,
    equityCurve,
    strategyAttribution,
  };
}
