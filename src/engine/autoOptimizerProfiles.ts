import type { GridSearchAxisSpec, GridSearchCell, StrategyParamSchema } from '../types/quant.ts';

export interface AutoOptimizerPhase {
  id: 'signal' | 'risk';
  label: string;
  xAxis: GridSearchAxisSpec;
  yAxis: GridSearchAxisSpec;
}

type StrategyProfile = {
  xAxis: GridSearchAxisSpec;
  yAxis: GridSearchAxisSpec;
};

const PROFILE_BY_STRATEGY: Record<string, StrategyProfile> = {
  H1: {
    xAxis: { key: 'zScoreThreshold', values: [1.5, 2.0, 2.5] },
    yAxis: { key: 'holdingDays', values: [2, 4, 6] },
  },
  H2: {
    xAxis: { key: 'zScoreThreshold', values: [1.5, 1.85, 2.2] },
    yAxis: { key: 'lookbackDays', values: [30, 40, 50] },
  },
  H3: {
    xAxis: { key: 'zScoreThreshold', values: [1.4, 1.8, 2.2] },
    yAxis: { key: 'lookbackDays', values: [30, 40, 50] },
  },
  H4: {
    xAxis: { key: 'zScoreThreshold', values: [1.3, 1.7, 2.1] },
    yAxis: { key: 'lookbackDays', values: [120, 180, 252] },
  },
  H5: {
    xAxis: { key: 'bbPeriod', values: [14, 20, 30] },
    yAxis: { key: 'bbStdDev', values: [1.5, 2.0, 2.5] },
  },
  H6: {
    xAxis: { key: 'turnoverRatioThreshold', values: [1.2, 1.5, 2.0] },
    yAxis: { key: 'consecutiveDays', values: [2, 3, 4] },
  },
  H7: {
    xAxis: { key: 'zScoreThreshold', values: [1.5, 1.8, 2.1] },
    yAxis: { key: 'lookbackDays', values: [30, 40, 50] },
  },
};

const RISK_PHASE: Pick<AutoOptimizerPhase, 'id' | 'label' | 'xAxis' | 'yAxis'> = {
  id: 'risk',
  label: 'Stop-Loss / Take-Profit (ATR)',
  xAxis: { key: 'stopLossValue', values: [1.0, 1.5, 2.0] },
  yAxis: { key: 'takeProfitValue', values: [1.5, 2.5, 3.5] },
};

/** Returns deterministic, strategy-specific 3x3 signal and ATR-exit grids. */
export function getAutoOptimizerPhases(strategyCode: string): AutoOptimizerPhase[] {
  const profile = PROFILE_BY_STRATEGY[strategyCode];
  if (!profile) throw new Error(`Автоматическая оптимизация не поддерживает стратегию ${strategyCode}.`);

  return [
    {
      id: 'signal',
      label: 'Параметры сигнала',
      xAxis: { key: profile.xAxis.key, values: [...profile.xAxis.values] },
      yAxis: { key: profile.yAxis.key, values: [...profile.yAxis.values] },
    },
    {
      ...RISK_PHASE,
      xAxis: { key: RISK_PHASE.xAxis.key, values: [...RISK_PHASE.xAxis.values] },
      yAxis: { key: RISK_PHASE.yAxis.key, values: [...RISK_PHASE.yAxis.values] },
    },
  ];
}

export function getAutoOptimizerAllowedAxes(strategyCode: string): Set<GridSearchAxisSpec['key']> {
  const profile = PROFILE_BY_STRATEGY[strategyCode];
  if (!profile) throw new Error(`Автоматическая оптимизация не поддерживает стратегию ${strategyCode}.`);
  const strategyAxes: Record<string, GridSearchAxisSpec['key'][]> = {
    H1: ['zScoreThreshold', 'lookbackDays', 'holdingDays'],
    H2: ['zScoreThreshold', 'lookbackDays', 'holdingDays'],
    H3: ['zScoreThreshold', 'lookbackDays', 'holdingDays'],
    H4: ['zScoreThreshold', 'lookbackDays', 'holdingDays'],
    H5: ['bbPeriod', 'bbStdDev', 'holdingDays'],
    H6: ['turnoverRatioThreshold', 'consecutiveDays', 'holdingDays'],
    H7: ['zScoreThreshold', 'lookbackDays', 'holdingDays'],
  };
  return new Set([
    ...strategyAxes[strategyCode],
    'stopLossValue',
    'takeProfitValue',
  ]);
}

/**
 * Activates ATR exits before evaluating the risk grid. The grid only varies numeric
 * multipliers; without these modes the backtest engine intentionally ignores them.
 */
export function applyAutoOptimizerPhaseParams(
  phaseId: AutoOptimizerPhase['id'],
  params: StrategyParamSchema
): StrategyParamSchema {
  if (phaseId !== 'risk') return params;
  return {
    ...params,
    stopLossMode: 'atr',
    takeProfitMode: 'atr',
  };
}

/** H4 uses non-revisioned historical fundamentals only behind an explicit research-only opt-in. */
export function getAutoOptimizerBlockReason(
  strategyCode: string,
  params: StrategyParamSchema
): string | null {
  if (strategyCode === 'H4' && params.allowUnverifiedPitResearch !== true) {
    return 'H4 требует явного исследовательского разрешения на использование исторических PIT-данных без версионирования. Включите разрешение H4 в блоке общей оптимизации; автоматизатор не включает его самостоятельно.';
  }
  return null;
}

/** Deployment gate is deliberately separate from TRAIN-only parameter selection.
 * TEST is never used to rank candidates; it is only an independent acceptance check
 * before a research candidate can be persisted into the daily screener.
 */
export function getAutoOptimizerDeploymentBlockReason(
  strategyCode: string,
  cell: Pick<GridSearchCell, 'trainTradesCount' | 'trainNetReturnPct' | 'testTradesCount' | 'testNetReturnPct' | 'testSharpe' | 'isOverfit'> | null
): string | null {
  if (strategyCode === 'H4') {
    return 'H4 остаётся только исследовательской гипотезой: исторические PIT-данные не версионированы. Активация в ежедневном скринере запрещена.';
  }
  if (!cell) return 'Нет выбранного кандидата: ни одна комбинация не прошла минимальный порог TRAIN.';
  if (cell.trainTradesCount < 12 || cell.trainNetReturnPct <= 0) {
    return 'Не пройден TRAIN-критерий: требуется не менее 12 сделок и положительная чистая доходность.';
  }
  if (cell.testTradesCount < 5) {
    return 'Не пройдена независимая проверка TEST: менее 5 сделок.';
  }
  if (cell.testNetReturnPct <= 0 || cell.testSharpe <= 0) {
    return 'Не пройдена независимая проверка TEST: чистая доходность и Sharpe должны быть положительными.';
  }
  if (cell.isOverfit) {
    return 'Кандидат помечен диагностикой как переобученный; активация запрещена.';
  }
  return null;
}

export function getAutoOptimizerCandidateCount(strategyCode: string): number {
  return getAutoOptimizerPhases(strategyCode).reduce(
    (total, phase) => total + phase.xAxis.values.length * phase.yAxis.values.length,
    0
  );
}
