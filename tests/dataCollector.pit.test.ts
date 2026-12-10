/**
 * @file Модульные тесты парсера МСФО-отчётности Smart-Lab с учётом colspan="2", квартальных отчётов /f/q/ и LTM.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSmartLabPitSnapshots,
  parseSmartLabFinancialTable,
  parseSmartLabUpcomingDividendsHtml,
  getMissingMinutePairCoverageErrors,
} from '../src/engine/dataCollector.ts';

const MOCK_ANNUAL_HTML = `
<table>
  <tr class="header_row">
    <th colspan="2">Роснефть<span>smart-lab.ru</span></th>
    <td class="chartrow">&nbsp;</td>
    <td><strong>2024</strong></td>
    <td><strong>2025</strong></td>
    <td class="ltm_spc">&nbsp;</td>
    <td><strong>LTM</strong> <span title="LTM">?</span></td>
  </tr>
  <tr field="date">
    <th>Дата отчета</th><th></th><td class="chartrow"></td>
    <td>20.03.2025</td><td>31.03.2026</td><td class="ltm_spc">&nbsp;</td><td>30.11.2026</td>
  </tr>
  <tr field="p_e">
    <th>P/E</th><th><span>?</span></th><td class="chartrow"></td>
    <td>5.92</td><td>14.8</td><td class="ltm_spc">&nbsp;</td><td>6.99</td>
  </tr>
  <tr field="fcf_yield">
    <th>Доходность FCF, %</th><th><span>?</span></th><td class="chartrow"></td>
    <td>20.2%</td><td>16.2%</td><td class="ltm_spc">&nbsp;</td><td>24.6%</td>
  </tr>
  <tr field="revenue">
    <th>Выручка</th><th><span>?</span></th><td class="chartrow"></td>
    <td>1000</td><td>1100</td><td class="ltm_spc">&nbsp;</td><td>1210</td>
  </tr>
</table>
`;

const MOCK_QUARTERLY_HTML = `
<table>
  <tr class="header_row">
    <th colspan="2">Роснефть<span>smart-lab.ru</span></th>
    <td class="chartrow">&nbsp;</td>
    <td><strong>2025Q3</strong></td>
    <td><strong>2025Q4</strong></td>
    <td><strong>2026Q1</strong></td>
    <td><strong>2026Q2</strong></td>
    <td><strong>2026Q3</strong></td>
    <td class="ltm_spc">&nbsp;</td>
    <td><strong>LTM</strong> <span>?</span></td>
  </tr>
  <tr field="date">
    <th>Дата отчета</th><th></th><td class="chartrow"></td>
    <td>28.11.2025</td><td>31.03.2026</td><td>02.06.2026</td><td>31.08.2026</td><td>30.11.2026</td><td class="ltm_spc">&nbsp;</td><td>30.11.2026</td>
  </tr>
  <tr field="p_e">
    <th>P/E</th><th><span>?</span></th><td class="chartrow"></td>
    <td>10.2</td><td>14.8</td><td>21.7</td><td>14.1</td><td>7.48</td><td class="ltm_spc">&nbsp;</td><td>6.99</td>
  </tr>
</table>
`;

describe('Парсер Point-in-Time МСФО Smart-Lab (dataCollector)', () => {
  it('корректно выравнивает столбцы с colspan="2", считывает 2025Y и LTM ? без сдвига', () => {
    const rows = parseSmartLabFinancialTable('ROSN', MOCK_ANNUAL_HTML, '2026-12-02');
    assert.equal(rows.length, 3);

    assert.equal(rows[0].reportPeriod, '2024Y');
    assert.equal(rows[0].publicationDate, '2025-03-20');
    assert.equal(rows[0].effectiveTradeDate, '2025-03-21');
    assert.equal(rows[0].pe, 5.92);
    assert.equal(rows[0].fcfYield, 20.2);

    assert.equal(rows[1].reportPeriod, '2025Y');
    assert.equal(rows[1].publicationDate, '2026-03-31');
    assert.equal(rows[1].effectiveTradeDate, '2026-04-01');
    assert.equal(rows[1].pe, 14.8);
    assert.equal(rows[1].fcfYield, 16.2);
    assert.equal(rows[1].revenueGrowthPct, 10);

    assert.equal(rows[2].reportPeriod, '2026-LTM');
    assert.equal(rows[2].publicationDate, '2026-11-30');
    assert.equal(rows[2].effectiveTradeDate, '2026-12-01');
    assert.equal(rows[2].pe, 6.99);
    assert.equal(rows[2].fcfYield, 24.6);
    assert.equal(rows[2].revenueGrowthPct, 10);
  });

  it('разбирает квартальные отчёты /f/q/ и дедуплицирует дубли дат публикации с приоритетом Y > LTM > Q', () => {
    const annual = parseSmartLabFinancialTable('ROSN', MOCK_ANNUAL_HTML, '2026-12-02');
    const quarterly = parseSmartLabFinancialTable('ROSN', MOCK_QUARTERLY_HTML, '2026-12-02');
    const merged = mergeSmartLabPitSnapshots([...annual, ...quarterly]);

    assert.deepEqual(
      merged.map((m) => [m.reportPeriod, m.publicationDate, m.pe]),
      [
        ['2024Y', '2025-03-20', 5.92],
        ['2025Q3', '2025-11-28', 10.2],
        ['2025Y', '2026-03-31', 14.8],
        ['2026Q1', '2026-06-02', 21.7],
        ['2026Q2', '2026-08-31', 14.1],
        ['2026-LTM', '2026-11-30', 6.99],
      ]
    );
  });

  it('не перескакивает через отсутствующий период при расчёте роста выручки и прибыли', () => {
    const html = `
      <table>
        <tr class="header_row">
          <th colspan="2">Тест</th><td><strong>2024</strong></td><td><strong>2025</strong></td><td><strong>2026</strong></td>
        </tr>
        <tr field="date">
          <th>Дата отчета</th><th></th><td>20.03.2025</td><td>31.03.2026</td><td>30.03.2027</td>
        </tr>
        <tr field="p_e">
          <th>P/E</th><th></th><td>8</td><td>9</td><td>10</td>
        </tr>
        <tr field="revenue">
          <th>Выручка</th><th></th><td>1000</td><td>—</td><td>1500</td>
        </tr>
        <tr field="net_income">
          <th>Чистая прибыль</th><th></th><td>100</td><td>—</td><td>180</td>
        </tr>
      </table>
    `;
    const rows = parseSmartLabFinancialTable('TEST', html, '2027-04-01');
    assert.equal(rows.length, 3);
    assert.equal(rows[1].revenueGrowthPct, null);
    assert.equal(rows[1].netIncomeGrowthPct, null);
    assert.equal(rows[2].revenueGrowthPct, null);
    assert.equal(rows[2].netIncomeGrowthPct, null);
  });

  it('сохраняет отрицательный P/E убыточных отчётов, чтобы устаревшая прибыль не попадала в H4', () => {
    const lossHtml = `
      <table>
        <tr class="header_row">
          <th colspan="2">Мечел</th>
          <td><strong>2022</strong></td>
          <td><strong>2025</strong></td>
          <td><strong>LTM</strong> <span>?</span></td>
        </tr>
        <tr field="date">
          <th>Дата отчета</th><th></th>
          <td>21.02.2024</td><td>05.03.2026</td><td>28.08.2026</td>
        </tr>
        <tr field="p_e">
          <th>P/E</th><th></th>
          <td>1.01</td><td>-0.38</td><td>-0.25</td>
        </tr>
        <tr field="fcf_yield">
          <th>Доходность FCF, %</th><th></th>
          <td>20.0%</td><td>-40.0%</td><td>-51.2%</td>
        </tr>
      </table>
    `;
    const rows = parseSmartLabFinancialTable('MTLR', lossHtml, '2026-12-02');
    assert.equal(rows.length, 3);
    assert.equal(rows[0].pe, 1.01);
    assert.equal(rows[1].pe, -0.38);
    assert.equal(rows[2].pe, -0.25);
    assert.equal(rows[2].evEbitda, null);
  });

  it('разбирает календарь предстоящих дивидендов Smart-Lab с корректным exDate и PIT announcementDate', () => {
    const upcomingHtml = `
      <table>
        <tr>
          <th>Название</th><th>Тикер</th><th>Период</th><th>Дивиденд, руб</th>
          <th>Див. Дох.</th><th>СД</th><th>Купить До</th><th>Дата закрытия реестра</th><th>Выплата До</th><th>Цена акции</th>
        </tr>
        <tr class="dividend_approved">
          <td>ЛУКОЙЛ</td><td>LKOH</td><td>3кв 2026</td><td><strong>535</strong></td>
          <td>9,2%</td><td></td><td>08.12.2026</td><td>09.12.2026</td><td>19.12.2026</td><td>5820</td>
        </tr>
        <tr class="dividend_approved">
          <td>ФосАгро ао</td><td>PHOR</td><td>2026н/расп</td><td><strong>309</strong></td>
          <td>5,6%</td><td></td><td>10.12.2026</td><td>13.12.2026</td><td>23.12.2026</td><td>5515</td>
        </tr>
        <tr class="dividend_approved">
          <td>Вне вселенной</td><td>ZAYM</td><td>3кв 2026</td><td><strong>7,14</strong></td>
          <td>5,5%</td><td></td><td>10.12.2026</td><td>13.12.2026</td><td>23.12.2026</td><td>130,6</td>
        </tr>
        <tr>
          <td>Прогноз без утверждения</td><td>SBER</td><td>2026</td><td><strong>35</strong></td>
          <td>12,0%</td><td></td><td>15.12.2026</td><td>16.12.2026</td><td>26.12.2026</td><td>285</td>
        </tr>
      </table>
    `;
    const parsed = parseSmartLabUpcomingDividendsHtml(
      upcomingHtml,
      new Set(['LKOH', 'PHOR', 'SBER']),
      '2026-12-04'
    );
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].secid, 'LKOH');
    assert.equal(parsed[0].exDate, '2026-12-09');
    assert.equal(parsed[0].recordDate, '2026-12-09');
    assert.equal(parsed[0].announcementDate, '2026-12-04');
    assert.equal(parsed[0].valueNumeric, 535);
    assert.equal(parsed[0].currency, 'RUB');

    // When the feed is observed on the ex-date, do not backdate availability to the prior 'Купить До' date.
    const observedOnExDate = parseSmartLabUpcomingDividendsHtml(
      upcomingHtml,
      new Set(['LKOH']),
      '2026-12-09'
    );
    assert.equal(observedOnExDate[0].announcementDate, '2026-12-09');

    // Для PHOR (Купить До: четверг 10.12.2026, реестр: воскресенье 13.12.2026) exDate = пятница 11.12.2026
    assert.equal(parsed[1].secid, 'PHOR');
    assert.equal(parsed[1].exDate, '2026-12-11');
    assert.equal(parsed[1].recordDate, '2026-12-13');
    assert.equal(parsed[1].valueNumeric, 309);
  });
});


describe('minute H1 ingestion coverage', () => {
  it('flags a missing spot or futures series for each configured pair', () => {
    const errors = getMissingMinutePairCoverageErrors(
      [
        { secid: 'SBRF-FUT', underlyingSecid: 'SBER' },
        { secid: 'GAZR-FUT', underlyingSecid: 'GAZP' },
      ],
      [{ secid: 'SBER' }],
      [{ secid: 'SBRF-FUT' }]
    );

    assert.deepEqual(errors, [
      'GAZP: no minute equity bars in the sync window',
      'GAZR-FUT: no minute futures bars in the sync window',
    ]);
  });

  it('returns no warnings when both sides of every pair have minute bars', () => {
    const errors = getMissingMinutePairCoverageErrors(
      [{ secid: 'SBRF-FUT', underlyingSecid: 'SBER' }],
      [{ secid: 'SBER' }],
      [{ secid: 'SBRF-FUT' }]
    );

    assert.deepEqual(errors, []);
  });
});
