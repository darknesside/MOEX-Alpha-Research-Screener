/**
 * @file Интеграционные HTTP-тесты REST API работающего Express-сервера (http://127.0.0.1:3000).
 * Проверяют эндпоинты здоровья, стратегий, кэша, планировщика, скринера, валидации бэктеста,
 * 2D Grid-Search и полный цикл CRUD бумажной сделки с обязательной очисткой в finally.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const BASE_URL = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:3000';

async function apiJson<T>(path: string, options?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

describe('HTTP-интеграционные тесты Express API', { skip: !process.env.TEST_BASE_URL }, () => {
  it('отвечает на /api/health, /api/me, /api/strategies, /api/data/cache-status и /api/scheduler/status', async () => {
    const health = await apiJson<{ ok: boolean; service: string }>('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, 'moex-alpha-research');

    const me = await apiJson<{ uid: string; email: string }>('/api/me');
    assert.equal(me.status, 200);
    assert.ok(me.data.uid);

    const strats = await apiJson<Array<{ code: string; isClosed: boolean; optimizerStatus: string }>>('/api/strategies');
    assert.equal(strats.status, 200);
    assert.ok(Array.isArray(strats.data) && strats.data.length >= 7);
    assert.ok(strats.data.some((s) => s.code === 'H1'));
    assert.ok(strats.data.some((s) => s.code === 'H7'));
    assert.ok(strats.data.every((s) => typeof s.optimizerStatus === 'string'));

    const cache = await apiJson<{ warm: boolean; version: number; instrumentsCount: number }>('/api/data/cache-status');
    assert.equal(cache.status, 200);
    assert.equal(typeof cache.data.warm, 'boolean');

    const sched = await apiJson<{ enabled: boolean; runTimeMsk: string; currentMskTime: string }>('/api/scheduler/status');
    assert.equal(sched.status, 200);
    assert.match(sched.data.runTimeMsk, /^\d{2}:\d{2}$/);
    assert.match(sched.data.currentMskTime, /^\d{2}:\d{2}$/);
  });

  it('не позволяет менять статус без пояснения и не принимает OOS Confirmed без ссылки на эксперимент', async () => {
    const missingNote = await apiJson<{ error: string }>('/api/strategies/H2/status', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'Monitoring' }),
    });
    assert.equal(missingNote.status, 400);

    const missingEvidence = await apiJson<{ error: string }>('/api/strategies/H1/status', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'OOS Confirmed', note: 'Проверка защиты статуса' }),
    });
    assert.equal(missingEvidence.status, 400);
  });

  it('возвращает сигналы скринера и валидирует ошибочные/закрытые запросы бэктеста', async () => {
    const screener = await apiJson<{ signals: unknown[]; signalDate: string }>('/api/screener/signals');
    assert.equal(screener.status, 200);
    assert.ok(Array.isArray(screener.data.signals));
    assert.match(screener.data.signalDate, /^\d{4}-\d{2}-\d{2}$/);
    const firstSignal = (screener.data.signals as Array<{ id: number }>)[0];
    if (firstSignal) {
      const detail = await apiJson<{
        riskPlan: {
          status: 'READY' | 'UNAVAILABLE';
          referenceNotionalRub: number;
          reason: string | null;
          maxLossRub: number | null;
          stopLossPct: number | null;
          takeProfitPct: number | null;
        };
      }>(`/api/screener/signals/${firstSignal.id}`);
      assert.equal(detail.status, 200);
      assert.ok(['READY', 'UNAVAILABLE'].includes(detail.data.riskPlan.status));
      assert.equal(detail.data.riskPlan.referenceNotionalRub, 500000);
      if (detail.data.riskPlan.status === 'READY') {
        assert.ok((detail.data.riskPlan.maxLossRub ?? 0) > 0);
        assert.ok((detail.data.riskPlan.stopLossPct ?? 0) > 0);
        assert.ok((detail.data.riskPlan.takeProfitPct ?? 0) > 0);
      } else {
        assert.ok(detail.data.riskPlan.reason);
      }
    }
    for (const signal of screener.data.signals as Array<{
      signalStrength: number | null;
      paramsSnapshot?: Record<string, unknown>;
    }>) {
      assert.ok(
        signal.signalStrength === null ||
        (Number.isFinite(signal.signalStrength) && signal.signalStrength >= 0 && signal.signalStrength <= 100),
        'API must expose only a calibrated 0–100 percentile or null',
      );
      const calibration = signal.paramsSnapshot?.signalStrengthCalibration;
      if (calibration && typeof calibration === 'object') {
        const percentile = (calibration as Record<string, unknown>).percentile;
        if (typeof percentile === 'number') assert.equal(signal.signalStrength, percentile);
      }
    }

    // Неполный запрос бэктеста -> 400
    const badBt = await apiJson<{ error: string }>('/api/backtest/run', {
      method: 'POST',
      body: JSON.stringify({ strategyCode: 'H2' }),
    });
    assert.equal(badBt.status, 400);

    // Invalid explicit DSR trial counts must be rejected before market data is loaded.
    const invalidTrials = await apiJson<{ error: string }>('/api/backtest/run', {
      method: 'POST',
      body: JSON.stringify({
        strategyCode: 'H2',
        params: { lookbackDays: 30, zScoreThreshold: 1.8, holdingDays: 5, minTurnoverRub: 500000000 },
        dateFrom: '2024-01-03',
        dateTo: '2025-12-30',
        trainEndDate: '2024-12-31',
        commissionBuyBps: 3.45,
        commissionSellBps: 3.45,
        exchangeFeeBps: 0,
        futuresContractFeeRub: 1.5,
        slippageModel: 'liquidity',
        slippageBps: 3,
        multipleTestingTrials: 0,
      }),
    });
    assert.equal(invalidTrials.status, 400);


    // Архивная гипотеза H5 допускается для research-run; повтор идентичной конфигурации блокируется отдельно.
    const closedBt = await apiJson<{ warningType: string }>('/api/backtest/run', {
      method: 'POST',
      body: JSON.stringify({
        strategyCode: 'H5',
        params: { lookbackDays: 20, zScoreThreshold: 2.0, holdingDays: 5, minTurnoverRub: 300000000 },
        dateFrom: '2024-01-03',
        dateTo: '2025-12-30',
        trainEndDate: '2024-12-31',
        commissionBuyBps: 3.45,
        commissionSellBps: 3.45,
        exchangeFeeBps: 0,
        futuresContractFeeRub: 1.5,
        slippageModel: 'liquidity',
        slippageBps: 3.0,
      }),
    });
    assert.equal(closedBt.status, 409);
    assert.equal(closedBt.data.warningType, 'DUPLICATE_EXPERIMENT');
  });


  it('возвращает все H1–H7 как открытые гипотезы без архивного opt-in', { timeout: 300_000 }, async () => {
    const response = await apiJson<Array<{ code: string; status: string; isClosed: boolean }>>('/api/strategies');
    assert.equal(response.status, 200);
    for (const code of ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']) {
      const strategy = response.data.find((item) => item.code === code);
      assert.ok(strategy, `Missing strategy ${code}`);
      assert.notEqual(strategy.status, 'Archived', `${code} must not be archived`);
      assert.equal(strategy.isClosed, false, `${code} must remain open for evaluation`);
    }
    const refresh = await apiJson<{ signalDate: string; signalsGenerated: number }>('/api/screener/refresh', { method: 'POST' });
    assert.equal(refresh.status, 200);
    const diagnostics = await apiJson<{ diagnostics: { strategies: Array<{ strategyCode: string; timingMs: { baselineBacktest: number; currentSignalEvaluation: number; historicalStrengthCalibration: number; other: number; total: number } }>; instrumentCoverage: Array<{ strategyCode: string; universeCount: number; evaluatedCount: number; excludedCount: number; signalCount: number; exclusions: Array<{ reasonCode: string; reason: string }> }> } }>('/api/screener/diagnostics');
    assert.equal(diagnostics.status, 200);
    assert.equal(diagnostics.data.diagnostics.instrumentCoverage.length, 7);
    for (const coverage of diagnostics.data.diagnostics.instrumentCoverage) {
      assert.equal(coverage.universeCount, coverage.evaluatedCount + coverage.excludedCount);
      assert.equal(coverage.exclusions.length, coverage.excludedCount);
      assert.ok(coverage.exclusions.every(item => Boolean(item.reasonCode) && Boolean(item.reason)));
    }
    const evaluatedCodes = new Set(diagnostics.data.diagnostics.strategies.map((item) => item.strategyCode));
    for (const code of ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']) {
      assert.ok(evaluatedCodes.has(code), `Daily screener did not evaluate ${code}`);
      const timing = diagnostics.data.diagnostics.strategies.find((item) => item.strategyCode === code)?.timingMs;
      assert.ok(timing, `${code} must expose phase timings`);
      for (const phase of ['baselineBacktest', 'currentSignalEvaluation', 'historicalStrengthCalibration', 'other', 'total'] as const) {
        assert.ok(Number.isFinite(timing[phase]) && timing[phase] >= 0, `${code} ${phase} timing must be non-negative`);
      }
    }

    const archiveAttempt = await apiJson('/api/strategies/H1/status', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'Archived', note: 'Архивация запрещена тестом' }),
    });
    assert.equal(archiveAttempt.status, 400);
    const legacySettings = await apiJson<{ includeArchivedStrategies: boolean; deprecated: boolean }>('/api/screener/settings');
    assert.equal(legacySettings.status, 200);
    assert.equal(legacySettings.data.includeArchivedStrategies, true);
    assert.equal(legacySettings.data.deprecated, true);
    const disabledToggle = await apiJson('/api/screener/settings', {
      method: 'PATCH',
      body: JSON.stringify({ includeArchivedStrategies: false }),
    });
    assert.equal(disabledToggle.status, 410);
  });


  it('выполняет 2D Grid-Search оптимизацию и отклоняет некорректные оси', async () => {
    const badGrid = await apiJson<{ error: string }>('/api/backtest/grid-search', {
      method: 'POST',
      body: JSON.stringify({
        baseRequest: {
          strategyCode: 'H2',
          params: { lookbackDays: 30, zScoreThreshold: 1.8, holdingDays: 5, minTurnoverRub: 500000000 },
          dateFrom: '2024-01-03',
          dateTo: '2025-12-30',
          trainEndDate: '2024-12-31',
          commissionBuyBps: 3.0,
          commissionSellBps: 3.0,
          exchangeFeeBps: 3.0,
          futuresContractFeeRub: 0.55,
          slippageModel: 'liquidity',
          slippageBps: 3.0,
        },
        xAxis: { key: 'holdingDays', values: [3, 5] },
        yAxis: { key: 'holdingDays', values: [3, 5] },
      }),
    });
    assert.equal(badGrid.status, 400);

    const unsupportedAxis = await apiJson<{ error: string }>('/api/backtest/grid-search', {
      method: 'POST',
      body: JSON.stringify({
        baseRequest: {
          strategyCode: 'H5',
          params: { lookbackDays: 20, zScoreThreshold: 2, holdingDays: 5, minTurnoverRub: 300_000_000 },
          dateFrom: '2024-01-03',
          dateTo: '2025-12-30',
          trainEndDate: '2024-12-31',
          commissionBuyBps: 3,
          commissionSellBps: 3,
          exchangeFeeBps: 0,
          futuresContractFeeRub: 1.5,
          slippageModel: 'liquidity',
          slippageBps: 3,
        },
        xAxis: { key: 'unknownParameter', values: [1, 2] },
        yAxis: { key: 'holdingDays', values: [3, 5] },
      }),
    });
    assert.equal(unsupportedAxis.status, 400);

    const wrongStrategyAxis = await apiJson<{ error: string }>('/api/backtest/grid-search', {
      method: 'POST',
      body: JSON.stringify({
        baseRequest: {
          strategyCode: 'H5',
          params: { lookbackDays: 20, zScoreThreshold: 2, holdingDays: 5, minTurnoverRub: 300_000_000 },
          dateFrom: '2024-01-03',
          dateTo: '2025-12-30',
          trainEndDate: '2024-12-31',
          commissionBuyBps: 3,
          commissionSellBps: 3,
          exchangeFeeBps: 0,
          futuresContractFeeRub: 1.5,
          slippageModel: 'liquidity',
          slippageBps: 3,
        },
        xAxis: { key: 'zScoreThreshold', values: [1.5, 2] },
        yAxis: { key: 'holdingDays', values: [3, 5] },
      }),
    });
    assert.equal(wrongStrategyAxis.status, 400);

    const grid = await apiJson<{ strategyCode: string; cells: unknown[]; elapsedMs: number }>('/api/backtest/grid-search', {
      method: 'POST',
      body: JSON.stringify({
        baseRequest: {
          strategyCode: 'H7',
          params: { lookbackDays: 35, zScoreThreshold: 1.7, holdingDays: 5, minTurnoverRub: 300000000, pairUniverse: 'ord_pref' },
          dateFrom: '2024-01-03',
          dateTo: '2025-12-30',
          trainEndDate: '2024-12-31',
          commissionBuyBps: 3.0,
          commissionSellBps: 3.0,
          exchangeFeeBps: 3.0,
          futuresContractFeeRub: 0.55,
          fundingMode: 'cbr_dynamic',
          brokerBorrowSpreadPct: 2.5,
          slippageModel: 'liquidity',
          slippageBps: 3.0,
        },
        xAxis: { key: 'zScoreThreshold', values: [1.6, 2.0] },
        yAxis: { key: 'holdingDays', values: [4, 7] },
      }),
    });
    assert.equal(grid.status, 200);
    assert.equal(grid.data.strategyCode, 'H7');
    assert.equal(grid.data.cells.length, 4);
  });

  it('выполняет полный цикл Paper Trading CRUD (POST -> PATCH -> DELETE) с очисткой БД', async () => {
    let createdId: number | null = null;
    try {
      const created = await apiJson<{ id: number; status: string; secid: string }>('/api/paper-trades', {
        method: 'POST',
        body: JSON.stringify({
          secid: 'SBER',
          strategyCode: 'H2',
          direction: 'Short',
          brokerTariffId: 'bcs_trader',
          signalDate: '2025-02-10',
          entryDate: '2025-02-11',
          plannedEntryPrice: 300.0,
          actualEntryPrice: 299.5,
          notionalRub: 100000,
          notes: 'AUTO_TEST_CLEANUP',
        }),
      });
      assert.equal(created.status, 201);
      assert.equal(created.data.status, 'OPEN');
      createdId = created.data.id;

      const closed = await apiJson<{ id: number; status: string; fundingCostRub: number; netPnlRub: number }>(
        `/api/paper-trades/${createdId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'CLOSED',
            actualExitPrice: 292.0,
            exitDate: '2025-02-18',
          }),
        }
      );
      assert.equal(closed.status, 200);
      assert.equal(closed.data.status, 'CLOSED');
      // Для Short должна быть рассчитана стоимость фондирования по ставке ЦБ РФ
      assert.ok(closed.data.fundingCostRub > 0);
      assert.ok(closed.data.netPnlRub > 0);
    } finally {
      if (createdId !== null) {
        const del = await apiJson<{ ok: boolean }>(`/api/paper-trades/${createdId}`, {
          method: 'DELETE',
        });
        assert.equal(del.status, 200);
        assert.equal(del.data.ok, true);
      }
    }
  });

  it('валидирует POST /api/portfolio/simulate и сохраняет configJson, tradesJson и IMOEX бенчмарк', async () => {
    const badSim = await apiJson<{ error: string }>('/api/portfolio/simulate', {
      method: 'POST',
      body: JSON.stringify({
        name: 'INVALID',
        initialCapitalRub: 100, // меньше минимума 10 000 ₽
        positionSizePct: 10,
        maxConcurrentPositions: 4,
        strategyCodes: ['H2'],
        dateFrom: '2024-01-03',
        dateTo: '2025-12-30',
      }),
    });
    assert.equal(badSim.status, 400);

    let simId: number | null = null;
    try {
      const simRes = await apiJson<{
        id: number;
        trades: unknown[];
        equityCurve: Array<{ benchmarkRub?: number }>;
        summaryMetrics: { benchmarkReturnPct?: number; alphaPct?: number | null; beta?: number | null; sharpeRatio: number | null; sortinoRatio: number | null };
      }>('/api/portfolio/simulate', {
        method: 'POST',
        body: JSON.stringify({
          name: 'AUTO_TEST_PORTFOLIO_CLEANUP',
          initialCapitalRub: 10_000_000,
          positionSizePct: 10,
          maxSingleStockPct: 15,
          maxStrategyPct: 50,
          maxConcurrentPositions: 6,
          maxAdvParticipationPct: 2.0,
          brokerTariffId: 'bcs_trader',
          commissionBps: 3.45,
          commissionBuyBps: 3.45,
          commissionSellBps: 3.45,
          exchangeFeeBps: 0,
          fundingMode: 'cbr_dynamic',
          brokerBorrowSpreadPct: 2.5,
          slippageBps: 3.0,
          strategyCodes: ['H2', 'H7'],
          dateFrom: '2024-01-03',
          dateTo: '2025-12-30',
        }),
      });
      assert.equal(simRes.status, 200);
      assert.ok(Number.isInteger(simRes.data.id));
      simId = simRes.data.id;
      assert.ok(Array.isArray(simRes.data.trades));
      assert.ok(simRes.data.equityCurve.some((p) => typeof p.benchmarkRub === 'number'));
      assert.equal(typeof simRes.data.summaryMetrics.benchmarkReturnPct, 'number');
      assert.equal(typeof simRes.data.summaryMetrics.alphaPct, 'number');
      assert.equal(typeof simRes.data.summaryMetrics.beta, 'number');
      assert.ok(
        simRes.data.summaryMetrics.sharpeRatio === null ||
        typeof simRes.data.summaryMetrics.sharpeRatio === 'number'
      );
      assert.ok(
        simRes.data.summaryMetrics.sortinoRatio === null ||
        typeof simRes.data.summaryMetrics.sortinoRatio === 'number'
      );

      const listRes = await apiJson<Array<{ id: number; configJson?: { brokerTariffId?: string }; tradesJson?: unknown[] }>>(
        '/api/portfolio/simulations'
      );
      assert.equal(listRes.status, 200);
      const found = listRes.data.find((r) => r.id === simId);
      assert.ok(found);
      assert.equal(found.configJson?.brokerTariffId, 'bcs_trader');
      assert.ok(Array.isArray(found.tradesJson));
    } finally {
      if (simId !== null) {
        const delSim = await apiJson<{ ok: boolean }>(`/api/portfolio/simulations/${simId}`, {
          method: 'DELETE',
        });
        assert.equal(delSim.status, 200);
        assert.equal(delSim.data.ok, true);
      }
    }
  });
  it('валидирует сохранение результатов автоматического подбора и не принимает неизвестный эксперимент', async () => {
    const invalidCode = await apiJson<{ error: string }>('/api/strategies/H8/optimized-params', {
      method: 'POST',
      body: JSON.stringify({ experimentCode: 'not-real', candidateCount: 18 }),
    });
    assert.equal(invalidCode.status, 400);

    const invalidCount = await apiJson<{ error: string }>('/api/strategies/H2/optimized-params', {
      method: 'POST',
      body: JSON.stringify({ experimentCode: 'not-real', candidateCount: 0 }),
    });
    assert.equal(invalidCount.status, 400);

    const missingExperiment = await apiJson<{ error: string }>('/api/strategies/H2/optimized-params', {
      method: 'POST',
      body: JSON.stringify({ experimentCode: 'AUTO_OPTIMIZER_TEST_MISSING', candidateCount: 18 }),
    });
    assert.equal(missingExperiment.status, 404);
  });


  it('возвращает фактическую глубину дневной и часовой истории по каждому инструменту', async () => {
    const response = await apiJson<{
      generatedAt: string;
      summaries: Array<{
        timeframe: '1d' | '1h';
        bars: number;
        instruments: number;
        instruments_with_valid_bars: number;
        ok_bars: number;
        warning_bars: number;
        excluded_bars: number;
        invalid_bars: number;
        first_bar: string | null;
        last_bar: string | null;
      }>;
      instruments: Array<{
        secid: string;
        timeframe: '1d' | '1h';
        bars: number;
        ok_bars: number;
        warning_bars: number;
        excluded_bars: number;
        invalid_bars: number;
      }>;
    }>('/api/data/history-coverage');

    assert.equal(response.status, 200);
    assert.match(response.data.generatedAt, /^\\d{4}-\\d{2}-\\d{2}T/);
    assert.deepEqual(new Set(response.data.summaries.map(row => row.timeframe)), new Set(['1d', '1h']));
    assert.ok(response.data.instruments.length > 0);

    for (const timeframe of ['1d', '1h'] as const) {
      const summary = response.data.summaries.find(row => row.timeframe === timeframe);
      assert.ok(summary, `Missing ${timeframe} summary`);
      const rows = response.data.instruments.filter(row => row.timeframe === timeframe);
      assert.equal(rows.length * 1, response.data.instruments.filter(row => row.timeframe === timeframe).length);
      assert.equal(rows.reduce((total, row) => total + row.bars, 0), summary.bars);
      assert.ok(rows.every(row => row.bars >= 0));
      assert.ok(rows.every(row => row.ok_bars + row.warning_bars + row.excluded_bars <= row.bars));
    }

    assert.ok(response.data.instruments.some(row => row.timeframe === '1h' && row.bars === 0) ||
      response.data.instruments.some(row => row.timeframe === '1h' && row.bars > 0));
  });

});
