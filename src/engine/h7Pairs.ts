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

  // Расширенный исследовательский пул. Это кандидаты для проверки, не
  // утверждение о коинтеграции: каждая пара проходит те же фильтры H7.
  { legA: 'BSPB', legB: 'CBOM', kind: 'sector_peers', label: 'БСПБ / МКБ' },
  { legA: 'AFKS', legB: 'RENI', kind: 'sector_peers', label: 'АФК Система / Ренессанс' },
  { legA: 'GAZP', legB: 'NVTK', kind: 'sector_peers', label: 'Газпром / НОВАТЭК' },
  { legA: 'SNGS', legB: 'TATN', kind: 'sector_peers', label: 'Сургутнефтегаз / Татнефть' },
  { legA: 'CHMF', legB: 'MAGN', kind: 'sector_peers', label: 'Северсталь / ММК' },
  { legA: 'RUAL', legB: 'ENPG', kind: 'sector_peers', label: 'РУСАЛ / Эн+' },
  { legA: 'PLZL', legB: 'UGLD', kind: 'sector_peers', label: 'Полюс / ЮГК' },
  { legA: 'MGNT', legB: 'X5', kind: 'sector_peers', label: 'Магнит / X5' },
  { legA: 'LENT', legB: 'X5', kind: 'sector_peers', label: 'Лента / X5' },
  { legA: 'MTSS', legB: 'RTKM', kind: 'sector_peers', label: 'МТС / Ростелеком' },
  { legA: 'YDEX', legB: 'HEAD', kind: 'sector_peers', label: 'Яндекс / Хэдхантер' },
  { legA: 'POSI', legB: 'ASTR', kind: 'sector_peers', label: 'Позитив / Астра' },
  { legA: 'IRAO', legB: 'UPRO', kind: 'sector_peers', label: 'Интер РАО / Юнипро' },
  { legA: 'HYDR', legB: 'MSNG', kind: 'sector_peers', label: 'РусГидро / Мосэнерго' },
  { legA: 'FLOT', legB: 'NMTP', kind: 'sector_peers', label: 'Совкомфлот / НМТП' },
  { legA: 'PHOR', legB: 'AKRN', kind: 'sector_peers', label: 'ФосАгро / Акрон' },
];
