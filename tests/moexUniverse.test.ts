import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoexTqbrEquities } from '../src/engine/moexUniverse.ts';

describe('MOEX TQBR equity universe parser', () => {
  it('keeps active equity instruments, classifies preferred shares and preserves lot sizes', () => {
    const parsed = parseMoexTqbrEquities({
      securities: {
        columns: ['SECID', 'BOARDID', 'SHORTNAME', 'SECNAME', 'LOTSIZE', 'STATUS', 'CURRENCYID', 'INSTRID'],
        data: [
          ['SBER', 'TQBR', 'Сбербанк', 'Сбербанк ПАО ао', 10, 'A', 'SUR', 'EQIN'],
          ['SBERP', 'TQBR', 'Сбербанк-п', 'Сбербанк ПАО ап', 10, 'A', 'SUR', 'EQIN'],
          ['SNGSP', 'TQBR', 'СургутНГ-п', 'Сургутнефтегаз ПАО ап', 10, 'A', 'SUR', 'EQIN'],
          ['DELIST', 'TQBR', 'Снятая бумага', 'Снятая бумага', 1, 'D', 'SUR', 'EQIN'],
          ['ETF1', 'TQBR', 'Фонд', 'Биржевой фонд', 1, 'A', 'SUR', 'ETFN'],
          ['BOND1', 'TQCB', 'Облигация', 'Облигация', 1, 'A', 'SUR', 'EQIN'],
          ['BADLOT', 'TQBR', 'Некорректная лотность', 'Некорректная лотность', 0, 'A', 'SUR', 'EQIN'],
        ],
      },
    });
    assert.deepEqual(parsed.map((item) => item.secid), ['SBER', 'SBERP', 'SNGSP']);
    assert.equal(parsed[0].assetType, 'stock');
    assert.equal(parsed[1].assetType, 'pref');
    assert.equal(parsed[2].assetType, 'pref');
    assert.equal(parsed[0].lotSize, 10);
    assert.equal(parsed[0].sector, 'Не классифицирован');
    assert.equal(parsed[0].currency, 'RUB');
  });

  it('deduplicates securities by SECID and ignores malformed identifiers', () => {
    const parsed = parseMoexTqbrEquities({
      securities: {
        columns: ['SECID', 'BOARDID', 'SHORTNAME', 'LOTSIZE', 'STATUS', 'INSTRID'],
        data: [
          ['AAA', 'TQBR', 'A', 1, 'A', 'EQIN'],
          ['AAA', 'TQBR', 'A duplicate', 10, 'A', 'EQIN'],
          ['BAD/ID', 'TQBR', 'Bad', 1, 'A', 'EQIN'],
        ],
      },
    });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].shortName, 'A duplicate');
  });
});
