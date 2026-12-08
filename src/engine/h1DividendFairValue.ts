import { getKeyRateForDate, type MarketDataset } from './marketCache.ts';

function daysBetween(from: string, to: string): number {
  const start = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  return Math.round((end - start) / 86_400_000);
}

export interface H1FairBasisInputs {
  spotPrice: number;
  annualRatePct: number;
  daysToExpiry: number;
  dividends: Array<{ amountPerShare: number; daysToExDate: number }>;
}

/**
 * Cost-of-carry fair basis with declared cash dividends.
 * Dividend amounts are discounted to valuation date, then the net spot value
 * is carried to expiry using annual effective compounding.
 */
export function calculateH1DividendAdjustedFairBasis(inputs: H1FairBasisInputs) {
  const { spotPrice, annualRatePct, daysToExpiry, dividends } = inputs;
  if (!(spotPrice > 0) || !(annualRatePct >= 0) || !(daysToExpiry > 0)) return null;
  const annualRate = annualRatePct / 100;
  const timeToExpiry = daysToExpiry / 365;
  const growthFactor = Math.pow(1 + annualRate, timeToExpiry);
  const pvDividendsPerShare = dividends.reduce((sum, dividend) => {
    if (!(dividend.amountPerShare > 0) || dividend.daysToExDate < 0) return sum;
    return sum + dividend.amountPerShare / Math.pow(1 + annualRate, dividend.daysToExDate / 365);
  }, 0);
  const simpleCarryBasisPct = annualRatePct * timeToExpiry;
  const compoundedCarryBasisPct = (growthFactor - 1) * 100;
  const pvDividendPct = pvDividendsPerShare / spotPrice * 100;
  const dividendAdjustedFairBasisPct = ((1 - pvDividendsPerShare / spotPrice) * growthFactor - 1) * 100;
  return {
    simpleCarryBasisPct: Number(simpleCarryBasisPct.toFixed(4)),
    compoundedCarryBasisPct: Number(compoundedCarryBasisPct.toFixed(4)),
    pvDividendsPerShare: Number(pvDividendsPerShare.toFixed(4)),
    pvDividendPct: Number(pvDividendPct.toFixed(4)),
    dividendAdjustedFairBasisPct: Number(dividendAdjustedFairBasisPct.toFixed(4)),
    dividendAdjustmentPct: Number((dividendAdjustedFairBasisPct - compoundedCarryBasisPct).toFixed(4)),
  };
}

/** Extract PIT-known, deduplicated forward dividends between valuation date and futures expiry. */
export function getKnownForwardDividends(
  dataset: MarketDataset,
  underlyingSecid: string,
  asOfDate: string,
  expiryDate: string,
  spotCurrency: string
) {
  const events = dataset.eventsBySecid.get(underlyingSecid) ?? [];
  const forwardDividendEvents = events.filter(
    (event) =>
      event.eventType === 'dividend' &&
      event.exDate > asOfDate &&
      event.exDate <= expiryDate
  );
  const candidateDividends = forwardDividendEvents.filter(
    (event) => event.announcementDate <= asOfDate && event.valueNumeric > 0
  );

  // Full ingestion can persist the same event more than once because corporate_events
  // has no unique constraint. Collapse identical rows by ex-date and exclude conflicting
  // records rather than overstating PV dividends or choosing an arbitrary amount.
  const dividendsByExDate = new Map<string, typeof candidateDividends>();
  for (const event of candidateDividends) {
    const group = dividendsByExDate.get(event.exDate) ?? [];
    group.push(event);
    dividendsByExDate.set(event.exDate, group);
  }
  const deduplicatedDividends: typeof candidateDividends = [];
  let duplicateDividendEventsSkipped = 0;
  let conflictingDividendDates = 0;
  for (const group of dividendsByExDate.values()) {
    duplicateDividendEventsSkipped += Math.max(0, group.length - 1);
    const first = group[0];
    const hasConflict = group.some(
      (event) => event.valueNumeric !== first.valueNumeric || event.currency !== first.currency
    );
    if (hasConflict) {
      conflictingDividendDates++;
      continue;
    }
    deduplicatedDividends.push(first);
  }
  const knownDividends = deduplicatedDividends.filter((event) => event.currency === spotCurrency);
  const excludedCurrencyEvents = deduplicatedDividends.filter(
    (event) => event.currency !== spotCurrency
  ).length;

  return {
    forwardDividendEvents,
    knownDividends,
    excludedCurrencyEvents,
    duplicateDividendEventsSkipped,
    conflictingDividendDates,
  };
}

/** PIT-only H1 fair-value snapshot. It is diagnostic and never changes active H1 signals. */
export function validateH1DividendFairBasis(dataset: MarketDataset, asOfDate: string) {
  const futures = Array.from(dataset.instrumentsBySecid.values()).filter((instrument) =>
    instrument.assetType === 'future' &&
    instrument.underlyingSecid &&
    instrument.expiryDate &&
    instrument.expiryDate > asOfDate &&
    instrument.listingStartDate <= asOfDate &&
    (!instrument.delistingDate || instrument.delistingDate >= asOfDate)
  );
  const rate = getKeyRateForDate(dataset, asOfDate);
  const annualRatePct = rate ?? 16;
  const rows = futures.map((future) => {
    const underlying = future.underlyingSecid!;
    const spotMeta = dataset.instrumentsBySecid.get(underlying);
    const futureBar = dataset.barBySecidDate.get(future.secid)?.get(asOfDate);
    const spotBar = dataset.barBySecidDate.get(underlying)?.get(asOfDate);
    const daysToExpiry = daysBetween(asOfDate, future.expiryDate!);
    if (!spotMeta || !futureBar?.isValid || !spotBar?.isValid || spotBar.adjClose <= 0 || futureBar.adjClose <= 0 || !(future.lotSize > 0)) {
      return {
        futureSecid: future.secid,
        underlyingSecid: underlying,
        expiryDate: future.expiryDate,
        daysToExpiry,
        status: 'missing_market_data',
        knownDividendCount: 0,
        excludedCurrencyEvents: 0,
        forwardDividendEventsLoaded: 0,
        duplicateDividendEventsSkipped: 0,
        conflictingDividendDates: 0,
        fairValue: null,
      };
    }

    const {
      forwardDividendEvents,
      knownDividends,
      excludedCurrencyEvents,
      duplicateDividendEventsSkipped,
      conflictingDividendDates,
    } = getKnownForwardDividends(dataset, underlying, asOfDate, future.expiryDate!, spotMeta.currency);

    const fairValue = calculateH1DividendAdjustedFairBasis({
      spotPrice: spotBar.adjClose,
      annualRatePct,
      daysToExpiry,
      dividends: knownDividends.map((event) => ({
        amountPerShare: event.valueNumeric,
        daysToExDate: daysBetween(asOfDate, event.exDate),
      })),
    });
    const actualBasisPct = (futureBar.adjClose / future.lotSize / spotBar.adjClose - 1) * 100;
    return {
      futureSecid: future.secid,
      underlyingSecid: underlying,
      expiryDate: future.expiryDate,
      daysToExpiry,
      spotPrice: Number(spotBar.adjClose.toFixed(4)),
      futureUnitPrice: Number((futureBar.adjClose / future.lotSize).toFixed(4)),
      actualBasisPct: Number(actualBasisPct.toFixed(4)),
      annualRatePct,
      rateFallbackUsed: rate === null,
      knownDividendCount: knownDividends.length,
      excludedCurrencyEvents,
      forwardDividendEventsLoaded: forwardDividendEvents.length,
      duplicateDividendEventsSkipped,
      conflictingDividendDates,
      knownDividends: knownDividends.map((event) => ({
        exDate: event.exDate,
        announcementDate: event.announcementDate,
        amountPerShare: event.valueNumeric,
        currency: event.currency,
      })),
      fairValue,
      actualMinusDividendAdjustedFairBasisPct: fairValue
        ? Number((actualBasisPct - fairValue.dividendAdjustedFairBasisPct).toFixed(4))
        : null,
      status: conflictingDividendDates > 0
        ? 'research_only_with_dividend_conflicts'
        : forwardDividendEvents.length === 0
          ? 'research_only_no_forward_dividend_events'
          : 'research_only',
    };
  });
  return {
    methodology: 'PIT_forward_dividend_events_discounted_at_CBR_rate_then_carried_to_expiry',
    dividendAvailabilityDateProxy: 'Smart-Lab upcoming-dividend calendar: original announcement timestamp unavailable; PIT availability uses the date the calendar was observed (conservative proxy), not the last-cum date',
    asOfDate,
    rateFallbackUsed: rate === null,
    fallbackAnnualRatePct: rate === null ? 16 : null,
    signalRulesChanged: false,
    contracts: rows,
  };
}
