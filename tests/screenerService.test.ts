/**
 * @file Модульные тесты форматирования ежедневного Telegram-дайджеста скринера (src/engine/screenerService.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTelegramDigestText,
  canTransitionStrategyStatus,
  resolveTickerHistoricalEvidence,
  resolveTickerVerificationStatus,
  resolveSignalStrategyStatus,
  isResearchOnlyStrategy,
  shouldEvaluateScreenerStrategy,
  resolveScreenerVerificationStatus,
} from '../src/engine/screenerService.ts';

describe('Формирование Telegram-сводки (screenerService)', () => {
  const sampleSignals = [
    {
      secid: 'SBER',
      pairSecid: null,
      strategyCode: 'H2',
      direction: 'Long',
      signalStrength: 82,
      closePrice: 285.4,
      expectedNetReturnPct: 1.45,
      verificationStatus: 'OOS Confirmed',
      signalDate: '2026-11-30',
      plannedEntryDate: '2026-12-01',
    },
    {
      secid: 'LKOH',
      pairSecid: 'ROSN',
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      signalStrength: 68,
      closePrice: 7210.0,
      expectedNetReturnPct: 0.92,
      verificationStatus: 'Promising',
      signalDate: '2026-11-30',
      plannedEntryDate: '2026-12-01',
    },
    {
      secid: 'GAZP',
      pairSecid: null,
      strategyCode: 'H3',
      direction: 'Short',
      signalStrength: 45,
      closePrice: 131.2,
      expectedNetReturnPct: -0.15,
      verificationStatus: 'Research',
      signalDate: '2026-11-30',
      plannedEntryDate: '2026-12-01',
    },
  ];

  it('фильтрует сигналы по минимальной силе, режиму OOS Confirmed и добавляет ставку ЦБ РФ', () => {
    const full = buildTelegramDigestText(sampleSignals, 60, false, 16.5);
    assert.ok(full.includes('SBER [H2] Long'));
    assert.ok(full.includes('LKOH/ROSN [H7] Pair / Spread'));
    assert.equal(full.includes('GAZP'), false);
    assert.ok(full.includes('Ключевая ставка ЦБ РФ: 16.50%'));
    assert.ok(full.includes('всего отобрано: 2'));

    const oosOnly = buildTelegramDigestText(sampleSignals, 50, true, 16.5);
    assert.ok(oosOnly.includes('SBER [H2] Long'));
    assert.equal(oosOnly.includes('LKOH/ROSN'), false);
    assert.ok(oosOnly.includes('всего отобрано: 1'));
  });

  it('показывает Н/Д для сигнала без достаточной истории и не пропускает его при положительном пороге', () => {
    const uncalibrated = {
      ...sampleSignals[0],
      secid: 'UNRANKED',
      signalStrength: null,
    };
    const unfiltered = buildTelegramDigestText([uncalibrated], 0, false);
    assert.ok(unfiltered.includes('UNRANKED [H2] Long'));
    assert.ok(unfiltered.includes('сила Н/Д'));

    const thresholded = buildTelegramDigestText([uncalibrated], 1, false);
    assert.ok(thresholded.includes('Сигналов с силой ≥ 1 не найдено.'));
    assert.equal(thresholded.includes('UNRANKED'), false);
  });

  it('возвращает корректное сообщение при отсутствии подходящих сигналов', () => {
    const empty = buildTelegramDigestText(sampleSignals, 95, true, 18.0);
    assert.ok(empty.includes('Сигналов с силой ≥ 95 (OOS Confirmed) не найдено.'));
    assert.ok(empty.includes('18.00%'));
  });
});


describe('Переключатель исследовательских стратегий', () => {
  const active = { isClosed: false, status: 'Monitoring' };
  const closed = { isClosed: true, status: 'Archived' };
  const archivedByStatus = { isClosed: false, status: 'Archived' };

  it('оставляет операционные стратегии доступными при выключенном и включённом режиме', () => {
    assert.equal(shouldEvaluateScreenerStrategy(active, false), true);
    assert.equal(shouldEvaluateScreenerStrategy(active, true), true);
  });

  it('всегда оценивает гипотезы, даже если старые lifecycle-поля помечены как закрытые', () => {
    assert.equal(isResearchOnlyStrategy(closed), true);
    assert.equal(shouldEvaluateScreenerStrategy(closed, false), true);
    assert.equal(shouldEvaluateScreenerStrategy(closed, true), true);
    assert.equal(shouldEvaluateScreenerStrategy(archivedByStatus, false), true);
    assert.equal(shouldEvaluateScreenerStrategy(archivedByStatus, true), true);
  });

  it('не изменяет lifecycle-метаданные стратегии при вычислении исследовательского режима', () => {
    const immutable = Object.freeze({ isClosed: true, status: 'Archived', closedReason: 'Negative OOS' });
    assert.equal(shouldEvaluateScreenerStrategy(immutable, true), true);
    assert.deepEqual(immutable, { isClosed: true, status: 'Archived', closedReason: 'Negative OOS' });
  });

  it('никогда не повышает исследовательский сигнал до Promising/OOS Confirmed', () => {
    const evidence = resolveTickerHistoricalEvidence(
      { tradesCount: 20, meanTradeReturnPct: 2.1, winRatePct: 70 },
      { tradesCount: 100, meanTradeReturnPct: 1.2, winRatePct: 65 }
    );
    assert.equal(resolveScreenerVerificationStatus(true, 'OOS Confirmed', evidence), 'Research only');
    assert.equal(resolveScreenerVerificationStatus(false, 'OOS Confirmed', evidence), 'OOS Confirmed');
  });

  it('исключает исследовательские сигналы из Telegram-дайджеста', () => {
    const researchSignal = {
      secid: 'RESEARCH_ONLY',
      pairSecid: null,
      strategyCode: 'H5',
      direction: 'Long',
      signalStrength: 99,
      closePrice: 100,
      expectedNetReturnPct: 5,
      verificationStatus: 'Research only',
      researchOnly: true,
      signalDate: '2026-11-30',
      plannedEntryDate: '2026-12-01',
    };
    const digest = buildTelegramDigestText([researchSignal], 0, false);
    assert.equal(digest.includes('RESEARCH_ONLY'), false);
  });
});

describe('Оценка достаточности тикерной истории', () => {
  const strategyMetrics = { tradesCount: 120, meanTradeReturnPct: 0.42, winRatePct: 54 };

  it('не выдаёт стратегийную выборку за выборку отдельного тикера', () => {
    const result = resolveTickerHistoricalEvidence(
      { tradesCount: 3, meanTradeReturnPct: 1.8, winRatePct: 67 },
      strategyMetrics
    );
    assert.equal(result.sampleSize, 3);
    assert.equal(result.hasTickerLevelEvidence, false);
    assert.equal(result.meanTradeReturnPct, 0.42);
    assert.equal(result.winRatePct, 54);
    assert.equal(result.strategySampleSize, 120);
  });

  it('использует тикерную статистику при достаточной выборке', () => {
    const result = resolveTickerHistoricalEvidence(
      { tradesCount: 5, meanTradeReturnPct: 0.25, winRatePct: 60 },
      strategyMetrics
    );
    assert.equal(result.sampleSize, 5);
    assert.equal(result.hasTickerLevelEvidence, true);
    assert.equal(result.meanTradeReturnPct, 0.25);
    assert.equal(result.winRatePct, 60);
  });

  it('считает отсутствие тикерной статистики нулевой выборкой, а не всей выборкой стратегии', () => {
    const result = resolveTickerHistoricalEvidence(undefined, strategyMetrics);
    assert.equal(result.sampleSize, 0);
    assert.equal(result.hasTickerLevelEvidence, false);
  });

  it('не переносит OOS Confirmed стратегии на тикер с отрицательным TEST результатом', () => {
    const negativeTicker = resolveTickerHistoricalEvidence(
      { tradesCount: 8, meanTradeReturnPct: -0.12, winRatePct: 37.5 },
      strategyMetrics
    );
    assert.equal(resolveTickerVerificationStatus('OOS Confirmed', negativeTicker), 'Ticker OOS not confirmed');
  });

  it('оставляет OOS Confirmed для тикера с достаточной и положительной TEST историей', () => {
    const positiveTicker = resolveTickerHistoricalEvidence(
      { tradesCount: 8, meanTradeReturnPct: 0.18, winRatePct: 62.5 },
      strategyMetrics
    );
    assert.equal(resolveTickerVerificationStatus('OOS Confirmed', positiveTicker), 'OOS Confirmed');
  });

  it('не присваивает тикерный OOS статус при недостаточной выборке', () => {
    const thinTicker = resolveTickerHistoricalEvidence(
      { tradesCount: 4, meanTradeReturnPct: 1.2, winRatePct: 75 },
      strategyMetrics
    );
    assert.equal(resolveTickerVerificationStatus('OOS Confirmed', thinTicker), 'Insufficient ticker sample');
  });
});

describe('Разделение утверждённого статуса и количественной рекомендации', () => {
  it('не трактует Monitoring как OOS Confirmed', () => {
    assert.equal(resolveSignalStrategyStatus('Monitoring', 'Promising', null), 'Promising');
  });

  it('не доверяет унаследованному OOS Confirmed без ссылки на доказательство', () => {
    assert.equal(resolveSignalStrategyStatus('OOS Confirmed', 'Research', null), 'Research');
    assert.equal(resolveSignalStrategyStatus('OOS Confirmed', 'OOS Confirmed', null), 'Research');
  });

  it('не превращает Monitoring в OOS Confirmed даже при некорректной рекомендации', () => {
    assert.equal(resolveSignalStrategyStatus('Monitoring', 'OOS Confirmed', null), 'Research');
  });

  it('сохраняет OOS Confirmed только при наличии ссылки на подтверждающий эксперимент', () => {
    assert.equal(resolveSignalStrategyStatus('OOS Confirmed', 'Research', 'EXP-H2-ABC123-1234'), 'OOS Confirmed');
  });
});

describe('Защита архивированных гипотез', () => {
  it('позволяет вернуть закрытую гипотезу в Research и запрещает повторную архивацию', () => {
    assert.equal(canTransitionStrategyStatus('Promising', true, 'Monitoring'), false);
    assert.equal(canTransitionStrategyStatus('Archived', true, 'Research'), true);
    assert.equal(canTransitionStrategyStatus('Research', false, 'Archived'), false);
  });

  it('позволяет снять Archived статус только возвратом в Research', () => {
    assert.equal(canTransitionStrategyStatus('Archived', false, 'OOS Confirmed'), false);
    assert.equal(canTransitionStrategyStatus('Archived', false, 'Research'), true);
    assert.equal(canTransitionStrategyStatus('Archived', false, 'Archived'), false);
  });

  it('не блокирует обычные переходы для активной гипотезы', () => {
    assert.equal(canTransitionStrategyStatus('Monitoring', false, 'Promising'), true);
    assert.equal(canTransitionStrategyStatus('Research', false, 'Archived'), false);
  });
});
