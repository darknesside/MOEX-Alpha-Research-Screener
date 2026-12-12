/**
 * @file Сервис ежедневного скринера торговых сигналов: расчёт сигналов по закрытию последней сессии,
 * оценка ожидаемых издержек (комиссия, ликвидность, РЕПО ЦБ РФ), сбор карточки сигнала и форматирование дайджеста Telegram.
 */
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  corporateEvents,
  ingestionLogs,
  marketBars,
  pitFinancials,
  researchExperiments,
  screenerSignals,
  strategies,
} from '../db/schema.ts';
import { BacktestOutput, StrategyParamSchema } from '../types/quant.ts';
import {
  computeSlippageBpsPerSide,
  resolveEffectiveFundingRatePct,
  runBacktestOnDataset,
  runCanonicalBacktestTrades,
} from './backtestEngine.ts';
import { MarketDataset, getKeyRateForDate } from './marketCache.ts';
import { nextMoexTradingDay } from './moexCalendar.ts';
import { evaluateSignalsWithStats } from './signalEngine.ts';
import { calculateHistoricalExtremenessPercentile } from './signalStrength.ts';
import { validateH7ResearchUniverse } from './h7ResearchValidation.ts';
import { validateH1DividendFairBasis } from './h1DividendFairValue.ts';
import { validateH4EarningsSensitivity } from './h4EarningsSensitivity.ts';
import { calcTradeExecutionCosts, computeTradeBorrowFraction } from './tradeAccounting.ts';
import { buildSignalRiskPlan } from './signalRiskPlan.ts';
import { buildInstrumentCoverageDiagnostics } from './instrumentCoverage.ts';


/** Вычисляет следующую торговую сессию Московской биржи (с учётом праздников РФ) для планового входа Open t+1. */
function getNextBusinessDate(dateStr: string): string {
  return nextMoexTradingDay(dateStr);
}

/**
 * Не смешивает статистику конкретного инструмента со статистикой всей стратегии.
 * Стратегийная средняя остаётся только ориентиром, пока у тикера нет >= 5 сделок.
 */
export function resolveTickerHistoricalEvidence(
  tickerStat: { tradesCount: number; meanTradeReturnPct: number; winRatePct: number } | undefined,
  strategyMetrics: { tradesCount: number; meanTradeReturnPct: number; winRatePct: number }
): {
  sampleSize: number;
  hasTickerLevelEvidence: boolean;
  meanTradeReturnPct: number;
  winRatePct: number;
  strategySampleSize: number;
} {
  const sampleSize = tickerStat?.tradesCount ?? 0;
  const hasTickerLevelEvidence = sampleSize >= 5;
  return {
    sampleSize,
    hasTickerLevelEvidence,
    meanTradeReturnPct: hasTickerLevelEvidence
      ? tickerStat!.meanTradeReturnPct
      : strategyMetrics.meanTradeReturnPct,
    winRatePct: hasTickerLevelEvidence ? tickerStat!.winRatePct : strategyMetrics.winRatePct,
    strategySampleSize: strategyMetrics.tradesCount,
  };
}

/**
 * Prevents a strategy-level OOS label from being copied to a ticker/pair whose
 * own TEST sample is non-positive. Five trades only establish ticker-level
 * evidence availability; they do not make a negative ticker OOS result confirmed.
 */
/** Manual Monitoring is not quantitative confirmation. Only an evidence-backed OOS approval can elevate the signal status. */
/** The H1–H7 research universe cannot be archived; closed legacy records can only return to Research. */
export function canTransitionStrategyStatus(
  currentStatus: string,
  isClosed: boolean,
  nextStatus: string
): boolean {
  // H1–H7 must remain reopenable for research; archival is no longer an allowed lifecycle destination.
  return nextStatus !== 'Archived' && (!isClosed || nextStatus === 'Research') &&
    (currentStatus !== 'Archived' || nextStatus === 'Research');
}

export function resolveSignalStrategyStatus(
  approvedStatus: string,
  recommendedStatus: string,
  evidenceExperimentCode: string | null | undefined
): string {
  if (approvedStatus === 'OOS Confirmed') {
    if (Boolean(evidenceExperimentCode)) return 'OOS Confirmed';
    return recommendedStatus === 'OOS Confirmed' ? 'Research' : recommendedStatus;
  }
  if (approvedStatus === 'Monitoring' && recommendedStatus === 'OOS Confirmed') return 'Research';
  return recommendedStatus;
}

export function resolveTickerVerificationStatus(
  strategyStatus: string,
  evidence: ReturnType<typeof resolveTickerHistoricalEvidence>
): string {
  if (!evidence.hasTickerLevelEvidence) return 'Insufficient ticker sample';
  if (strategyStatus === 'OOS Confirmed' && evidence.meanTradeReturnPct <= 0) {
    return 'Ticker OOS not confirmed';
  }
  return strategyStatus;
}

export function isResearchOnlyStrategy(strategy: { isClosed: boolean; status: string }): boolean {
  return strategy.isClosed || strategy.status === 'Archived';
}

export function shouldEvaluateScreenerStrategy(
  strategy: { isClosed: boolean; status: string },
  includeArchivedStrategies: boolean
): boolean {
  // H1–H7 are a permanent research universe: lifecycle labels must never suppress evaluation.
  void strategy;
  void includeArchivedStrategies;
  return true;
}

export function resolveScreenerVerificationStatus(
  researchOnly: boolean,
  strategyStatus: string,
  evidence: ReturnType<typeof resolveTickerHistoricalEvidence>
): string {
  return researchOnly ? 'Research only' : resolveTickerVerificationStatus(strategyStatus, evidence);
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
    const paramsByStrategy: Record<string, StrategyParamSchema> = {};
    const signalCountsByStrategy: Record<string, number> = {};
    const funnelRows: Array<{ strategyCode: string; strategyName: string; candidateCount: number; validDataCount: number; insufficientHistoryCount: number; dividendFilteredCount: number; atrFilteredCount: number; liquidityFilteredCount: number; modelDataFilteredCount: number; temporalGapFilteredCount: number; staleFxObservationCount: number; correlationFilteredCount: number; regimeFilteredCount: number; zScoreEvaluatedCount: number; thresholdPassedCount: number; signalsGenerated: number; oosTrades: number; strategyOosMeanNetReturnPct: number; oosTickerValidatedCount: number; positiveOosTickerCount: number; signalsWithPositiveOosEvidence: number; timingMs: { baselineBacktest: number; currentSignalEvaluation: number; historicalStrengthCalibration: number; other: number; total: number } }> = [];

    // Ensure ALL hypotheses H1..H7 (including archived H5/H6) have real baseline runs saved on real MOEX history
    for (const strat of dataset.strategiesList) {
      const strategyStartedAt = performance.now();
      // Only a separately validated optimizer result can override defaults. H4 always
      // remains on defaults because its current PIT source is not revision-verified.
      const params = (
        strat.code !== 'H4' &&
        strat.optimizerStatus === 'ACTIVE' &&
        strat.optimizedParams
          ? strat.optimizedParams
          : strat.defaultParams
      ) as StrategyParamSchema;
      paramsByStrategy[strat.code] = params;
      const backtestStartedAt = performance.now();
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
      const baselineBacktestMs = performance.now() - backtestStartedAt;

      const researchOnly = isResearchOnlyStrategy(strat);
      const recommendedStatus = researchOnly ? strat.recommendedStatus : histBt.recommendedStatus;
      if (!researchOnly && strat.recommendedStatus !== recommendedStatus) {
        await db
          .update(strategies)
          .set({ recommendedStatus, updatedAt: new Date() })
          .where(eq(strategies.code, strat.code));
        strat.recommendedStatus = recommendedStatus;
      }
      const signalStrategyStatus = resolveSignalStrategyStatus(
        strat.status,
        recommendedStatus,
        strat.statusEvidenceExperimentCode
      );

      // Keep archived seed experiments immutable. The in-memory backtest above is
      // still used as research evidence, but archived records are never rewritten.
      if (!researchOnly) {
        const existingSeedExp = await db
          .select({ id: researchExperiments.id })
          .from(researchExperiments)
          .where(
            and(
              eq(researchExperiments.strategyCode, strat.code),
              eq(researchExperiments.userUid, 'system-seed')
            )
          )
          .limit(1);

        if (existingSeedExp.length === 0) {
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
              status: recommendedStatus,
              confirmationChecklist: histBt.confirmationChecklist,
              isNegativeResult: histBt.isNegativeResult,
              notes: `Реальный эталонный прогон ${strat.code} (${strat.version}) по истории MOEX ISS (${firstDate}..${latestDate}) с динамической ставкой ЦБ РФ (+2.5% РЕПО) и комиссией 3.45 б.п.`,
              userUid: 'system-seed',
            })
            .onConflictDoNothing();
        } else {
          await db
            .update(researchExperiments)
            .set({
              dateTo: latestDate,
              instrumentsCount: histBt.instrumentsCount,
              tradesCount: histBt.tradesCount,
              trainMetrics: histBt.trainMetrics,
              testMetrics: histBt.testMetrics,
              yearlyBreakdown: histBt.yearlyBreakdown,
              tickerBreakdown: histBt.tickerBreakdown,
              costSensitivity: histBt.costSensitivity,
              withoutBestTrades: histBt.withoutBestTrades,
              status: recommendedStatus,
              confirmationChecklist: histBt.confirmationChecklist,
              isNegativeResult: histBt.isNegativeResult,
              notes: `Реальный эталонный прогон ${strat.code} (${strat.version}) по истории MOEX ISS (${firstDate}..${latestDate}) с динамической ставкой ЦБ РФ (+2.5% РЕПО) и комиссией 3.45 б.п.`,
            })
            .where(eq(researchExperiments.id, existingSeedExp[0].id));
        }
      }

      if (!shouldEvaluateScreenerStrategy(strat, true)) continue;

      // Strictly emit signals meeting strategy zScoreThreshold — no artificial threshold softening.
      // Keep the full filter funnel so "zero signals" can be explained rather than guessed.
      const currentEvaluationStartedAt = performance.now();
      const evaluation = evaluateSignalsWithStats(dataset, strat.code, params, latestDate);
      const currentSignalEvaluationMs = performance.now() - currentEvaluationStartedAt;
      const rawSignals = evaluation.signals;
      signalCountsByStrategy[strat.code] = rawSignals.length;

      // Calibrate against valid pre-threshold diagnostics from prior sessions, not
      // merely prior emitted signals (which would create threshold-selection bias).
      // A bounded 252-session reference window keeps the daily refresh predictable.
      const strengthReferenceDates = dataset.allDates
        .filter((date) => date < latestDate)
        .slice(-252);
      const strengthCalibrationStartedAt = performance.now();
      const historicalDiagnostics = strengthReferenceDates.flatMap((date) =>
        evaluateSignalsWithStats(dataset, strat.code, params, date).diagnosticObservations
      );
      const historicalStrengthCalibrationMs = performance.now() - strengthCalibrationStartedAt;
      const currentDiagnostics = evaluation.diagnosticObservations;
      const historicalDiagnosticValues = historicalDiagnostics.map(({ date, value }) => ({ date, value }));
      const currentDiagnosticByKey = new Map(
        currentDiagnostics.map((item) => [
          `${item.strategyCode}\u0000${item.secid}\u0000${item.pairSecid ?? ''}`,
          item,
        ] as const)
      );
      const validatedOosTickers = (histBt.testTickerBreakdown ?? []).filter((stat) => stat.tradesCount >= 5);
      const positiveOosTickers = validatedOosTickers.filter((stat) => stat.meanTradeReturnPct > 0);
      const signalsWithPositiveOosEvidence = rawSignals.filter((signal) => {
        const key = signal.strategyCode === 'H7' && signal.pairSecid
          ? `${signal.secid}/${signal.pairSecid}`
          : signal.secid;
        const stat = validatedOosTickers.find((item) => item.secid === key);
        return stat !== undefined && stat.meanTradeReturnPct > 0;
      }).length;
      const strategyTotalMs = performance.now() - strategyStartedAt;
      const measuredPhaseMs = baselineBacktestMs + currentSignalEvaluationMs + historicalStrengthCalibrationMs;
      funnelRows.push({
        strategyCode: strat.code,
        timingMs: {
          baselineBacktest: Number(baselineBacktestMs.toFixed(1)),
          currentSignalEvaluation: Number(currentSignalEvaluationMs.toFixed(1)),
          historicalStrengthCalibration: Number(historicalStrengthCalibrationMs.toFixed(1)),
          other: Number(Math.max(0, strategyTotalMs - measuredPhaseMs).toFixed(1)),
          total: Number(strategyTotalMs.toFixed(1)),
        },
        strategyName: strat.name,
        candidateCount: evaluation.candidateCount,
        validDataCount: evaluation.validDataCount,
        insufficientHistoryCount: evaluation.insufficientHistoryCount,
        dividendFilteredCount: evaluation.dividendFilteredCount,
        atrFilteredCount: evaluation.atrFilteredCount,
        liquidityFilteredCount: evaluation.liquidityFilteredCount,
        modelDataFilteredCount: evaluation.modelDataFilteredCount,
        temporalGapFilteredCount: evaluation.temporalGapFilteredCount ?? 0,
        staleFxObservationCount: evaluation.staleFxObservationCount ?? 0,
        correlationFilteredCount: evaluation.correlationFilteredCount,
        regimeFilteredCount: evaluation.regimeFilteredCount,
        zScoreEvaluatedCount: evaluation.zScoreEvaluatedCount,
        thresholdPassedCount: evaluation.thresholdPassedCount,
        signalsGenerated: rawSignals.length,
        oosTrades: histBt.testMetrics.tradesCount,
        strategyOosMeanNetReturnPct: histBt.testMetrics.meanTradeReturnPct,
        oosTickerValidatedCount: validatedOosTickers.length,
        positiveOosTickerCount: positiveOosTickers.length,
        signalsWithPositiveOosEvidence,
      });

      for (const sig of rawSignals) {
        const currentDiagnostic = currentDiagnosticByKey.get(
          `${sig.strategyCode}\u0000${sig.secid}\u0000${sig.pairSecid ?? ''}`
        );
        const strengthCalibration = currentDiagnostic
          ? calculateHistoricalExtremenessPercentile(
              currentDiagnostic.value,
              historicalDiagnosticValues,
              latestDate,
              100,
              currentDiagnostic.transform
            )
          : { percentile: null, sampleSize: 0, minimumSampleSize: 100, method: 'midrank' as const };
        const lookupKey =
          sig.strategyCode === 'H7' && sig.pairSecid ? `${sig.secid}/${sig.pairSecid}` : sig.secid;
        // Only OOS trades are valid evidence for a ticker/pair-level status.
        // H7 must match the exact pair key; one leg's history cannot validate the spread.
        const tickerStat = (histBt.testTickerBreakdown ?? []).find((t) => t.secid === lookupKey);
        const evidence = resolveTickerHistoricalEvidence(tickerStat, histBt.testMetrics);
        const sampleSize = evidence.sampleSize;
        const histMeanNet = evidence.meanTradeReturnPct;
        const histWinRate = evidence.winRatePct;

        const slipPerSideBps = computeSlippageBpsPerSide('liquidity', 3.0, sig.avgTurnoverRub);
        const futNotional =
          sig.strategyCode === 'H1' && typeof sig.paramsSnapshot.futContractNotionalRub === 'number'
            ? sig.paramsSnapshot.futContractNotionalRub
            : null;
        const costs = calcTradeExecutionCosts({
          strategyCode: sig.strategyCode,
          direction: sig.direction,
          deviationValue: sig.deviationValue,
          hedgeRatio: sig.hedgeRatio ?? null,
          contractNotionalRub: futNotional,
          commissionBuyBps: 3.45,
          commissionSellBps: 3.45,
          exchangeFeeBps: 0.0,
          futuresContractFeeRub: 1.5,
          slippageBpsPerSide: slipPerSideBps,
        });
        const commissionRoundTripBps = costs.commissionBpsTotal;
        const slippageRoundTripBps = costs.slippageBpsTotal;
        const borrowFraction = computeTradeBorrowFraction(
          sig.strategyCode,
          sig.direction,
          sig.deviationValue,
          sig.hedgeRatio ?? null
        );

        const approxCalendarDays = Math.max(1, Math.round(sig.holdingDays * 1.4));
        const estFundingBps =
          borrowFraction > 0
            ? Number(((appliedRepoAnnualPct / 365) * 100 * approxCalendarDays * borrowFraction).toFixed(1))
            : 0;

        const expectedCostBps = Number(
          (commissionRoundTripBps + slippageRoundTripBps + estFundingBps).toFixed(1)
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
          signalStrength: strengthCalibration.percentile,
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
          verificationStatus: resolveScreenerVerificationStatus(researchOnly, signalStrategyStatus, evidence),
          researchOnly,
          dataQualityFlag: sig.dataQualityFlag,
          reasonSummary: sig.reasonSummary,
          paramsSnapshot: {
            ...sig.paramsSnapshot,
            strategyParams: params,
            signalStrengthCalibration: {
              percentile: strengthCalibration.percentile,
              sampleSize: strengthCalibration.sampleSize,
              minimumSampleSize: strengthCalibration.minimumSampleSize,
              method: strengthCalibration.method,
              referenceStartDate: strengthReferenceDates[0] ?? null,
              referenceEndDate: strengthReferenceDates[strengthReferenceDates.length - 1] ?? null,
              metricName: currentDiagnostic?.metricName ?? sig.deviationMetricName,
              metricValue: currentDiagnostic?.value ?? sig.deviationValue,
              transform: currentDiagnostic?.transform ?? 'absolute',
              interpretation: 'Historical extremeness percentile; not probability of profit or confidence.',
            },
            turnoverRatio40d: sig.turnoverRatio40d,
            avgTurnoverRub: sig.avgTurnoverRub,
            commissionBpsRoundTrip: commissionRoundTripBps,
            slippageBpsRoundTrip: slippageRoundTripBps,
            estimatedFundingBps: estFundingBps,
            historicalEvidenceLevel: evidence.hasTickerLevelEvidence ? 'ticker' : 'strategy_proxy',
            strategyProxyTradesCount: evidence.strategySampleSize,
            appliedRepoAnnualPct,
            ...(currentKeyRatePct !== null ? { cbrKeyRatePct: currentKeyRatePct } : {}),
          },
          riskNotes: evidence.hasTickerLevelEvidence
            ? sig.riskNotes
            : [
                ...sig.riskNotes,
                `Недостаточная история инструмента: ${sampleSize} сделок (нужно не менее 5). Доходность и win rate взяты по стратегии в целом (${evidence.strategySampleSize} сделок) и не являются оценкой для этого тикера/пары. Статус OOS к инструменту не применяется.`,
              ],
          isActive: true,
        });
      }
    }

    await db.update(screenerSignals).set({ isActive: false }).where(eq(screenerSignals.isActive, true));

    if (generatedRows.length > 0) {
      await db.insert(screenerSignals).values(generatedRows);
    }

    const h7ResearchValidation = validateH7ResearchUniverse(dataset, latestDate);
    const h1DividendFairBasis = validateH1DividendFairBasis(dataset, latestDate);
    const h4EarningsSensitivity = validateH4EarningsSensitivity(dataset, latestDate);
    const instrumentCoverage = buildInstrumentCoverageDiagnostics(dataset, latestDate, paramsByStrategy, signalCountsByStrategy);
    const diagnostics = {
      signalDate: latestDate,
      instrumentCoverage,
      h7ResearchValidation,
      h1DividendFairBasis,
      h4EarningsSensitivity,
      generatedAt: new Date().toISOString(),
      costAssumptions: {
        commissionBuyBps: 3.45,
        commissionSellBps: 3.45,
        slippageModel: 'liquidity',
        slippageBps: 3.0,
        brokerBorrowSpreadPct: 2.5,
      },
      strategies: funnelRows,
    };
    await db.insert(ingestionLogs).values({
      sourceCode: 'screener',
      runType: 'signal-funnel',
      recordsFetched: funnelRows.reduce((sum, row) => sum + row.candidateCount, 0),
      recordsInserted: generatedRows.length,
      warningsCount: funnelRows.reduce((sum, row) => sum + row.modelDataFilteredCount + row.insufficientHistoryCount, 0),
      errorsCount: 0,
      status: 'SUCCESS',
      summary: `Воронка сигналов за ${latestDate}: ${generatedRows.length} сигналов по ${funnelRows.length} стратегиям.`,
      errorDetails: [diagnostics],
    });

    return {
      signalDate: latestDate,
      signalsGenerated: generatedRows.length,
      diagnostics,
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
  const pairInst = signal.pairSecid ? dataset.instrumentsBySecid.get(signal.pairSecid) ?? null : null;
  const strat = dataset.strategiesList.find((s) => s.code === signal.strategyCode);
  const allPrimaryBars = (dataset.barsBySecid.get(signal.secid) ?? []).filter((bar) => bar.tradeDate <= signal.signalDate);
  const allPairBars = signal.pairSecid
    ? (dataset.barsBySecid.get(signal.pairSecid) ?? []).filter((bar) => bar.tradeDate <= signal.signalDate)
    : [];
  const bars = allPrimaryBars.slice(-90);
  const pairBars = allPairBars.slice(-90);
  const firstDate = dataset.allDates[0] ?? '2022-01-03';

  const signalSnapshot = (signal.paramsSnapshot ?? {}) as Record<string, unknown>;
  const params = (signalSnapshot.strategyParams as StrategyParamSchema) ??
    ((strat?.code !== 'H4' && strat?.optimizerStatus === 'ACTIVE' && strat.optimizedParams
      ? strat.optimizedParams
      : strat?.defaultParams) as StrategyParamSchema) ?? {
      lookbackDays: 40,
      zScoreThreshold: 1.7,
      holdingDays: signal.holdingDays,
      minTurnoverRub: 400000000,
      allowShort: true,
    };

  const btReq = {
    strategyCode: signal.strategyCode,
    params,
    dateFrom: firstDate,
    dateTo: signal.signalDate,
    trainEndDate: '2024-12-31',
    commissionBuyBps: 3.45,
    commissionSellBps: 3.45,
    exchangeFeeBps: 0,
    futuresContractFeeRub: 1.5,
    fundingMode: 'cbr_dynamic' as const,
    fundingRateAnnualPct: 18.0,
    brokerBorrowSpreadPct: 2.5,
    slippageModel: 'liquidity' as const,
    slippageBps: 3.0,
  };

  const bt = runBacktestOnDataset(dataset, btReq);
  const canonicalTickerTrades = runCanonicalBacktestTrades(dataset, btReq).filter(
    (t) =>
      t.secid === signal.secid &&
      (signal.strategyCode !== 'H7' || !signal.pairSecid || t.pairSecid === signal.pairSecid)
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

  const riskPlan = buildSignalRiskPlan({
    strategyCode: signal.strategyCode,
    direction: signal.direction,
    deviationValue: signal.deviationValue,
    closePrice: signal.closePrice,
    expectedCostBps: signal.expectedCostBps,
    holdingDays: signal.holdingDays,
    paramsSnapshot: { ...params, ...signalSnapshot },
    primary: inst ?? null,
    pair: pairInst,
    primaryBars: bars,
    pairBars,
    referenceNotionalRub: 500_000,
  });

  return {
    signal,
    instrument: inst ?? null,
    strategy: strat ?? null,
    riskPlan,
    priceHistory: bars,
    analogousTrades: canonicalTickerTrades.slice(-15).reverse(),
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
    signalStrength: number | null;
    closePrice: number;
    expectedNetReturnPct: number;
    verificationStatus: string;
    researchOnly?: boolean;
    signalDate: string;
    plannedEntryDate: string;
  }>,
  minStrength: number,
  onlyOosConfirmed: boolean,
  latestKeyRatePct?: number | null
): string {
  const filtered = signals
    .filter((s) => !s.researchOnly)
    .filter((s) => s.signalStrength === null ? minStrength <= 0 : s.signalStrength >= minStrength)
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
      `${i + 1}. ${s.secid}${s.pairSecid ? '/' + s.pairSecid : ''} [${s.strategyCode}] ${s.direction} · сила ${s.signalStrength === null ? 'Н/Д' : s.signalStrength.toFixed(0) + ' / 100'} · закр. ${s.closePrice.toFixed(2)} ₽ · ож. нетто ${s.expectedNetReturnPct >= 0 ? '+' : ''}${s.expectedNetReturnPct.toFixed(2)}%`
  );

  return [
    `MOEX Alpha Screener · сигналы по закрытию ${headerDate}`,
    `Плановый вход: открытие ${entryDate} · всего отобрано: ${filtered.length}`,
    '',
    ...lines,
    ...(keyRateNote ? [keyRateNote.trim()] : []),
  ].join('\n');
}

