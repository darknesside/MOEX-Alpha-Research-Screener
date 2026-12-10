export interface FuturesRolloverBar {
  secid: string;
  tradeDate: string;
  timeframe: string;
  contractSecid: string | null;
  open: number;
  close: number;
}

export interface FuturesRolloverEvent {
  secid: string;
  timeframe: string;
  tradeDate: string;
  previousContractSecid: string;
  contractSecid: string;
  previousClose: number;
  currentOpen: number;
  gapBps: number;
  suspiciousGap: boolean;
}

export function evaluateFuturesRolloverDiagnostics(
  rows: FuturesRolloverBar[],
  generatedAt = new Date().toISOString(),
): {
  generatedAt: string;
  barsAnalyzed: number;
  barsMissingContract: number;
  instrumentsAnalyzed: number;
  rolloverCount: number;
  suspiciousGapCount: number;
  rollovers: FuturesRolloverEvent[];
  limitations: string[];
} {
  const groups = new Map<string, FuturesRolloverBar[]>();
  let barsMissingContract = 0;

  for (const row of rows) {
    if (!row.contractSecid) {
      barsMissingContract++;
      continue;
    }
    const key = `${row.secid}|${row.timeframe}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const rollovers: FuturesRolloverEvent[] = [];
  for (const [key, bars] of groups) {
    bars.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    let previous: FuturesRolloverBar | null = null;
    for (const current of bars) {
      if (
        previous &&
        previous.contractSecid &&
        current.contractSecid &&
        previous.contractSecid !== current.contractSecid &&
        previous.close > 0 &&
        current.open > 0
      ) {
        const gapBps = ((current.open / previous.close) - 1) * 10_000;
        rollovers.push({
          secid: current.secid,
          timeframe: current.timeframe,
          tradeDate: current.tradeDate,
          previousContractSecid: previous.contractSecid,
          contractSecid: current.contractSecid,
          previousClose: previous.close,
          currentOpen: current.open,
          gapBps: Number(gapBps.toFixed(1)),
          suspiciousGap: Math.abs(gapBps) >= 100,
        });
      }
      previous = current;
    }
  }

  const instrumentsAnalyzed = new Set(rows.map((row) => row.secid)).size;
  return {
    generatedAt,
    barsAnalyzed: rows.length,
    barsMissingContract,
    instrumentsAnalyzed,
    rolloverCount: rollovers.length,
    suspiciousGapCount: rollovers.filter((item) => item.suspiciousGap).length,
    rollovers: rollovers.sort((a, b) => b.tradeDate.localeCompare(a.tradeDate)).slice(0, 100),
    limitations: [
      'Аудит использует только бары с сохранённым contract_secid; исторические строки до миграции могут не иметь provenance.',
      'Разрыв между close предыдущего и open нового контракта — диагностический индикатор, а не доказательство ошибки склейки.',
      'Порог подозрительного разрыва установлен на 100 б.п.; его нужно оценивать с учётом дивидендов, сплитов и структуры базиса.',
    ],
  };
}
