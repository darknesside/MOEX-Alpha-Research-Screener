/**
 * @file Модульные тесты кэша рыночных данных в памяти и бинарного поиска ключевой ставки ЦБ РФ (src/engine/marketCache.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getKeyRateForDate,
  getMarketCacheStatus,
  invalidateMarketCache,
} from '../src/engine/marketCache.ts';
import { createTestMarketDataset } from './helpers/datasetFixture.ts';

describe('Кэш в памяти и поиск ключевой ставки ЦБ РФ (marketCache)', () => {
  it('бинарным поиском находит точную ставку ЦБ, ставку между заседаниями и граничные значения', () => {
    const dataset = createTestMarketDataset({
      keyRateSeries: [
        { date: '2023-09-18', ratePct: 13.0 },
        { date: '2023-10-30', ratePct: 15.0 },
        { date: '2023-12-18', ratePct: 16.0 },
        { date: '2024-07-29', ratePct: 18.0 },
        { date: '2024-10-28', ratePct: 21.0 },
      ],
    });

    // Точное совпадение
    assert.equal(getKeyRateForDate(dataset, '2023-10-30'), 15.0);
    // Между датами: должна действовать предыдущая принятая ставка
    assert.equal(getKeyRateForDate(dataset, '2024-02-15'), 16.0);
    assert.equal(getKeyRateForDate(dataset, '2024-09-10'), 18.0);
    // До начала ряда — первая ставка
    assert.equal(getKeyRateForDate(dataset, '2022-05-01'), 13.0);
    // После конца ряда — последняя актуальная ставка
    assert.equal(getKeyRateForDate(dataset, '2026-12-01'), 21.0);
  });

  it('возвращает null при пустом ряде ключевой ставки ЦБ', () => {
    const emptyDataset = createTestMarketDataset({ keyRateSeries: [] });
    assert.equal(getKeyRateForDate(emptyDataset, '2024-06-01'), null);
  });

  it('сбрасывает состояние кэша через invalidateMarketCache и корректно отдаёт статус', () => {
    invalidateMarketCache();
    const status = getMarketCacheStatus();
    assert.equal(status.warm, false);
    assert.equal(status.instrumentsCount, 0);
    assert.equal(status.dailyBarsCount, 0);
    assert.equal(status.hourlyBarsCount, 0);
    assert.equal(status.hourlyH1PairsCount, 0);
    assert.equal(status.hourlyH1MatchedBarsCount, 0);
    assert.equal(status.latestHourlyBarAt, null);
  });
});
