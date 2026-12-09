/**
 * @file Контрольные модульные тесты единой торговой бухгалтерии (src/engine/tradeAccounting.ts):
 * - линейная формула P&L для Short: (entry - exit) / entry;
 * - согласованные направления ног и знаки P&L для H1 (Z > 0 и Z < 0);
 * - раздельный расчёт комиссий и проскальзывания для SINGLE, H7 (2 акции без FORTS)
 *   и H1 (1 акция + 1 фьючерс FORTS от реального номинала контракта).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calcTradeExecutionCosts,
  computeTradeBorrowFraction,
  computeTradeGrossReturnRatio,
  getH1LegDirections,
  getPairPrimaryLegDirection,
  resolveH1DiscreteExecution,
  resolveTradeClass,
  resolveTradePnlQuality,
  validatePairTradeEntry,
  validateH1PairPriceMovement,
} from '../src/engine/tradeAccounting.ts';

describe('Направление первой ноги парной сделки', () => {
  it('uses the H1 spot direction and the opposite H7 convention', () => {
    assert.equal(getPairPrimaryLegDirection('H1', 3.1), 'Long');
    assert.equal(getPairPrimaryLegDirection('H1', -3.1), 'Short');
    assert.equal(getPairPrimaryLegDirection('H7', 2), 'Short');
    assert.equal(getPairPrimaryLegDirection('H7', -2), 'Long');
  });
});

describe('Валидация входа парной сделки', () => {
  it('rejects pair trades without the actual second-leg fill or source deviation', () => {
    assert.match(validatePairTradeEntry({
      strategyCode: 'H1', direction: 'Pair / Spread', pairSecid: 'AFLT-FUT',
      pairEntryPrice: null, deviationValue: 3.1,
    }) ?? '', /фактическая цена входа второй ноги/);
    assert.match(validatePairTradeEntry({
      strategyCode: 'H1', direction: 'Pair / Spread', pairSecid: 'AFLT-FUT',
      pairEntryPrice: 3335, deviationValue: null,
    }) ?? '', /исходное отклонение/);
  });

  it('requires a positive H7 hedge ratio and accepts complete H1/H7 entries', () => {
    assert.match(validatePairTradeEntry({
      strategyCode: 'H7', direction: 'Pair / Spread', pairSecid: 'SBER',
      pairEntryPrice: 250, deviationValue: 2, hedgeRatio: null,
    }) ?? '', /hedge ratio/);
    assert.equal(validatePairTradeEntry({
      strategyCode: 'H1', direction: 'Pair / Spread', pairSecid: 'AFLT-FUT',
      pairEntryPrice: 3335, deviationValue: 3.1,
    }), null);
    assert.equal(validatePairTradeEntry({
      strategyCode: 'H7', direction: 'Pair / Spread', pairSecid: 'SBER',
      pairEntryPrice: 250, deviationValue: -1.8, hedgeRatio: 1.2,
    }), null);
    assert.equal(validatePairTradeEntry({
      strategyCode: 'H2', direction: 'Long', pairSecid: null,
    }), null);
  });
});

describe('Качество PnL парных сделок', () => {
  it('marks a legacy pair without actual second-leg entry as incomplete, and only restores exact quality with all required inputs', () => {
    assert.equal(resolveTradePnlQuality({
      strategyCode: 'H1', direction: 'Pair / Spread',
      pairEntryPrice: null, pairExitPrice: 3316, deviationValue: 3.1,
    }), 'INCOMPLETE');
    assert.equal(resolveTradePnlQuality({
      strategyCode: 'H1', direction: 'Pair / Spread',
      pairEntryPrice: 3335, pairExitPrice: 3316, deviationValue: 3.1,
    }), 'EXACT');
    assert.equal(resolveTradePnlQuality({
      strategyCode: 'H7', direction: 'Pair / Spread',
      pairEntryPrice: 250, pairExitPrice: 245, deviationValue: 2, hedgeRatio: null,
    }), 'INCOMPLETE');
    assert.equal(resolveTradePnlQuality({
      strategyCode: 'H7', direction: 'Pair / Spread',
      pairEntryPrice: 250, pairExitPrice: 245, deviationValue: 2, hedgeRatio: 1.2,
    }), 'EXACT');
    assert.equal(resolveTradePnlQuality({
      strategyCode: 'H2', direction: 'Long',
    }), 'EXACT');
  });
});

describe('Проверка аномального масштаба цен H1', () => {
  it('flags a futures exit entered at 33.57 instead of a comparable ~3,300 quote', () => {
    assert.match(validateH1PairPriceMovement({
      strategyCode: 'H1', direction: 'Pair / Spread',
      entryPrice: 32.7, exitPrice: 33.41,
      pairEntryPrice: 3278, pairExitPrice: 33.57,
    }) ?? '', /более 50%/);
  });

  it('accepts ordinary H1 moves and does not impose H1 limits on H7 pairs', () => {
    assert.equal(validateH1PairPriceMovement({
      strategyCode: 'H1', direction: 'Pair / Spread',
      entryPrice: 32.7, exitPrice: 33.41,
      pairEntryPrice: 3278, pairExitPrice: 3357,
    }), null);
    assert.equal(validateH1PairPriceMovement({
      strategyCode: 'H7', direction: 'Pair / Spread',
      entryPrice: 100, exitPrice: 210,
      pairEntryPrice: 100, pairExitPrice: 90,
    }), null);
  });

  it('flags zero prices rather than allowing the accounting function to create a windfall', () => {
    assert.match(validateH1PairPriceMovement({
      strategyCode: 'H1', direction: 'Pair / Spread',
      entryPrice: 32.7, exitPrice: 33.41,
      pairEntryPrice: 3278, pairExitPrice: 0,
    }) ?? '', /положительные фактические цены/);
  });
});

describe('Единая торговая бухгалтерия (tradeAccounting)', () => {
  it('считает стандартный линейный P&L для Short от начального номинала (100->50 = +50%, 100->150 = -50%)', () => {
    const winRatio = computeTradeGrossReturnRatio({
      strategyCode: 'H2',
      direction: 'Short',
      entryPrice: 100,
      exitPrice: 50,
    });
    assert.ok(Math.abs(winRatio - 0.5) < 1e-12, `Ожидалось +50% (0.5), получено ${winRatio}`);

    const lossRatio = computeTradeGrossReturnRatio({
      strategyCode: 'H2',
      direction: 'Short',
      entryPrice: 100,
      exitPrice: 150,
    });
    assert.ok(Math.abs(lossRatio - -0.5) < 1e-12, `Ожидалось -50% (-0.5), получено ${lossRatio}`);

    // Long для симметрии: 100 -> 150 = +50%, 100 -> 50 = -50%
    assert.ok(
      Math.abs(
        computeTradeGrossReturnRatio({
          strategyCode: 'H2',
          direction: 'Long',
          entryPrice: 100,
          exitPrice: 150,
        }) - 0.5
      ) < 1e-12
    );
  });

  it('согласует направление ног, P&L и РЕПО-заимствование H1 для положительного и отрицательного Z-score', () => {
    // Z > 0: фьючерс дорогой -> Long акция + Short фьючерс (без заимствования акций)
    const posDir = getH1LegDirections(2.1);
    assert.equal(posDir.sign, 1);
    assert.equal(posDir.spotDirection, 'Long');
    assert.equal(posDir.futuresDirection, 'Short');
    assert.equal(computeTradeBorrowFraction('H1', 'Pair / Spread', 2.1), 0);

    // Если спот вырос с 100 до 104 (+4%), а фьючерс снизился с 10500 до 10290 (-2%) -> +6%
    const posRet = computeTradeGrossReturnRatio({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 104,
      pairEntryPrice: 10500,
      pairExitPrice: 10290,
      deviationValue: 2.1,
    });
    assert.ok(Math.abs(posRet - 0.06) < 1e-9);

    // Z < 0: фьючерс дешёвый -> Short акция + Long фьючерс (100% заимствование акций под РЕПО)
    const negDir = getH1LegDirections(-2.1);
    assert.equal(negDir.sign, -1);
    assert.equal(negDir.spotDirection, 'Short');
    assert.equal(negDir.futuresDirection, 'Long');
    assert.equal(computeTradeBorrowFraction('H1', 'Pair / Spread', -2.1), 1.0);

    // Если спот упал с 100 до 97 (-3%, шорт +3%), а фьючерс вырос с 10100 до 10302 (+2%, лонг +2%) -> +5%
    const negRet = computeTradeGrossReturnRatio({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 97,
      pairEntryPrice: 10100,
      pairExitPrice: 10302,
      deviationValue: -2.1,
    });
    assert.ok(Math.abs(negRet - 0.05) < 1e-9);
  });


  it('calculates H7 pair returns with the persisted deviation and hedge ratio', () => {
    const positiveSpread = computeTradeGrossReturnRatio({
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 110,
      pairEntryPrice: 100,
      pairExitPrice: 95,
      deviationValue: 2,
      hedgeRatio: 1,
    });
    assert.ok(Math.abs(positiveSpread - -0.075) < 1e-12);

    const negativeSpread = computeTradeGrossReturnRatio({
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 90,
      pairEntryPrice: 100,
      pairExitPrice: 105,
      deviationValue: -2,
      hedgeRatio: 1,
    });
    assert.ok(Math.abs(negativeSpread - -0.075) < 1e-12);
    assert.equal(computeTradeBorrowFraction('H7', 'Pair / Spread', 2, 1), 0.5);
    assert.equal(computeTradeBorrowFraction('H7', 'Pair / Spread', -2, 1), 0.5);
  });

  it('rejects zero exit prices instead of treating a zero quote as a valid -100% leg return', () => {
    assert.equal(computeTradeGrossReturnRatio({
      strategyCode: 'H1', direction: 'Pair / Spread',
      entryPrice: 32.7, exitPrice: 33.41,
      pairEntryPrice: 3278, pairExitPrice: 0,
      deviationValue: 3.1,
    }), 0);
    assert.equal(computeTradeGrossReturnRatio({
      strategyCode: 'H2', direction: 'Long',
      entryPrice: 100, exitPrice: 0,
    }), 0);
  });

  it('does not produce a pair return when the second leg mark is missing', () => {
    const result = computeTradeGrossReturnRatio({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 105,
      pairEntryPrice: 10000,
      pairExitPrice: null,
      deviationValue: 1.5,
    });
    assert.equal(result, 0);
  });

  it('quantizes H1 stock and futures legs to whole exchange lots and contracts', () => {
    const exact = resolveH1DiscreteExecution(1_000_000, 100, 10_000, 10, 100);
    assert.deepEqual(exact, {
      futuresContracts: 100,
      stockShares: 10_000,
      stockNotionalRub: 1_000_000,
      futuresNotionalRub: 1_000_000,
      hedgeMismatchPct: 0,
    });

    const rounded = resolveH1DiscreteExecution(105_000, 101, 10_000, 10, 100);
    assert.ok(rounded);
    assert.equal(rounded.futuresContracts, 10);
    assert.equal(rounded.stockShares % 10, 0);
    assert.ok(rounded.stockNotionalRub <= 105_000);
    assert.ok(rounded.futuresNotionalRub <= 105_000);
    assert.ok(rounded.hedgeMismatchPct > 0);
    assert.equal(resolveH1DiscreteExecution(9_999, 100, 10_000, 10, 100), null);
  });

  it('calculates H1 P&L from actual stock shares and whole futures contracts', () => {
    const ratio = computeTradeGrossReturnRatio({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 104,
      pairEntryPrice: 10_000,
      pairExitPrice: 9_800,
      deviationValue: 2,
      spotQuantity: 1_000,
      futuresContractsCount: 10,
      referenceNotionalRub: 100_000,
    });
    assert.ok(Math.abs(ratio - 0.06) < 1e-12);
  });


  it('calculates H1 execution costs from actual leg notionals and integer contract count', () => {
    const costs = calcTradeExecutionCosts({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      deviationValue: 2,
      contractNotionalRub: 10_000,
      notionalRub: 101_000,
      spotNotionalRub: 101_000,
      futuresNotionalRub: 100_000,
      futuresContractsCount: 10,
      commissionBuyBps: 3,
      commissionSellBps: 3,
      exchangeFeeBps: 3,
      futuresContractFeeRub: 0.6,
      slippageBpsPerSide: 3,
    });
    assert.equal(costs.futuresContractsCount, 10);
    assert.equal(costs.entryCommissionBps, 3);
    assert.equal(costs.entryFuturesFeeBps, 0.59);
    assert.equal(costs.entryExchangeBps, 3);
    assert.equal(costs.entrySlippageBps, 5.97);
  });

  it('разделяет модель комиссий H7 (2 акции без FORTS) и H1 (акция + фьючерс от реального номинала контракта)', () => {
    assert.equal(resolveTradeClass('H2', 'Long'), 'SINGLE');
    assert.equal(resolveTradeClass('H7', 'Pair / Spread'), 'H7_PAIR');
    assert.equal(resolveTradeClass('H1', 'Pair / Spread'), 'H1_FUT_SPREAD');

    // H7: две ноги акций (wA + wB = 1), сбор FORTS должен быть строго 0
    const h7Costs = calcTradeExecutionCosts({
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      deviationValue: 2.0,
      hedgeRatio: 1.0,
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      futuresContractFeeRub: 2.0,
      slippageBpsPerSide: 3.0,
    });
    assert.equal(h7Costs.entryFuturesFeeBps, 0);
    assert.equal(h7Costs.exitFuturesFeeBps, 0);
    assert.equal(h7Costs.commissionBpsTotal, 12.0); // 3+3+3*2 = 12 б.п., без двойного завышения и без FORTS
    assert.equal(h7Costs.slippageLegsMultiplier, 1);

    // H1: 1 нога акций + 1 нога FORTS; сбор FORTS зависит от фактического номинала контракта, а не фикс. 25 000 ₽
    const h1SmallContract = calcTradeExecutionCosts({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      deviationValue: 2.0,
      contractNotionalRub: 1500, // например GMKN-FUT (~1500 ₽)
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      futuresContractFeeRub: 0.6,
      slippageBpsPerSide: 3.0,
      notionalRub: 150_000,
    });
    const h1LargeContract = calcTradeExecutionCosts({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      deviationValue: 2.0,
      contractNotionalRub: 75000, // например LKOH-FUT (~75 000 ₽)
      commissionBuyBps: 3.0,
      commissionSellBps: 3.0,
      exchangeFeeBps: 3.0,
      futuresContractFeeRub: 0.6,
      slippageBpsPerSide: 3.0,
      notionalRub: 150_000,
    });
    // 0.6 / 1500 * 10000 = 4.0 б.п./сторону = 8.0 б.п. круг FORTS + 12 б.п. спот = 20.0 б.п.
    assert.equal(h1SmallContract.entryFuturesFeeBps, 4.0);
    assert.equal(h1SmallContract.commissionBpsTotal, 20.0);
    assert.equal(h1SmallContract.futuresContractsCount, 100);
    // 0.6 / 75000 * 10000 = 0.08 б.п./сторону = 0.16 б.п. круг FORTS + 12 б.п. спот = 12.16 б.п.
    assert.equal(h1LargeContract.entryFuturesFeeBps, 0.08);
    assert.equal(h1LargeContract.commissionBpsTotal, 12.16);
    assert.equal(h1LargeContract.futuresContractsCount, 2);
  });
});
