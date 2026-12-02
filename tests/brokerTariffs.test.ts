/**
 * @file Модульные тесты расчёта брокерских тарифов и комиссий (src/engine/brokerTariffs.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BROKER_TARIFFS,
  calcBrokerRoundTripCommissionBps,
  getBrokerTariff,
} from '../src/engine/brokerTariffs.ts';

describe('Брокерские тарифы (brokerTariffs)', () => {
  it('содержит все основные российские тарифные планы и уникальный список id', () => {
    assert.ok(BROKER_TARIFFS.length >= 8);
    const ids = new Set(BROKER_TARIFFS.map((t) => t.id));
    assert.equal(ids.size, BROKER_TARIFFS.length);
  });

  it('возвращает запрошенный тариф и корректно откатывается на эталон при неизвестном id', () => {
    const bcs = getBrokerTariff('bcs_trader');
    assert.equal(bcs.id, 'bcs_trader');
    assert.equal(bcs.broker, 'БКС');

    const fallback = getBrokerTariff('non_existent_tariff');
    assert.equal(fallback.id, BROKER_TARIFFS[0].id);

    const def = getBrokerTariff(undefined);
    assert.equal(def.id, BROKER_TARIFFS[0].id);
  });

  it('рассчитывает round-trip комиссию в б.п. для одноногой сделки и парного/спредового арбитража', () => {
    const bcs = getBrokerTariff('bcs_trader'); // buy=3, sell=3, exch=3, fut=0.55
    // Одноногая сделка: (3 + 3 + 3*2) * 1 = 12.00 б.п.
    assert.equal(calcBrokerRoundTripCommissionBps(bcs, false), 12);

    // Парная/фьючерсная сделка: 12 * 2 + round((0.55/25000)*10000) = 24 + 0.22 = 24.22 б.п.
    assert.equal(calcBrokerRoundTripCommissionBps(bcs, true), 24.22);

    // Тариф БКС Инвестор (0% покупка / 0.30% продажа)
    const bcsInv = getBrokerTariff('bcs_investor');
    assert.equal(calcBrokerRoundTripCommissionBps(bcsInv, false), 30);
  });
});
