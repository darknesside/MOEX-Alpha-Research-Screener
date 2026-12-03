/**
 * @file Симулятор мультилинейного портфеля с календарным учётом доступного кэша, маржинальных
 * требований, лимитов на эмитента/стратегию/ликвидность ADV и динамической ставки ЦБ РФ.
 */
import {
  PortfolioSimOutput,
  PortfolioSimRequest,
  PortfolioTradeExitReason,
  PortfolioTradeRecord,
  SignalDirection,
  StopLossTakeProfitMode,
  StrategyParamSchema,
} from '../types/quant.ts';
import { MarketDataset } from './marketCache.ts';
import { getNextQuarterlyFortsExpiry } from './moexCalendar.ts';
import { evaluateSignalsForDate } from './signalEngine.ts';
import { resolveEffectiveFundingRatePct } from './backtestEngine.ts';
import { getBrokerTariff } from './brokerTariffs.ts';

interface OpenPosition {
  tradeId: number;
  secid: string;
  pairSecid: string | null;
  strategyCode: string;
  direction: SignalDirection;
  signalDate: string;
  entryDate: string;
  entryBarIdx: number;
  exitDate: string;
  entryPrice: number;
  pairEntryPrice: number | null;
  hedgeRatio: number | null;
  atrPctAtEntry: number | null;
  stopLossPct: number | null;
  takeProfitPct: number | null;
  notionalRub: number;
  marginLockedRub: number;
  entryCommRub: number;
  entrySlipRub: number;
  entryCostRub: number;
  deviationValue: number;
  signalStrength: number;
}

function resolveThresholdPct(
  mode: StopLossTakeProfitMode | undefined,
  value: number | undefined,
  atrPct: number | null
): number | null {
  if (!mode || mode === 'none' || !value || value <= 0) return null;
  if (mode === 'pct') return value;
  const baseAtr = atrPct && atrPct > 0 ? atrPct : 2.0;
  return Number((baseAtr * value).toFixed(3));
}

function computeH1BasisRatio(
  dataset: MarketDataset,
  pos: OpenPosition,
  spotBarDate: string,
  curSpotPrice: number,
  pairBarAdjClose: number | null
): number | null {
  if (!pos.pairSecid || pairBarAdjClose === null || curSpotPrice <= 0) return null;
  const futMeta = dataset.instrumentsBySecid.get(pos.pairSecid);
  const futEntry = dataset.barBySecidDate.get(pos.pairSecid)?.get(pos.entryDate);
  const spotEntry = dataset.barBySecidDate.get(pos.secid)?.get(pos.entryDate);
  if (!futMeta || !futEntry || !spotEntry || spotEntry.open <= 0 || futMeta.lotSize <= 0) {
    return null;
  }
  const spotInAdj = spotEntry.close > 0 ? spotEntry.adjClose / spotEntry.close : 1;
  const futInAdj = futEntry.close > 0 ? futEntry.adjClose / futEntry.close : 1;
  const bIn = (futEntry.open * futInAdj) / futMeta.lotSize / (spotEntry.open * spotInAdj) - 1;
  const bOut = pairBarAdjClose / futMeta.lotSize / curSpotPrice - 1;
  const sign = pos.deviationValue > 0 ? 1 : -1;
  return sign * (bIn - bOut);
}

/**
 * Проводит пошаговую дневную симуляцию капитала по выбранным стратегиям `H1–H7`,
 * фиксируя отказы по ликвидности, кэшу и риск-лимитам и формируя кривую доходности,
 * атрибуцию по стратегиям и полный журнал исполненных сделок.
 */
export function runPortfolioSimulation(
  dataset: MarketDataset,
  req: PortfolioSimRequest
): PortfolioSimOutput {
  const dates = dataset.allDates.filter((d) => d >= req.dateFrom && d <= req.dateTo);
  const buyBps = req.commissionBuyBps ?? req.commissionBps ?? 3.45;
  const sellBps = req.commissionSellBps ?? req.commissionBps ?? 3.45;
  const exchBps = req.exchangeFeeBps ?? 0;
  const futuresContractFeeRub =
    req.futuresContractFeeRub ??
    (req.brokerTariffId ? getBrokerTariff(req.brokerTariffId).futuresContractFeeRub : 0);
  const fundingMode = req.fundingMode ?? 'cbr_dynamic';
  const fixedFundingRatePct = Math.max(0, req.fundingRateAnnualPct ?? 18.0);
  const brokerBorrowSpreadPct = Math.max(0, req.brokerBorrowSpreadPct ?? 2.5);
  const skipDividendCutoffDays = req.skipDividendCutoffDays ?? 2;
  const useRegimeFilter = req.useRegimeFilter ?? false;
  const maxRviThreshold = req.maxRviThreshold ?? 40;
  const stopLossMode = req.stopLossMode ?? 'none';
  const stopLossValue = req.stopLossValue ?? 2.0;
  const takeProfitMode = req.takeProfitMode ?? 'none';
  const takeProfitValue = req.takeProfitValue ?? 3.0;
  const maxAtrPct = req.maxAtrPct && req.maxAtrPct > 0 ? req.maxAtrPct : undefined;
  const volatilitySizing = Boolean(req.volatilitySizing);

  let cashRub = req.initialCapitalRub;
  const openPositions: OpenPosition[] = [];
  const trades: PortfolioTradeRecord[] = [];

  let nextTradeId = 1;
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
  const benchDailyReturns: number[] = [];
  let prevEquity = req.initialCapitalRub;
  let peakEquity = req.initialCapitalRub;
  let maxDrawdownPct = 0;
  let sumInvestedPct = 0;

  const imoexMap = dataset.barBySecidDate.get('IMOEX');
  let baseImoexClose: number | null = null;
  let lastImoexClose: number | null = null;
  for (const d of dates) {
    const b = imoexMap?.get(d);
    if (b && b.close > 0) {
      baseImoexClose = b.close;
      lastImoexClose = b.close;
      break;
    }
  }
  let prevBenchRub = req.initialCapitalRub;

  for (let i = 0; i < dates.length; i++) {
    const today = dates[i];

    // 1. Check exits (scheduled holding expiry OR intraday Stop-Loss / Take-Profit)
    for (let pIdx = openPositions.length - 1; pIdx >= 0; pIdx--) {
      const pos = openPositions[pIdx];
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
      const isExpiry = today >= pos.exitDate;

      let shouldExit = isExpiry;
      let fillExitPrice = spotBar ? spotBar.adjClose : pos.entryPrice;
      let fillPairExitPrice: number | null = pos.pairEntryPrice;
      let grossReturnRatio: number | null = null;
      let exitReason: PortfolioTradeExitReason = 'HOLDING_EXPIRY';

      if (pos.direction === 'Pair / Spread' && pos.pairSecid) {
        const pairBar = dataset.barBySecidDate.get(pos.pairSecid)?.get(today);
        const curPairPrice = pairBar ? pairBar.adjClose : pos.pairEntryPrice ?? pos.entryPrice;
        fillPairExitPrice = curPairPrice;

        if (pos.strategyCode === 'H7' && pos.pairEntryPrice && pos.pairEntryPrice > 0) {
          const h = pos.hedgeRatio ?? 1;
          const wA = 1 / (1 + h);
          const wB = h / (1 + h);
          const sign = pos.deviationValue > 0 ? -1 : 1;
          const stepRatio =
            sign * (wA * (fillExitPrice / pos.entryPrice - 1) - wB * (curPairPrice / pos.pairEntryPrice - 1));
          if (pos.stopLossPct !== null && stepRatio * 100 <= -pos.stopLossPct) {
            shouldExit = true;
            grossReturnRatio = stepRatio;
            exitReason = 'STOP_LOSS';
          } else if (pos.takeProfitPct !== null && stepRatio * 100 >= pos.takeProfitPct) {
            shouldExit = true;
            grossReturnRatio = stepRatio;
            exitReason = 'TAKE_PROFIT';
          } else if (isExpiry) {
            grossReturnRatio = stepRatio;
            exitReason = 'HOLDING_EXPIRY';
          }
        } else {
          const stepRatio = computeH1BasisRatio(
            dataset,
            pos,
            today,
            fillExitPrice,
            pairBar ? pairBar.adjClose : null
          );
          if (stepRatio !== null) {
            if (pos.stopLossPct !== null && stepRatio * 100 <= -pos.stopLossPct) {
              shouldExit = true;
              grossReturnRatio = stepRatio;
              exitReason = 'STOP_LOSS';
            } else if (pos.takeProfitPct !== null && stepRatio * 100 >= pos.takeProfitPct) {
              shouldExit = true;
              grossReturnRatio = stepRatio;
              exitReason = 'TAKE_PROFIT';
            } else if (isExpiry) {
              grossReturnRatio = stepRatio;
              exitReason = 'HOLDING_EXPIRY';
            }
          } else if (isExpiry) {
            grossReturnRatio = 0;
            exitReason = 'HOLDING_EXPIRY';
          }
        }
      } else if (
        (pos.direction === 'Long' || pos.direction === 'Short') &&
        spotBar &&
        spotBar.close > 0 &&
        spotBar.open > 0
      ) {
        const isLong = pos.direction === 'Long';
        const adjF = spotBar.adjClose / spotBar.close;
        const barOpen = spotBar.open * adjF;
        const barHigh = spotBar.high * adjF;
        const barLow = spotBar.low * adjF;
        const barClose = spotBar.adjClose;

        const stopPrice =
          pos.stopLossPct !== null
            ? isLong
              ? pos.entryPrice * (1 - pos.stopLossPct / 100)
              : pos.entryPrice * (1 + pos.stopLossPct / 100)
            : null;
        const takePrice =
          pos.takeProfitPct !== null
            ? isLong
              ? pos.entryPrice * (1 + pos.takeProfitPct / 100)
              : pos.entryPrice * (1 - pos.takeProfitPct / 100)
            : null;

        let hitGap = false;
        if (today > pos.entryDate) {
          if (stopPrice !== null && (isLong ? barOpen <= stopPrice : barOpen >= stopPrice)) {
            shouldExit = true;
            fillExitPrice = barOpen;
            exitReason = 'GAP_STOP';
            hitGap = true;
          } else if (takePrice !== null && (isLong ? barOpen >= takePrice : barOpen <= takePrice)) {
            shouldExit = true;
            fillExitPrice = barOpen;
            exitReason = 'GAP_TAKE';
            hitGap = true;
          }
        }
        if (!hitGap && (!shouldExit || (isExpiry && fillExitPrice === barClose))) {
          if (stopPrice !== null && (isLong ? barLow <= stopPrice : barHigh >= stopPrice)) {
            shouldExit = true;
            fillExitPrice = stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (takePrice !== null && (isLong ? barHigh >= takePrice : barLow <= takePrice)) {
            shouldExit = true;
            fillExitPrice = takePrice;
            exitReason = 'TAKE_PROFIT';
          }
        }
        if (shouldExit) {
          grossReturnRatio = isLong
            ? fillExitPrice / pos.entryPrice - 1
            : pos.entryPrice / Math.max(0.01, fillExitPrice) - 1;
        }
      } else if (isExpiry) {
        grossReturnRatio =
          pos.direction === 'Long'
            ? fillExitPrice / pos.entryPrice - 1
            : pos.direction === 'Short'
            ? pos.entryPrice / Math.max(0.01, fillExitPrice) - 1
            : 0;
        exitReason = 'HOLDING_EXPIRY';
      }

      if (shouldExit && grossReturnRatio !== null) {
        const legs = pos.direction === 'Pair / Spread' ? 2 : 1;
        const h1FutSideBps =
          pos.direction === 'Pair / Spread' && pos.strategyCode === 'H1'
            ? ((futuresContractFeeRub / 25000) * 10000) / 2
            : 0;
        const exitCommBps =
          (pos.direction === 'Short'
            ? buyBps + exchBps
            : pos.direction === 'Pair / Spread'
            ? buyBps + sellBps + exchBps * 2
            : sellBps + exchBps) + h1FutSideBps;
        const exitCommRub = pos.notionalRub * (exitCommBps / 10000);
        const exitSlipRub = pos.notionalRub * (req.slippageBps / 10000) * legs;

        const calendarDays = Math.max(
          1,
          Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${pos.entryDate}T00:00:00Z`)) / 86400_000)
        );
        const effectiveRatePct = resolveEffectiveFundingRatePct(
          dataset,
          pos.entryDate,
          fundingMode,
          fixedFundingRatePct,
          brokerBorrowSpreadPct
        );

        let borrowFraction = 0;
        if (pos.direction === 'Short') {
          borrowFraction = 1.0;
        } else if (pos.direction === 'Pair / Spread') {
          if (pos.strategyCode === 'H7') {
            const h = pos.hedgeRatio ?? 1;
            borrowFraction = pos.deviationValue > 0 ? 1 / (1 + h) : h / (1 + h);
          } else if (pos.deviationValue < 0) {
            borrowFraction = 1.0;
          }
        }

        const fundingCostRub =
          borrowFraction > 0
            ? pos.notionalRub * (effectiveRatePct / 100) * (calendarDays / 365) * borrowFraction
            : 0;

        totalCommissionsRub += exitCommRub;
        totalSlippageRub += exitSlipRub;
        totalFundingRub += fundingCostRub;

        const grossPnlRub = pos.notionalRub * grossReturnRatio;
        const netPnlRub = grossPnlRub - pos.entryCostRub - exitCommRub - exitSlipRub - fundingCostRub;
        const totalCommTrade = pos.entryCommRub + exitCommRub;
        const totalSlipTrade = pos.entrySlipRub + exitSlipRub;

        cashRub += pos.marginLockedRub + grossPnlRub - exitCommRub - exitSlipRub - fundingCostRub;

        const st = strategyStats.get(pos.strategyCode);
        if (st) {
          st.tradesCount++;
          st.netPnlRub += netPnlRub;
          if (netPnlRub > 0) st.wins++;
        }

        trades.push({
          id: pos.tradeId,
          strategyCode: pos.strategyCode,
          secid: pos.secid,
          pairSecid: pos.pairSecid,
          direction: pos.direction,
          signalDate: pos.signalDate,
          entryDate: pos.entryDate,
          exitDate: today,
          holdingDays: Math.max(1, i - pos.entryBarIdx),
          entryPrice: Number(pos.entryPrice.toFixed(2)),
          exitPrice: Number(fillExitPrice.toFixed(2)),
          pairEntryPrice: pos.pairEntryPrice !== null ? Number(pos.pairEntryPrice.toFixed(2)) : null,
          pairExitPrice: fillPairExitPrice !== null ? Number(fillPairExitPrice.toFixed(2)) : null,
          notionalRub: Math.round(pos.notionalRub),
          grossPnlRub: Math.round(grossPnlRub),
          commissionRub: Math.round(totalCommTrade),
          slippageRub: Math.round(totalSlipTrade),
          fundingCostRub: Math.round(fundingCostRub),
          netPnlRub: Math.round(netPnlRub),
          netReturnPct: Number(((netPnlRub / Math.max(1, pos.notionalRub)) * 100).toFixed(2)),
          deviationValue: Number(pos.deviationValue.toFixed(2)),
          signalStrength: Math.round(pos.signalStrength),
          exitReason,
          status: 'CLOSED',
        });

        openPositions.splice(pIdx, 1);
      }
    }

    // 2. Mark-to-market open positions and calculate total portfolio equity
    let openValueRub = 0;
    let marginUsedRub = 0;
    for (const pos of openPositions) {
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(today);
      const curPrice = spotBar ? spotBar.adjClose : pos.entryPrice;
      let unrealizedPnl = 0;
      if (pos.direction === 'Long') {
        unrealizedPnl = pos.notionalRub * (curPrice / pos.entryPrice - 1);
      } else if (pos.direction === 'Short') {
        unrealizedPnl = pos.notionalRub * (pos.entryPrice / Math.max(0.01, curPrice) - 1);
      } else if (pos.direction === 'Pair / Spread' && pos.pairSecid) {
        const pairBar = dataset.barBySecidDate.get(pos.pairSecid)?.get(today);
        if (pairBar && pos.strategyCode === 'H7' && pos.pairEntryPrice) {
          const h = pos.hedgeRatio ?? 1;
          const wA = 1 / (1 + h);
          const wB = h / (1 + h);
          const sign = pos.deviationValue > 0 ? -1 : 1;
          unrealizedPnl =
            pos.notionalRub *
            sign *
            (wA * (curPrice / pos.entryPrice - 1) - wB * (pairBar.adjClose / pos.pairEntryPrice - 1));
        } else {
          const h1Ratio = computeH1BasisRatio(
            dataset,
            pos,
            today,
            curPrice,
            pairBar ? pairBar.adjClose : null
          );
          if (h1Ratio !== null) {
            unrealizedPnl = pos.notionalRub * h1Ratio;
          }
        }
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

    const imoexBar = imoexMap?.get(today);
    if (imoexBar && imoexBar.close > 0) {
      lastImoexClose = imoexBar.close;
    }
    const benchRub =
      baseImoexClose && lastImoexClose
        ? req.initialCapitalRub * (lastImoexClose / baseImoexClose)
        : req.initialCapitalRub;

    if (i > 0 && prevEquity > 0) {
      dailyReturns.push(totalEquity / prevEquity - 1);
      benchDailyReturns.push(prevBenchRub > 0 ? benchRub / prevBenchRub - 1 : 0);
    }
    prevEquity = totalEquity;
    prevBenchRub = benchRub;

    if (i % 3 === 0 || i === dates.length - 1) {
      equityCurve.push({
        date: today,
        equityRub: Math.round(totalEquity),
        benchmarkRub: Math.round(benchRub),
        cashRub: Math.round(cashRub),
        investedPct: Number(investedPct.toFixed(1)),
        drawdownPct: Number(ddPct.toFixed(2)),
      });
    }

    // 3. Evaluate new signals at today's close and queue entries for nextSession open
    if (i >= dates.length - 1) continue;
    const nextSession = dates[i + 1];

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
        ...(maxAtrPct ? { maxAtrPct } : {}),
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

      let targetNotional = totalEquity * (req.positionSizePct / 100);
      if (volatilitySizing && sig.atrPct && sig.atrPct > 0) {
        const volFactor = Math.max(0.45, Math.min(1.5, 2.2 / Math.max(0.8, sig.atrPct)));
        targetNotional *= volFactor;
      }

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
        sig.direction === 'Pair / Spread'
          ? sig.strategyCode === 'H7'
            ? targetNotional * 0.65
            : targetNotional * 0.35
          : targetNotional;
      const legs = sig.direction === 'Pair / Spread' ? 2 : 1;
      const h1FutSideBps =
        sig.direction === 'Pair / Spread' && sig.strategyCode === 'H1'
          ? ((futuresContractFeeRub / 25000) * 10000) / 2
          : 0;
      const entryCommBps =
        (sig.direction === 'Short'
          ? sellBps + exchBps
          : sig.direction === 'Pair / Spread'
          ? buyBps + sellBps + exchBps * 2
          : buyBps + exchBps) + h1FutSideBps;
      const entryCommRub = targetNotional * (entryCommBps / 10000);
      const entrySlipRub = targetNotional * (req.slippageBps / 10000) * legs;

      if (cashRub < marginRequired + entryCommRub + entrySlipRub) {
        skippedDueToCapital++;
        continue;
      }

      const entryBar = dataset.barBySecidDate.get(sig.secid)?.get(nextSession);
      if (!entryBar || entryBar.open <= 0) continue;

      let pairEntryPrice: number | null = null;
      if (sig.direction === 'Pair / Spread' && sig.pairSecid) {
        const pairBar = dataset.barBySecidDate.get(sig.pairSecid)?.get(nextSession);
        if (!pairBar || pairBar.open <= 0) continue;
        const pAdj = pairBar.close > 0 ? pairBar.adjClose / pairBar.close : 1;
        pairEntryPrice = pairBar.open * pAdj;
      }

      let exitIdx = Math.min(dates.length - 1, i + 1 + sig.holdingDays);
      if (sig.strategyCode === 'H1') {
        const nextFortsExp = getNextQuarterlyFortsExpiry(nextSession);
        if (nextSession < nextFortsExp) {
          while (exitIdx > i + 1 && dates[exitIdx] >= nextFortsExp) {
            exitIdx--;
          }
        }
      }
      const exitDate = dates[exitIdx];

      cashRub -= marginRequired + entryCommRub + entrySlipRub;
      totalCommissionsRub += entryCommRub;
      totalSlippageRub += entrySlipRub;

      const entryAdj = entryBar.close > 0 ? entryBar.adjClose / entryBar.close : 1;
      openPositions.push({
        tradeId: nextTradeId++,
        secid: sig.secid,
        pairSecid: sig.pairSecid,
        strategyCode: sig.strategyCode,
        direction: sig.direction,
        signalDate: today,
        entryDate: nextSession,
        entryBarIdx: i + 1,
        exitDate,
        entryPrice: entryBar.open * entryAdj,
        pairEntryPrice,
        hedgeRatio: sig.hedgeRatio ?? null,
        atrPctAtEntry: sig.atrPct,
        stopLossPct: resolveThresholdPct(stopLossMode, stopLossValue, sig.atrPct),
        takeProfitPct: resolveThresholdPct(takeProfitMode, takeProfitValue, sig.atrPct),
        notionalRub: targetNotional,
        marginLockedRub: marginRequired,
        entryCommRub,
        entrySlipRub,
        entryCostRub: entryCommRub + entrySlipRub,
        deviationValue: sig.deviationValue,
        signalStrength: sig.signalStrength,
      });
    }
  }

  // Record any positions still open on the final simulation bar using their MTM valuation
  const openTradesCount = openPositions.length;
  if (dates.length > 0 && openPositions.length > 0) {
    const lastIdx = dates.length - 1;
    const lastDate = dates[lastIdx];
    for (const pos of openPositions) {
      const spotBar = dataset.barBySecidDate.get(pos.secid)?.get(lastDate);
      const curPrice = spotBar ? spotBar.adjClose : pos.entryPrice;
      const pairBar = pos.pairSecid ? dataset.barBySecidDate.get(pos.pairSecid)?.get(lastDate) : undefined;
      const curPairPrice = pairBar ? pairBar.adjClose : pos.pairEntryPrice;

      let unrealizedPnl = 0;
      if (pos.direction === 'Long') {
        unrealizedPnl = pos.notionalRub * (curPrice / pos.entryPrice - 1);
      } else if (pos.direction === 'Short') {
        unrealizedPnl = pos.notionalRub * (pos.entryPrice / Math.max(0.01, curPrice) - 1);
      } else if (pos.direction === 'Pair / Spread' && pos.pairSecid) {
        if (pos.strategyCode === 'H7' && pos.pairEntryPrice && pairBar) {
          const h = pos.hedgeRatio ?? 1;
          const wA = 1 / (1 + h);
          const wB = h / (1 + h);
          const sign = pos.deviationValue > 0 ? -1 : 1;
          unrealizedPnl =
            pos.notionalRub *
            sign *
            (wA * (curPrice / pos.entryPrice - 1) - wB * (pairBar.adjClose / pos.pairEntryPrice - 1));
        } else {
          const h1Ratio = computeH1BasisRatio(
            dataset,
            pos,
            lastDate,
            curPrice,
            pairBar ? pairBar.adjClose : null
          );
          if (h1Ratio !== null) {
            unrealizedPnl = pos.notionalRub * h1Ratio;
          }
        }
      }

      const netOpenPnlRub = unrealizedPnl - pos.entryCostRub;
      const st = strategyStats.get(pos.strategyCode);
      if (st) {
        st.tradesCount++;
        st.netPnlRub += netOpenPnlRub;
        if (netOpenPnlRub > 0) st.wins++;
      }

      trades.push({
        id: pos.tradeId,
        strategyCode: pos.strategyCode,
        secid: pos.secid,
        pairSecid: pos.pairSecid,
        direction: pos.direction,
        signalDate: pos.signalDate,
        entryDate: pos.entryDate,
        exitDate: lastDate,
        holdingDays: Math.max(1, lastIdx - pos.entryBarIdx),
        entryPrice: Number(pos.entryPrice.toFixed(2)),
        exitPrice: Number(curPrice.toFixed(2)),
        pairEntryPrice: pos.pairEntryPrice !== null ? Number(pos.pairEntryPrice.toFixed(2)) : null,
        pairExitPrice: curPairPrice !== null ? Number(curPairPrice.toFixed(2)) : null,
        notionalRub: Math.round(pos.notionalRub),
        grossPnlRub: Math.round(unrealizedPnl),
        commissionRub: Math.round(pos.entryCommRub),
        slippageRub: Math.round(pos.entrySlipRub),
        fundingCostRub: 0,
        netPnlRub: Math.round(netOpenPnlRub),
        netReturnPct: Number(((netOpenPnlRub / Math.max(1, pos.notionalRub)) * 100).toFixed(2)),
        deviationValue: Number(pos.deviationValue.toFixed(2)),
        signalStrength: Math.round(pos.signalStrength),
        exitReason: 'OPEN_AT_END',
        status: 'OPEN',
      });
    }
  }

  trades.sort((a, b) => a.id - b.id);
  const executedTradesCount = trades.length;

  const finalCapitalRub = equityCurve[equityCurve.length - 1]?.equityRub ?? req.initialCapitalRub;
  const totalNetReturnPct = (finalCapitalRub / req.initialCapitalRub - 1) * 100;
  const years = Math.max(0.25, dates.length / 252);
  const cagrPct = (Math.pow(Math.max(0.01, finalCapitalRub / req.initialCapitalRub), 1 / years) - 1) * 100;

  const finalBenchRub = equityCurve[equityCurve.length - 1]?.benchmarkRub ?? req.initialCapitalRub;
  const benchmarkReturnPct = (finalBenchRub / req.initialCapitalRub - 1) * 100;
  const benchmarkCagrPct =
    (Math.pow(Math.max(0.01, finalBenchRub / req.initialCapitalRub), 1 / years) - 1) * 100;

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

  let beta = 0;
  if (benchDailyReturns.length > 1 && benchDailyReturns.length === dailyReturns.length) {
    const meanBench = benchDailyReturns.reduce((a, b) => a + b, 0) / benchDailyReturns.length;
    let cov = 0;
    let varBench = 0;
    for (let j = 0; j < dailyReturns.length; j++) {
      const dp = dailyReturns[j] - meanDaily;
      const db = benchDailyReturns[j] - meanBench;
      cov += dp * db;
      varBench += db * db;
    }
    if (varBench > 1e-12) {
      beta = cov / varBench;
    }
  }
  const alphaPct = cagrPct - beta * benchmarkCagrPct;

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
      benchmarkReturnPct: Number(benchmarkReturnPct.toFixed(2)),
      alphaPct: Number(alphaPct.toFixed(2)),
      beta: Number(beta.toFixed(2)),
      sharpeRatio: Number(sharpe.toFixed(2)),
      sortinoRatio: Number(sortino.toFixed(2)),
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
      avgCapitalUtilizationPct: Number((sumInvestedPct / Math.max(1, dates.length)).toFixed(1)),
      maxMarginUsedPct: Number(maxMarginUsedPct.toFixed(1)),
      totalCommissionsRub: Math.round(totalCommissionsRub),
      totalFundingRub: Math.round(totalFundingRub),
      totalSlippageRub: Math.round(totalSlippageRub),
    },
    executedTradesCount,
    openTradesCount,
    skippedDueToLiquidity,
    skippedDueToCapital,
    skippedDueToRiskLimit,
    equityCurve,
    strategyAttribution,
    trades,
  };
}
