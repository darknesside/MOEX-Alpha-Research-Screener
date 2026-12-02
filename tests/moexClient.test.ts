/**
 * @file Модульные тесты проверки белого списка HTTPS-доменов в moexClient.ts (защита от SSRF).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertAllowlistedHttpsUrl } from '../src/engine/moexClient.ts';

describe('Белый список URL-адресов (moexClient)', () => {
  it('разрешает официальные HTTPS-источники MOEX ISS, ЦБ РФ, Smart-Lab, Yahoo Finance и Telegram', () => {
    const allowed = [
      'https://iss.moex.com/iss/history/engines/stock/markets/shares/boards/TQBR/securities/SBER.json',
      'https://www.cbr.ru/scripts/XML_dynamic.asp?date_req1=01/01/2024&date_req2=01/02/2024&VAL_NM_RQ=R01235',
      'https://smart-lab.ru/q/SBER/f/y/',
      'https://query1.finance.yahoo.com/v8/finance/chart/BZ=F',
      'https://api.telegram.org/bot12345:token/sendMessage',
    ];
    for (const url of allowed) {
      const parsed = assertAllowlistedHttpsUrl(url);
      assert.equal(parsed.protocol, 'https:');
    }
  });

  it('отклоняет HTTP без TLS, localhost, IP-адреса и неразрешённые домены', () => {
    const blocked = [
      'http://iss.moex.com/iss/index.json',
      'https://localhost:3000/api/health',
      'https://127.0.0.1/secret',
      'https://169.254.169.254/latest/meta-data/',
      'https://evil-domain.example.com/payload',
      'ftp://iss.moex.com/data.xml',
    ];
    for (const url of blocked) {
      assert.throws(() => assertAllowlistedHttpsUrl(url));
    }
  });
});
