/**
 * @file Пресеты тарифов российских брокеров (БКС, ВТБ, Т-Инвестиции, Финам, эталон ТЗ)
 * и функции расчёта суммарной комиссии с учётом биржевых сборов и фьючерсов FORTS.
 */
import { calcTradeExecutionCosts, type InstrumentTradeClass } from './tradeAccounting.ts';

/** Описание тарифного плана брокера для моделирования издержек в бэктесте и дневнике. */
export interface BrokerTariffPreset {
  id: string;
  broker: 'БКС' | 'ВТБ' | 'Т-Инвестиции' | 'Финам' | 'Эталон';
  tariffName: string;
  label: string;
  commissionBuyBps: number; // % * 100 (например, 0.05% = 5.0 б.п.)
  commissionSellBps: number;
  exchangeFeeBps: number; // Биржевой + клиринговый сбор MOEX тейкера (~3.0 б.п. = 0.03%), если не включён
  futuresContractFeeRub: number; // Фиксированный сбор за 1 контракт FORTS (брокер + биржа)
  monthlyFeeNote: string;
  description: string;
}

/** Справочник поддерживаемых брокерских тарифов. */
export const BROKER_TARIFFS: BrokerTariffPreset[] = [
  {
    id: 'tz_base_345',
    broker: 'Эталон',
    tariffName: 'Базовый 3.45 б.п.',
    label: 'Эталон ТЗ — 3.45 б.п. (all-in)',
    commissionBuyBps: 3.45,
    commissionSellBps: 3.45,
    exchangeFeeBps: 0.0,
    futuresContractFeeRub: 1.5,
    monthlyFeeNote: '0 ₽/мес',
    description: 'Ориентировочный тариф 0.0345% на сторону (включая биржевой сбор).',
  },
  {
    id: 'bcs_trader',
    broker: 'БКС',
    tariffName: 'Трейдер',
    label: 'БКС «Трейдер» (3.0 + 3.0 биржа)',
    commissionBuyBps: 3.0,
    commissionSellBps: 3.0,
    exchangeFeeBps: 3.0,
    futuresContractFeeRub: 0.55,
    monthlyFeeNote: '299 ₽/мес (при наличии сделок)',
    description: 'Динамическая ставка 0.008%–0.04% (взято 0.03% консервативно) + сбор Мосбиржи ~0.03% для тейкера; фьючерсы ~0.55 ₽/контр.',
  },
  {
    id: 'bcs_investor',
    broker: 'БКС',
    tariffName: 'Инвестор',
    label: 'БКС «Инвестор» (0% покупка / 0.30% продажа)',
    commissionBuyBps: 0.0,
    commissionSellBps: 30.0,
    exchangeFeeBps: 0.0,
    futuresContractFeeRub: 1.5,
    monthlyFeeNote: '0 ₽/мес',
    description: 'Покупка акций 0%, продажа 0.30% (30 б.п., сбор включён). Невыгоден для частых спекуляций.',
  },
  {
    id: 'vtb_online',
    broker: 'ВТБ',
    tariffName: 'Мой онлайн',
    label: 'ВТБ «Мой онлайн» (5.0 + 3.0 биржа)',
    commissionBuyBps: 5.0,
    commissionSellBps: 5.0,
    exchangeFeeBps: 3.0,
    futuresContractFeeRub: 0.45,
    monthlyFeeNote: '0 ₽/мес',
    description: 'Стандартная ставка 0.05% по акциям + сбор Мосбиржи 0.03% (тейкер); срочный рынок FORTS — льготный сбор ~0.45 ₽.',
  },
  {
    id: 'vtb_pro',
    broker: 'ВТБ',
    tariffName: 'Профессиональный',
    label: 'ВТБ «Профессиональный» (3.5 + 3.0 биржа)',
    commissionBuyBps: 3.5,
    commissionSellBps: 3.5,
    exchangeFeeBps: 3.0,
    futuresContractFeeRub: 0.35,
    monthlyFeeNote: 'Зависит от оборота',
    description: 'Для активных трейдеров: 0.018%–0.045% (взято 0.035%) + биржевой сбор 0.03% (тейкер).',
  },
  {
    id: 'tinvest_trader',
    broker: 'Т-Инвестиции',
    tariffName: 'Трейдер',
    label: 'Т-Инвестиции «Трейдер» (5.0 б.п. all-in)',
    commissionBuyBps: 5.0,
    commissionSellBps: 5.0,
    exchangeFeeBps: 0.0,
    futuresContractFeeRub: 0.9,
    monthlyFeeNote: '390 ₽/мес (при наличии сделок)',
    description: 'Акции 0.05% (биржевой сбор включён); фьючерсы 0.025%–0.04% в зависимости от дневного оборота.',
  },
  {
    id: 'tinvest_premium',
    broker: 'Т-Инвестиции',
    tariffName: 'Премиум',
    label: 'Т-Инвестиции «Премиум» (4.0 б.п. all-in)',
    commissionBuyBps: 4.0,
    commissionSellBps: 4.0,
    exchangeFeeBps: 0.0,
    futuresContractFeeRub: 0.8,
    monthlyFeeNote: 'Подписка T-Premium',
    description: 'Акции 0.04% (биржевой сбор включён); сниженная ставка по срочным контрактам.',
  },
  {
    id: 'tinvest_investor',
    broker: 'Т-Инвестиции',
    tariffName: 'Инвестор',
    label: 'Т-Инвестиции «Инвестор» (30.0 б.п. all-in)',
    commissionBuyBps: 30.0,
    commissionSellBps: 30.0,
    exchangeFeeBps: 0.0,
    futuresContractFeeRub: 3.0,
    monthlyFeeNote: '0 ₽/мес',
    description: 'Базовый розничный тариф: 0.30% (30 б.п.) на покупку и продажу; не подходит для краткосрочных стратегий.',
  },
  {
    id: 'finam_strateg',
    broker: 'Финам',
    tariffName: 'Стратег',
    label: 'Финам «Стратег» (3.5 + 3.0 биржа)',
    commissionBuyBps: 3.5,
    commissionSellBps: 3.5,
    exchangeFeeBps: 3.0,
    futuresContractFeeRub: 0.9,
    monthlyFeeNote: '0 ₽/мес',
    description: 'Акции 0.035% + биржевой сбор тейкера 0.03%; фьючерсы FORTS ~0.90 ₽/контр. + биржевой сбор.',
  },
  {
    id: 'finam_long',
    broker: 'Финам',
    tariffName: 'Долгосрочный портфель',
    label: 'Финам «Долгосрочный» (0% покупка / 0.28% продажа)',
    commissionBuyBps: 0.0,
    commissionSellBps: 28.0,
    exchangeFeeBps: 0.0,
    futuresContractFeeRub: 1.5,
    monthlyFeeNote: '0 ₽/мес',
    description: 'Покупка российских акций 0%, продажа 0.28% (28 б.п., сбор включён).',
  },
];

/** Возвращает тариф брокера по идентификатору или эталонный тариф по умолчанию. */
export function getBrokerTariff(id?: string): BrokerTariffPreset {
  return BROKER_TARIFFS.find((t) => t.id === id) ?? BROKER_TARIFFS[0];
}

/**
 * Рассчитывает полную round-trip комиссию (вход + выход) в базисных пунктах (б.п.)
 * с раздельным учётом одноногих сделок (`SINGLE`), парного арбитража акций (`H7_PAIR`, без сбора FORTS)
 * и базисного арбитража (`H1_FUT_SPREAD`, 1 нога акций + 1 нога FORTS по фактическому номиналу контракта).
 */
export function calcBrokerRoundTripCommissionBps(
  tariff: Pick<BrokerTariffPreset, 'commissionBuyBps' | 'commissionSellBps' | 'exchangeFeeBps' | 'futuresContractFeeRub'>,
  tradeClassOrIsPair: InstrumentTradeClass | boolean,
  options?: {
    contractNotionalRub?: number | null;
    direction?: 'Long' | 'Short' | 'Pair / Spread';
    deviationValue?: number;
    hedgeRatio?: number | null;
  }
): number {
  const tradeClass: InstrumentTradeClass =
    typeof tradeClassOrIsPair === 'boolean'
      ? tradeClassOrIsPair
        ? 'H1_FUT_SPREAD'
        : 'SINGLE'
      : tradeClassOrIsPair;

  const strategyCode =
    tradeClass === 'H1_FUT_SPREAD' ? 'H1' : tradeClass === 'H7_PAIR' ? 'H7' : 'H2';
  const direction =
    options?.direction ?? (tradeClass === 'SINGLE' ? 'Long' : 'Pair / Spread');

  return calcTradeExecutionCosts({
    strategyCode,
    direction,
    deviationValue: options?.deviationValue,
    hedgeRatio: options?.hedgeRatio,
    contractNotionalRub: options?.contractNotionalRub,
    commissionBuyBps: tariff.commissionBuyBps,
    commissionSellBps: tariff.commissionSellBps,
    exchangeFeeBps: tariff.exchangeFeeBps,
    futuresContractFeeRub: tariff.futuresContractFeeRub,
  }).commissionBpsTotal;
}
