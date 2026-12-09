/**
 * MOEX TQBR equity-universe discovery.
 *
 * This module intentionally discovers listed equity instruments only. It does not infer
 * sector membership, delisting dates, or historical listing dates from incomplete metadata.
 */
import { fetchAllowlistedJson } from './moexClient.ts';

export interface MoexTqbrEquitySpec {
  secid: string;
  name: string;
  shortName: string;
  assetType: 'stock' | 'pref';
  sector: string;
  currency: string;
  lotSize: number;
  listingStartDate: string;
  isActive: boolean;
  moexEngine: 'stock';
  moexMarket: 'shares';
  moexBoard: 'TQBR';
}

interface MoexTable {
  columns?: string[];
  data?: Array<Array<string | number | null>>;
}

interface MoexSecuritiesResponse {
  securities?: MoexTable;
}

const VALID_SECID = /^[A-Z0-9._-]{1,20}$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const HISTORY_START_DATE = '2022-01-03';

/** Pure parser kept separate from network access so universe rules are unit-testable. */
export function parseMoexTqbrEquities(payload: MoexSecuritiesResponse): MoexTqbrEquitySpec[] {
  const columns = payload.securities?.columns ?? [];
  const rows = payload.securities?.data ?? [];
  const index = new Map(columns.map((column, i) => [column.toUpperCase(), i]));
  const value = (row: Array<string | number | null>, key: string): string => {
    const i = index.get(key);
    return i === undefined || row[i] === null || row[i] === undefined ? '' : String(row[i]).trim();
  };
  const unique = new Map<string, MoexTqbrEquitySpec>();

  for (const row of rows) {
    const secid = value(row, 'SECID').toUpperCase();
    const board = value(row, 'BOARDID').toUpperCase();
    const status = value(row, 'STATUS').toUpperCase();
    const instrumentId = value(row, 'INSTRID').toUpperCase();
    const lotSize = Number(value(row, 'LOTSIZE'));
    if (!VALID_SECID.test(secid) || board !== 'TQBR' || status !== 'A') continue;
    // TQBR may expose non-equity products; EQIN is MOEX's equity-instrument class.
    if (instrumentId && instrumentId !== 'EQIN') continue;
    if (!Number.isInteger(lotSize) || lotSize <= 0) continue;

    const currencyId = value(row, 'CURRENCYID').toUpperCase();
    const secName = value(row, 'SECNAME') || value(row, 'SHORTNAME') || secid;
    const shortName = value(row, 'SHORTNAME') || secid;
    const isPreferred = secid.endsWith('P') || /(?:\\sап\\b|\\-п\\b)/i.test(secName) || /(?:\\sап\\b|\\-п\\b)/i.test(shortName);
    const spec: MoexTqbrEquitySpec = {
      secid,
      name: secName,
      shortName,
      assetType: isPreferred ? 'pref' : 'stock',
      sector: 'Не классифицирован',
      currency: currencyId === 'SUR' || currencyId === 'RUB' || !currencyId ? 'RUB' : currencyId,
      lotSize,
      // MOEX history itself determines the first actual observation; this is only a lower bound.
      listingStartDate: HISTORY_START_DATE,
      isActive: true,
      moexEngine: 'stock',
      moexMarket: 'shares',
      moexBoard: 'TQBR',
    };
    unique.set(secid, spec);
  }
  return Array.from(unique.values()).sort((a, b) => a.secid.localeCompare(b.secid));
}

/** Fetches the active TQBR equity list with ISS pagination; throws on an invalid/empty response. */
export async function discoverMoexTqbrEquities(): Promise<MoexTqbrEquitySpec[]> {
  const discovered = new Map<string, MoexTqbrEquitySpec>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL('https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities.json');
    url.searchParams.set('iss.meta', 'off');
    url.searchParams.set('iss.only', 'securities');
    url.searchParams.set('securities.columns', 'SECID,BOARDID,SHORTNAME,SECNAME,LOTSIZE,STATUS,CURRENCYID,INSTRID');
    url.searchParams.set('start', String(page * PAGE_SIZE));
    const payload = await fetchAllowlistedJson<MoexSecuritiesResponse>(url.toString(), 15000);
    const rows = payload.securities?.data ?? [];
    if (!payload.securities?.columns || rows.length === 0) {
      if (page === 0) throw new Error('MOEX ISS returned no TQBR securities table');
      break;
    }
    for (const spec of parseMoexTqbrEquities(payload)) discovered.set(spec.secid, spec);
    if (rows.length < PAGE_SIZE) break;
  }
  if (discovered.size === 0) throw new Error('MOEX ISS returned no active TQBR equity instruments');
  return Array.from(discovered.values()).sort((a, b) => a.secid.localeCompare(b.secid));
}
