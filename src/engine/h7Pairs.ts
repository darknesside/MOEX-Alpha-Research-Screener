import type { PairUniverseMode } from '../types/quant.ts';

/** Описание торговой пары для стратегии парного арбитража H7. */
export interface PairDefinition {
  legA: string;
  legB: string;
  kind: 'ord_pref' | 'sector_peers';
  label: string;
}

/** Справочник пар ао/ап и фундаментальных отраслевых аналогов на Московской бирже для H7. */
export const H7_PAIR_DEFINITIONS: PairDefinition[] = [
  { legA: 'SBER', legB: 'SBERP', kind: 'ord_pref', label: 'Сбербанк ао / ап' },
  { legA: 'SNGS', legB: 'SNGSP', kind: 'ord_pref', label: 'Сургутнефтегаз ао / ап' },
  { legA: 'BANE', legB: 'BANEP', kind: 'ord_pref', label: 'Башнефть ао / ап' },
  { legA: 'RTKM', legB: 'RTKMP', kind: 'ord_pref', label: 'Ростелеком ао / ап' },
  { legA: 'LKOH', legB: 'ROSN', kind: 'sector_peers', label: 'ЛУКОЙЛ / Роснефть' },
  { legA: 'CHMF', legB: 'NLMK', kind: 'sector_peers', label: 'Северсталь / НЛМК' },
  { legA: 'MAGN', legB: 'NLMK', kind: 'sector_peers', label: 'ММК / НЛМК' },
  { legA: 'TATN', legB: 'ROSN', kind: 'sector_peers', label: 'Татнефть / Роснефть' },
  { legA: 'PLZL', legB: 'SELG', kind: 'sector_peers', label: 'Полюс / Селигдар' },
  { legA: 'OZON', legB: 'YDEX', kind: 'sector_peers', label: 'Ozon / Яндекс' },
];
