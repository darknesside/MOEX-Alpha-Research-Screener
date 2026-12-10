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
  validatePairTradeEntry,
  resolveH1DiscreteExecution,
  resolveTradeClass,
  resolveTradePnlQuality,
} from '../src/engine/tradeAccounting.ts';

describe('Валидация парных сделок', () => {
  it('rejects pair journal entries for strategies without pair accounting', () => {
    assert.match(validatePairTradeEntry({
      strategyCode: 'H2', direction: 'Pair / Spread', pairSecid: 'SBER',
      pairEntryPrice: 250, plannedPairEntryPrice: 249, deviationValue: 2,
      primaryQuantity: 100, pairQuantity: 100,
    }) ?? '', /только для H1 и H7/);
    assert.equal(computeTradeGrossReturnRatio({
      strategyCode: 'H2', direction: 'Pair / Spread',
      entryPrice: 100, exitPrice: 90, pairEntryPrice: 50, pairExitPrice: 55,
    }), 0);
  });

  it('resolves the primary-leg direction for H1 and H7', () => {
    assert.equal(getPairPrimaryLegDirection('H1', 2), 'Long');
    assert.equal(getPairPrimaryLegDirection('H1', -2), 'Short');
    assert.equal(getPairPrimaryLegDirection('H7', 2), 'Short');
    assert.equal(getPairPrimaryLegDirection('H7', -2), 'Long');
  });

  it('requires the second-leg fill and source deviation; H7 also requires hedge ratio', () => {
    assert.match(validatePairTradeEntry({
      strategyCode: 'H1', direction: 'Pair / Spread', pairSecid: 'AFLT-FUT',
      pairEntryPrice: null, plannedPairEntryPrice: 3_299, deviationValue: 2,
    }) ?? '', /фактическая цена входа второй ноги/);
    assert.match(validatePairTradeEntry({
      strategyCode: 'H1', direction: 'Pair / Spread', pairSecid: 'AFLT-FUT',
      pairEntryPrice: 3_300, plannedPairEntryPrice: 3_299, deviationValue: null,
    }) ?? '', /исходное отклонение/);
    assert.match(validatePairTradeEntry({
      strategyCode: 'H7', direction: 'Pair / Spread', pairSecid: 'SBER',
      pairEntryPrice: 250, plannedPairEntryPrice: 249, deviationValue: 2, primaryQuantity: 100, pairQuantity: 100,
    }) ?? '', /hedge ratio/);
    assert.equal(validatePairTradeEntry({
      strategyCode: 'H7', direction: 'Pair / Spread', pairSecid: 'SBER',
      pairEntryPrice: 250, plannedPairEntryPrice: 249, deviationValue: 2, hedgeRatio: 1.1,
      primaryQuantity: 100, pairQuantity: 100,
    }), null);
  });
});

describe('Качество PnL парных сделок', () => {
  it('does not call a pair trade exact without actual quantities for both legs', () => {
    const base = {
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      pairEntryPrice: 10_000,
      plannedPairEntryPrice: 10_050,
      pairExitPrice: 9_800,
      deviationValue: 2,
    };
    assert.equal(resolveTradePnlQuality(base), 'INCOMPLETE');
    assert.equal(resolveTradePnlQuality({ ...base, primaryQuantity: 1_000 }), 'INCOMPLETE');
    assert.equal(resolveTradePnlQuality({
      ...base, primaryQuantity: 1_000, pairQuantity: 10, referenceNotionalRub: 100_000,
    }), 'EXACT');
    assert.equal(resolveTradePnlQuality({
      ...base, primaryQuantity: 1_000, pairQuantity: 10,
    }), 'INCOMPLETE');
    assert.equal(resolveTradePnlQuality({
      ...base, primaryQuantity: 1_000, pairQuantity: 10.5,
    }), 'INCOMPLETE');
  });

  it('requires actual share quantities and hedge ratio for exact H7 PnL', () => {
    const base = {
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      pairEntryPrice: 100,
      plannedPairEntryPrice: 101,
      pairExitPrice: 95,
      deviationValue: 2,
      hedgeRatio: 1,
    };
    assert.equal(resolveTradePnlQuality(base), 'INCOMPLETE');
    assert.equal(resolveTradePnlQuality({
      ...base, primaryQuantity: 100, pairQuantity: 100, referenceNotionalRub: 20_000,
    }), 'EXACT');
  });

  it('calculates borrow funding from the actual short-leg notional', () => {
    const actual = {
      primaryLegNotionalRub: 80_000,
      pairLegNotionalRub: 20_000,
      referenceNotionalRub: 100_000,
    };
    assert.equal(computeTradeBorrowFraction('H7', 'Pair / Spread', 2, 1, actual), 0.8);
    assert.equal(computeTradeBorrowFraction('H7', 'Pair / Spread', -2, 1, actual), 0.2);
    assert.equal(computeTradeBorrowFraction('H1', 'Pair / Spread', -2, 1, actual), 0.8);
    assert.equal(computeTradeBorrowFraction('H1', 'Pair / Spread', 2, 1, actual), 0);
  });

  it('weights H7 commissions by actual executed notionals rather than the target hedge ratio', () => {
    const costs = calcTradeExecutionCosts({
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      deviationValue: 2,
      hedgeRatio: 1,
      notionalRub: 100_000,
      primaryLegNotionalRub: 80_000,
      pairLegNotionalRub: 20_000,
      commissionBuyBps: 2,
      commissionSellBps: 4,
      exchangeFeeBps: 3,
      futuresContractFeeRub: 0,
    });
    assert.equal(costs.entryCommissionBps, 3.6);
    assert.equal(costs.exitCommissionBps, 2.4);
    assert.equal(costs.entryExchangeBps, 3);
    assert.equal(costs.slippageLegsMultiplier, 1);
  });

  it('rejects zero exit prices for single and paired trades', () => {
    assert.equal(computeTradeGrossReturnRatio({
      strategyCode: 'H2', direction: 'Long', entryPrice: 100, exitPrice: 0,
    }), 0);
    assert.equal(computeTradeGrossReturnRatio({
      strategyCode: 'H1', direction: 'Pair / Spread',
      entryPrice: 100, exitPrice: 105,
      pairEntryPrice: 10_000, pairExitPrice: 0, deviationValue: 2,
    }), 0);
  });

  it('calculates H1 realized PnL from actual shares and FORTS contracts', () => {
    const positiveBasis = computeTradeGrossReturnRatio({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 110,
      pairEntryPrice: 5_000,
      pairExitPrice: 5_100,
      deviationValue: 2,
      primaryQuantity: 100,
      pairQuantity: 2,
      referenceNotionalRub: 10_000,
    });
    assert.ok(Math.abs(positiveBasis - 0.08) < 1e-12);

    const negativeBasis = computeTradeGrossReturnRatio({
      strategyCode: 'H1',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 90,
      pairEntryPrice: 5_000,
      pairExitPrice: 5_100,
      deviationValue: -2,
      primaryQuantity: 100,
      pairQuantity: 2,
      referenceNotionalRub: 10_000,
    });
    assert.ok(Math.abs(negativeBasis - 0.12) < 1e-12);
  });

  it('calculates H7 journal PnL from actual executed quantities when supplied', () => {
    const ratio = computeTradeGrossReturnRatio({
      strategyCode: 'H7',
      direction: 'Pair / Spread',
      entryPrice: 100,
      exitPrice: 90,
      pairEntryPrice: 50,
      pairExitPrice: 55,
      deviationValue: 2,
      hedgeRatio: 1,
      primaryQuantity: 100,
      pairQuantity: 200,
      referenceNotionalRub: 20_000,
    });
    // Primary short: +1,000 RUB; paired long: +1,000 RUB; total +10%.
    assert.ok(Math.abs(ratio - 0.1) < 1e-12);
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
