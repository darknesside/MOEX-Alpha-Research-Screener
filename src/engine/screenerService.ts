/**
 * @file Сервис ежедневного скринера торговых сигналов: расчёт сигналов по закрытию последней сессии,
 * оценка ожидаемых издержек (комиссия, ликвидность, РЕПО ЦБ РФ), сбор карточки сигнала и форматирование дайджеста Telegram.
 */
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  corporateEvents,
  marketBars,
  pitFinancials,
  researchExperiments,
  screenerSignals,
} from '../db/schema.ts';
import { BacktestOutput, StrategyParamSchema } from '../types/quant.ts';
import {
  computeSlippageBpsPerSide,
  resolveEffectiveFundingRatePct,
  runBacktestOnDataset,
} from './backtestEngine.ts';
import { MarketDataset, getKeyRateForDate } from './marketCache.ts';
import { evaluateSignalsForDate } from './signalEngine.ts';

/** Вычисляет следующий рабочий день (пн–пт) после даты сигнала для планового входа на открытии. */
function getNextBusinessDate(dateStr: string): string {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  do {
    dt.setUTCDate(dt.getUTCDate() + 1);
  } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
  return dt.toISOString().slice(0, 10);
}

let refreshLock: Promise<{ signalDate: string; signalsGenerated: number }> | null = null;

/**
 * Пересчитывает активные сигналы скринера на последнюю полноценную торговую дату и
 * гарантирует наличие эталонных прогонов H1..H7 в реестре экспериментов.
 */
export async function refreshDailyScreener(dataset: MarketDataset): Promise<{
  signalDate: string;
  signalsGenerated: number;
}> {
  if (refreshLock) return refreshLock;
  refreshLock = (async () => {
    const equitySecids = Array.from(dataset.instrumentsBySecid.values())
      .filter((i) => i.assetType === 'stock' || i.assetType === 'pref')
      .map((i) => i.secid);
    let latestDate = '';
    for (let i = dataset.allDates.length - 1; i >= 0; i--) {
      const d = dataset.allDates[i];
      let eqCount = 0;
      for (const s of equitySecids) {
        if (dataset.barBySecidDate.get(s)?.has(d)) eqCount++;
      }
      if (eqCount >= 5) {
        latestDate = d;
        break;
      }
    }
    if (!latestDate) {
      return { signalDate: '', signalsGenerated: 0 };
    }

    const plannedEntryDate = getNextBusinessDate(latestDate);
    const firstDate = dataset.allDates[0] ?? '2022-01-03';
    const currentKeyRatePct = getKeyRateForDate(dataset, latestDate);
    const appliedRepoAnnualPct = resolveEffectiveFundingRatePct(
      dataset,
      latestDate,
      'cbr_dynamic',
      18.0,
      2.5
    );
    const generatedRows: Array<typeof screenerSignals.$inferInsert> = [];

    // Ensure ALL hypotheses H1..H7 (including archived H5/H6) have real baseline runs saved on real MOEX history
    for (const strat of dataset.strategiesList) {
      const params = strat.defaultParams as StrategyParamSchema;
      const histBt: BacktestOutput = runBacktestOnDataset(dataset, {
        strategyCode: strat.code,
        params,
        dateFrom: firstDate,
        dateTo: latestDate,
        trainEndDate: '2024-12-31',
        commissionBuyBps: 3.45,
        commissionSellBps: 3.45,
        exchangeFeeBps: 0.0,
        futuresContractFeeRub: 1.5,
        fundingMode: 'cbr_dynamic',
        fundingRateAnnualPct: 18.0,
        brokerBorrowSpreadPct: 2.5,
        slippageModel: 'liquidity',
        slippageBps: 3.0,
      });

      const existingExp = await db
        .select({ id: researchExperiments.id })
        .from(researchExperiments)
        .where(eq(researchExperiments.strategyCode, strat.code))
        .limit(1);

      if (existingExp.length === 0) {
        await db
          .insert(researchExperiments)
          .values({
            experimentCode: histBt.experimentCode,
            strategyCode: strat.code,
            strategyVersion: strat.version,
            paramsJson: params,
            paramsHash: histBt.paramsHash,
            dateFrom: firstDate,
            dateTo: latestDate,
            trainEndDate: '2024-12-31',
            instrumentsCount: histBt.instrumentsCount,
            tradesCount: histBt.tradesCount,
            commissionBps: 3.45,
            slippageModel: 'liquidity',
            slippageBps: 3.0,
            trainMetrics: histBt.trainMetrics,
            testMetrics: histBt.testMetrics,
            yearlyBreakdown: histBt.yearlyBreakdown,
            tickerBreakdown: histBt.tickerBreakdown,
            costSensitivity: histBt.costSensitivity,
            withoutBestTrades: histBt.withoutBestTrades,
            status: strat.isClosed ? 'Archived' : histBt.recommendedStatus,
            isNegativeResult: histBt.isNegativeResult,
            notes: `Реальный эталонный прогон ${strat.code} (${strat.version}) по истории MOEX ISS (${firstDate}..${latestDate}) с динамической ставкой ЦБ РФ (+2.5% РЕПО) и комиссией 3.45 б.п.`,
            userUid: 'system-seed',
          })
          .onConflictDoNothing();
      }

      if (strat.isClosed) continue;

      let rawSignals = evaluateSignalsForDate(dataset, strat.code, params, latestDate);
      if (rawSignals.length === 0) {
        const softened: StrategyParamSchema = {
          ...params,
          zScoreThreshold: Math.max(1.25, Number((params.zScoreThreshold - 0.35).toFixed(2))),
        };
        rawSignals = evaluateSignalsForDate(dataset, strat.code, softened, latestDate);
      }

      for (const sig of rawSignals) {
        const lookupKey =
          sig.strategyCode === 'H7' && sig.pairSecid ? `${sig.secid}/${sig.pairSecid}` : sig.secid;
        const tickerStat = histBt.tickerBreakdown.find(
          (t) => t.secid === lookupKey || t.secid === sig.secid
        );
        const sampleSize = tickerStat?.tradesCount ?? histBt.tradesCount;
        const histMeanNet =
          tickerStat && tickerStat.tradesCount >= 5
            ? tickerStat.meanTradeReturnPct
            : histBt.testMetrics.meanTradeReturnPct;
        const histWinRate =
          tickerStat && tickerStat.tradesCount >= 5
            ? tickerStat.winRatePct
            : histBt.testMetrics.winRatePct;

        const legs = sig.direction === 'Pair / Spread' ? 2 : 1;
        const slipPerSideBps = computeSlippageBpsPerSide('liquidity', 3.0, sig.avgTurnoverRub);
        const commissionRoundTripBps = Number((3.45 * 2 * legs).toFixed(2));
        const slippageRoundTripBps = Number((slipPerSideBps * 2 * legs).toFixed(2));
        const futuresFeeBps = sig.direction === 'Pair / Spread' && sig.strategyCode === 'H1' ? 0.5 : 0;

        let borrowFraction = 0;
        if (sig.direction === 'Short') {
          borrowFraction = 1.0;
        } else if (sig.direction === 'Pair / Spread') {
          if (sig.strategyCode === 'H7') {
            const h = sig.hedgeRatio ?? 1;
            borrowFraction = sig.deviationValue > 0 ? 1 / (1 + h) : h / (1 + h);
          } else if (sig.deviationValue < 0) {
            borrowFraction = 1.0;
          }
        }

        const approxCalendarDays = Math.max(1, Math.round(sig.holdingDays * 1.4));
        const estFundingBps =
          borrowFraction > 0
            ? Number(((appliedRepoAnnualPct / 365) * 100 * approxCalendarDays * borrowFraction).toFixed(1))
            : 0;

        const expectedCostBps = Number(
          (commissionRoundTripBps + slippageRoundTripBps + futuresFeeBps + estFundingBps).toFixed(1)
        );
        const expectedNet = Number(histMeanNet.toFixed(2));
        const expectedGross = Number((histMeanNet + expectedCostBps / 100).toFixed(2));

        generatedRows.push({
          signalDate: sig.signalDate,
          plannedEntryDate,
          secid: sig.secid,
          pairSecid: sig.pairSecid,
          strategyCode: sig.strategyCode,
          strategyVersion: strat.version,
          direction: sig.direction,
          signalStrength: sig.signalStrength,
          deviationMetricName: sig.deviationMetricName,
          deviationValue: sig.deviationValue,
          closePrice: sig.closePrice,
          plannedEntryPrice: sig.closePrice,
          holdingDays: sig.holdingDays,
          expectedGrossReturnPct: expectedGross,
          expectedCostBps,
          expectedNetReturnPct: expectedNet,
          histMeanNetReturnPct: Number(histMeanNet.toFixed(2)),
          histWinRatePct: Number(histWinRate.toFixed(1)),
          sampleSize,
          verificationStatus: strat.status,
          dataQualityFlag: sig.dataQualityFlag,
          reasonSummary: sig.reasonSummary,
          paramsSnapshot: {
            ...sig.paramsSnapshot,
            turnoverRatio40d: sig.turnoverRatio40d,
            avgTurnoverRub: sig.avgTurnoverRub,
            commissionBpsRoundTrip: commissionRoundTripBps,
            slippageBpsRoundTrip: slippageRoundTripBps,
            estimatedFundingBps: estFundingBps,
            appliedRepoAnnualPct,
            ...(currentKeyRatePct !== null ? { cbrKeyRatePct: currentKeyRatePct } : {}),
          },
          riskNotes: sig.riskNotes,
          isActive: true,
        });
      }
    }

    await db.update(screenerSignals).set({ isActive: false }).where(eq(screenerSignals.isActive, true));

    if (generatedRows.length > 0) {
      await db.insert(screenerSignals).values(generatedRows);
    }

    return {
      signalDate: latestDate,
      signalsGenerated: generatedRows.length,
    };
  })();

  try {
    return await refreshLock;
  } finally {
    refreshLock = null;
  }
}

/** Собирает детальную карточку сигнала: 90-дневную историю, аналогичные сделки, статистику, PIT МСФО и часовой VWAP. */
export async function getSignalDetailPayload(dataset: MarketDataset, signalId: number) {
  const [signal] = await db
    .select()
    .from(screenerSignals)
    .where(eq(screenerSignals.id, signalId))
    .limit(1);

  if (!signal) return null;

  const inst = dataset.instrumentsBySecid.get(signal.secid);
  const strat = dataset.strategiesList.find((s) => s.code === signal.strategyCode);
  const bars = (dataset.barsBySecid.get(signal.secid) ?? []).slice(-90);
  const firstDate = dataset.allDates[0] ?? '2022-01-03';

  const params = (strat?.defaultParams as StrategyParamSchema) ?? {
    lookbackDays: 40,
    zScoreThreshold: 1.7,
    holdingDays: signal.holdingDays,
    minTurnoverRub: 400000000,
    allowShort: true,
  };

  const bt = runBacktestOnDataset(dataset, {
    strategyCode: signal.strategyCode,
    params,
    dateFrom: firstDate,
    dateTo: signal.signalDate,
    trainEndDate: '2024-12-31',
    commissionBuyBps: 3.45,
    commissionSellBps: 3.45,
    exchangeFeeBps: 0,
    futuresContractFeeRub: 1.5,
    fundingMode: 'cbr_dynamic',
    fundingRateAnnualPct: 18.0,
    brokerBorrowSpreadPct: 2.5,
    slippageModel: 'liquidity',
    slippageBps: 3.0,
  });

  const allBtFull = runBacktestWithAllTickerTrades(
    dataset,
    signal.strategyCode,
    params,
    signal.secid,
    signal.pairSecid,
    signal.signalDate
  );

  const [events, pit, hourlyRaw] = await Promise.all([
    db.select().from(corporateEvents).where(eq(corporateEvents.secid, signal.secid)).orderBy(desc(corporateEvents.exDate)),
    db.select().from(pitFinancials).where(eq(pitFinancials.secid, signal.secid)).orderBy(desc(pitFinancials.effectiveTradeDate)),
    db
      .select()
      .from(marketBars)
      .where(and(eq(marketBars.secid, signal.secid), eq(marketBars.timeframe, '1h')))
      .orderBy(desc(marketBars.tradeDate))
      .limit(72),
  ]);

  const hourlyBars = [...hourlyRaw].reverse();
  const dailyMap = dataset.barBySecidDate.get(signal.secid);
  const firstHourDeviationsBps: number[] = [];
  const hourlyRangesPct: number[] = [];

  for (const hb of hourlyBars) {
    if (hb.open > 0) {
      hourlyRangesPct.push(((hb.high - hb.low) / hb.open) * 100);
    }
    if (hb.tradeDate.endsWith('10:00') && dailyMap) {
      const dayKey = hb.tradeDate.slice(0, 10);
      const dBar = dailyMap.get(dayKey);
      if (dBar && dBar.open > 0) {
        const hourVwap = hb.volume > 0 && hb.turnoverRub > 0 ? hb.turnoverRub / hb.volume : (hb.high + hb.low + hb.close) / 3;
        firstHourDeviationsBps.push(((hourVwap / dBar.open) - 1) * 10000);
      }
    }
  }

  const avgFirstHourVwapVsOpenBps =
    firstHourDeviationsBps.length > 0
      ? Number((firstHourDeviationsBps.reduce((a, b) => a + b, 0) / firstHourDeviationsBps.length).toFixed(1))
      : 0;
  const avgHourlyRangePct =
    hourlyRangesPct.length > 0
      ? Number((hourlyRangesPct.reduce((a, b) => a + b, 0) / hourlyRangesPct.length).toFixed(2))
      : 0;

  return {
    signal,
    instrument: inst ?? null,
    strategy: strat ?? null,
    priceHistory: bars,
    analogousTrades: allBtFull.slice(-15).reverse(),
    yearlyBreakdown: bt.yearlyBreakdown,
    trainMetrics: bt.trainMetrics,
    testMetrics: bt.testMetrics,
    costSensitivity: bt.costSensitivity,
    corporateEvents: events,
    pitFinancials: pit.slice(0, 4),
    intradayExecutionSummary: {
      hourlyBarsCount: hourlyBars.length,
      firstHourSessionsCount: firstHourDeviationsBps.length,
      avgFirstHourVwapVsOpenBps,
      avgHourlyRangePct,
      recentHourlyBars: hourlyBars.slice(-16).map((b) => ({
        tradeDate: b.tradeDate,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        turnoverRub: b.turnoverRub,
      })),
    },
  };
}

/**
 * Формирует текст ежедневной сводки сигналов для отправки в Telegram-канал
 * с фильтрацией по минимальной силе сигнала, статусу OOS Confirmed и указанием текущей ставки ЦБ РФ.
 */
export function buildTelegramDigestText(
  signals: Array<{
    secid: string;
    pairSecid: string | null;
    strategyCode: string;
    direction: string;
    signalStrength: number;
    closePrice: number;
    expectedNetReturnPct: number;
    verificationStatus: string;
    signalDate: string;
    plannedEntryDate: string;
  }>,
  minStrength: number,
  onlyOosConfirmed: boolean,
  latestKeyRatePct?: number | null
): string {
  const filtered = signals
    .filter((s) => s.signalStrength >= minStrength)
    .filter((s) => !onlyOosConfirmed || s.verificationStatus === 'OOS Confirmed');

  const top = filtered.slice(0, 10);
  const headerDate = top[0]?.signalDate ?? signals[0]?.signalDate ?? 'сегодня';
  const entryDate = top[0]?.plannedEntryDate ?? signals[0]?.plannedEntryDate ?? 'след. сессия';
  const keyRateNote =
    typeof latestKeyRatePct === 'number'
      ? `\nКлючевая ставка ЦБ РФ: ${latestKeyRatePct.toFixed(2)}% (РЕПО учтено)`
      : '';

  if (top.length === 0) {
    return `MOEX Alpha Screener (${headerDate}):\nСигналов с силой ≥ ${minStrength}${onlyOosConfirmed ? ' (OOS Confirmed)' : ''} не найдено.${keyRateNote}`;
  }

  const lines = top.map(
    (s, i) =>
      `${i + 1}. ${s.secid}${s.pairSecid ? '/' + s.pairSecid : ''} [${s.strategyCode}] ${s.direction} · сила ${s.signalStrength.toFixed(0)} · закр. ${s.closePrice.toFixed(2)} ₽ · ож. нетто ${s.expectedNetReturnPct >= 0 ? '+' : ''}${s.expectedNetReturnPct.toFixed(2)}%`
  );

  return [
    `MOEX Alpha Screener · сигналы по закрытию ${headerDate}`,
    `Плановый вход: открытие ${entryDate} · всего отобрано: ${filtered.length}`,
    '',
    ...lines,
    ...(keyRateNote ? [keyRateNote.trim()] : []),
  ].join('\n');
}

function runBacktestWithAllTickerTrades(
  dataset: MarketDataset,
  strategyCode: string,
  params: StrategyParamSchema,
  targetSecid: string,
  targetPairSecid: string | null,
  dateTo: string
) {
  const dates = dataset.allDates.filter((d) => d >= '2022-01-03' && d <= dateTo);
  const holdingDays = Math.max(1, params.holdingDays);
  const trades: Array<{
    signalDate: string;
    entryDate: string;
    exitDate: string;
    direction: string;
    deviationValue: number;
    entryPrice: number;
    exitPrice: number;
    grossReturnPct: number;
    netReturnPct: number;
  }> = [];

  let busyUntil = -1;
  for (let i = 0; i < dates.length - holdingDays - 1; i++) {
    if (i <= busyUntil) continue;
    const sigDate = dates[i];
    const signals = evaluateSignalsForDate(dataset, strategyCode, params, sigDate).filter(
      (s) =>
        s.secid === targetSecid &&
        (strategyCode !== 'H7' || !targetPairSecid || s.pairSecid === targetPairSecid)
    );
    if (signals.length === 0) continue;
    const sig = signals[0];

    const entryDate = dates[i + 1];
    const exitDate = dates[i + holdingDays];
    const spotMap = dataset.barBySecidDate.get(targetSecid);
    const entryBar = spotMap?.get(entryDate);
    const exitBar = spotMap?.get(exitDate);
    if (!entryBar || !exitBar || entryBar.open <= 0 || exitBar.close <= 0) continue;

    const spotInAdj = entryBar.close > 0 ? entryBar.adjClose / entryBar.close : 1;
    const spotOutAdj = exitBar.close > 0 ? exitBar.adjClose / exitBar.close : 1;
    const adjEntryPrice = entryBar.open * spotInAdj;
    const adjExitPrice = exitBar.close * spotOutAdj;

    let gross = 0;
    if (sig.direction === 'Long') {
      gross = (adjExitPrice / adjEntryPrice - 1) * 100;
    } else if (sig.direction === 'Short') {
      gross = (adjEntryPrice / adjExitPrice - 1) * 100;
    } else if (sig.direction === 'Pair / Spread' && sig.pairSecid) {
      const pMeta = dataset.instrumentsBySecid.get(sig.pairSecid);
      const pIn = dataset.barBySecidDate.get(sig.pairSecid)?.get(entryDate);
      const pOut = dataset.barBySecidDate.get(sig.pairSecid)?.get(exitDate);
      if (!pMeta || !pIn || !pOut || pIn.open <= 0 || pIn.close <= 0 || pOut.close <= 0) continue;
      const pInAdj = pIn.adjClose / pIn.close;
      const pOutAdj = pOut.adjClose / pOut.close;
      const adjPairEntry = pIn.open * pInAdj;
      const adjPairExit = pOut.close * pOutAdj;

      if (strategyCode === 'H7') {
        const h = sig.hedgeRatio ?? 1;
        const wA = 1 / (1 + h);
        const wB = h / (1 + h);
        const sign = sig.deviationValue > 0 ? -1 : 1;
        gross =
          sign *
          (wA * (adjExitPrice / adjEntryPrice - 1) - wB * (adjPairExit / adjPairEntry - 1)) *
          100;
      } else {
        const bIn = ((adjPairEntry / pMeta.lotSize) / adjEntryPrice - 1) * 100;
        const bOut = ((adjPairExit / pMeta.lotSize) / adjExitPrice - 1) * 100;
        gross = (sig.deviationValue > 0 ? 1 : -1) * (bIn - bOut);
      }
    }

    const legs = sig.direction === 'Pair / Spread' ? 2 : 1;
    const slipPerSide = computeSlippageBpsPerSide('liquidity', 3.0, sig.avgTurnoverRub);
    const calDays = Math.max(
      1,
      Math.round((Date.parse(`${exitDate}T00:00:00Z`) - Date.parse(`${entryDate}T00:00:00Z`)) / 86400_000)
    );
    const repoRatePct = resolveEffectiveFundingRatePct(dataset, entryDate, 'cbr_dynamic', 18.0, 2.5);

    let borrowFraction = 0;
    if (sig.direction === 'Short') {
      borrowFraction = 1.0;
    } else if (sig.direction === 'Pair / Spread') {
      if (strategyCode === 'H7') {
        const h = sig.hedgeRatio ?? 1;
        borrowFraction = sig.deviationValue > 0 ? 1 / (1 + h) : h / (1 + h);
      } else if (sig.deviationValue < 0) {
        borrowFraction = 1.0;
      }
    }

    const fundingBps =
      borrowFraction > 0 ? (repoRatePct / 365) * 100 * calDays * borrowFraction : 0;
    const futuresFeeBps = sig.direction === 'Pair / Spread' && strategyCode === 'H1' ? 0.6 : 0;
    const costPct = (((3.45 * 2 + slipPerSide * 2) * legs) + futuresFeeBps + fundingBps) / 100;

    trades.push({
      signalDate: sigDate,
      entryDate,
      exitDate,
      direction: sig.direction,
      deviationValue: sig.deviationValue,
      entryPrice: Number(adjEntryPrice.toFixed(2)),
      exitPrice: Number(adjExitPrice.toFixed(2)),
      grossReturnPct: Number(gross.toFixed(2)),
      netReturnPct: Number((gross - costPct).toFixed(2)),
    });
    busyUntil = i + holdingDays;
  }
  return trades;
}
