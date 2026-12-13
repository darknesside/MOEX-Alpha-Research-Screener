import { parentPort, workerData } from 'node:worker_threads';
import { runBacktestOnDataset } from './backtestEngine.ts';
import { runPortfolioSimulation } from './portfolioSimulator.ts';
import { buildOptimizerTrainRequest } from './multidimensionalOptimizer.ts';
import type { BacktestRequest, BacktestOutput, PortfolioSimRequest } from '../types/quant.ts';
import type { MarketDataset } from './marketCache.ts';

interface WorkerTask {
  id: number;
  kind: 'SCREEN' | 'WALK_FORWARD' | 'PORTFOLIO_TRAIN' | 'FINAL_TEST';
  payload: any;
}

const dataset = workerData.dataset as MarketDataset;

function evaluatePortfolioTrain(
  base: BacktestRequest,
  params: BacktestRequest['params'],
) {
  const request: PortfolioSimRequest = {
    name: `Optimizer TRAIN ${base.strategyCode}`,
    initialCapitalRub: base.initialCapitalRub && base.initialCapitalRub > 0 ? base.initialCapitalRub : 1_000_000,
    positionSizePct: 10,
    maxSingleStockPct: 20,
    maxStrategyPct: 100,
    maxConcurrentPositions: 10,
    maxAdvParticipationPct: 1,
    maxGrossExposurePct: 100,
    commissionBps: 3.45,
    commissionBuyBps: 3.45,
    commissionSellBps: 3.45,
    exchangeFeeBps: base.exchangeFeeBps,
    futuresContractFeeRub: 1.5,
    fundingMode: 'cbr_dynamic',
    brokerBorrowSpreadPct: 2.5,
    skipDividendCutoffDays: params.skipDividendCutoffDays ?? 2,
    useRegimeFilter: params.useRegimeFilter ?? false,
    maxRviThreshold: params.maxRviThreshold ?? 40,
    maxAtrPct: params.maxAtrPct,
    slippageBps: 3,
    strategyCodes: [base.strategyCode],
    strategyParams: { [base.strategyCode]: params },
    dateFrom: base.dateFrom,
    dateTo: base.trainEndDate,
  };
  const output = runPortfolioSimulation(dataset, request);
  const metrics = output.summaryMetrics;
  const sharpe = metrics.sharpeRatio;
  const returnPct = metrics.liquidationNetReturnPct ?? metrics.totalNetReturnPct;
  const drawdownPct = Math.abs(metrics.maxDrawdownPct);
  const score =
    0.55 * (sharpe !== null && Number.isFinite(sharpe) ? sharpe : -10) +
    0.25 * Math.max(-10, Math.min(10, returnPct / 5)) -
    0.20 * Math.min(10, drawdownPct / 5);
  return {
    score: Number.isFinite(score) ? score : -100,
    sharpeRatio: sharpe,
    totalNetReturnPct: metrics.totalNetReturnPct,
    liquidationNetReturnPct: metrics.liquidationNetReturnPct ?? null,
    maxDrawdownPct: metrics.maxDrawdownPct,
    maxGrossExposurePct: metrics.maxGrossExposurePct ?? null,
    maxMarginUsedPct: metrics.maxMarginUsedPct,
    executedTradesCount: output.executedTradesCount,
    skippedDueToRiskLimit: output.skippedDueToRiskLimit,
    skippedDueToCapital: output.skippedDueToCapital,
    skippedDueToLiquidity: output.skippedDueToLiquidity,
    fixedPositionSizePct: request.positionSizePct,
    initialCapitalRub: request.initialCapitalRub,
  };
}

function execute(task: WorkerTask): unknown {
  if (task.kind === 'SCREEN') {
    const { request, params } = task.payload;
    const output = runBacktestOnDataset(dataset, buildOptimizerTrainRequest(request, params, false));
    return {
      instrumentsCount: output.instrumentsCount,
      tradesCount: output.tradesCount,
      trainMetrics: output.trainMetrics,
    };
  }
  if (task.kind === 'WALK_FORWARD') {
    const { request, params } = task.payload;
    const output = runBacktestOnDataset(dataset, buildOptimizerTrainRequest(request, params, true));
    return {
      instrumentsCount: output.instrumentsCount,
      tradesCount: output.tradesCount,
      trainMetrics: output.trainMetrics,
      walkForwardFolds: output.walkForwardFolds ?? [],
      statisticalTests: output.statisticalTests,
      confirmationChecklist: output.confirmationChecklist,
      recommendedStatus: output.recommendedStatus,
      isNegativeResult: output.isNegativeResult,
    } satisfies Partial<BacktestOutput>;
  }
  if (task.kind === 'PORTFOLIO_TRAIN') {
    return evaluatePortfolioTrain(task.payload.request, task.payload.params);
  }
  if (task.kind === 'FINAL_TEST') {
    const { request, params, multipleTestingTrials } = task.payload;
    const output = runBacktestOnDataset(dataset, {
      ...request,
      params,
      runWalkForward: false,
      multipleTestingTrials,
    });
    return {
      testMetrics: output.testMetrics,
      statisticalTests: output.statisticalTests,
      confirmationChecklist: output.confirmationChecklist,
      recommendedStatus: output.recommendedStatus,
      isNegativeResult: output.isNegativeResult,
    };
  }
  throw new Error(`Unknown optimizer worker task: ${task.kind}`);
}

if (!parentPort) throw new Error('Optimizer worker requires parentPort.');
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (task: WorkerTask) => {
  try {
    parentPort!.postMessage({ id: task.id, result: execute(task) });
  } catch (error) {
    parentPort!.postMessage({
      id: task.id,
      error: error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error),
    });
  }
});
