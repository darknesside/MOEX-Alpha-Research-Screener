import { asc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  corporateEvents,
  instruments,
  marketBars,
  pitFinancials,
  strategies,
} from '../db/schema.ts';

export interface BarPoint {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  adjClose: number;
  volume: number;
  turnoverRub: number;
  openInterest: number | null;
  isValid: boolean;
  qualityFlag: string;
}

export interface InstrumentMeta {
  secid: string;
  name: string;
  shortName: string;
  assetType: string;
  sector: string;
  currency: string;
  lotSize: number;
  underlyingSecid: string | null;
  expiryDate: string | null;
  listingStartDate: string;
  delistingDate: string | null;
  isActive: boolean;
  avgDailyTurnoverRub: number;
}

export interface PitSnapshot {
  secid: string;
  reportPeriod: string;
  standard: string;
  publicationDate: string;
  effectiveTradeDate: string;
  isRestatement: boolean;
  pe: number;
  evEbitda: number;
  pb: number;
  evSales: number;
  fcfYield: number;
  debtEbitda: number;
  roe: number;
}

export interface MarketDataset {
  allDates: string[];
  dateToIndex: Map<string, number>;
  instrumentsBySecid: Map<string, InstrumentMeta>;
  barsBySecid: Map<string, BarPoint[]>;
  barBySecidDate: Map<string, Map<string, BarPoint>>;
  pitBySecid: Map<string, PitSnapshot[]>;
  eventsBySecid: Map<string, Array<{ eventType: string; exDate: string; valueNumeric: number; description: string }>>;
  strategiesList: Array<typeof strategies.$inferSelect>;
}

export async function loadMarketDataset(): Promise<MarketDataset> {
  const [instRows, barRows, pitRows, eventRows, stratRows] = await Promise.all([
    db.select().from(instruments),
    db.select().from(marketBars).where(eq(marketBars.timeframe, '1d')).orderBy(asc(marketBars.tradeDate)),
    db.select().from(pitFinancials).orderBy(asc(pitFinancials.effectiveTradeDate)),
    db.select().from(corporateEvents).orderBy(asc(corporateEvents.exDate)),
    db.select().from(strategies),
  ]);

  const instrumentsBySecid = new Map<string, InstrumentMeta>();
  for (const r of instRows) {
    instrumentsBySecid.set(r.secid, r);
  }

  const dateSet = new Set<string>();
  const barsBySecid = new Map<string, BarPoint[]>();
  const barBySecidDate = new Map<string, Map<string, BarPoint>>();

  for (const b of barRows) {
    dateSet.add(b.tradeDate);
    if (!barsBySecid.has(b.secid)) {
      barsBySecid.set(b.secid, []);
      barBySecidDate.set(b.secid, new Map());
    }
    const pt: BarPoint = {
      tradeDate: b.tradeDate,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      adjClose: b.adjClose,
      volume: b.volume,
      turnoverRub: b.turnoverRub,
      openInterest: b.openInterest,
      isValid: b.isValid,
      qualityFlag: b.qualityFlag,
    };
    barsBySecid.get(b.secid)!.push(pt);
    barBySecidDate.get(b.secid)!.set(b.tradeDate, pt);
  }

  const allDates = Array.from(dateSet).sort();
  const dateToIndex = new Map<string, number>();
  allDates.forEach((d, idx) => dateToIndex.set(d, idx));

  const pitBySecid = new Map<string, PitSnapshot[]>();
  for (const p of pitRows) {
    if (!pitBySecid.has(p.secid)) pitBySecid.set(p.secid, []);
    pitBySecid.get(p.secid)!.push(p);
  }

  const eventsBySecid = new Map<string, Array<{ eventType: string; exDate: string; valueNumeric: number; description: string }>>();
  for (const ev of eventRows) {
    if (!eventsBySecid.has(ev.secid)) eventsBySecid.set(ev.secid, []);
    eventsBySecid.get(ev.secid)!.push({
      eventType: ev.eventType,
      exDate: ev.exDate,
      valueNumeric: ev.valueNumeric,
      description: ev.description,
    });
  }

  return {
    allDates,
    dateToIndex,
    instrumentsBySecid,
    barsBySecid,
    barBySecidDate,
    pitBySecid,
    eventsBySecid,
    strategiesList: stratRows,
  };
}
