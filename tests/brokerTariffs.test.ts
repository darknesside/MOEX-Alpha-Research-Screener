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

  it('рассчитывает round-trip комиссию раздельно для SINGLE, H7_PAIR (без FORTS) и H1_FUT_SPREAD', () => {
    const bcs = getBrokerTariff('bcs_trader'); // buy=3, sell=3, exch=3, fut=0.55
    // Одноногая сделка: 3 + 3 + 3*2 = 12.00 б.п.
    assert.equal(calcBrokerRoundTripCommissionBps(bcs, 'SINGLE'), 12);

    // Парный спред двух акций H7: wA + wB = 1.0 -> 12.00 б.п., без фьючерсного сбора FORTS
    assert.equal(calcBrokerRoundTripCommissionBps(bcs, 'H7_PAIR'), 12);

    // Базисный спред H1: 12 б.п. спот + (0.55 / 25000 * 10000) * 2 = 12 + 0.44 = 12.44 б.п.
    assert.equal(calcBrokerRoundTripCommissionBps(bcs, 'H1_FUT_SPREAD'), 12.44);

    // При фактическом номинале контракта 50 000 ₽ сбор FORTS вдвое ниже в б.п.: 12 + 0.22 = 12.22 б.п.
    assert.equal(
      calcBrokerRoundTripCommissionBps(bcs, 'H1_FUT_SPREAD', { contractNotionalRub: 50000 }),
      12.22
    );

    // Тариф БКС Инвестор (0% покупка / 0.30% продажа)
    const bcsInv = getBrokerTariff('bcs_investor');
    assert.equal(calcBrokerRoundTripCommissionBps(bcsInv, 'SINGLE'), 30);
  });
});
