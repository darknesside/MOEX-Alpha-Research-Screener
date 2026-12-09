import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getH7PairDefinitions } from '../src/engine/h7Pairs.ts';

describe('H7 discovered ordinary/preferred pairs', () => {
  it('adds registered ordinary/preferred ticker pairs without duplicates', () => {
    const pairs = getH7PairDefinitions([
      { secid: 'SBER', assetType: 'stock', shortName: 'Сбербанк' },
      { secid: 'SBERP', assetType: 'pref', shortName: 'Сбербанк-п' },
      { secid: 'SNGS', assetType: 'stock', shortName: 'СургутНГ' },
      { secid: 'SNGSP', assetType: 'pref', shortName: 'СургутНГ-п' },
      { secid: 'ONLYP', assetType: 'pref', shortName: 'Без пары' },
      { secid: 'OTHER', assetType: 'stock', shortName: 'Другая компания' },
    ]);
    const ordPref = pairs.filter((pair) => pair.kind === 'ord_pref');
    assert.equal(ordPref.filter((pair) => pair.legA === 'SBER' && pair.legB === 'SBERP').length, 1);
    assert.ok(ordPref.some((pair) => pair.legA === 'SNGS' && pair.legB === 'SNGSP'));
    assert.ok(!ordPref.some((pair) => pair.legB === 'ONLYP'));
    const sectorPairs = pairs.filter((pair) => pair.kind === 'sector_peers');
    assert.ok(sectorPairs.some((pair) => pair.legA === 'PHOR' && pair.legB === 'AKRN'));
    assert.ok(sectorPairs.some((pair) => pair.legA === 'POSI' && pair.legB === 'ASTR'));
    assert.ok(sectorPairs.some((pair) => pair.legA === 'LENT' && pair.legB === 'X5'));
    assert.equal(new Set(pairs.map((pair) => `${pair.legA}|${pair.legB}`)).size, pairs.length);
  });
});