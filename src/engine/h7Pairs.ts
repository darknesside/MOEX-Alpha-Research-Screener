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
  { legA: 'GAZP', legB: 'NVTK', kind: 'sector_peers', label: 'Газпром / НОВАТЭК' },
  { legA: 'SNGS', legB: 'ROSN', kind: 'sector_peers', label: 'Сургутнефтегаз / Роснефть' },
  { legA: 'TATN', legB: 'BANE', kind: 'sector_peers', label: 'Татнефть / Башнефть' },
  { legA: 'GMKN', legB: 'RUAL', kind: 'sector_peers', label: 'Норникель / РУСАЛ' },
  { legA: 'ALRS', legB: 'PLZL', kind: 'sector_peers', label: 'АЛРОСА / Полюс' },
  { legA: 'MTLR', legB: 'MAGN', kind: 'sector_peers', label: 'Мечел / ММК' },
  { legA: 'MAGN', legB: 'CHMF', kind: 'sector_peers', label: 'ММК / Северсталь' },
  { legA: 'MGNT', legB: 'LENT', kind: 'sector_peers', label: 'Магнит / Лента' },
  { legA: 'LENT', legB: 'X5', kind: 'sector_peers', label: 'Лента / ИКС 5' },
  { legA: 'OZON', legB: 'X5', kind: 'sector_peers', label: 'Ozon / ИКС 5' },
  { legA: 'YDEX', legB: 'VKCO', kind: 'sector_peers', label: 'Яндекс / ВК' },
  { legA: 'POSI', legB: 'ASTR', kind: 'sector_peers', label: 'Позитив / Астра' },
  { legA: 'MTSS', legB: 'RTKM', kind: 'sector_peers', label: 'МТС / Ростелеком' },
  { legA: 'IRAO', legB: 'HYDR', kind: 'sector_peers', label: 'Интер РАО / РусГидро' },
  { legA: 'UPRO', legB: 'MSNG', kind: 'sector_peers', label: 'Юнипро / Мосэнерго' },
  { legA: 'FLOT', legB: 'AFLT', kind: 'sector_peers', label: 'Совкомфлот / Аэрофлот' },
  { legA: 'PHOR', legB: 'AKRN', kind: 'sector_peers', label: 'ФосАгро / Акрон' },
];

/**
 * Adds ordinary/preferred pairs discovered from the instrument registry.
 * MOEX preferred tickers conventionally append P to the ordinary ticker (e.g. SNGS/SNGSP,
 * RTKM/RTKMP). Only pairs with both registered legs and a stock/preferred type match are added.
 */
export function getH7PairDefinitions(
  instruments: Iterable<{ secid: string; assetType: string; shortName?: string | null }>
): PairDefinition[] {
  const bySecid = new Map(Array.from(instruments, (instrument) => [instrument.secid, instrument]));
  const pairs = new Map(H7_PAIR_DEFINITIONS.map((pair) => [`${pair.legA}|${pair.legB}`, pair]));
  for (const preferred of bySecid.values()) {
    if (preferred.assetType !== 'pref' || !preferred.secid.endsWith('P')) continue;
    const ordinarySecid = preferred.secid.slice(0, -1);
    const ordinary = bySecid.get(ordinarySecid);
    if (!ordinary || ordinary.assetType !== 'stock') continue;
    const key = `${ordinarySecid}|${preferred.secid}`;
    if (!pairs.has(key)) {
      pairs.set(key, {
        legA: ordinarySecid,
        legB: preferred.secid,
        kind: 'ord_pref',
        label: `${ordinary.shortName ?? ordinarySecid} / ${preferred.shortName ?? preferred.secid}`,
      });
    }
  }
  return Array.from(pairs.values());
}