/**
 * @file Тесты серверного рендеринга (SSR) ключевых React-компонентов через react-dom/server.
 * Проверяют корректность разметки на русском языке и отсутствие ошибок рендеринга при пустых и заполненных данных.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiProvider } from '../src/context/ApiContext.tsx';
import { DualEquityChart, PortfolioEquityChart, PriceSignalChart } from '../src/components/Charts.tsx';
import { ScreenerView } from '../src/components/ScreenerView.tsx';
import { RegistryView } from '../src/components/RegistryView.tsx';
import { BacktestLabView } from '../src/components/BacktestLabView.tsx';
import { PortfolioView } from '../src/components/PortfolioView.tsx';
import { PaperTradingView } from '../src/components/PaperTradingView.tsx';
import { DataQualityView } from '../src/components/DataQualityView.tsx';
import { SignalCardModal } from '../src/components/SignalCardModal.tsx';
import { HelpGuideView } from '../src/components/HelpGuideView.tsx';

describe('SSR-рендеринг UI-компонентов на русском языке', () => {
  it('рендерит графики Charts.tsx для пустых и заполненных рядов', () => {
    const emptyPriceHtml = renderToStaticMarkup(<PriceSignalChart bars={[]} />);
    assert.ok(emptyPriceHtml.includes('Нет ценовых данных за период'));

    const priceHtml = renderToStaticMarkup(
      <PriceSignalChart
        bars={[
          { tradeDate: '2026-11-28', open: 280, high: 284, low: 279, close: 283, turnoverRub: 8e9 },
          { tradeDate: '2026-11-29', open: 283, high: 287, low: 281, close: 286, turnoverRub: 9e9 },
        ]}
        markers={[{ signalDate: '2026-11-29', direction: 'Long', netReturnPct: 1.5 }]}
      />
    );
    assert.ok(priceHtml.includes('<svg'));
    assert.ok(priceHtml.includes('Динамика закрытия'));

    const dualHtml = renderToStaticMarkup(
      <DualEquityChart
        points={[
          { date: '2024-01-03', netEquity: 100, grossEquity: 100, split: 'TRAIN' },
          { date: '2025-02-03', netEquity: 112.4, grossEquity: 115.1, split: 'TEST' },
        ]}
        trainEndDate="2024-12-31"
      />
    );
    assert.ok(dualHtml.includes('TEST / OOS'));
    assert.ok(dualHtml.includes('DD%'));

    const portHtml = renderToStaticMarkup(
      <PortfolioEquityChart
        points={[
          { date: '2024-01-03', equityRub: 10_000_000, drawdownPct: 0, investedPct: 20, benchmarkRub: 10_000_000 },
          { date: '2024-02-03', equityRub: 10_450_000, drawdownPct: -1.2, investedPct: 35, benchmarkRub: 10_180_000 },
        ]}
      />
    );
    assert.ok(portHtml.includes('Ежедневная оценка стоимости портфеля'));
    assert.ok(portHtml.includes('IMOEX (база портфеля)'));
  });

  it('рендерит ScreenerView (включая пустое состояние без ослабления порогов) и RegistryView с данными и фильтрами', () => {
    const emptyScreenerHtml = renderToStaticMarkup(
      <ScreenerView
        signals={[]}
        signalDate="2026-12-03"
        plannedEntryDate="2026-12-04"
        loading={false}
        refreshing={false}
        onRefresh={() => {}}
        onSelectSignal={() => {}}
        onNavigateToBacktest={() => {}}
        includeArchivedStrategies={false}
        onChangeIncludeArchivedStrategies={() => {}}
      />
    );
    assert.ok(emptyScreenerHtml.includes('строгих сигналов'));
    assert.ok(emptyScreenerHtml.includes('Открыть Исследования и бэктест'));

    const screenerHtml = renderToStaticMarkup(
      <ScreenerView
        signals={[
          {
            id: 1,
            signalDate: '2026-11-30',
            plannedEntryDate: '2026-12-01',
            secid: 'SBER',
            pairSecid: null,
            instrumentName: 'Сбербанк',
            sector: 'Финансы',
            avgDailyTurnoverRub: 12e9,
            strategyCode: 'H2',
            strategyName: 'Секторная реверсия',
            direction: 'Long',
            signalStrength: 80,
            deviationMetricName: 'Z-score',
            deviationValue: -2.1,
            closePrice: 282.5,
            plannedEntryPrice: 282.5,
            holdingDays: 5,
            expectedGrossReturnPct: 1.8,
            expectedCostBps: 20,
            expectedNetReturnPct: 1.6,
            histMeanNetReturnPct: 1.6,
            histWinRatePct: 62.5,
            sampleSize: 45,
            verificationStatus: 'Research only',
            researchOnly: true,
            dataQualityFlag: 'OK',
            reasonSummary: 'Отклонение от сектора',
          },
        ]}
        signalDate="2026-11-30"
        plannedEntryDate="2026-12-01"
        loading={false}
        refreshing={false}
        onRefresh={() => {}}
        onSelectSignal={() => {}}
        includeArchivedStrategies={true}
        onChangeIncludeArchivedStrategies={() => {}}
      />
    );
    assert.ok(screenerHtml.includes('SBER'));
    assert.ok(screenerHtml.includes('Сбербанк'));
    assert.ok(screenerHtml.includes('Исследовательские стратегии'));
    assert.ok(screenerHtml.includes('Исследовательский сигнал'));

    const registryHtml = renderToStaticMarkup(
      <RegistryView
        experiments={[
          {
            id: 10,
            experimentCode: 'EXP-H2-TEST',
            strategyCode: 'H2',
            strategyVersion: 'v2.0',
            paramsJson: { lookbackDays: 40 },
            paramsHash: 'abc123',
            dateFrom: '2022-01-03',
            dateTo: '2026-12-01',
            trainEndDate: '2024-12-31',
            instrumentsCount: 25,
            tradesCount: 120,
            commissionBps: 6,
            slippageModel: 'liquidity',
            slippageBps: 3,
            trainMetrics: {
              totalReturnPct: 22,
              netReturnPct: 18,
              meanTradeReturnPct: 0.45,
              medianTradeReturnPct: 0.3,
              winRatePct: 58,
              profitFactor: 1.4,
              sharpeRatio: 1.2,
              sortinoRatio: 1.5,
              maxDrawdownPct: -6.5,
              tradesCount: 70,
              turnoverPct: 400,
              exposurePct: 30,
            },
            testMetrics: {
              totalReturnPct: 14,
              netReturnPct: 11,
              meanTradeReturnPct: 0.35,
              medianTradeReturnPct: 0.25,
              winRatePct: 56,
              profitFactor: 1.3,
              sharpeRatio: 0.95,
              sortinoRatio: 1.2,
              maxDrawdownPct: -4.2,
              tradesCount: 50,
              turnoverPct: 320,
              exposurePct: 28,
            },
            yearlyBreakdown: [],
            costSensitivity: [],
            status: 'OOS Confirmed',
            isNegativeResult: false,
            notes: 'Тестовая запись реестра',
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ]}
      />
    );
    assert.ok(registryHtml.includes('EXP-H2-TEST'));
    assert.ok(registryHtml.includes('Реестр исследований'));
  });

  it('рендерит клиентские вьюхи BacktestLabView, PortfolioView, PaperTradingView, DataQualityView и SignalCardModal внутри ApiProvider', () => {
    const html = renderToStaticMarkup(
      <ApiProvider>
        <BacktestLabView
          strategies={[
            {
              id: 1,
              code: 'H2',
              name: 'Секторная реверсия',
              hypothesisType: 'Mean Reversion',
              version: 'v2.0',
              description: 'Описание',
              status: 'OOS Confirmed',
              recommendedStatus: 'Promising',
              isClosed: false,
              closedReason: null,
              defaultParams: { lookbackDays: 40, zScoreThreshold: 1.85, holdingDays: 5, minTurnoverRub: 5e8 },
              allowedDirections: ['Long', 'Short'],
            },
          ]}
          onExperimentSaved={() => {}}
        />
        <PortfolioView />
        <PaperTradingView brokerTariffId="bcs_trader" />
        <DataQualityView onDataSynced={() => {}} />
        <SignalCardModal signalId={null} onClose={() => {}} />
        <HelpGuideView onNavigateTab={() => {}} />
      </ApiProvider>
    );

    assert.ok(html.includes('Секторная реверсия'));
    assert.ok(html.includes('2D Grid-Search'));
    assert.ok(html.includes('Моделирование капитала и ограничений'));
    assert.ok(html.includes('Telegram') || html.includes('Загрузка'));
    assert.ok(html.includes('Справка по показателям, фильтрам и инструкция пользователя'));
    assert.ok(html.includes('Deflated Sharpe Ratio'));
    assert.ok(html.includes('skipDividendCutoffDays'));
  });
});
