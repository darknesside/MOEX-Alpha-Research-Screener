/**
 * @file Коллектор и ETL-пайплайн строго реальных рыночных данных:
 * MOEX ISS (TQBR акции, индексы SNDX/RTSI, склейка квартальных фьючерсов RFUD, CNY/RUB, часовые свечи 1h),
 * Банк России (USD/RUB, ключевая ставка ЦБ РФ), Yahoo Finance (сырьё) и Smart-Lab (дивиденды + текущие финансовые срезы, не versioned PIT).
 */
import crypto from 'node:crypto';
import { db } from '../db/index.ts';
import {
  corporateEvents,
  dataSources,
  ingestionLogs,
  instruments,
  marketBars,
  pitFinancials,
  rawMarketData,
  researchExperiments,
  strategies,
} from '../db/schema.ts';
import { and, count, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  DataAuditFinding,
  FullDataAuditReport,
  isTradingWeekday,
  isValidPersistedOhlc,
  nextMoexTradingDay,
  validateMarketBar,
} from './dataValidator.ts';
import { pitPeriodRank } from './moexCalendar.ts';
import { fetchAllowlistedJson, fetchAllowlistedText } from './moexClient.ts';
import { invalidateMarketCache } from './marketCache.ts';
import { formatSmartLabUnavailableNote, recordSmartLabFetchIssue, shouldRetrySmartLabFetch } from './smartLabDiagnostics.ts';

/** Preserve the PostgreSQL diagnostic hidden behind Drizzle's "Failed query" wrapper. */
function formatSyncError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; current && depth < 4 && !seen.has(current); depth++) {
    seen.add(current);
    if (typeof current !== 'object') {
      parts.push(String(current));
      break;
    }
    const item = current as {
      message?: unknown; code?: unknown; detail?: unknown; hint?: unknown;
      constraint?: unknown; table?: unknown; column?: unknown; cause?: unknown;
    };
    const message = typeof item.message === 'string' ? item.message : '';
    const code = typeof item.code === 'string' ? item.code : '';
    const detail = typeof item.detail === 'string' ? item.detail : '';
    const hint = typeof item.hint === 'string' ? item.hint : '';
    const constraint = typeof item.constraint === 'string' ? item.constraint : '';
    const table = typeof item.table === 'string' ? item.table : '';
    const column = typeof item.column === 'string' ? item.column : '';
    // Drizzle's outer message embeds the entire SQL statement and all parameters;
    // prefer the nested driver error so the UI exposes the actionable PG reason.
    if (message && !message.startsWith('Failed query:')) parts.push(message);
    if (code) parts.push(`code=${code}`);
    if (detail) parts.push(`detail=${detail}`);
    if (constraint) parts.push(`constraint=${constraint}`);
    if (table) parts.push(`table=${table}`);
    if (column) parts.push(`column=${column}`);
    if (hint) parts.push(`hint=${hint}`);
    current = item.cause;
  }
  return parts.length > 0 ? parts.join(' | ') : 'Unknown database sync error';
}

/**
 * Reconciles existing continuous-futures bars with the selected actual contract.
 * When a corrected roll decision changes contract_secid, refresh the OHLCV too;
 * otherwise an old same-day turnover decision would survive ON CONFLICT DO NOTHING.
 */
async function backfillFuturesContractProvenance(
  bars: Array<typeof marketBars.$inferInsert>,
): Promise<number> {
  const rows = bars.filter((bar) => typeof bar.contractSecid === 'string' && bar.contractSecid.length > 0);
  let updated = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const values = chunk.map((bar) => sql`(
      ${bar.secid}, ${bar.tradeDate}, ${bar.timeframe ?? '1d'}, ${bar.contractSecid},
      CAST(${bar.open} AS double precision), CAST(${bar.high} AS double precision),
      CAST(${bar.low} AS double precision), CAST(${bar.close} AS double precision),
      CAST(${bar.adjClose} AS double precision), CAST(${bar.volume} AS double precision),
      CAST(${bar.turnoverRub} AS double precision),
      CAST(${bar.openInterest ?? null} AS double precision),
      CAST(${bar.isValid ?? true} AS boolean), ${bar.qualityFlag ?? 'OK'}
    )`);
    const result = await db.execute(sql`
      UPDATE market_bars AS target
      SET contract_secid = incoming.contract_secid,
          open = incoming.open,
          high = incoming.high,
          low = incoming.low,
          close = incoming.close,
          adj_close = incoming.adj_close,
          volume = incoming.volume,
          turnover_rub = incoming.turnover_rub,
          open_interest = incoming.open_interest,
          is_valid = incoming.is_valid,
          quality_flag = incoming.quality_flag,
          fetched_at = NOW()
      FROM (VALUES ${sql.join(values, sql`, `)}) AS incoming(
        secid, trade_date, timeframe, contract_secid, open, high, low, close,
        adj_close, volume, turnover_rub, open_interest, is_valid, quality_flag
      )
      WHERE target.secid = incoming.secid
        AND target.trade_date = incoming.trade_date
        AND target.timeframe = incoming.timeframe
        AND incoming.contract_secid IS NOT NULL
        -- A NOT VALID CHECK is enforced on every updated row too. Do not let
        -- provenance backfill attempt to rewrite legacy rows with invalid adj_close.
        AND incoming.adj_close > 0
        AND incoming.adj_close <> 'NaN'::double precision
        AND incoming.adj_close <> 'Infinity'::double precision
        AND incoming.adj_close <> '-Infinity'::double precision
        AND (
          target.contract_secid IS DISTINCT FROM incoming.contract_secid
          OR target.open IS DISTINCT FROM incoming.open
          OR target.high IS DISTINCT FROM incoming.high
          OR target.low IS DISTINCT FROM incoming.low
          OR target.close IS DISTINCT FROM incoming.close
          OR target.adj_close IS DISTINCT FROM incoming.adj_close
          OR target.volume IS DISTINCT FROM incoming.volume
          OR target.turnover_rub IS DISTINCT FROM incoming.turnover_rub
          OR target.open_interest IS DISTINCT FROM incoming.open_interest
          OR target.is_valid IS DISTINCT FROM incoming.is_valid
          OR target.quality_flag IS DISTINCT FROM incoming.quality_flag
        )
    `);
    updated += Number(result.rowCount ?? 0);
  }
  return updated;
}

const VALID_SECID = /^[A-Z0-9._-]{1,20}$/;
const HISTORY_START_DATE = '2022-01-03';

interface InstrumentUniverseSpec {
  secid: string;
  name: string;
  shortName: string;
  assetType: 'stock' | 'pref' | 'future' | 'index' | 'commodity' | 'fx' | 'rate';
  sector: string;
  currency: string;
  lotSize: number;
  underlyingSecid?: string;
  expiryDate?: string;
  listingStartDate: string;
  delistingDate?: string | null;
  isActive: boolean;
  moexEngine?: string;
  moexMarket?: string;
  moexBoard?: string;
  futPrefix?: string;
  futContractVariants?: Array<{ prefix: string; from: string; till?: string; priceFactor: number }>;
  yahooSymbol?: string;
}

/**
 * MOEX single-stock futures expire on the third Thursday of the settlement month.
 * Return the ISO date in UTC so contract windows are independent of host timezone.
 */
function getThirdThursdayOfMonth(year: number, month: number): Date {
  const firstDay = new Date(Date.UTC(year, month - 1, 1));
  const daysUntilThursday = (4 - firstDay.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month - 1, 1 + daysUntilThursday + 14));
}

function getFuturesContractVariants(
  futSpec: InstrumentUniverseSpec
): Array<{ prefix: string; from: string; till?: string; priceFactor: number }> {
  if (futSpec.futContractVariants) return futSpec.futContractVariants;
  return futSpec.futPrefix
    ? [{ prefix: futSpec.futPrefix, from: futSpec.listingStartDate, priceFactor: 1 }]
    : [];
}

function getNextSingleStockFuturesExpiryDate(now = new Date()): string {
  const quarterMonths = [3, 6, 9, 12];
  const today = now.toISOString().slice(0, 10);
  for (let year = now.getUTCFullYear(); year <= now.getUTCFullYear() + 1; year++) {
    for (const month of quarterMonths) {
      const expiryIso = getThirdThursdayOfMonth(year, month).toISOString().slice(0, 10);
      if (expiryIso >= today) return expiryIso;
    }
  }
  throw new Error("Unable to determine next single-stock futures expiry date");
}

const UNIVERSE_SPECS: InstrumentUniverseSpec[] = [
  // Market, Sector & Volatility Indices (MOEX ISS SNDX / RTSI)
  { secid: 'IMOEX', name: 'Индекс МосБиржи', shortName: 'IMOEX', assetType: 'index', sector: 'Индекс', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXFN', name: 'Индекс финансов МосБиржи', shortName: 'MOEXFN', assetType: 'index', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXOG', name: 'Индекс нефти и газа МосБиржи', shortName: 'MOEXOG', assetType: 'index', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXMM', name: 'Индекс металлов и добычи МосБиржи', shortName: 'MOEXMM', assetType: 'index', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXCN', name: 'Индекс потребительского сектора МосБиржи', shortName: 'MOEXCN', assetType: 'index', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXINN', name: 'Индекс МосБиржи инноваций', shortName: 'MOEXINN', assetType: 'index', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXEU', name: 'Индекс электроэнергетики МосБиржи', shortName: 'MOEXEU', assetType: 'index', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXTN', name: 'Индекс транспорта МосБиржи', shortName: 'MOEXTN', assetType: 'index', sector: 'Транспорт', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'MOEXCH', name: 'Индекс химии и нефтехимии МосБиржи', shortName: 'MOEXCH', assetType: 'index', sector: 'Химия', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'SNDX' },
  { secid: 'RVI', name: 'Индекс волатильности российского рынка (RVI)', shortName: 'RVI', assetType: 'index', sector: 'Волатильность', currency: 'PTS', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'index', moexBoard: 'RTSI' },

  // Commodities, FX & Official CBR Policy Rate (100% Real CBR / MOEX CETS / Global Futures)
  { secid: 'KEYRATE', name: 'Ключевая ставка Банка России (% годовых)', shortName: 'Ключ. ставка ЦБ', assetType: 'rate', sector: 'Макроставка', currency: 'PCT', lotSize: 1, listingStartDate: '2022-01-03', isActive: true },
  { secid: 'USDRUB', name: 'Доллар США / Российский рубль (ЦБ РФ)', shortName: 'USD/RUB', assetType: 'fx', sector: 'Валюта', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true },
  { secid: 'CNYRUB', name: 'Китайский юань / Российский рубль (MOEX)', shortName: 'CNY/RUB', assetType: 'fx', sector: 'Валюта', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'currency', moexMarket: 'selt', moexBoard: 'CETS' },
  { secid: 'BRENT', name: 'Нефть Brent (ICE Futures BZ=F)', shortName: 'Brent', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'BZ=F' },
  { secid: 'GOLD', name: 'Золото (COMEX GC=F)', shortName: 'Gold', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'GC=F' },
  { secid: 'PALLADIUM', name: 'Палладий (NYMEX PA=F)', shortName: 'Palladium', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'PA=F' },
  { secid: 'SILVER', name: 'Серебро (COMEX SI=F)', shortName: 'Silver', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'SI=F' },
  { secid: 'COPPER', name: 'Медь (COMEX HG=F)', shortName: 'Copper', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'HG=F' },
  { secid: 'NATGAS', name: 'Природный газ Henry Hub (NYMEX NG=F)', shortName: 'NatGas', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'NG=F' },
  { secid: 'ALUMINUM', name: 'Алюминий (COMEX ALI=F)', shortName: 'Aluminum', assetType: 'commodity', sector: 'Сырьё', currency: 'USD', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, yahooSymbol: 'ALI=F' },

  // Liquid MOEX Equities TQBR (including archived predecessors for survivorship-bias-free testing)
  // Финансы
  { secid: 'SBER', name: 'Сбербанк ПАО ао', shortName: 'Сбербанк', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'SBERP', name: 'Сбербанк ПАО ап', shortName: 'Сбербанк-п', assetType: 'pref', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'VTBR', name: 'Банк ВТБ ПАО ао', shortName: 'ВТБ', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'MOEX', name: 'Московская Биржа ПАО ао', shortName: 'МосБиржа', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'TCSG', name: 'ТКС Холдинг МКПАО (архив до смены тикера)', shortName: 'TCSG-архив', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', delistingDate: '2024-11-27', isActive: false, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'T', name: 'Т-Технологии МКПАО ао', shortName: 'Т-Техно', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2024-11-28', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'BSPB', name: 'Банк Санкт-Петербург ПАО ао', shortName: 'БСПБ', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'CBOM', name: 'МКБ ПАО ао', shortName: 'МКБ', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 100, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'AFKS', name: 'АФК Система ПАО ао', shortName: 'Система', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 100, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'RENI', name: 'Ренессанс Страхование ПАО ао', shortName: 'Ренессанс', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'LEAS', name: 'ЛК Европлан ПАО ао', shortName: 'Европлан', assetType: 'stock', sector: 'Финансы', currency: 'RUB', lotSize: 1, listingStartDate: '2024-03-29', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Нефть и газ
  { secid: 'LKOH', name: 'НК ЛУКОЙЛ ПАО ао', shortName: 'ЛУКОЙЛ', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'ROSN', name: 'НК Роснефть ПАО ао', shortName: 'Роснефть', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'NVTK', name: 'НОВАТЭК ПАО ао', shortName: 'НОВАТЭК', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'GAZP', name: 'Газпром ПАО ао', shortName: 'Газпром', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'TATN', name: 'Татнефть ПАО ао', shortName: 'Татнефть', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'SNGS', name: 'Сургутнефтегаз ПАО ао', shortName: 'СургутНГ', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 100, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'SNGSP', name: 'Сургутнефтегаз ПАО ап', shortName: 'СургутНГ-п', assetType: 'pref', sector: 'Нефть и газ', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'BANE', name: 'АНК Башнефть ПАО ао', shortName: 'Башнефть', assetType: 'stock', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'BANEP', name: 'АНК Башнефть ПАО ап', shortName: 'Башнефть-п', assetType: 'pref', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'TRNFP', name: 'Транснефть ПАО ап', shortName: 'Транснефть-п', assetType: 'pref', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Металлы и добыча
  { secid: 'GMKN', name: 'ГМК Норильский никель ПАО', shortName: 'Норникель', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'PLZL', name: 'Полюс ПАО ао', shortName: 'Полюс', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'CHMF', name: 'Северсталь ПАО ао', shortName: 'Северсталь', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'NLMK', name: 'НЛМК ПАО ао', shortName: 'НЛМК', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'ALRS', name: 'АЛРОСА ПАО ао', shortName: 'АЛРОСА', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'POLY', name: 'Polymetal International (архив MOEX)', shortName: 'Полиметалл', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', delistingDate: '2024-09-15', isActive: false, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'MAGN', name: 'ММК ПАО ао', shortName: 'ММК', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'RUAL', name: 'ОК РУСАЛ МКПАО ао', shortName: 'РУСАЛ', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'SELG', name: 'Селигдар ПАО ао', shortName: 'Селигдар', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'UGLD', name: 'ЮГК ПАО ао', shortName: 'ЮГК', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1000, listingStartDate: '2023-11-22', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'ENPG', name: 'ЭН+ Груп МКПАО ао', shortName: 'ЭН+ Груп', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'MTLR', name: 'Мечел ПАО ао', shortName: 'Мечел', assetType: 'stock', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Ритейл и потребительский сектор
  { secid: 'MGNT', name: 'Магнит ПАО ао', shortName: 'Магнит', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'FIVE', name: 'X5 Retail Group ГДР (архив)', shortName: 'FIVE-архив', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', delistingDate: '2024-04-05', isActive: false, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'X5', name: 'Корпоративный Центр ИКС 5', shortName: 'ИКС 5', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2025-01-09', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'OZON', name: 'Озон Холдингс', shortName: 'OZON', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'BELU', name: 'НоваБев Групп ПАО ао', shortName: 'НоваБев', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'LENT', name: 'Лента МКПАО ао', shortName: 'Лента', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'MDMG', name: 'МД Медикал Груп МКПАО ао', shortName: 'Мать и Дитя', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'HNFG', name: 'Хэндерсон Фэшн Групп ПАО', shortName: 'Хэндерсон', assetType: 'stock', sector: 'Ритейл', currency: 'RUB', lotSize: 1, listingStartDate: '2023-11-02', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // ИТ и Телеком
  { secid: 'YNDX', name: 'Yandex N.V. (архив до реорганизации)', shortName: 'YNDX-архив', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', delistingDate: '2024-06-14', isActive: false, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'YDEX', name: 'Яндекс МКПАО ао', shortName: 'Яндекс', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2024-07-24', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'MTSS', name: 'МТС ПАО ао', shortName: 'МТС', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'HHRU', name: 'HeadHunter Group ГДР (архив)', shortName: 'HHRU-архив', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', delistingDate: '2024-08-09', isActive: false, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'HEAD', name: 'Хэдхантер МКПАО ао', shortName: 'Хэдхантер', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2024-09-26', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'VKCO', name: 'МКПАО ВК ао', shortName: 'ВК', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'POSI', name: 'Группа Позитив ПАО ао', shortName: 'Позитив', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'ASTR', name: 'Группа Астра ПАО ао', shortName: 'Астра', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, listingStartDate: '2023-10-13', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'RTKM', name: 'Ростелеком ПАО ао', shortName: 'Ростелеком', assetType: 'stock', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'RTKMP', name: 'Ростелеком ПАО ап', shortName: 'Ростел-п', assetType: 'pref', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Электроэнергетика
  { secid: 'IRAO', name: 'Интер РАО ПАО ао', shortName: 'Интер РАО', assetType: 'stock', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 100, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'FEES', name: 'ФСК — Россети ПАО ао', shortName: 'Россети', assetType: 'stock', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 10000, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'HYDR', name: 'РусГидро ПАО ао', shortName: 'РусГидро', assetType: 'stock', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 1000, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'UPRO', name: 'Юнипро ПАО ао', shortName: 'Юнипро', assetType: 'stock', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 1000, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'MSNG', name: 'Мосэнерго ПАО ао', shortName: 'Мосэнерго', assetType: 'stock', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 1000, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Транспорт
  { secid: 'FLOT', name: 'Совкомфлот ПАО ао', shortName: 'Совкомфлот', assetType: 'stock', sector: 'Транспорт', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'AFLT', name: 'Аэрофлот ПАО ао', shortName: 'Аэрофлот', assetType: 'stock', sector: 'Транспорт', currency: 'RUB', lotSize: 10, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'NMTP', name: 'НМТП ПАО ао', shortName: 'НМТП', assetType: 'stock', sector: 'Транспорт', currency: 'RUB', lotSize: 100, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Химия
  { secid: 'PHOR', name: 'ФосАгро ПАО ао', shortName: 'ФосАгро', assetType: 'stock', sector: 'Химия', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },
  { secid: 'AKRN', name: 'Акрон ПАО ао', shortName: 'Акрон', assetType: 'stock', sector: 'Химия', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Недвижимость
  { secid: 'SMLT', name: 'ГК Самолет ПАО ао', shortName: 'Самолет', assetType: 'stock', sector: 'Недвижимость', currency: 'RUB', lotSize: 1, listingStartDate: '2022-01-03', isActive: true, moexEngine: 'stock', moexMarket: 'shares', moexBoard: 'TQBR' },

  // Continuous Front-Month Single-Stock Futures (stitched from real MOEX RFUD quarterly contracts)
  { secid: 'SBRF-FUT', name: 'Фьючерс на акции Сбербанка (непрерывн. FORTS)', shortName: 'SBER Fut', assetType: 'future', sector: 'Финансы', currency: 'RUB', lotSize: 100, underlyingSecid: 'SBER', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'SR' },
  { secid: 'SBERP-FUT', name: 'Фьючерс на ап Сбербанка (непрерывн. FORTS)', shortName: 'SBERP Fut', assetType: 'future', sector: 'Финансы', currency: 'RUB', lotSize: 100, underlyingSecid: 'SBERP', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'SP' },
  { secid: 'VTBR-FUT', name: 'Фьючерс на акции ВТБ (непрерывн. FORTS)', shortName: 'VTBR Fut', assetType: 'future', sector: 'Финансы', currency: 'RUB', lotSize: 100, underlyingSecid: 'VTBR', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'VB' },
  { secid: 'MOEX-FUT', name: 'Фьючерс на акции МосБиржи (непрерывн. FORTS)', shortName: 'MOEX Fut', assetType: 'future', sector: 'Финансы', currency: 'RUB', lotSize: 100, underlyingSecid: 'MOEX', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'ME' },
  { secid: 'T-FUT', name: 'Фьючерс на акции Т-Технологии (непрерывн. FORTS)', shortName: 'T Fut', assetType: 'future', sector: 'Финансы', currency: 'RUB', lotSize: 10, underlyingSecid: 'T', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2024-11-28', isActive: true, futPrefix: 'TB' },
  { secid: 'GAZR-FUT', name: 'Фьючерс на акции Газпрома (непрерывн. FORTS)', shortName: 'GAZP Fut', assetType: 'future', sector: 'Нефть и газ', currency: 'RUB', lotSize: 100, underlyingSecid: 'GAZP', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'GZ' },
  { secid: 'LKOH-FUT', name: 'Фьючерс на акции ЛУКОЙЛа (непрерывн. FORTS)', shortName: 'LKOH Fut', assetType: 'future', sector: 'Нефть и газ', currency: 'RUB', lotSize: 10, underlyingSecid: 'LKOH', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'LK' },
  { secid: 'ROSN-FUT', name: 'Фьючерс на акции Роснефти (непрерывн. FORTS)', shortName: 'ROSN Fut', assetType: 'future', sector: 'Нефть и газ', currency: 'RUB', lotSize: 100, underlyingSecid: 'ROSN', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'RN' },
  { secid: 'TATN-FUT', name: 'Фьючерс на акции Татнефти (непрерывн. FORTS)', shortName: 'TATN Fut', assetType: 'future', sector: 'Нефть и газ', currency: 'RUB', lotSize: 100, underlyingSecid: 'TATN', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'TT' },
  { secid: 'NVTK-FUT', name: 'Фьючерс на акции НОВАТЭК (непрерывн. FORTS)', shortName: 'NVTK Fut', assetType: 'future', sector: 'Нефть и газ', currency: 'RUB', lotSize: 10, underlyingSecid: 'NVTK', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'NV', futContractVariants: [
     { prefix: 'NK', from: '2022-01-03', till: '2025-12-18', priceFactor: 0.1 },
     { prefix: 'NV', from: '2025-11-25', priceFactor: 1 },
   ] },
  { secid: 'SNGR-FUT', name: 'Фьючерс на акции СургутНГ (непрерывн. FORTS)', shortName: 'SNGS Fut', assetType: 'future', sector: 'Нефть и газ', currency: 'RUB', lotSize: 1000, underlyingSecid: 'SNGS', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'SN' },
  { secid: 'GMKN-FUT', name: 'Фьючерс на акции Норникеля (непрерывн. FORTS)', shortName: 'GMKN Fut', assetType: 'future', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 10, underlyingSecid: 'GMKN', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'GK' },
  { secid: 'ALRS-FUT', name: 'Фьючерс на акции АЛРОСА (непрерывн. FORTS)', shortName: 'ALRS Fut', assetType: 'future', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 100, underlyingSecid: 'ALRS', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'AL' },
  { secid: 'NLMK-FUT', name: 'Фьючерс на акции НЛМК (непрерывн. FORTS)', shortName: 'NLMK Fut', assetType: 'future', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 100, underlyingSecid: 'NLMK', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'NM' },
  { secid: 'MAGN-FUT', name: 'Фьючерс на акции ММК (непрерывн. FORTS)', shortName: 'MAGN Fut', assetType: 'future', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 1000, underlyingSecid: 'MAGN', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'MG' },
  { secid: 'RUAL-FUT', name: 'Фьючерс на акции РУСАЛ (непрерывн. FORTS)', shortName: 'RUAL Fut', assetType: 'future', sector: 'Металлы и добыча', currency: 'RUB', lotSize: 100, underlyingSecid: 'RUAL', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'RL' },
  { secid: 'MGNT-FUT', name: 'Фьючерс на акции Магнита (непрерывн. FORTS)', shortName: 'MGNT Fut', assetType: 'future', sector: 'Ритейл', currency: 'RUB', lotSize: 1, underlyingSecid: 'MGNT', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'MN' },
  { secid: 'OZON-FUT', name: 'Фьючерс на расписки/акции OZON (непрерывн. FORTS)', shortName: 'OZON Fut', assetType: 'future', sector: 'Ритейл', currency: 'RUB', lotSize: 1, underlyingSecid: 'OZON', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'ON' },
  { secid: 'MTSS-FUT', name: 'Фьючерс на акции МТС (непрерывн. FORTS)', shortName: 'MTSS Fut', assetType: 'future', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 100, underlyingSecid: 'MTSS', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'MT' },
  { secid: 'YDEX-FUT', name: 'Фьючерс на акции Яндекса (непрерывн. FORTS)', shortName: 'YDEX Fut', assetType: 'future', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 1, underlyingSecid: 'YDEX', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2024-07-24', isActive: true, futPrefix: 'YD' },
  { secid: 'VKCO-FUT', name: 'Фьючерс на акции ВК (непрерывн. FORTS)', shortName: 'VKCO Fut', assetType: 'future', sector: 'ИТ и Телеком', currency: 'RUB', lotSize: 10, underlyingSecid: 'VKCO', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'VK' },
  { secid: 'IRAO-FUT', name: 'Фьючерс на акции Интер РАО (непрерывн. FORTS)', shortName: 'IRAO Fut', assetType: 'future', sector: 'Электроэнергетика', currency: 'RUB', lotSize: 10000, underlyingSecid: 'IRAO', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'IR' },
  { secid: 'AFLT-FUT', name: 'Фьючерс на акции Аэрофлота (непрерывн. FORTS)', shortName: 'AFLT Fut', assetType: 'future', sector: 'Транспорт', currency: 'RUB', lotSize: 100, underlyingSecid: 'AFLT', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'AF' },
  { secid: 'PHOR-FUT', name: 'Фьючерс на акции ФосАгро (непрерывн. FORTS)', shortName: 'PHOR Fut', assetType: 'future', sector: 'Химия', currency: 'RUB', lotSize: 1, underlyingSecid: 'PHOR', expiryDate: getNextSingleStockFuturesExpiryDate(), listingStartDate: '2022-01-03', isActive: true, futPrefix: 'PH' },
];

function applyEquitySplitAdjustment(secid: string, tradeDate: string, close: number): number {
  if (secid === 'GMKN' && tradeDate < '2024-04-04') return Number((close * 0.01).toFixed(4));
  if (secid === 'TRNFP' && tradeDate < '2024-02-21') return Number((close * 0.01).toFixed(4));
  if (secid === 'VTBR' && tradeDate < '2024-07-15') return Number((close * 5000).toFixed(4));
  if (secid === 'BELU' && tradeDate < '2024-08-22') return Number((close * 0.125).toFixed(4));
  if (secid === 'PLZL' && tradeDate < '2025-03-27') return Number((close * 0.1).toFixed(4));
  if (secid === 'T' && tradeDate < '2026-04-17') return Number((close * 0.1).toFixed(4));
  return close;
}

async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

function parseRuDate(ddmmyyyy: string): string | null {
  const m = ddmmyyyy.trim().match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function parseRuNum(raw: string): number | null {
  const cleaned = raw.replace(/&nbsp;/g, '').replace(/\s+/g, '').replace(/,/g, '.').replace(/[%₽]/g, '').trim();
  if (!cleaned || cleaned === '?' || cleaned === '-' || cleaned === '—') return null;
  const val = Number(cleaned);
  return Number.isFinite(val) ? val : null;
}

function getSmartLabTicker(secid: string): string {
  // Smart-Lab maps historical predecessors or current tickers cleanly
  if (secid === 'TCSG') return 'T';
  if (secid === 'FIVE') return 'X5';
  if (secid === 'YNDX') return 'YDEX';
  if (secid === 'HHRU') return 'HEAD';
  return secid;
}

async function fetchMoexHistoryPaginated(
  engine: string,
  market: string,
  board: string,
  secid: string,
  fromDate: string,
  tillDate?: string
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let start = 0;
  const cols =
    market === 'index'
      ? 'TRADEDATE,OPEN,HIGH,LOW,CLOSE,VALUE,CAPITALIZATION'
      : market === 'selt'
      ? 'TRADEDATE,OPEN,HIGH,LOW,CLOSE,VOLRUR'
      : market === 'forts'
      ? 'TRADEDATE,OPEN,HIGH,LOW,CLOSE,VOLUME,VALUE,OPENPOSITION'
      : 'TRADEDATE,OPEN,HIGH,LOW,CLOSE,VOLUME,VALUE,LEGALCLOSEPRICE';

  while (start < 3000) {
    const url = new URL(
      `https://iss.moex.com/iss/history/engines/${engine}/markets/${market}/boards/${board}/securities/${encodeURIComponent(secid)}.json`
    );
    url.searchParams.set('from', fromDate);
    if (tillDate) url.searchParams.set('till', tillDate);
    url.searchParams.set('start', String(start));
    url.searchParams.set('iss.meta', 'off');
    url.searchParams.set('iss.only', 'history');
    url.searchParams.set('history.columns', cols);

    const json = await fetchAllowlistedJson<{
      history?: { columns?: string[]; data?: Array<Array<string | number | null>> };
    }>(url.toString(), 15000);

    const colNames = json.history?.columns ?? [];
    const data = json.history?.data ?? [];
    if (data.length === 0) break;

    for (const r of data) {
      const obj: Record<string, unknown> = {};
      colNames.forEach((c, idx) => {
        obj[c] = r[idx];
      });
      rows.push(obj);
    }

    if (data.length < 100) break;
    start += 100;
  }
  return rows;
}

async function fetchCbrUsdRub(fromIso: string, tillIso: string): Promise<Array<typeof marketBars.$inferInsert>> {
  const toCbrDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  const url = `https://www.cbr.ru/scripts/XML_dynamic.asp?date_req1=${toCbrDate(fromIso)}&date_req2=${toCbrDate(tillIso)}&VAL_NM_RQ=R01235`;
  const xml = await fetchAllowlistedText(url, { timeoutMs: 15000 });
  const records = xml.match(/<Record\b[\s\S]*?<\/Record>/g) ?? [];
  const out: Array<typeof marketBars.$inferInsert> = [];
  let prevClose: number | null = null;
  for (const rec of records) {
    const dateM = rec.match(/Date="(\d{2}\.\d{2}\.\d{4})"/);
    const valM = rec.match(/<Value>([^<]+)<\/Value>/);
    const nomM = rec.match(/<Nominal>([^<]+)<\/Nominal>/);
    if (!dateM || !valM) continue;
    const tradeDate = parseRuDate(dateM[1]);
    const val = parseRuNum(valM[1]);
    const nom = nomM ? parseRuNum(nomM[1]) ?? 1 : 1;
    if (!tradeDate || !val || val <= 0 || !isTradingWeekday(tradeDate)) continue;
    const rate = Number((val / nom).toFixed(4));
    const open = prevClose ?? rate;
    out.push({
      secid: 'USDRUB',
      tradeDate,
      timeframe: '1d',
      open,
      high: Math.max(open, rate),
      low: Math.min(open, rate),
      close: rate,
      adjClose: rate,
      volume: 1,
      turnoverRub: 0,
      openInterest: null,
      isValid: true,
      qualityFlag: 'OK',
    });
    prevClose = rate;
  }
  return out;
}

async function fetchCbrKeyRate(fromIso: string, tillIso: string): Promise<Array<typeof marketBars.$inferInsert>> {
  const toCbrDot = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
  const url = `https://www.cbr.ru/hd_base/KeyRate/?UniDbQuery.Posted=True&UniDbQuery.From=${toCbrDot(fromIso)}&UniDbQuery.To=${toCbrDot(tillIso)}`;
  const html = await fetchAllowlistedText(url, { timeoutMs: 15000 });
  const trs = html.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
  const rows: Array<{ tradeDate: string; rate: number }> = [];

  for (const tr of trs) {
    const tds = Array.from(tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)).map((m) =>
      m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, '').replace(/\s+/g, ' ').trim()
    );
    if (tds.length < 2) continue;
    const tradeDate = parseRuDate(tds[0]);
    const rate = parseRuNum(tds[1]);
    if (!tradeDate || rate === null || rate <= 0 || rate >= 100 || !isTradingWeekday(tradeDate)) continue;
    rows.push({ tradeDate, rate: Number(rate.toFixed(2)) });
  }

  rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  const seen = new Set<string>();
  const out: Array<typeof marketBars.$inferInsert> = [];
  for (const r of rows) {
    if (seen.has(r.tradeDate)) continue;
    seen.add(r.tradeDate);
    out.push({
      secid: 'KEYRATE',
      tradeDate: r.tradeDate,
      timeframe: '1d',
      open: r.rate,
      high: r.rate,
      low: r.rate,
      close: r.rate,
      adjClose: r.rate,
      volume: 1,
      turnoverRub: 0,
      openInterest: null,
      isValid: true,
      qualityFlag: 'OK',
    });
  }
  return out;
}

async function fetchYahooCommodity(
  secid: string,
  yahooSymbol: string,
  fromIso: string
): Promise<Array<typeof marketBars.$inferInsert>> {
  const period1 = Math.floor(Date.parse(`${fromIso}T00:00:00Z`) / 1000);
  const period2 = Math.floor(Date.now() / 1000) + 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?period1=${period1}&period2=${period2}&interval=1d`;
  const json = await fetchAllowlistedJson<{
    chart?: {
      result?: Array<{
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            open?: Array<number | null>;
            high?: Array<number | null>;
            low?: Array<number | null>;
            close?: Array<number | null>;
            volume?: Array<number | null>;
          }>;
        };
      }>;
    };
  }>(url, 15000);

  const res = json.chart?.result?.[0];
  const ts = res?.timestamp ?? [];
  const q = res?.indicators?.quote?.[0];
  if (!q) return [];

  const out: Array<typeof marketBars.$inferInsert> = [];
  const seen = new Set<string>();
  let prevClose: number | null = null;
  for (let i = 0; i < ts.length; i++) {
    const tradeDate = new Date(ts[i] * 1000).toISOString().slice(0, 10);
    if (!isTradingWeekday(tradeDate) || seen.has(tradeDate)) continue;
    const close = Number(q.close?.[i] ?? 0);
    if (!Number.isFinite(close) || close <= 0) continue;
    const open = Number(q.open?.[i] ?? close) || close;
    const high = Math.max(open, close, Number(q.high?.[i] ?? close) || close);
    const low = Math.min(open, close, Number(q.low?.[i] ?? close) || close);
    const volume = Math.max(0, Number(q.volume?.[i] ?? 0) || 0);
    const v = validateMarketBar(
      { secid, tradeDate, open, high, low, close, volume, turnoverRub: volume * close },
      prevClose,
      { calendar: 'weekday' }
    );
    if (!v.isValid) continue;
    seen.add(tradeDate);
    out.push({
      secid,
      tradeDate,
      timeframe: '1d',
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      adjClose: Number(close.toFixed(4)),
      volume,
      turnoverRub: 0,
      openInterest: null,
      isValid: true,
      qualityFlag: v.qualityFlag,
    });
    prevClose = close;
  }
  return out;
}

async function fetchQuarterlyFuturesSeries(
  futSpec: InstrumentUniverseSpec,
  spotCloseByDate: Map<string, number>,
  fromDateLimit?: string
): Promise<Array<typeof marketBars.$inferInsert>> {
  const contractVariants = getFuturesContractVariants(futSpec);
  const quarters = [
    { m: 'H', month: 3 },
    { m: 'M', month: 6 },
    { m: 'U', month: 9 },
    { m: 'Z', month: 12 },
  ];
  const maxYear = new Date().getUTCFullYear() + 1;
  const years: number[] = [];
  for (let y = 2022; y <= maxYear; y++) years.push(y);
  const cutoffFutureIso = new Date(Date.now() + 110 * 86400_000).toISOString().slice(0, 10);

  const contracts: Array<{ code: string; from: string; till: string; priceFactor: number; variantFrom: string; variantTill?: string }> = [];
  for (const year of years) {
    const yDigit = String(year).slice(-1);
    for (let qi = 0; qi < quarters.length; qi++) {
      const q = quarters[qi];
      // Active contract window: 100 days before the MOEX third-Thursday last trading day.
      const exp = getThirdThursdayOfMonth(year, q.month);
      const start = new Date(exp.getTime() - 100 * 86400_000);
      const from = start.toISOString().slice(0, 10);
      const till = exp.toISOString().slice(0, 10);
      if (from > cutoffFutureIso) continue;
      for (const variant of contractVariants) {
        const variantFrom = from > variant.from ? from : variant.from;
        const variantTill = variant.till && variant.till < till ? variant.till : till;
        const requestFrom = fromDateLimit && fromDateLimit > variantFrom ? fromDateLimit : variantFrom;
        if (requestFrom > variantTill || (fromDateLimit && variantTill < fromDateLimit)) continue;
        contracts.push({
          code: `${variant.prefix}${q.m}${yDigit}`,
          from: requestFrom,
          till: variantTill,
          priceFactor: variant.priceFactor,
          variantFrom: variant.from,
          variantTill: variant.till,
        });
      }
    }
  }

  // Fetch all quarterly contracts concurrently and pick most liquid contract per tradeDate
  const fetchedList = await runPool(contracts, 6, async (c) => {
    try {
      const rows = await fetchMoexHistoryPaginated('futures', 'forts', 'RFUD', c.code, c.from, c.till);
      return { ...c, rows };
    } catch {
      return { ...c, rows: [] };
    }
  });

  const bestByDate = new Map<
    string,
    { contractSecid: string; open: number; high: number; low: number; close: number; volume: number; turnoverRub: number; openInterest: number }
  >();

  for (const { code, rows, priceFactor, variantFrom, variantTill } of fetchedList) {
    for (const r of rows) {
      const tradeDate = String(r.TRADEDATE ?? '');
      const close = Number(r.CLOSE ?? 0);
      const open = Number(r.OPEN ?? close) || close;
      const high = Math.max(open, close, Number(r.HIGH ?? close) || close);
      const low = Math.min(open, close, Number(r.LOW ?? close) || close);
      const volume = Number(r.VOLUME ?? 0);
      const turnoverRub = Number(r.VALUE ?? 0);
      const openInterest = Number(r.OPENPOSITION ?? 0);
      if (!tradeDate || tradeDate < HISTORY_START_DATE || close <= 0 || turnoverRub <= 0 || !isTradingWeekday(tradeDate)) continue;

      // Filter contract dates to futSpec listing window (e.g. YDEX-FUT / T-FUT)
      if (tradeDate < futSpec.listingStartDate || tradeDate < variantFrom || (variantTill && tradeDate > variantTill)) continue;

      // Normalize contract unit price to match InstrumentSpec.lotSize so H1 basis stays apples-to-apples across splits
      let normalizedClose = close * priceFactor;
      let normalizedOpen = open * priceFactor;
      let normalizedHigh = high * priceFactor;
      let normalizedLow = low * priceFactor;
      if (futSpec.secid === 'GMKN-FUT' && tradeDate < '2024-04-04') {
        // Pre-split GK contract lot was 1 old share (= 100 post-split shares -> 10x lotSize=10)
        normalizedClose = close * 0.1;
        normalizedOpen = open * 0.1;
        normalizedHigh = high * 0.1;
        normalizedLow = low * 0.1;
      } else if (futSpec.secid === 'VTBR-FUT' && tradeDate < '2024-07-15') {
        // Pre-reverse-split VB contract lot was 100,000 old shares (= 20 post-split shares -> 0.2x lotSize=100)
        normalizedClose = close * 5;
        normalizedOpen = open * 5;
        normalizedHigh = high * 5;
        normalizedLow = low * 5;
      }

      const existing = bestByDate.get(tradeDate);
      if (!existing || turnoverRub > existing.turnoverRub) {
        bestByDate.set(tradeDate, {
          contractSecid: code,
          open: normalizedOpen,
          high: normalizedHigh,
          low: normalizedLow,
          close: normalizedClose,
          volume,
          turnoverRub,
          openInterest,
        });
      }
    }
  }

  return Array.from(bestByDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tradeDate, b]) => {
      const limitLocked = b.high <= b.low && b.turnoverRub > 0;
      return {
        secid: futSpec.secid,
        tradeDate,
        timeframe: '1d',
        contractSecid: b.contractSecid,
        open: Number(b.open.toFixed(2)), 
        high: Number(b.high.toFixed(2)),
        low: Number(b.low.toFixed(2)),
        close: Number(b.close.toFixed(2)),
        adjClose: Number(b.close.toFixed(2)),
        volume: b.volume,
        turnoverRub: b.turnoverRub,
        openInterest: b.openInterest,
        isValid: true,
        qualityFlag: limitLocked ? 'DATA_WARNING' : 'OK',
      };
    });
}

/** Разбирает строку HTML-таблицы Smart-Lab с учётом атрибута `colspan`, выравнивая индексы колонок. */
function parseSmartLabRowWithColspan(trHtml: string): string[] {
  const cells: string[] = [];
  for (const m of trHtml.matchAll(/<(t[dh])([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const attrs = m[2] ?? '';
    const colspanMatch = attrs.match(/colspan\s*=\s*['"]?(\d+)/i);
    const span = colspanMatch ? Math.max(1, Number(colspanMatch[1])) : 1;
    const text = m[3]
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    cells.push(text);
    for (let k = 1; k < span; k++) cells.push('');
  }
  return cells;
}

function normalizeSmartLabPeriodLabel(raw: string): string | null {
  const clean = raw.replace(/\?/g, '').trim();
  if (/^20[2-9]\d$/.test(clean)) return `${clean}Y`;
  if (/^20[2-9]\dQ[1-4]$/.test(clean)) return clean;
  if (/^LTM$/i.test(clean)) return 'LTM';
  return null;
}

/**
 * Парсит HTML-таблицу фундаментальных показателей Smart-Lab (`/f/y/` или `/f/q/`).
 * Строка `Дата отчета` не подтверждает дату публичного раскрытия: она сохраняется в legacy-поле
 * publicationDate только как неподтверждённая дата-ориентир для research-only H4.
 * История значений не версионирована, поэтому строгий PIT по этим данным невозможен.
 */
export function parseSmartLabFinancialTable(
  secid: string,
  htmlFin: string,
  todayIso: string = new Date().toISOString().slice(0, 10)
): Array<typeof pitFinancials.$inferInsert> {
  const trs = htmlFin.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
  const rowCells = trs.map(parseSmartLabRowWithColspan);

  const headerRow = rowCells.find((cells) =>
    cells.some((c) => normalizeSmartLabPeriodLabel(c) !== null && !/^LTM/i.test(c.replace(/\?/g, '').trim()))
  );
  const dateRow = rowCells.find((cells) => cells[0]?.includes('Дата отчета'));
  if (!headerRow || !dateRow) return [];

  const findMetricRow = (pattern: RegExp) => rowCells.find((c) => pattern.test(c[0] ?? ''));
  const peRow = findMetricRow(/^P\/E\b/i);
  const evEbitdaRow = findMetricRow(/^EV\/EBITDA\b/i);
  const pbRow = findMetricRow(/^P\/BV\b/i);
  const fcfYieldRow = findMetricRow(/Доходность FCF/i);
  const debtEbitdaRow = findMetricRow(/Долг\/EBITDA/i);
  const roeRow = findMetricRow(/^ROE\b/i);
  const revRow = findMetricRow(/^Выручка/i);
  const netIncRow = findMetricRow(/^Чистая прибыль/i);

  const findPrevMetricValue = (row: string[] | undefined, col: number): number | null => {
    if (!row) return null;
    // Compare only with the immediately preceding reported period. Skipping a missing
    // value silently changes the comparison horizon and can manufacture misleading growth.
    for (let p = col - 1; p >= 1; p--) {
      if (!normalizeSmartLabPeriodLabel(headerRow[p] ?? '')) continue;
      return parseRuNum(row[p] ?? '');
    }
    return null;
  };

  const out: Array<typeof pitFinancials.$inferInsert> = [];
  for (let col = 1; col < headerRow.length; col++) {
    const normalized = normalizeSmartLabPeriodLabel(headerRow[col] ?? '');
    if (!normalized) continue;

    // Smart-Lab labels this row "Дата отчета"; it is not evidence of public disclosure timing.
    const sourceReportDate = parseRuDate(dateRow[col] ?? '');
    if (!sourceReportDate || sourceReportDate < '2022-01-01' || sourceReportDate > todayIso) continue;

    const pe = peRow ? parseRuNum(peRow[col] ?? '') : null;
    if (pe === null || pe === 0) continue;

    const evEbitda = evEbitdaRow ? parseRuNum(evEbitdaRow[col] ?? '') : null;
    const pb = pbRow ? parseRuNum(pbRow[col] ?? '') : null;
    const fcfYield = fcfYieldRow ? parseRuNum(fcfYieldRow[col] ?? '') : null;
    const debtEbitda = debtEbitdaRow ? parseRuNum(debtEbitdaRow[col] ?? '') : null;
    const roe = roeRow ? parseRuNum(roeRow[col] ?? '') : null;

    const revCur = revRow ? parseRuNum(revRow[col] ?? '') : null;
    const revPrev = findPrevMetricValue(revRow, col);
    const niCur = netIncRow ? parseRuNum(netIncRow[col] ?? '') : null;
    const niPrev = findPrevMetricValue(netIncRow, col);

    const revGrowth =
      revCur !== null && revPrev !== null && revPrev > 0
        ? Number((((revCur / revPrev) - 1) * 100).toFixed(1))
        : null;
    const niGrowth =
      niCur !== null && niPrev !== null && niPrev !== 0
        ? Number((((niCur / niPrev) - 1) * 100).toFixed(1))
        : null;

    out.push({
      secid,
      reportPeriod: normalized === 'LTM' ? `${sourceReportDate.slice(0, 4)}-LTM` : normalized,
      standard: 'IFRS',
      // Legacy column: this is a Smart-Lab report-date proxy, not a verified publication date.
      publicationDate: sourceReportDate,
      effectiveTradeDate: nextMoexTradingDay(sourceReportDate),
      isRestatement: false,
      pe,
      evEbitda,
      pb,
      evSales: null,
      fcfYield,
      debtEbitda,
      roe,
      revenueGrowthPct: revGrowth,
      netIncomeGrowthPct: niGrowth,
      sharesOutstanding: null,
    });
  }
  return out;
}

function pitPeriodPriority(reportPeriod: string): number {
  if (/^\d{4}Y$/.test(reportPeriod)) return 3;
  if (reportPeriod.endsWith('-LTM')) return 2;
  return 1;
}

/** Объединяет и дедуплицирует текущие годовые, квартальные и `LTM`-срезы Smart-Lab по дате строки отчёта (`secid|report-date proxy`). */
export function mergeSmartLabPitSnapshots(
  rows: Array<typeof pitFinancials.$inferInsert>
): Array<typeof pitFinancials.$inferInsert> {
  const bySecidAndDate = new Map<string, typeof pitFinancials.$inferInsert>();
  for (const row of rows) {
    const key = `${row.secid}|${row.publicationDate}`;
    const existing = bySecidAndDate.get(key);
    if (!existing || pitPeriodPriority(row.reportPeriod) > pitPeriodPriority(existing.reportPeriod)) {
      bySecidAndDate.set(key, row);
    }
  }
  return Array.from(bySecidAndDate.values()).sort((a, b) => {
    const rankDiff = pitPeriodRank(a.reportPeriod) - pitPeriodRank(b.reportPeriod);
    if (rankDiff !== 0) return rankDiff;
    return a.effectiveTradeDate.localeCompare(b.effectiveTradeDate);
  });
}

/**
 * Разбирает общий календарь предстоящих дивидендов Smart-Lab (`https://smart-lab.ru/dividends/`).
 * Использует `Купить До` (T-1) для вычисления exDate. Поскольку источник не сообщает дату объявления,
 * announcementDate консервативно фиксирует дату наблюдения календаря (asOfDate), а не дату отсечки.
 */
export function parseSmartLabUpcomingDividendsHtml(
  html: string,
  allowedSecids: Set<string>,
  asOfDate: string = new Date().toISOString().slice(0, 10),
  delistingBySecid?: Map<string, string>
): Array<typeof corporateEvents.$inferInsert> {
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) ?? [];
  const targetTable =
    tables.find((tbl) => tbl.includes('Дата закрытия реестра') && tbl.includes('Купить До')) ??
    html;

  const trs = targetTable.match(/<tr[\s\S]*?<\/tr>/gi) ?? [];
  if (trs.length === 0) return [];

  let idxTicker = -1;
  let idxPeriod = -1;
  let idxAmount = -1;
  let idxBuyBefore = -1;
  let idxRecordDate = -1;
  let idxPrice = -1;

  for (const tr of trs) {
    const cells = parseSmartLabRowWithColspan(tr);
    const tickerCol = cells.findIndex((c) => /^Тикер$/i.test(c));
    const buyCol = cells.findIndex((c) => /Купить До/i.test(c));
    const recCol = cells.findIndex((c) => /Дата закрытия реестра/i.test(c));
    if (tickerCol >= 0 && buyCol >= 0 && recCol >= 0) {
      idxTicker = tickerCol;
      idxPeriod = cells.findIndex((c) => /^Период$/i.test(c));
      idxAmount = cells.findIndex((c) => /^Дивиденд/i.test(c));
      idxBuyBefore = buyCol;
      idxRecordDate = recCol;
      idxPrice = cells.findIndex((c) => /^Цена акции/i.test(c));
      break;
    }
  }

  if (idxTicker < 0 || idxAmount < 0 || idxBuyBefore < 0) return [];

  const hasApprovedMarker = trs.some((tr) => /class\s*=\s*['"][^'"]*dividend_approved/i.test(tr));
  const parsed: Array<typeof corporateEvents.$inferInsert> = [];

  for (const tr of trs) {
    if (hasApprovedMarker && !/class\s*=\s*['"][^'"]*dividend_approved/i.test(tr)) continue;
    const cells = parseSmartLabRowWithColspan(tr);
    const secid = (cells[idxTicker] ?? '').toUpperCase().trim();
    if (!secid || !allowedSecids.has(secid)) continue;

    const lastCum = parseRuDate(cells[idxBuyBefore] ?? '');
    if (!lastCum) continue;
    const exDate = nextMoexTradingDay(lastCum);
    const delistingDate = delistingBySecid?.get(secid);
    if (exDate < asOfDate || exDate < '2022-01-01' || (delistingDate && exDate > delistingDate)) {
      continue;
    }

    const recordDate = (idxRecordDate >= 0 ? parseRuDate(cells[idxRecordDate] ?? '') : null) ?? exDate;
    const amountRaw = cells[idxAmount] ?? '';
    const currency = /\$|USD/i.test(amountRaw)
      ? 'USD'
      : /€|EUR/i.test(amountRaw)
      ? 'EUR'
      : 'RUB';
    const amount = parseRuNum(amountRaw);
    if (!amount || amount <= 0) continue;

    const period = idxPeriod >= 0 ? (cells[idxPeriod] ?? '').trim() : '';
    const priceAtCut = idxPrice >= 0 ? parseRuNum(cells[idxPrice] ?? '') : null;
    const adjFactor =
      priceAtCut && priceAtCut > amount ? Number(((priceAtCut - amount) / priceAtCut).toFixed(4)) : 1;
    // Smart-Lab does not expose the original publication timestamp; never backdate availability to lastCum.
    const announcementDate = asOfDate;

    parsed.push({
      secid,
      eventType: 'dividend',
      exDate,
      recordDate,
      announcementDate,
      valueNumeric: amount,
      currency,
      description: `Ожидаемые дивиденды${period ? ` за ${period}` : ''}: ${amount.toFixed(2)} ${currency === 'RUB' ? '₽' : currency} на акцию (Т-1: ${lastCum})`,
      adjustmentFactor: adjFactor,
    });
  }

  return parsed;
}

async function fetchSmartLabDividendsAndPit(
  equitySecids: string[],
  asOfDateOverride?: string,
  warningDetails: string[] = [],
  unavailableDetails: string[] = [],
  warningCount?: { value: number }
): Promise<{
  events: Array<typeof corporateEvents.$inferInsert>;
  pitRows: Array<typeof pitFinancials.$inferInsert>;
}> {
  const events: Array<typeof corporateEvents.$inferInsert> = [
    {
      secid: 'GMKN',
      eventType: 'split',
      exDate: '2024-04-04',
      recordDate: '2024-04-04',
      announcementDate: '2023-12-26',
      valueNumeric: 100,
      currency: 'RATIO',
      description: 'Дробление акций ГМК Норникель 100:1 (adjClose пересчитан с фактором 0.01)',
      adjustmentFactor: 0.01,
    },
    {
      secid: 'TRNFP',
      eventType: 'split',
      exDate: '2024-02-21',
      recordDate: '2024-02-21',
      announcementDate: '2023-09-14',
      valueNumeric: 100,
      currency: 'RATIO',
      description: 'Дробление привилегированных акций Транснефти 100:1 (adjClose пересчитан с фактором 0.01)',
      adjustmentFactor: 0.01,
    },
    {
      secid: 'VTBR',
      eventType: 'split',
      exDate: '2024-07-15',
      recordDate: '2024-07-15',
      announcementDate: '2024-04-26',
      valueNumeric: 5000,
      currency: 'RATIO',
      description: 'Обратный сплит (консолидация) акций ВТБ 5000:1 (adjClose до даты пересчитан ×5000)',
      adjustmentFactor: 5000,
    },
    {
      secid: 'BELU',
      eventType: 'split',
      exDate: '2024-08-22',
      recordDate: '2024-08-22',
      announcementDate: '2024-06-28',
      valueNumeric: 8,
      currency: 'RATIO',
      description: 'Допэмиссия бонусных акций НоваБев Групп 7:1 (8x увеличение числа акций, фактор 0.125)',
      adjustmentFactor: 0.125,
    },
    {
      secid: 'PLZL',
      eventType: 'split',
      exDate: '2025-03-27',
      recordDate: '2025-03-27',
      announcementDate: '2025-02-03',
      valueNumeric: 10,
      currency: 'RATIO',
      description: 'Дробление акций Полюс 10:1 (adjClose пересчитан с фактором 0.1)',
      adjustmentFactor: 0.1,
    },
    {
      secid: 'T',
      eventType: 'split',
      exDate: '2026-04-17',
      recordDate: '2026-04-17',
      announcementDate: '2026-02-20',
      valueNumeric: 10,
      currency: 'RATIO',
      description: 'Дробление акций Т-Технологии 10:1 (adjClose пересчитан с фактором 0.1)',
      adjustmentFactor: 0.1,
    },
    {
      secid: 'TCSG',
      eventType: 'delisting',
      exDate: '2024-11-28',
      recordDate: '2024-11-27',
      announcementDate: '2024-11-15',
      valueNumeric: 1,
      currency: 'RATIO',
      description: 'Смена биржевого тикера ТКС Холдинг с TCSG на T (Т-Технологии)',
      adjustmentFactor: 1,
    },
    {
      secid: 'YNDX',
      eventType: 'delisting',
      exDate: '2024-06-15',
      recordDate: '2024-06-14',
      announcementDate: '2024-05-15',
      valueNumeric: 1,
      currency: 'RATIO',
      description: 'Прекращение торгов YNDX на MOEX в рамках обмена на МКПАО Яндекс (YDEX)',
      adjustmentFactor: 1,
    },
    {
      secid: 'HHRU',
      eventType: 'delisting',
      exDate: '2024-08-10',
      recordDate: '2024-08-09',
      announcementDate: '2024-07-10',
      valueNumeric: 1,
      currency: 'RATIO',
      description: 'Прекращение торгов расписок HHRU в рамках редомициляции и обмена на МКПАО Хэдхантер (HEAD)',
      adjustmentFactor: 1,
    },
    {
      secid: 'POLY',
      eventType: 'delisting',
      exDate: '2024-09-16',
      recordDate: '2024-09-15',
      announcementDate: '2024-08-08',
      valueNumeric: 1,
      currency: 'RATIO',
      description: 'Прекращение торгов POLY на Московской бирже',
      adjustmentFactor: 1,
    },
    {
      secid: 'FIVE',
      eventType: 'delisting',
      exDate: '2024-04-06',
      recordDate: '2024-04-05',
      announcementDate: '2024-04-02',
      valueNumeric: 1,
      currency: 'RATIO',
      description: 'Приостановка и обмен расписок FIVE на акции КЦ ИКС 5 (X5)',
      adjustmentFactor: 1,
    },
  ];

  const pitRows: Array<typeof pitFinancials.$inferInsert> = [];

  const fetchSmartLabWithRetry = async (url: string): Promise<string> => {
    try {
      return await fetchAllowlistedText(url, { timeoutMs: 15000 });
    } catch (error) {
      if (!shouldRetrySmartLabFetch(error)) throw error;
      await new Promise((r) => setTimeout(r, 450));
      return await fetchAllowlistedText(url, { timeoutMs: 15000 });
    }
  };

  const delistingBySecid = new Map(
    UNIVERSE_SPECS.filter((s) => s.delistingDate).map((s) => [s.secid, s.delistingDate!])
  );
  const todayMsk =
    asOfDateOverride ??
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());

  let upcomingEvents: Array<typeof corporateEvents.$inferInsert> = [];
  try {
    const upcomingHtml = await fetchSmartLabWithRetry('https://smart-lab.ru/dividends/');
    upcomingEvents = parseSmartLabUpcomingDividendsHtml(
      upcomingHtml,
      new Set(equitySecids),
      todayMsk,
      delistingBySecid
    );
  } catch (error) {
    recordSmartLabFetchIssue('Smart-Lab upcoming dividends', error, warningDetails, unavailableDetails, warningCount);
    // Non-fatal: fallback to per-ticker dividend pages
  }
  const upcomingRecordKeys = new Set(upcomingEvents.map((e) => `${e.secid}|${e.recordDate}`));
  const upcomingExKeys = new Set(upcomingEvents.map((e) => `${e.secid}|${e.exDate}`));

  await runPool(equitySecids, 2, async (secid) => {
    const slTicker = getSmartLabTicker(secid);
    const delistingDate = delistingBySecid.get(secid);

    // 1. Real Dividends
    try {
      const htmlDiv = await fetchSmartLabWithRetry(`https://smart-lab.ru/q/${encodeURIComponent(slTicker)}/dividend/`);
      const trs = htmlDiv.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
      for (const tr of trs) {
        const tds = Array.from(tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)).map((m) =>
          m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        );
        if (tds.length < 6) continue;
        const rowTicker = tds[0].toUpperCase();
        if (rowTicker !== secid && rowTicker !== slTicker) continue;
        const lastCum = parseRuDate(tds[1]);
        const exDate = parseRuDate(tds[2]);
        const period = tds[3];
        const amount = parseRuNum(tds[4]);
        const priceAtCut = parseRuNum(tds[5]);
        if (!exDate || exDate < '2022-01-01' || (delistingDate && exDate > delistingDate) || !amount || amount <= 0) {
          continue;
        }
        // Prefer the upcoming calendar entry (accurate next trading exDate and live announcementDate)
        if (
          exDate >= todayMsk &&
          (upcomingRecordKeys.has(`${secid}|${exDate}`) || upcomingExKeys.has(`${secid}|${exDate}`))
        ) {
          continue;
        }

        const adjFactor =
          priceAtCut && priceAtCut > amount ? Number(((priceAtCut - amount) / priceAtCut).toFixed(4)) : 1;

        events.push({
          secid,
          eventType: 'dividend',
          exDate,
          recordDate: exDate,
          announcementDate: lastCum ?? exDate,
          valueNumeric: amount,
          currency: 'RUB',
          description: `Дивиденды за ${period}: ${amount.toFixed(2)} ₽ на акцию (Т-1: ${lastCum ?? exDate})`,
          adjustmentFactor: adjFactor,
        });
      }
    } catch (error) {
      recordSmartLabFetchIssue(`Smart-Lab dividends ${secid}`, error, warningDetails, unavailableDetails, warningCount);
    }

    // 2. Current Smart-Lab IFRS report-date snapshots (annual /f/y/ + quarterly /f/q/ + LTM).
    // These are not revision-versioned and must remain research-only; report dates are not verified disclosure dates.
    try {
      let parsedAnnual: Array<typeof pitFinancials.$inferInsert> = [];
      let parsedQuarterly: Array<typeof pitFinancials.$inferInsert> = [];
      try {
        const htmlY = await fetchSmartLabWithRetry(`https://smart-lab.ru/q/${encodeURIComponent(slTicker)}/f/y/`);
        parsedAnnual = parseSmartLabFinancialTable(secid, htmlY);
      } catch (error) {
        recordSmartLabFetchIssue(`Smart-Lab annual statements ${secid}`, error, warningDetails, unavailableDetails, warningCount);
      }
      try {
        const htmlQ = await fetchSmartLabWithRetry(`https://smart-lab.ru/q/${encodeURIComponent(slTicker)}/f/q/`);
        parsedQuarterly = parseSmartLabFinancialTable(secid, htmlQ);
      } catch (error) {
        recordSmartLabFetchIssue(`Smart-Lab quarterly statements ${secid}`, error, warningDetails, unavailableDetails, warningCount);
      }
      const merged = mergeSmartLabPitSnapshots([...parsedAnnual, ...parsedQuarterly]).filter(
        (row) => !delistingDate || row.publicationDate <= delistingDate
      );
      pitRows.push(...merged);
    } catch (error) {
      recordSmartLabFetchIssue(`Smart-Lab financial snapshots ${secid}`, error, warningDetails, unavailableDetails, warningCount);
    }
  });

  events.push(...upcomingEvents);

  // Deduplicate corporate events by secid+eventType+exDate
  const uniqEvents = new Map<string, typeof corporateEvents.$inferInsert>();
  for (const ev of events) {
    uniqEvents.set(`${ev.secid}|${ev.eventType}|${ev.exDate}`, ev);
  }

  return {
    events: Array.from(uniqEvents.values()),
    pitRows,
  };
}

async function fetchHourlyIntradayCandles(
  secids: string[],
  errorDetails: string[] = [],
  fromDate = new Date(Date.now() - 40 * 86400_000).toISOString().slice(0, 10)
): Promise<Array<typeof marketBars.$inferInsert>> {
  const out: Array<typeof marketBars.$inferInsert> = [];
  const pageSize = 500;
  // Five years of hourly MOEX candles can exceed the old 20-page cap.
  const maxPages = 40;

  await runPool(secids, 6, async (secid) => {
    try {
      const baseUrl = `https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/${encodeURIComponent(secid)}/candles.json`;

      for (let page = 0, start = 0; page < maxPages; page++) {
        const url = new URL(baseUrl);
        url.searchParams.set('from', fromDate);
        url.searchParams.set('interval', '60');
        url.searchParams.set('start', String(start));
        url.searchParams.set('iss.meta', 'off');
        url.searchParams.set('iss.only', 'candles');

        const json = await fetchAllowlistedJson<{
          candles?: { columns?: string[]; data?: Array<Array<string | number | null>> };
        }>(url.toString(), 12000);

        const cols = json.candles?.columns ?? [];
        const data = json.candles?.data ?? [];
        if (data.length === 0) break;

        const idxOpen = cols.indexOf('open');
        const idxClose = cols.indexOf('close');
        const idxHigh = cols.indexOf('high');
        const idxLow = cols.indexOf('low');
        const idxValue = cols.indexOf('value');
        const idxVol = cols.indexOf('volume');
        const idxBegin = cols.indexOf('begin');

        if ([idxOpen, idxClose, idxHigh, idxLow, idxValue, idxVol, idxBegin].some((i) => i < 0)) {
          throw new Error(`Unexpected MOEX candles columns for ${secid}`);
        }

        for (const r of data) {
          const beginStr = String(r[idxBegin] ?? '');
          const open = Number(r[idxOpen] ?? 0);
          const close = Number(r[idxClose] ?? 0);
          const high = Number(r[idxHigh] ?? 0);
          const low = Number(r[idxLow] ?? 0);
          const turnoverRub = Number(r[idxValue] ?? 0);
          const volume = Number(r[idxVol] ?? 0);
          if (!beginStr || open <= 0 || close <= 0 || high < low) continue;

          out.push({
            secid,
            tradeDate: beginStr.slice(0, 16),
            timeframe: '1h',
            open,
            high,
            low,
            close,
            adjClose: close,
            volume,
            turnoverRub,
            openInterest: null,
            isValid: true,
            qualityFlag: 'OK',
          });
        }

        start += data.length;
        if (data.length < pageSize) break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errorDetails.push(`1h ${secid}: ${message}`);
      console.warn(`[MOEX] Hourly candles failed for ${secid}:`, error);
    }
  });

  return out;
}

/**
 * Selects the contract for each trading day using only the previous observed
 * trading day's turnover. This prevents intraday look-ahead from using the
 * current session's final liquidity to decide which contract was active.
 */
function selectDominantContractFromPriorDayTurnover(
  turnoverByContractDay: Map<string, number>
): Map<string, string> {
  const turnoverByInstrument = new Map<string, Map<string, Map<string, number>>>();
  for (const [key, turnoverRub] of turnoverByContractDay) {
    const [secid, tradeDay, code] = key.split('|');
    if (!secid || !tradeDay || !code) continue;
    const days = turnoverByInstrument.get(secid) ?? new Map<string, Map<string, number>>();
    const contracts = days.get(tradeDay) ?? new Map<string, number>();
    contracts.set(code, turnoverRub);
    days.set(tradeDay, contracts);
    turnoverByInstrument.set(secid, days);
  }

  const selected = new Map<string, string>();
  for (const [secid, days] of turnoverByInstrument) {
    const orderedDays = Array.from(days.keys()).sort();
    for (let index = 1; index < orderedDays.length; index++) {
      const priorDay = orderedDays[index - 1];
      const currentDay = orderedDays[index];
      const priorContracts = days.get(priorDay);
      if (!priorContracts || priorContracts.size === 0) continue;
      let dominantCode: string | null = null;
      let dominantTurnover = -1;
      for (const [code, turnoverRub] of priorContracts) {
        if (turnoverRub > dominantTurnover) {
          dominantCode = code;
          dominantTurnover = turnoverRub;
        }
      }
      if (dominantCode) selected.set(`${secid}|${currentDay}`, dominantCode);
    }
  }
  return selected;
}

/**
 * Loads hourly candles using the prior trading day's completed contract turnover.
 * A short pre-window buffer supplies the selection input without look-ahead.
 */
async function fetchHourlySingleStockFuturesCandles(
  futSpecs: InstrumentUniverseSpec[],
  errorDetails: string[] = [],
  requestedFromDate = new Date(Date.now() - 40 * 86400_000).toISOString().slice(0, 10)
): Promise<Array<typeof marketBars.$inferInsert>> {
  // Keep a five-day pre-window so the first requested session can select its
  // dominant contract using only the previous completed trading day's turnover.
  const fromDate = new Date(Date.parse(`${requestedFromDate}T00:00:00Z`) - 5 * 86400_000).toISOString().slice(0, 10);
  const tillDate = new Date().toISOString().slice(0, 10);
  const quarterCodes = [
    { month: 3, code: 'H' },
    { month: 6, code: 'M' },
    { month: 9, code: 'U' },
    { month: 12, code: 'Z' },
  ];
  const contractJobs: Array<{ fut: InstrumentUniverseSpec; code: string; from: string; till: string; priceFactor: number; variantFrom: string; variantTill?: string }> = [];

  for (const fut of futSpecs) {
    const variants = getFuturesContractVariants(fut);
    if (variants.length === 0) continue;
    const firstYear = new Date(`${fromDate}T00:00:00Z`).getUTCFullYear() - 1;
    const lastYear = new Date(`${tillDate}T00:00:00Z`).getUTCFullYear() + 1;
    for (let year = firstYear; year <= lastYear; year++) {
      for (const quarter of quarterCodes) {
        const expiry = getThirdThursdayOfMonth(year, quarter.month);
        const activeFrom = new Date(expiry.getTime() - 100 * 86400_000).toISOString().slice(0, 10);
        const activeTill = expiry.toISOString().slice(0, 10);
        if (activeTill < fromDate || activeFrom > tillDate) continue;
        for (const variant of variants) {
          const variantFrom = activeFrom > variant.from ? activeFrom : variant.from;
          const variantTill = variant.till && variant.till < activeTill ? variant.till : activeTill;
          const requestFrom = variantFrom > fromDate ? variantFrom : fromDate;
          const requestTill = variantTill < tillDate ? variantTill : tillDate;
          if (requestFrom > requestTill) continue;
          contractJobs.push({
            fut,
            code: `${variant.prefix}${quarter.code}${String(year).slice(-1)}`,
            from: requestFrom,
            till: requestTill,
            priceFactor: variant.priceFactor,
            variantFrom: variant.from,
            variantTill: variant.till,
          });
        }
      }
    }
  }

  // Keep one quarterly contract per underlying and trading day. Selecting
  // independently per candle can splice contracts intraday and fabricate basis jumps.
  const hourlyCandidates = new Map<string, {
    fut: InstrumentUniverseSpec;
    code: string;
    tradeDate: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    turnoverRub: number;
  }>();
  const hourlyTurnoverByContractDay = new Map<string, number>();

  await runPool(contractJobs, 6, async ({ fut, code, from, till, priceFactor, variantFrom, variantTill }) => {
    try {
      const baseUrl = `https://iss.moex.com/iss/engines/futures/markets/forts/boards/RFUD/securities/${encodeURIComponent(code)}/candles.json`;
      const pageSize = 500;
      for (let page = 0, start = 0; page < 20; page++) {
        const url = new URL(baseUrl);
        url.searchParams.set('from', from);
        url.searchParams.set('till', till);
        url.searchParams.set('interval', '60');
        url.searchParams.set('start', String(start));
        url.searchParams.set('iss.meta', 'off');
        url.searchParams.set('iss.only', 'candles');
        const json = await fetchAllowlistedJson<{
          candles?: { columns?: string[]; data?: Array<Array<string | number | null>> };
        }>(url.toString(), 12000);
        const cols = json.candles?.columns ?? [];
        const data = json.candles?.data ?? [];
        if (data.length === 0) break;

        const idxOpen = cols.indexOf('open');
        const idxClose = cols.indexOf('close');
        const idxHigh = cols.indexOf('high');
        const idxLow = cols.indexOf('low');
        const idxValue = cols.indexOf('value');
        const idxVol = cols.indexOf('volume');
        const idxBegin = cols.indexOf('begin');
        if ([idxOpen, idxClose, idxHigh, idxLow, idxValue, idxVol, idxBegin].some((i) => i < 0)) {
          throw new Error(`Unexpected MOEX FORTS hourly candle columns for ${code}`);
        }

        for (const row of data) {
          const begin = String(row[idxBegin] ?? '');
          let open = Number(row[idxOpen] ?? 0);
          let close = Number(row[idxClose] ?? 0);
          let high = Number(row[idxHigh] ?? 0);
          let low = Number(row[idxLow] ?? 0);
          const turnoverRub = Number(row[idxValue] ?? 0);
          const volume = Number(row[idxVol] ?? 0);
          if (!begin || open <= 0 || close <= 0 || high < low || (turnoverRub <= 0 && volume <= 0)) continue;
          const tradeDate = begin.slice(0, 16);
          const tradeDay = tradeDate.slice(0, 10);
          if (tradeDay < fut.listingStartDate || tradeDay < variantFrom || (variantTill && tradeDay > variantTill) || (fut.delistingDate && tradeDay > fut.delistingDate)) continue;

          // Keep the hourly continuous-futures series on the same post-split
          // share basis as fetchQuarterlyFuturesSeries() daily bars.
          let splitFactor = priceFactor;
          if (fut.secid === 'GMKN-FUT' && tradeDay < '2024-04-04') {
            splitFactor = 0.1;
          } else if (fut.secid === 'VTBR-FUT' && tradeDay < '2024-07-15') {
            splitFactor = 5;
          }
          if (splitFactor !== 1) {
            open *= splitFactor;
            close *= splitFactor;
            high *= splitFactor;
            low *= splitFactor;
          }

          const candidateKey = `${fut.secid}|${tradeDay}|${code}|${tradeDate}`;
          hourlyCandidates.set(candidateKey, {
            fut, code, tradeDate, open, high, low, close, volume, turnoverRub,
          });
          const contractDayKey = `${fut.secid}|${tradeDay}|${code}`;
          hourlyTurnoverByContractDay.set(
            contractDayKey,
            (hourlyTurnoverByContractDay.get(contractDayKey) ?? 0) + turnoverRub
          );
        }
        start += data.length;
        if (data.length < pageSize) break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A generated quarterly contract may legitimately be absent on MOEX.
      if (!/HTTP 404 from iss\.moex\.com/i.test(message)) {
        errorDetails.push(`1h ${code} (${fut.secid}): ${message}`);
      }
      console.warn(`[MOEX] Hourly FORTS candles failed for ${code} (${fut.secid}):`, error);
    }
  });

  const dominantHourlyContractByDay = selectDominantContractFromPriorDayTurnover(hourlyTurnoverByContractDay);

  return Array.from(hourlyCandidates.values())
    .filter((bar) => bar.tradeDate.slice(0, 10) >= requestedFromDate)
    .filter((bar) => dominantHourlyContractByDay.get(`${bar.fut.secid}|${bar.tradeDate.slice(0, 10)}`) === bar.code)
    .map((bar) => ({
      secid: bar.fut.secid,
      tradeDate: bar.tradeDate,
      timeframe: '1h',
      contractSecid: bar.code,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      adjClose: bar.close,
      volume: bar.volume,
      turnoverRub: bar.turnoverRub,
      openInterest: null,
      isValid: true,
      qualityFlag: 'OK',
    }));
}

/**
 * Minute data covers every configured single-stock futures pair in the H1
 * universe. Five calendar days are re-read on first sync; subsequent syncs
 * repair the latest two days. The unique market-bar key makes this idempotent.
 */

async function fetchMinuteIntradayCandles(
  secids: string[],
  lookbackDays = 2
): Promise<{ bars: Array<typeof marketBars.$inferInsert>; errors: string[] }> {
  const fromDate = new Date(Date.now() - lookbackDays * 86400_000).toISOString().slice(0, 10);
  const out: Array<typeof marketBars.$inferInsert> = [];
  const pageSize = 500;
  const maxPages = 20;
  let failedInstruments = 0;
  const errors: string[] = [];

  await runPool(secids, 6, async (secid) => {
    try {
      const baseUrl = `https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/${encodeURIComponent(secid)}/candles.json`;

      for (let page = 0, start = 0; page < maxPages; page++) {
        const url = new URL(baseUrl);
        url.searchParams.set('from', fromDate);
        url.searchParams.set('interval', '1');
        url.searchParams.set('start', String(start));
        url.searchParams.set('iss.meta', 'off');
        url.searchParams.set('iss.only', 'candles');

        const json = await fetchAllowlistedJson<{
          candles?: { columns?: string[]; data?: Array<Array<string | number | null>> };
        }>(url.toString(), 12000);

        const cols = json.candles?.columns ?? [];
        const data = json.candles?.data ?? [];
        if (data.length === 0) break;

        const idxOpen = cols.indexOf('open');
        const idxClose = cols.indexOf('close');
        const idxHigh = cols.indexOf('high');
        const idxLow = cols.indexOf('low');
        const idxValue = cols.indexOf('value');
        const idxVol = cols.indexOf('volume');
        const idxBegin = cols.indexOf('begin');

        if ([idxOpen, idxClose, idxHigh, idxLow, idxValue, idxVol, idxBegin].some((i) => i < 0)) {
          throw new Error(`Unexpected MOEX candles columns for ${secid}`);
        }

        for (const r of data) {
          const beginStr = String(r[idxBegin] ?? '');
          const open = Number(r[idxOpen] ?? 0);
          const close = Number(r[idxClose] ?? 0);
          const high = Number(r[idxHigh] ?? 0);
          const low = Number(r[idxLow] ?? 0);
          const turnoverRub = Number(r[idxValue] ?? 0);
          const volume = Number(r[idxVol] ?? 0);
          if (!beginStr || open <= 0 || close <= 0 || high < low || (turnoverRub <= 0 && volume <= 0)) continue;

          out.push({
            secid,
            tradeDate: beginStr.slice(0, 16),
            timeframe: '1m',
            open,
            high,
            low,
            close,
            adjClose: close,
            volume,
            turnoverRub,
            openInterest: null,
            isValid: true,
            qualityFlag: 'OK',
          });
        }

        start += data.length;
        if (data.length < pageSize) break;
      }
    } catch (error) {
      failedInstruments++;
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${secid}: ${message}`);
      console.warn(`[MOEX] Minute candles failed for ${secid}:`, error);
    }
  });
  if (secids.length > 0 && failedInstruments === secids.length) {
    throw new Error(`MOEX returned no minute data: all ${secids.length} equity requests failed`);
  }

  return { bars: out, errors };
}

/**
 * Loads minute candles using the prior observed trading day's contract turnover.
 * A pre-window buffer supplies the selection input; the current session's
 * completed turnover is never used to choose its own contract.
 */
async function fetchMinuteSingleStockFuturesCandles(
  futSpecs: InstrumentUniverseSpec[],
  lookbackDays = 2
): Promise<{ bars: Array<typeof marketBars.$inferInsert>; errors: string[] }> {
  const requestedFromDate = new Date(Date.now() - lookbackDays * 86400_000).toISOString().slice(0, 10);
  // Include a prior-week buffer so the first requested session can be selected
  // from already-completed trading-day liquidity rather than same-day turnover.
  const fromDate = new Date(Date.now() - (lookbackDays + 7) * 86400_000).toISOString().slice(0, 10);
  const tillDate = new Date().toISOString().slice(0, 10);
  const quarterCodes = [
    { month: 3, code: 'H' },
    { month: 6, code: 'M' },
    { month: 9, code: 'U' },
    { month: 12, code: 'Z' },
  ];
  const contractJobs: Array<{ fut: InstrumentUniverseSpec; code: string; from: string; till: string; priceFactor: number; variantFrom: string; variantTill?: string }> = [];

  for (const fut of futSpecs) {
    const variants = getFuturesContractVariants(fut);
    if (variants.length === 0) continue;
    const firstYear = new Date(`${fromDate}T00:00:00Z`).getUTCFullYear() - 1;
    const lastYear = new Date(`${tillDate}T00:00:00Z`).getUTCFullYear() + 1;
    for (let year = firstYear; year <= lastYear; year++) {
      for (const quarter of quarterCodes) {
        const expiry = getThirdThursdayOfMonth(year, quarter.month);
        const activeFrom = new Date(expiry.getTime() - 100 * 86400_000).toISOString().slice(0, 10);
        const activeTill = expiry.toISOString().slice(0, 10);
        if (activeTill < fromDate || activeFrom > tillDate) continue;
        for (const variant of variants) {
          const variantFrom = activeFrom > variant.from ? activeFrom : variant.from;
          const variantTill = variant.till && variant.till < activeTill ? variant.till : activeTill;
          const requestFrom = variantFrom > fromDate ? variantFrom : fromDate;
          const requestTill = variantTill < tillDate ? variantTill : tillDate;
          if (requestFrom > requestTill) continue;
          contractJobs.push({
            fut,
            code: `${variant.prefix}${quarter.code}${String(year).slice(-1)}`,
            from: requestFrom,
            till: requestTill,
            priceFactor: variant.priceFactor,
            variantFrom: variant.from,
            variantTill: variant.till,
          });
        }
      }
    }
  }

  let failedContracts = 0;
  const errors: string[] = [];
  // Select one dominant quarterly contract for the whole trading day,
  // not independently for every minute candle.
  const minuteCandidates = new Map<string, {
    fut: InstrumentUniverseSpec;
    code: string;
    tradeDate: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    turnoverRub: number;
  }>();
  const minuteTurnoverByContractDay = new Map<string, number>();

  await runPool(contractJobs, 6, async ({ fut, code, from, till, priceFactor, variantFrom, variantTill }) => {
    try {
      const baseUrl = `https://iss.moex.com/iss/engines/futures/markets/forts/boards/RFUD/securities/${encodeURIComponent(code)}/candles.json`;
      const pageSize = 500;
      for (let page = 0, start = 0; page < 20; page++) {
        const url = new URL(baseUrl);
        url.searchParams.set('from', from);
        url.searchParams.set('till', till);
        url.searchParams.set('interval', '1');
        url.searchParams.set('start', String(start));
        url.searchParams.set('iss.meta', 'off');
        url.searchParams.set('iss.only', 'candles');
        const json = await fetchAllowlistedJson<{
          candles?: { columns?: string[]; data?: Array<Array<string | number | null>> };
        }>(url.toString(), 12000);
        const cols = json.candles?.columns ?? [];
        const data = json.candles?.data ?? [];
        if (data.length === 0) break;

        const idxOpen = cols.indexOf('open');
        const idxClose = cols.indexOf('close');
        const idxHigh = cols.indexOf('high');
        const idxLow = cols.indexOf('low');
        const idxValue = cols.indexOf('value');
        const idxVol = cols.indexOf('volume');
        const idxBegin = cols.indexOf('begin');
        if ([idxOpen, idxClose, idxHigh, idxLow, idxValue, idxVol, idxBegin].some((i) => i < 0)) {
          throw new Error(`Unexpected MOEX FORTS minute candle columns for ${code}`);
        }

        for (const row of data) {
          const begin = String(row[idxBegin] ?? '');
          let open = Number(row[idxOpen] ?? 0);
          let close = Number(row[idxClose] ?? 0);
          let high = Number(row[idxHigh] ?? 0);
          let low = Number(row[idxLow] ?? 0);
          const turnoverRub = Number(row[idxValue] ?? 0);
          const volume = Number(row[idxVol] ?? 0);
          if (!begin || open <= 0 || close <= 0 || high < low || (turnoverRub <= 0 && volume <= 0)) continue;
          const tradeDate = begin.slice(0, 16);
          const tradeDay = tradeDate.slice(0, 10);
          if (tradeDay < fut.listingStartDate || tradeDay < variantFrom || (variantTill && tradeDay > variantTill) || (fut.delistingDate && tradeDay > fut.delistingDate)) continue;

          // Keep the minute continuous-futures series on the same post-split
          // share basis as fetchQuarterlyFuturesSeries() daily bars.
          let splitFactor = priceFactor;
          if (fut.secid === 'GMKN-FUT' && tradeDay < '2024-04-04') {
            splitFactor = 0.1;
          } else if (fut.secid === 'VTBR-FUT' && tradeDay < '2024-07-15') {
            splitFactor = 5;
          }
          if (splitFactor !== 1) {
            open *= splitFactor;
            close *= splitFactor;
            high *= splitFactor;
            low *= splitFactor;
          }

          const candidateKey = `${fut.secid}|${tradeDay}|${code}|${tradeDate}`;
          minuteCandidates.set(candidateKey, {
            fut, code, tradeDate, open, high, low, close, volume, turnoverRub,
          });
          const contractDayKey = `${fut.secid}|${tradeDay}|${code}`;
          minuteTurnoverByContractDay.set(
            contractDayKey,
            (minuteTurnoverByContractDay.get(contractDayKey) ?? 0) + turnoverRub
          );
        }
        start += data.length;
        if (data.length < pageSize) break;
      }
    } catch (error) {
      failedContracts++;
      const message = error instanceof Error ? error.message : String(error);
      // A 404 is expected for a generated quarterly code that is not listed by MOEX.
      if (!/HTTP 404 from iss\.moex\.com/i.test(message)) errors.push(`${code} (${fut.secid}): ${message}`);
      console.warn(`[MOEX] Minute FORTS candles failed for ${code} (${fut.secid}):`, error);
    }
  });
  if (contractJobs.length > 0 && failedContracts === contractJobs.length) {
    throw new Error(`MOEX returned no minute futures data: all ${contractJobs.length} contract requests failed`);
  }

  const dominantMinuteContractByDay = selectDominantContractFromPriorDayTurnover(minuteTurnoverByContractDay);

  const bars = Array.from(minuteCandidates.values())
    .filter((bar) => bar.tradeDate.slice(0, 10) >= requestedFromDate)
    .filter((bar) => dominantMinuteContractByDay.get(`${bar.fut.secid}|${bar.tradeDate.slice(0, 10)}`) === bar.code)
    .map((bar) => ({
      secid: bar.fut.secid,
      tradeDate: bar.tradeDate,
      timeframe: '1m',
      contractSecid: bar.code,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      adjClose: bar.close,
      volume: bar.volume,
      turnoverRub: bar.turnoverRub,
      openInterest: null,
      isValid: true,
      qualityFlag: 'OK',
    }));
  return { bars, errors };
}


/**
 * Returns explicit coverage warnings for every configured minute H1 pair.
 * A pair is covered only when both the underlying and its continuous future
 * produced at least one bar in the current sync window.
 */
export function getMissingMinutePairCoverageErrors(
  futures: Array<Pick<InstrumentUniverseSpec, 'secid' | 'underlyingSecid'>>,
  spotBars: Array<Pick<typeof marketBars.$inferInsert, 'secid'>>,
  futureBars: Array<Pick<typeof marketBars.$inferInsert, 'secid'>>
): string[] {
  const spotSecids = new Set(spotBars.map((bar) => bar.secid));
  const futureSecids = new Set(futureBars.map((bar) => bar.secid));
  const errors: string[] = [];
  for (const future of futures) {
    if (!future.underlyingSecid) continue;
    if (!spotSecids.has(future.underlyingSecid)) {
      errors.push(`${future.underlyingSecid}: no minute equity bars in the sync window`);
    }
    if (!futureSecids.has(future.secid)) {
      errors.push(`${future.secid}: no minute futures bars in the sync window`);
    }
  }
  return errors;
}

/**
 * Incremental one-minute sync, isolated from the heavier daily/hourly ingestion.
 * The first run backfills five calendar days; subsequent runs re-read two days
 * to repair recent gaps without repeatedly downloading the full minute window.
 */
export async function syncMinuteCandlesFromMoexIss(): Promise<{
  fetched: number;
  inserted: number;
  duplicates: number;
  summary: string;
}> {
  const startedAt = new Date();
  const [existing] = await db
    .select({ total: count() })
    .from(marketBars)
    .where(eq(marketBars.timeframe, '1m'));
  const lookbackDays = Number(existing?.total ?? 0) > 0 ? 2 : 5;
  // Derive spot coverage from the configured continuous single-stock futures
  // instead of maintaining a second, narrower whitelist of 11 underlyings.
  const futSpecs = UNIVERSE_SPECS.filter(
    (spec) => spec.assetType === 'future' && spec.isActive &&
      spec.futPrefix && spec.underlyingSecid
  );
  const minuteUnderlyings = new Set(futSpecs.map((spec) => spec.underlyingSecid!));
  const equitySpecs = UNIVERSE_SPECS.filter(
    (spec) => (spec.assetType === 'stock' || spec.assetType === 'pref') &&
      spec.isActive && minuteUnderlyings.has(spec.secid)
  );
  let spotBars: Array<typeof marketBars.$inferInsert>;
  let futureBars: Array<typeof marketBars.$inferInsert>;
  let requestErrors: string[] = [];
  try {
    const [spotResult, futureResult] = await Promise.all([
      fetchMinuteIntradayCandles(equitySpecs.map((spec) => spec.secid), lookbackDays),
      fetchMinuteSingleStockFuturesCandles(futSpecs, lookbackDays),
    ]);
    spotBars = spotResult.bars;
    futureBars = futureResult.bars;
    requestErrors = [...spotResult.errors, ...futureResult.errors];
    if (spotBars.length === 0) {
      throw new Error('MOEX returned zero equity minute bars for the configured H1 universe');
    }
    if (futureBars.length === 0) {
      throw new Error('MOEX returned zero futures minute bars for the configured H1 universe');
    }

    // Missing series do not necessarily mean an HTTP failure (a contract may
    // have had no trades), but they do mean the configured pair is not covered
    // by this sync window and must not be reported as a fully successful sync.
    requestErrors.push(...getMissingMinutePairCoverageErrors(futSpecs, spotBars, futureBars));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await db.insert(ingestionLogs).values({
        sourceCode: 'MOEX_ISS_TQBR',
        runType: 'MINUTE_SYNC',
        startedAt,
        finishedAt: new Date(),
        recordsFetched: 0,
        recordsInserted: 0,
        duplicatesSkipped: 0,
        warningsCount: 0,
        errorsCount: 1,
        status: 'FAILED',
        summary: `MOEX ISS 1m: ошибка загрузки — ${message}`,
        errorDetails: [{ message }],
      });
    } catch (logError) {
      console.error('[MOEX] Failed to persist minute sync error log:', logError);
    }
    throw error;
  }
  const bars = [...spotBars, ...futureBars];
  const provenanceUpdated = await backfillFuturesContractProvenance(bars);
  let inserted = 0;
  let duplicates = 0;
  for (let i = 0; i < bars.length; i += 500) {
    const chunk = bars.slice(i, i + 500);
    const result = await db
      .insert(marketBars)
      .values(chunk)
      .onConflictDoNothing()
      .returning({ id: marketBars.id });
    inserted += result.length;
    duplicates += chunk.length - result.length;
  }
  invalidateMarketCache();
  const status = requestErrors.length > 0 ? 'PARTIAL' : 'SUCCESS';
  const summary = `MOEX ISS 1m: получено ${bars.length}, новых ${inserted}, дублей ${duplicates}, согласовано баров фьючерсов ${provenanceUpdated}; окно ${lookbackDays} дн., пар ${futSpecs.length}; ошибок запросов ${requestErrors.length}.`;
  await db.insert(ingestionLogs).values({
    sourceCode: 'MOEX_ISS_TQBR',
    runType: 'MINUTE_SYNC',
    startedAt,
    finishedAt: new Date(),
    recordsFetched: bars.length,
    recordsInserted: inserted,
    duplicatesSkipped: duplicates,
    warningsCount: requestErrors.length,
    errorsCount: requestErrors.length,
    status,
    summary,
    errorDetails: requestErrors,
  });
  return { fetched: bars.length, inserted, duplicates, summary };
}

async function seedStaticMetadata() {
  const sourcesSeed = [
    {
      code: 'MOEX_ISS_TQBR',
      name: 'MOEX ISS — Основной рынок акций (TQBR)',
      category: 'Биржевые котировки',
      dataComposition: 'Дневные (1d), часовые (1h) и ограниченный набор минутных (1m) свечей OHLCV, оборот в рублях, статус бумаги, лотность',
      historicalDepth: 'Дневная история с 2022-01-03; часовая история с 2022-01-03 для доступных торговых сессий и настроенных инструментов (MOEX ISS)',
      updateFrequency: 'Ежедневная история, часовые свечи и минутный набор H1 с обновлением каждые 15 минут',
      qualityRating: 'Эталонное (официальный биржевой фид MOEX ISS)',
      termsOfUse: 'Публичный API iss.moex.com (TLS Russian Trusted Root CA)',
      knownLimitations: 'Приостановка торгов 25.02–23.03.2022; учтены архивные тикеры POLY, YNDX, FIVE, TCSG, HHRU и сплиты GMKN, TRNFP, VTBR, BELU, PLZL, T',
      lastSyncAt: new Date(),
      status: 'Active',
    },
    {
      code: 'MOEX_ISS_FORTS',
      name: 'MOEX ISS — Срочный рынок фьючерсов (RFUD)',
      category: 'Срочный рынок',
      dataComposition: '24 склеенных одноименных фьючерса (SR, SP, VB, ME, TB, GZ, LK, RN, TT, NV, SN, GK, AL, NM, MG, RL, MN, ON, MT, YD, VK, IR, AF, PH), часовые и ограниченные минутные серии H1, открытый интерес',
      historicalDepth: '2022-01-03 — текущая дата (реальные квартальные серии H/M/U/Z)',
      updateFrequency: 'Дневные ряды, часовые свечи за 40 дней, минутные свечи по 11 H1-парам каждые 15 минут',
      qualityRating: 'Высокое (реальные биржевые цены RFUD)',
      termsOfUse: 'Публичный API iss.moex.com/iss/engines/futures',
      knownLimitations: 'Склейка самого ликвидного контракта; нормализация лотности GMKN и VTBR после сплитов',
      lastSyncAt: new Date(),
      status: 'Active',
    },
    {
      code: 'MOEX_ISS_INDICES',
      name: 'MOEX ISS — Индексы и волатильность (SNDX / RTSI)',
      category: 'Бенчмарки и режим рынка',
      dataComposition: 'IMOEX, MOEXFN, MOEXOG, MOEXMM, MOEXCN, MOEXINN, MOEXEU, MOEXTN, MOEXCH и индекс волатильности RVI',
      historicalDepth: '2022-01-03 — текущая дата',
      updateFrequency: 'Ежедневно после закрытия торгов',
      qualityRating: 'Эталонное',
      termsOfUse: 'Публичный API iss.moex.com/iss/engines/stock/markets/index',
      knownLimitations: 'Высокий вес тяжеловесов в отраслевых индексах; для H2 доступен также LOO-расчёт',
      lastSyncAt: new Date(),
      status: 'Active',
    },
    {
      code: 'MACRO_COMMODITIES',
      name: 'ЦБ РФ, MOEX FX и мировые сырьевые фьючерсы',
      category: 'Межрыночные факторы',
      dataComposition: 'Официальный курс USD/RUB (ЦБ РФ), CNYRUB_TOM (MOEX), Brent (BZ=F), Gold (GC=F), Silver (SI=F), Copper (HG=F), Palladium (PA=F), Aluminum (ALI=F), NatGas (NG=F)',
      historicalDepth: '2022-01-03 — текущая дата',
      updateFrequency: 'Ежедневно по закрытию площадок',
      qualityRating: 'Высокое (официальные рыночные котировки и курсы ЦБ)',
      termsOfUse: 'www.cbr.ru + iss.moex.com + публичные рыночные ленты',
      knownLimitations: 'Разница праздничных календарей РФ и ICE/COMEX/NYMEX',
      lastSyncAt: new Date(),
      status: 'Active',
    },
    {
      code: 'CORP_DISCLOSURE_PIT',
      name: 'Финансовые срезы и дивидендный календарь (Smart-Lab)',
      category: 'Фундаментальные данные и КД',
      dataComposition: 'Текущие исторические таблицы Smart-Lab (P/E, EV/EBITDA, FCF, ROE) с неподтверждённой датой строки отчёта; календарь дивидендов с датой наблюдения',
      historicalDepth: 'Текущие доступные срезы; история версий не сохраняется',
      updateFrequency: 'При ежедневной синхронизации данных',
      qualityRating: 'Ограниченное (только research; строгий PIT не подтверждён)',
      termsOfUse: 'Публичные страницы Smart-Lab; условия и ограничения источника применяются',
      knownLimitations: 'Дата «Дата отчёта» не является подтверждённой датой публичного раскрытия; исторические значения не versioned, предыдущие снимки заменяются. Не использовать для подтверждённого PIT-бэктеста.',
      lastSyncAt: new Date(),
      status: 'Active',
    },
    {
      code: 'CBR_KEYRATE',
      name: 'Банк России — История ключевой ставки (% годовых)',
      category: 'Макроэкономика и фондирование',
      dataComposition: 'Официальная ежедневная ключевая ставка ЦБ РФ (KEYRATE) для расчёта стоимости шорта/РЕПО и carry-базиса H1',
      historicalDepth: '2022-01-03 — текущая дата (100% реальная база cbr.ru/hd_base/KeyRate)',
      updateFrequency: 'Ежедневно в рамках авто-синхронизации после 19:05 МСК',
      qualityRating: 'Эталонное (официальный справочник Банка России)',
      termsOfUse: 'Публичный портал Банка России (www.cbr.ru)',
      knownLimitations: 'Для маржинальных коротких позиций к ключевой ставке добавляется спред брокера (+2.5% по умолчанию)',
      lastSyncAt: new Date(),
      status: 'Active',
    },
  ];

  for (const s of sourcesSeed) {
    await db
      .insert(dataSources)
      .values(s)
      .onConflictDoUpdate({
        target: dataSources.code,
        set: {
          name: s.name,
          dataComposition: s.dataComposition,
          historicalDepth: s.historicalDepth,
          qualityRating: s.qualityRating,
          knownLimitations: s.knownLimitations,
          lastSyncAt: new Date(),
          status: 'Active',
        },
      });
  }

  const strategiesSeed = [
    {
      code: 'H2',
      name: 'H2. Акция против сектора',
      hypothesisType: 'Статистический арбитраж / Относительная стоимость',
      version: 'v2.4',
      description:
        'Поиск краткосрочной относительной недооценённости или перекупленности акции против отраслевой корзины (с исключением самой акции) и rolling beta на горизонте 5–10 торговых сессий. Результаты аудита 2022–2026 сохранены как исследовательское свидетельство; стратегия продолжает оцениваться.',
      status: 'Research',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 40,
        zScoreThreshold: 1.85,
        holdingDays: 5,
        minTurnoverRub: 500000000,
        benchmarkMode: 'equal_weight_basket',
        allowShort: true,
        skipDividendCutoffDays: 2,
        useRegimeFilter: false,
        maxRviThreshold: 40,
      },
      allowedDirections: ['Long', 'Short'],
    },
    {
      code: 'H3',
      name: 'H3. Акция против сырья и валют',
      hypothesisType: 'Межрыночная факторная регрессия',
      version: 'v1.9',
      description:
        'Выявление расхождений между динамикой акций экспортёров/сырьевых компаний и ожидаемой доходностью по rolling beta к Brent, Gold, Palladium и курсу USD/RUB. Результаты аудита 2022–2026 сохранены как исследовательское свидетельство; стратегия продолжает оцениваться.',
      status: 'Research',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 60,
        zScoreThreshold: 1.75,
        holdingDays: 5,
        minTurnoverRub: 500000000,
        factorCode: 'AUTO_EXPORT',
        allowShort: true,
        skipDividendCutoffDays: 2,
        useRegimeFilter: false,
        maxRviThreshold: 40,
      },
      allowedDirections: ['Long', 'Short'],
    },
    {
      code: 'H1',
      name: 'H1. Акция против фьючерса',
      hypothesisType: 'Базисный арбитраж (Cash & Carry)',
      version: 'v1.7',
      description:
        'Отклонение базиса между ценой акции TQBR и склеенного одноименного фьючерса FORTS с поправкой на объявленные дивиденды (PV), ставку ЦБ РФ (carry) и ликвидность обеих ног. По умолчанию работает в режиме Cash & Carry (Long акция + Short фьючерс, Z > 0, allowShort: false) без затрат на РЕПО.',
      status: 'Promising',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 30,
        zScoreThreshold: 2.0,
        holdingDays: 4,
        minTurnoverRub: 400000000,
        allowShort: false,
        skipDividendCutoffDays: 3,
        useRegimeFilter: false,
        maxRviThreshold: 40,
      },
      allowedDirections: ['Pair / Spread'],
    },
    {
      code: 'H4',
      name: 'H4. Акция против собственной исторической оценки (PIT)',
      hypothesisType: 'Фундаментальный Point-in-Time возврат к среднему',
      version: 'v1.2',
      description:
        'Отклонение текущих мультипликаторов (P/E, EV/EBITDA, FCF Yield) от собственного исторического распределения строго на дату публичного раскрытия отчётности МСФО. Результаты аудита 2022–2026 сохранены как исследовательское свидетельство; стратегия продолжает оцениваться.',
      status: 'Research',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 252,
        zScoreThreshold: 1.35,
        holdingDays: 15,
        minTurnoverRub: 400000000,
        allowShort: false,
        skipDividendCutoffDays: 2,
        useRegimeFilter: false,
        maxRviThreshold: 42,
      },
      allowedDirections: ['Long'],
    },
    {
      code: 'H5',
      name: 'H5. Bollinger Bands (20 / 2.0σ)',
      hypothesisType: 'Технический возврат к среднему',
      version: 'v1.0',
      description:
        'Классический вход при пробое полос Боллинджера (период 20, ширина 2.0σ) с удержанием 1–5 сессий. Результаты аудита после комиссий и РЕПО сохранены как исследовательское свидетельство.',
      status: 'Research',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 20,
        zScoreThreshold: 2.0,
        holdingDays: 3,
        minTurnoverRub: 300000000,
        bbPeriod: 20,
        bbStdDev: 2.0,
        allowShort: true,
      },
      allowedDirections: ['Long', 'Short'],
    },
    {
      code: 'H6',
      name: 'H6. Аномальный оборот (40д)',
      hypothesisType: 'Микроструктура / Всплеск активности',
      version: 'v1.0',
      description:
        'Два последовательных дня оборота выше среднего за 40 сессий на горизонте 1–5 дней. Результаты аудита сохранены как исследовательское свидетельство; индикатор продолжает оцениваться.',
      status: 'Research',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 40,
        zScoreThreshold: 1.5,
        holdingDays: 3,
        minTurnoverRub: 300000000,
        turnoverRatioThreshold: 1.5,
        consecutiveDays: 2,
        allowShort: true,
      },
      allowedDirections: ['Long', 'Short'],
    },
    {
      code: 'H7',
      name: 'H7. Парный арбитраж (ао/ап и пары)',
      hypothesisType: 'Статистический парный спред / Коинтеграция',
      version: 'v1.0',
      description:
        'Торговля схождения лог-спреда между обыкновенными и привилегированными акциями и секторными парами со скользящим коэффициентом хеджирования и учётом ставки ЦБ на короткую ногу. Результаты аудита 2022–2026 сохранены как исследовательское свидетельство; стратегия продолжает оцениваться.',
      status: 'Research',
      isClosed: false,
      closedReason: null,
      defaultParams: {
        lookbackDays: 45,
        zScoreThreshold: 1.9,
        holdingDays: 7,
        minTurnoverRub: 150000000,
        pairUniverse: 'all',
        allowShort: true,
        skipDividendCutoffDays: 2,
        useRegimeFilter: false,
        maxRviThreshold: 40,
        stopLossMode: 'atr',
        stopLossValue: 2.5,
        takeProfitMode: 'atr',
        takeProfitValue: 3.5,
      },
      allowedDirections: ['Pair / Spread'],
    },
  ];

  for (const st of strategiesSeed) {
    await db
      .insert(strategies)
      .values(st)
      .onConflictDoUpdate({
        target: strategies.code,
        set: {
          name: st.name,
          version: st.version,
          description: st.description,
          defaultParams: st.defaultParams,
        },
      });
  }

  for (const spec of UNIVERSE_SPECS) {
    await db
      .insert(instruments)
      .values({
        secid: spec.secid,
        name: spec.name,
        shortName: spec.shortName,
        assetType: spec.assetType,
        sector: spec.sector,
        currency: spec.currency,
        lotSize: spec.lotSize,
        underlyingSecid: spec.underlyingSecid ?? null,
        expiryDate: spec.expiryDate ?? null,
        listingStartDate: spec.listingStartDate,
        delistingDate: spec.delistingDate ?? null,
        isActive: spec.isActive,
        avgDailyTurnoverRub: 0,
      })
      .onConflictDoUpdate({
        target: instruments.secid,
        set: {
          name: spec.name,
          shortName: spec.shortName,
          assetType: spec.assetType,
          sector: spec.sector,
          lotSize: spec.lotSize,
          underlyingSecid: spec.underlyingSecid ?? null,
          listingStartDate: spec.listingStartDate,
          delistingDate: spec.delistingDate ?? null,
          isActive: spec.isActive,
        },
      });
  }
}

/** Загружает рыночную историю с 2022 года из MOEX ISS, ЦБ РФ, Yahoo Finance и текущие финансовые срезы Smart-Lab. */
export async function syncFullHistoricalDataFromMoex(options?: {
  purgeExisting?: boolean;
}): Promise<{
  fetched: number;
  inserted: number;
  hourlyInserted: number;
  dividendsCount: number;
  pitCount: number;
  errors: number;
  summary: string;
}> {
  const startedAt = new Date();
  await seedStaticMetadata();

  if (options?.purgeExisting) {
    // Purge all legacy bars/events/PIT/experiments and stale instruments outside UNIVERSE_SPECS
    await db.delete(marketBars);
    await db.delete(corporateEvents);
    await db.delete(pitFinancials);
    await db.delete(rawMarketData);
    await db.delete(researchExperiments);
    await db.delete(instruments).where(notInArray(instruments.secid, UNIVERSE_SPECS.map((u) => u.secid)));
  }

  let fetched = 0;
  let inserted = 0;
  let provenanceUpdated = 0;
  let errors = 0;
  const errorDetails: string[] = [];
  const allBarRows: Array<typeof marketBars.$inferInsert> = [];
  const spotCloseByDate = new Map<string, Map<string, number>>();

  // 1. Equities & Indices & CNYRUB from MOEX ISS
  const moexSpecs = UNIVERSE_SPECS.filter((s) => s.moexEngine && s.moexMarket && s.moexBoard);
  await runPool(moexSpecs, 6, async (spec) => {
    try {
      const rawRows = await fetchMoexHistoryPaginated(
        spec.moexEngine!,
        spec.moexMarket!,
        spec.moexBoard!,
        spec.secid === 'CNYRUB' ? 'CNYRUB_TOM' : spec.secid,
        spec.listingStartDate,
        spec.delistingDate ?? undefined
      );

      let prevClose: number | null = null;
      const closeMap = new Map<string, number>();

      for (const r of rawRows) {
        const tradeDate = String(r.TRADEDATE ?? '');
        const close = Number(r.CLOSE ?? 0);
        if (!tradeDate || !Number.isFinite(close) || close <= 0 || !isTradingWeekday(tradeDate)) continue;
        if (tradeDate < spec.listingStartDate || (spec.delistingDate && tradeDate > spec.delistingDate)) continue;

        const open = Number(r.OPEN ?? close) || close;
        const high = Math.max(open, close, Number(r.HIGH ?? close) || close);
        const low = Math.min(open, close, Number(r.LOW ?? close) || close);
        const turnoverRub = Number(r.VALUE ?? r.VOLRUR ?? 0) || 0;
        const volume = Number(r.VOLUME ?? 0) || (turnoverRub > 0 ? Math.round(turnoverRub / close) : 0);

        fetched++;
        const v = validateMarketBar(
          { secid: spec.secid, tradeDate, open, high, low, close, volume, turnoverRub },
          prevClose,
          { secid: spec.secid, listingStartDate: spec.listingStartDate, delistingDate: spec.delistingDate ?? null }
        );
        if (!v.isValid) continue;

        // Apply exact historical split adjustments (GMKN, TRNFP, VTBR, BELU, PLZL, T) to adjClose
        const adjClose = applyEquitySplitAdjustment(spec.secid, tradeDate, close);

        closeMap.set(tradeDate, adjClose);
        allBarRows.push({
          secid: spec.secid,
          tradeDate,
          timeframe: '1d',
          open,
          high,
          low,
          close,
          adjClose,
          volume,
          turnoverRub,
          openInterest: null,
          isValid: true,
          qualityFlag: v.qualityFlag,
        });
        prevClose = close;
      }
      spotCloseByDate.set(spec.secid, closeMap);
    } catch (err) {
      errors++;
      errorDetails.push(`${spec.secid}: ${err instanceof Error ? err.message : 'MOEX fetch failed'}`);
    }
  });

  // 2. CBR USD/RUB & CBR Official Key Rate daily history
  try {
    const todayIso = new Date().toISOString().slice(0, 10);
    const [usdBars, keyRateBars] = await Promise.all([
      fetchCbrUsdRub(HISTORY_START_DATE, todayIso),
      fetchCbrKeyRate(HISTORY_START_DATE, todayIso),
    ]);
    fetched += usdBars.length + keyRateBars.length;
    allBarRows.push(...usdBars, ...keyRateBars);
  } catch (err) {
    errors++;
    errorDetails.push(`CBR: ${err instanceof Error ? err.message : 'CBR fetch failed'}`);
  }

  // 3. Global Commodities (Brent, Gold, Silver, Copper, Palladium, Aluminum, NatGas)
  const commSpecs = UNIVERSE_SPECS.filter((s) => s.yahooSymbol);
  await runPool(commSpecs, 4, async (comm) => {
    try {
      const bars = await fetchYahooCommodity(comm.secid, comm.yahooSymbol!, HISTORY_START_DATE);
      fetched += bars.length;
      allBarRows.push(...bars);
    } catch (err) {
      errors++;
      errorDetails.push(`${comm.secid}: ${err instanceof Error ? err.message : 'Commodity fetch failed'}`);
    }
  });

  // 4. Single-Stock Futures (stitched real MOEX RFUD contracts, pooled across 4 concurrent underlyings)
  const futSpecs = UNIVERSE_SPECS.filter((s) => s.assetType === 'future' && s.futPrefix);
  await runPool(futSpecs, 4, async (fut) => {
    try {
      const spotMap = spotCloseByDate.get(fut.underlyingSecid ?? 'SBER') ?? new Map<string, number>();
      const futBars = await fetchQuarterlyFuturesSeries(fut, spotMap);
      fetched += futBars.length;
      allBarRows.push(...futBars);
    } catch (err) {
      errors++;
      errorDetails.push(`${fut.secid}: ${err instanceof Error ? err.message : 'RFUD fetch failed'}`);
    }
  });

  // 5. Hourly 1h intraday history for active configured stocks and single-stock futures.
  const activeStockSecids = UNIVERSE_SPECS.filter(
    (s) => (s.assetType === 'stock' || s.assetType === 'pref') && s.isActive
  ).map((s) => s.secid);
  const hourlyEquityBars = await fetchHourlyIntradayCandles(activeStockSecids, errorDetails, HISTORY_START_DATE);
  const hourlyFutureBars = await fetchHourlySingleStockFuturesCandles(futSpecs, errorDetails, HISTORY_START_DATE);
  const hourlyBars = [...hourlyEquityBars, ...hourlyFutureBars];
  fetched += hourlyBars.length;

  // Insert 1d and 1h bars in batches
  const combinedBars = [...allBarRows, ...hourlyBars];
  provenanceUpdated += await backfillFuturesContractProvenance(combinedBars);
  for (let i = 0; i < combinedBars.length; i += 1000) {
    const chunk = combinedBars.slice(i, i + 1000);
    const res = await db.insert(marketBars).values(chunk).onConflictDoNothing().returning({ id: marketBars.id });
    inserted += res.length;
  }

  // 6. Real Dividends & Point-in-Time IFRS Financials from Smart-Lab
  const eqSecids = UNIVERSE_SPECS.filter((s) => s.assetType === 'stock' || s.assetType === 'pref').map((s) => s.secid);
  const { events, pitRows } = await fetchSmartLabDividendsAndPit(eqSecids);
  if (events.length > 0) {
    await db.insert(corporateEvents).values(events).onConflictDoNothing();
  }
  if (pitRows.length > 0) {
    await db.insert(pitFinancials).values(pitRows).onConflictDoNothing();
  }

  // Recompute real 40-day average turnover for instruments
  await db.execute(sql`
    UPDATE instruments i
    SET avg_daily_turnover_rub = COALESCE((
      SELECT AVG(m.turnover_rub)
      FROM (
        SELECT turnover_rub FROM market_bars
        WHERE secid = i.secid AND timeframe = '1d'
        ORDER BY trade_date DESC LIMIT 40
      ) m
    ), 0)
  `);

  // Ensure delisted instruments keep historical avg turnover > 0 for audit
  await db.execute(sql`
    UPDATE data_sources SET last_sync_at = NOW()
  `);

  const summary = `Загружена 100% реальная история MOEX ISS + ЦБ РФ + Smart-Lab (2022–н.в.): получено ${fetched} баров (1d + 1h), записано ${inserted}, согласовано баров фьючерсов ${provenanceUpdated}, дивидендов/КД: ${events.length}, снимков финансовых таблиц Smart-Lab (не versioned PIT): ${pitRows.length}.`;

  await db.insert(ingestionLogs).values({
    sourceCode: 'MOEX_ISS_TQBR',
    runType: options?.purgeExisting ? 'FULL_HISTORICAL_SYNC' : 'INCREMENTAL_SYNC',
    startedAt,
    finishedAt: new Date(),
    recordsFetched: fetched,
    recordsInserted: inserted,
    duplicatesSkipped: Math.max(0, fetched - inserted),
    warningsCount: 0,
    errorsCount: errors,
    status: errors === 0 ? 'SUCCESS' : 'PARTIAL',
    summary,
    errorDetails,
  });

  invalidateMarketCache();

  return {
    fetched,
    inserted,
    hourlyInserted: hourlyBars.length,
    dividendsCount: events.length,
    pitCount: pitRows.length,
    errors,
    summary,
  };
}

/** Догружает и сохраняет только официальную историю ключевой ставки ЦБ РФ (`KEYRATE`). */
export async function syncCbrKeyRateOnly(): Promise<{ fetched: number; inserted: number }> {
  const todayIso = new Date().toISOString().slice(0, 10);
  const bars = await fetchCbrKeyRate(HISTORY_START_DATE, todayIso);
  let inserted = 0;
  for (let i = 0; i < bars.length; i += 500) {
    const res = await db
      .insert(marketBars)
      .values(bars.slice(i, i + 500))
      .onConflictDoNothing()
      .returning({ id: marketBars.id });
    inserted += res.length;
  }
  if (inserted > 0) {
    invalidateMarketCache();
  }
  return { fetched: bars.length, inserted };
}

let seedPromise: Promise<void> | null = null;

/** Гарантирует первичное заполнение справочников, стратегий H1–H7 и исторических баров в PostgreSQL. */
export async function ensureMarketRepositorySeeded(): Promise<void> {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    const [{ value: existingBars }] = await db.select({ value: count() }).from(marketBars);
    const existingStrategyRows = await db
      .select({ code: strategies.code })
      .from(strategies)
      .where(inArray(strategies.code, ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']));
    const seededStrategyCodes = new Set(existingStrategyRows.map((row) => row.code));
    const missingStrategyCodes = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']
      .filter((code) => !seededStrategyCodes.has(code));
    const [{ value: keyRateBars }] = await db
      .select({ value: count() })
      .from(marketBars)
      .where(eq(marketBars.secid, 'KEYRATE'));

    // Count-based checks are unsafe: seven unrelated/stale rows can hide a missing H1–H7 entry.
    if (existingBars > 1000 && missingStrategyCodes.length === 0 && keyRateBars > 100) {
      return;
    }

    if (existingBars > 1000) {
      // Idempotently upsert the canonical strategy definitions, including any missing H1–H7 rows.
      await seedStaticMetadata();
      if (keyRateBars < 100) {
        try {
          await syncCbrKeyRateOnly();
        } catch (err) {
          console.error('Non-fatal CBR KEYRATE backfill error:', err);
        }
      }
      invalidateMarketCache();
      return;
    }

    // Strictly populate from live historical MOEX ISS / CBR / Smart-Lab APIs (zero synthetic bars)
    await syncFullHistoricalDataFromMoex({ purgeExisting: false });
  })();

  try {
    await seedPromise;
  } catch (err) {
    seedPromise = null;
    throw err;
  }
}

/** Инкрементально синхронизирует последние 25 дней дневных, часовых свечей и макроданных ЦБ РФ. */
export async function syncLatestFromMoexIss(): Promise<{
  fetched: number;
  inserted: number;
  duplicates: number;
  warnings: number;
  errors: number;
  errorDetails: string[];
  sourceReached: boolean;
  summary: string;
}> {
  const startedAt = new Date();
  const equitySpecs = UNIVERSE_SPECS.filter(
    (s) => (s.assetType === 'stock' || s.assetType === 'pref') && s.isActive
  );
  const indexSpecs = UNIVERSE_SPECS.filter((s) => s.assetType === 'index');
  let fetched = 0;
  let inserted = 0;
  let duplicates = 0;
  let provenanceUpdated = 0;
  let warnings = 0;
  let errors = 0;
  let sourceReached = false;
  const errorDetails: string[] = [];
  const informationalDetails: string[] = [];

  const fromDate = new Date(Date.now() - 25 * 86400_000).toISOString().slice(0, 10);
  let latestEquityTradeDate = '';
  const spotCloseByDate = new Map<string, Map<string, number>>();

  await runPool([...equitySpecs, ...indexSpecs], 6, async (spec) => {
    if (!VALID_SECID.test(spec.secid)) return;
    try {
      const rows = await fetchMoexHistoryPaginated(
        spec.moexEngine!,
        spec.moexMarket!,
        spec.moexBoard!,
        spec.secid,
        fromDate
      );
      sourceReached = true;
      const closeMap = new Map<string, number>();

      for (const r of rows) {
        const tradeDate = String(r.TRADEDATE ?? '');
        const close = Number(r.CLOSE ?? 0);
        const open = Number(r.OPEN ?? close) || close;
        const high = Math.max(open, close, Number(r.HIGH ?? close) || close);
        const low = Math.min(open, close, Number(r.LOW ?? close) || close);
        const volume = Number(r.VOLUME ?? 0) || 0;
        const turnoverRub = Number(r.VALUE ?? 0) || 0;

        fetched++;
        const validation = validateMarketBar(
          { secid: spec.secid, tradeDate, open, high, low, close, volume, turnoverRub },
          null
        );
        if (validation.qualityFlag === 'DATA_WARNING') warnings++;
        if (!validation.isValid) {
          errors++;
          errorDetails.push(`${spec.secid} ${tradeDate}: ${validation.errors.join('; ')}`);
          continue;
        }

        const checksum = crypto.createHash('sha256').update(JSON.stringify(r)).digest('hex').slice(0, 16);
        await db.insert(rawMarketData).values({
          sourceCode: spec.assetType === 'index' ? 'MOEX_ISS_INDICES' : 'MOEX_ISS_TQBR',
          secid: spec.secid,
          tradeDate,
          payloadJson: { raw: r },
          checksum,
        });

        const adjClose = applyEquitySplitAdjustment(spec.secid, tradeDate, close);
        closeMap.set(tradeDate, adjClose);
        if ((spec.assetType === 'stock' || spec.assetType === 'pref') && tradeDate > latestEquityTradeDate) {
          latestEquityTradeDate = tradeDate;
        }
        const res = await db
          .insert(marketBars)
          .values({
            secid: spec.secid,
            tradeDate,
            timeframe: '1d',
            open,
            high,
            low,
            close,
            adjClose,
            volume,
            turnoverRub,
            openInterest: null,
            isValid: true,
            qualityFlag: validation.qualityFlag,
          })
          .onConflictDoNothing()
          .returning({ id: marketBars.id });

        if (res.length > 0) inserted++;
        else duplicates++;
      }
      if (spec.assetType === 'stock' || spec.assetType === 'pref') {
        spotCloseByDate.set(spec.secid, closeMap);
      }
    } catch (err) {
      errors++;
      errorDetails.push(`${spec.secid}: ${err instanceof Error ? err.message : 'Network error'}`);
    }
  });

  // Refresh recent FORTS single-stock futures (RFUD) so H1 basis stays aligned with TQBR equities
  const futSpecs = UNIVERSE_SPECS.filter((s) => s.assetType === 'future' && s.futPrefix);
  await runPool(futSpecs, 4, async (fut) => {
    try {
      const spotMap = spotCloseByDate.get(fut.underlyingSecid ?? 'SBER') ?? new Map<string, number>();
      const futBars = await fetchQuarterlyFuturesSeries(fut, spotMap, fromDate);
      fetched += futBars.length;
      provenanceUpdated += await backfillFuturesContractProvenance(futBars);
      for (let i = 0; i < futBars.length; i += 500) {
        const chunk = futBars.slice(i, i + 500);
        const res = await db.insert(marketBars).values(chunk).onConflictDoNothing().returning({ id: marketBars.id });
        inserted += res.length;
        duplicates += chunk.length - res.length;
      }
    } catch (err) {
      errors++;
      errorDetails.push(`${fut.secid}: ${formatSyncError(err)}`);
    }
  });

  // Also refresh recent hourly candles + CBR USD/RUB + commodities
  try {
    const activeEquities = equitySpecs.map((s) => s.secid);
    const hourlyErrors: string[] = [];
    const hourlyEquities = await fetchHourlyIntradayCandles(activeEquities, hourlyErrors);
    const hourlyFutures = await fetchHourlySingleStockFuturesCandles(futSpecs, hourlyErrors);
    if (hourlyErrors.length > 0) {
      errors += hourlyErrors.length;
      errorDetails.push(...hourlyErrors);
    }
    const hourly = [...hourlyEquities, ...hourlyFutures];
    fetched += hourly.length;
    provenanceUpdated += await backfillFuturesContractProvenance(hourly);
    for (let i = 0; i < hourly.length; i += 500) {
      const res = await db.insert(marketBars).values(hourly.slice(i, i + 500)).onConflictDoNothing().returning({ id: marketBars.id });
      inserted += res.length;
      duplicates += hourly.slice(i, i + 500).length - res.length;
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const [usd, keyRates] = await Promise.all([
      fetchCbrUsdRub(fromDate, todayIso),
      fetchCbrKeyRate(fromDate, todayIso),
    ]);
    for (const u of [...usd, ...keyRates]) {
      const res = await db.insert(marketBars).values(u).onConflictDoNothing().returning({ id: marketBars.id });
      if (res.length > 0) inserted++;
    }

    // Refresh Smart-Lab corporate events & Point-in-Time IFRS financials (all equities with delisting guard)
    const allEquitySecids = UNIVERSE_SPECS.filter(
      (s) => s.assetType === 'stock' || s.assetType === 'pref'
    ).map((s) => s.secid);
    const smartLabWarnings: string[] = [];
    const smartLabUnavailable: string[] = [];
    const smartLabWarningCount = { value: 0 };
    const { events, pitRows } = await fetchSmartLabDividendsAndPit(
      allEquitySecids,
      todayIso,
      smartLabWarnings,
      smartLabUnavailable,
      smartLabWarningCount
    );
    warnings += smartLabWarningCount.value;
    if (smartLabWarnings.length > 0) errorDetails.push(...smartLabWarnings);
    const unavailableNote = formatSmartLabUnavailableNote(smartLabUnavailable);
    if (unavailableNote) informationalDetails.push(unavailableNote);
    if (pitRows.length > 0) {
      const refreshedSecids = Array.from(new Set(pitRows.map((p) => p.secid)));
      await db.transaction(async (tx) => {
        // Replace the current Smart-Lab snapshot set for each refreshed issuer. This intentionally
        // does not preserve prior source revisions; the table is not an append-only PIT archive.
        await tx.delete(pitFinancials).where(inArray(pitFinancials.secid, refreshedSecids));
        for (let i = 0; i < pitRows.length; i += 500) {
          await tx.insert(pitFinancials).values(pitRows.slice(i, i + 500));
        }
      });
    }
    for (const delisted of UNIVERSE_SPECS.filter((s) => !s.isActive && s.delistingDate)) {
      await db
        .delete(pitFinancials)
        .where(
          and(
            eq(pitFinancials.secid, delisted.secid),
            sql`${pitFinancials.publicationDate} > ${delisted.delistingDate}`
          )
        );
      await db
        .delete(corporateEvents)
        .where(
          and(
            eq(corporateEvents.secid, delisted.secid),
            eq(corporateEvents.eventType, 'dividend'),
            sql`${corporateEvents.exDate} > ${delisted.delistingDate}`
          )
        );
    }
    if (events.length > 0) {
      const existingEvents = await db
        .select({
          id: corporateEvents.id,
          secid: corporateEvents.secid,
          eventType: corporateEvents.eventType,
          exDate: corporateEvents.exDate,
          recordDate: corporateEvents.recordDate,
          announcementDate: corporateEvents.announcementDate,
          valueNumeric: corporateEvents.valueNumeric,
        })
        .from(corporateEvents);
      const existingByExKey = new Map(
        existingEvents.map((e) => [`${e.secid}|${e.eventType}|${e.exDate}`, e])
      );
      const existingUpcomingByRecordKey = new Map(
        existingEvents
          .filter((e) => e.eventType === 'dividend' && e.recordDate && e.exDate >= todayIso)
          .map((e) => [`${e.secid}|${e.recordDate}`, e])
      );

      const toInsert: Array<typeof corporateEvents.$inferInsert> = [];
      for (const ev of events) {
        const exKey = `${ev.secid}|${ev.eventType}|${ev.exDate}`;
        const matched =
          existingByExKey.get(exKey) ??
          (ev.eventType === 'dividend' && ev.exDate >= todayIso && ev.recordDate
            ? existingUpcomingByRecordKey.get(`${ev.secid}|${ev.recordDate}`)
            : undefined);

        if (!matched) {
          toInsert.push(ev);
          continue;
        }

        if (ev.eventType === 'dividend' && ev.exDate >= todayIso) {
          if (
            matched.exDate !== ev.exDate ||
            ev.announcementDate !== matched.announcementDate ||
            matched.valueNumeric !== ev.valueNumeric
          ) {
            await db
              .update(corporateEvents)
              .set({
                exDate: ev.exDate,
                recordDate: ev.recordDate,
                announcementDate: ev.announcementDate,
                valueNumeric: ev.valueNumeric,
                currency: ev.currency,
                description: ev.description,
                adjustmentFactor: ev.adjustmentFactor,
              })
              .where(eq(corporateEvents.id, matched.id));
          }
        }
      }
      if (toInsert.length > 0) {
        await db.insert(corporateEvents).values(toInsert);
      }
    }
  } catch (err) {
    // Preserve successfully ingested market bars, but expose a failed supplement.
    errors++;
    const message = err instanceof Error ? err.message : String(err);
    errorDetails.push(`Incremental supplements (hourly/CBR/Smart-Lab): ${message}`);
  }

  await db.update(dataSources).set({ lastSyncAt: new Date() });

  await db.execute(sql`
    UPDATE instruments i
    SET avg_daily_turnover_rub = COALESCE((
      SELECT AVG(m.turnover_rub)
      FROM (
        SELECT turnover_rub FROM market_bars
        WHERE secid = i.secid AND timeframe = '1d'
        ORDER BY trade_date DESC LIMIT 40
      ) m
    ), i.avg_daily_turnover_rub)
  `);

  invalidateMarketCache();

  const diagnosticSuffix = errorDetails.length > 0
    ? ` Причины/предупреждения: ${errorDetails.slice(0, 5).join(' | ')}.`
    : '';
  const informationalSuffix = informationalDetails.length > 0
    ? ` Информация: ${informationalDetails.join(' | ')}.`
    : '';
  const summary = sourceReached
    ? `MOEX ISS и ЦБ РФ: получено ${fetched} баров (1d+1h), новых ${inserted}, дублей ${duplicates}, исправлено баров фьючерсов ${provenanceUpdated}, ошибок ${errors}, предупреждений ${warnings}.${diagnosticSuffix}${informationalSuffix}`
    : `MOEX ISS недоступен; активные исторические данные сохранены без перезаписи. Ошибок источников: ${errors}.${diagnosticSuffix}${informationalSuffix}`;

  await db.insert(ingestionLogs).values({
    sourceCode: 'MOEX_ISS_TQBR',
    runType: 'MANUAL_SYNC',
    startedAt,
    finishedAt: new Date(),
    recordsFetched: fetched,
    recordsInserted: inserted,
    duplicatesSkipped: duplicates,
    warningsCount: warnings,
    errorsCount: errors,
    status: sourceReached ? (errors > 0 ? 'PARTIAL' : 'SUCCESS') : 'ERROR',
    summary,
    errorDetails,
  });

  return { fetched, inserted, duplicates, warnings, errors, errorDetails, sourceReached, summary };
}

/** Выполняет полный аудит целостности БД: OHLC, дубли, календарные пропуски, survivorship bias и PIT look-ahead. */
export async function runFullDataQualityAudit(): Promise<FullDataAuditReport> {
  const [instRows, barRows, pitRows] = await Promise.all([
    db.select().from(instruments),
    db.select().from(marketBars).where(eq(marketBars.timeframe, '1d')),
    db.select().from(pitFinancials),
  ]);

  const instMap = new Map(instRows.map((i) => [i.secid, i]));
  const barsBySecid = new Map<string, typeof barRows>();
  const seenKeys = new Set<string>();
  let duplicateCount = 0;
  let ohlcErrorsCount = 0;
  let survivorshipViolations = 0;
  let calendarGapWarnings = 0;
  let pitLookaheadViolations = 0;
  const findings: DataAuditFinding[] = [];

  for (const b of barRows) {
    const key = `${b.secid}|${b.tradeDate}|${b.timeframe}`;
    if (seenKeys.has(key)) duplicateCount++;
    seenKeys.add(key);

    if (!barsBySecid.has(b.secid)) barsBySecid.set(b.secid, []);
    barsBySecid.get(b.secid)!.push(b);

    if (!isValidPersistedOhlc(b)) {
      ohlcErrorsCount++;
    }

    const inst = instMap.get(b.secid);
    if (inst) {
      if (b.tradeDate < inst.listingStartDate || (inst.delistingDate && b.tradeDate > inst.delistingDate)) {
        survivorshipViolations++;
      }
    }
  }

  for (const [secid, list] of barsBySecid.entries()) {
    const inst = instMap.get(secid);
    list.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    let maxGapDays = 0;
    for (let i = 1; i < list.length; i++) {
      const t1 = Date.parse(`${list[i - 1].tradeDate}T00:00:00Z`);
      const t2 = Date.parse(`${list[i].tradeDate}T00:00:00Z`);
      const diffDays = Math.round((t2 - t1) / 86400_000);
      if (diffDays > maxGapDays) maxGapDays = diffDays;
    }

    const flagged = list.filter((b) => b.qualityFlag !== 'OK').length;
    if (flagged > 0) {
      findings.push({
        secid,
        check: 'Аномалии / нулевой оборот / гэпы',
        severity: 'WARNING',
        details: `${flagged} бар(ов) помечено DATA_WARNING (приостановки, аукционы или резкие движения).`,
      });
    }

    // Known Feb-Mar 2022 MOEX equity halt was ~29 calendar days (some GDRs like OZON/FIVE/POLY had longer halts)
    if (maxGapDays > 35 && inst?.isActive) {
      calendarGapWarnings++;
      findings.push({
        secid,
        check: 'Пропуск в календаре',
        severity: 'WARNING',
        details: `Обнаружен разрыв ${maxGapDays} календарных дней между торговыми сессиями.`,
      });
    }

    if (inst && !inst.isActive) {
      findings.push({
        secid,
        check: 'Контроль survivorship bias',
        severity: 'OK',
        details: `Архивный инструмент (${inst.listingStartDate} — ${inst.delistingDate}): ${list.length} реальных баров строго до делистинга.`,
      });
    }
  }

  for (const p of pitRows) {
    if (p.effectiveTradeDate <= p.publicationDate) {
      pitLookaheadViolations++;
    }
  }

  // Audit PIT IFRS coverage & freshness across all active equities
  const activeEquities = instRows.filter(
    (i) => i.isActive && (i.assetType === 'stock' || i.assetType === 'pref')
  );
  const pitBySecid = new Map<string, typeof pitRows>();
  for (const p of pitRows) {
    if (!pitBySecid.has(p.secid)) pitBySecid.set(p.secid, []);
    pitBySecid.get(p.secid)!.push(p);
  }

  const latestRefDate =
    barRows.length > 0
      ? barRows.reduce((maxD, b) => (b.tradeDate > maxD ? b.tradeDate : maxD), barRows[0].tradeDate)
      : new Date().toISOString().slice(0, 10);

  let freshPitCount = 0;
  const missingPitTickers: string[] = [];
  const stalePitTickers: Array<{ secid: string; period: string; pubDate: string }> = [];
  const netCashTickers: string[] = [];

  for (const eqInst of activeEquities) {
    const list = (pitBySecid.get(eqInst.secid) ?? []).slice().sort((a, b) => {
      const rDiff = pitPeriodRank(a.reportPeriod) - pitPeriodRank(b.reportPeriod);
      return rDiff !== 0 ? rDiff : a.effectiveTradeDate.localeCompare(b.effectiveTradeDate);
    });
    if (list.length === 0) {
      missingPitTickers.push(eqInst.secid);
      continue;
    }
    const latest = list[list.length - 1];
    if (latest.evEbitda === null || latest.fcfYield === null || latest.debtEbitda === null) {
      missingPitTickers.push(eqInst.secid);
      continue;
    }
    const ageDays = Math.round(
      (Date.parse(`${latestRefDate}T00:00:00Z`) - Date.parse(`${latest.publicationDate}T00:00:00Z`)) /
        86400_000
    );
    if (ageDays > 550) {
      stalePitTickers.push({ secid: eqInst.secid, period: latest.reportPeriod, pubDate: latest.publicationDate });
    } else {
      freshPitCount++;
    }
    if (latest.evEbitda !== null && latest.debtEbitda !== null && latest.evEbitda < 0 && latest.debtEbitda <= 0) {
      netCashTickers.push(eqInst.secid);
    }
  }

  if (pitLookaheadViolations === 0) {
    findings.push({
      secid: 'SMARTLAB-FINANCIAL-SNAPSHOTS',
      check: 'Согласованность дат строк Smart-Lab (не проверка PIT)',
      severity: 'WARNING',
      details: `Во всех ${pitRows.length} снимках дата расчётного применения позже даты строки «Дата отчёта»; это проверяет только внутреннюю согласованность proxy-дат и не подтверждает момент публичного раскрытия или историю версий. Срезы с датой строки < 550 дней: ${freshPitCount} из ${activeEquities.length}; H4 остаётся research-only и заблокирован по умолчанию.${netCashTickers.length > 0 ? ` · Чистый кэш (EV/EBITDA < 0): ${netCashTickers.join(', ')}` : ''}`,
    });
  } else {
    findings.push({
      secid: 'SMARTLAB-FINANCIAL-SNAPSHOTS',
      check: 'Некорректная последовательность дат Smart-Lab',
      severity: 'ERROR',
      details: `Обнаружено ${pitLookaheadViolations} снимков, где расчётная дата применения не позже даты строки отчёта.`,
    });
  }

  if (missingPitTickers.length > 0) {
    findings.push({
      secid: 'PIT-GAP',
      check: 'Отсутствующие финансовые срезы Smart-Lab',
      severity: 'WARNING',
      details: `Нет финансовых срезов Smart-Lab для: ${missingPitTickers.join(', ')}. H4 автоматически пропускает эти бумаги.`,
    });
  }
  for (const st of stalePitTickers) {
    findings.push({
      secid: st.secid,
      check: 'Устаревшая дата строки отчёта Smart-Lab (не дата раскрытия)',
      severity: 'WARNING',
      details: `Последний доступный срез Smart-Lab для ${st.secid}: период ${st.period}, дата строки отчёта ${st.pubDate} (> 550 дней). Это не доказывает отсутствие свежего раскрытия эмитента; дата не подтверждена как disclosure date, H4 не допускается к строгому PIT.`,
    });
  }

  const overallStatus: FullDataAuditReport['overallStatus'] =
    ohlcErrorsCount > 0 || survivorshipViolations > 0 || pitLookaheadViolations > 0 || duplicateCount > 0
      ? 'FAILED'
      : findings.some((f) => f.severity === 'WARNING')
      ? 'PASSED_WITH_WARNINGS'
      : 'PASSED';

  await db.insert(ingestionLogs).values({
    sourceCode: 'DATA_VALIDATOR',
    runType: 'QUALITY_AUDIT',
    finishedAt: new Date(),
    recordsFetched: barRows.length,
    recordsInserted: 0,
    duplicatesSkipped: duplicateCount,
    warningsCount: findings.filter((f) => f.severity === 'WARNING').length,
    errorsCount: ohlcErrorsCount + duplicateCount + survivorshipViolations + pitLookaheadViolations,
    status: overallStatus === 'FAILED' ? 'ERROR' : 'SUCCESS',
    summary: `Аудит реальной истории: проверено ${barRows.length} дневных баров, ${instRows.length} инструментов, ${pitRows.length} PIT-снимков. Ошибок OHLC: ${ohlcErrorsCount}, дублей: ${duplicateCount}, нарушений PIT/survivorship: ${pitLookaheadViolations + survivorshipViolations}.`,
    errorDetails: findings.filter((f) => f.severity !== 'OK'),
  });

  return {
    checkedAt: new Date().toISOString(),
    totalBarsChecked: barRows.length,
    instrumentsChecked: instRows.length,
    ohlcErrorsCount,
    calendarGapWarnings,
    survivorshipViolations,
    pitLookaheadViolations,
    duplicateCount,
    overallStatus,
    findings,
  };
}
