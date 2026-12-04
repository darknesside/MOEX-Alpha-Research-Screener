/**
 * @file Интеграционные HTTP-тесты REST API работающего Express-сервера (http://127.0.0.1:3000).
 * Проверяют эндпоинты здоровья, стратегий, кэша, планировщика, скринера, валидации бэктеста,
 * 2D Grid-Search и полный цикл CRUD бумажной сделки с обязательной очисткой в finally.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const BASE_URL = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:3000';
let sessionCookie: string | undefined;

async function apiJson<T>(path: string, options?: RequestInit): Promise<{ status: number; data: T }> {
  const headers = new Headers(options?.headers);
  headers.set('Content-Type', 'application/json');
  if (sessionCookie) headers.set('Cookie', sessionCookie);
  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) sessionCookie = setCookie.split(';', 1)[0];
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

describe('HTTP-интеграционные тесты Express API', { skip: !process.env.TEST_BASE_URL }, () => {
  it('выдаёт разные анонимные сессии и сохраняет идентификатор в подписанной cookie', async () => {
    const first = await fetch(`${BASE_URL}/api/me`);
    const firstCookie = first.headers.get('set-cookie')?.split(';', 1)[0];
    const firstData = await first.json() as { uid: string };
    assert.ok(firstCookie);
    assert.ok(firstData.uid);

    const repeat = await fetch(`${BASE_URL}/api/me`, { headers: { Cookie: firstCookie! } });
    const repeatData = await repeat.json() as { uid: string };
    assert.equal(repeatData.uid, firstData.uid);

    const second = await fetch(`${BASE_URL}/api/me`);
    const secondData = await second.json() as { uid: string };
    assert.notEqual(secondData.uid, firstData.uid);
  });

  it('блокирует административные операции без серверного токена', async () => {
    const response = await apiJson<{ error: string }>('/api/screener/refresh', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.ok([403, 503].includes(response.status));
  });

  it('отвечает на /api/health, /api/me, /api/strategies, /api/data/cache-status и /api/scheduler/status', async () => {
    const health = await apiJson<{ ok: boolean; service: string }>('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, 'moex-alpha-research');

    const me = await apiJson<{ uid: string; email: string }>('/api/me');
    assert.equal(me.status, 200);
    assert.ok(me.data.uid);

    const strats = await apiJson<Array<{ code: string; isClosed: boolean }>>('/api/strategies');
    assert.equal(strats.status, 200);
    assert.ok(Array.isArray(strats.data) && strats.data.length >= 7);
    assert.ok(strats.data.some((s) => s.code === 'H1'));
    assert.ok(strats.data.some((s) => s.code === 'H7'));

    const cache = await apiJson<{ warm: boolean; version: number; instrumentsCount: number }>('/api/data/cache-status');
    assert.equal(cache.status, 200);
    assert.equal(typeof cache.data.warm, 'boolean');

    const sched = await apiJson<{ enabled: boolean; runTimeMsk: string; currentMskTime: string }>('/api/scheduler/status');
    assert.equal(sched.status, 200);
    assert.match(sched.data.runTimeMsk, /^\d{2}:\d{2}$/);
    assert.match(sched.data.currentMskTime, /^\d{2}:\d{2}$/);
  });

  it('возвращает сигналы скринера и валидирует ошибочные/закрытые запросы бэктеста', async () => {
    const screener = await apiJson<{ signals: unknown[]; signalDate: string }>('/api/screener/signals');
    assert.equal(screener.status, 200);
    assert.ok(Array.isArray(screener.data.signals));
    assert.match(screener.data.signalDate, /^\d{4}-\d{2}-\d{2}$/);

    // Неполный запрос бэктеста -> 400
    const badBt = await apiJson<{ error: string }>('/api/backtest/run', {
      method: 'POST',
      body: JSON.stringify({ strategyCode: 'H2' }),
    });
    assert.equal(badBt.status, 400);

    // Закрытая гипотеза H5 без forceRerunClosed -> 409 CLOSED_HYPOTHESIS (без записи в БД)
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
    assert.equal(closedBt.data.warningType, 'CLOSED_HYPOTHESIS');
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
        summaryMetrics: { benchmarkReturnPct?: number; alphaPct?: number; beta?: number };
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
});
