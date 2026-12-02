import { SignalDirection, StrategyParamSchema } from '../types/quant.ts';
import { BarPoint, MarketDataset } from './marketCache.ts';

export interface EvaluatedSignal {
  secid: string;
  pairSecid: string | null;
  strategyCode: string;
  direction: SignalDirection;
  signalDate: string;
  signalStrength: number; // 0..100 normalized score (never labeled as probability)
  deviationMetricName: string;
  deviationValue: number;
  closePrice: number;
  holdingDays: number;
  dataQualityFlag: 'OK' | 'Data Warning';
  turnoverRatio40d: number;
  avgTurnoverRub: number;
  reasonSummary: string;
  riskNotes: string[];
  paramsSnapshot: Record<string, number | string | boolean>;
}

const SECTOR_INDEX_MAP: Record<string, string> = {
  'Финансы': 'MOEXFN',
  'Нефть и газ': 'MOEXOG',
  'Металлы и добыча': 'MOEXMM',
  'Ритейл': 'MOEXCN',
  'ИТ и Телеком': 'MOEXINN',
};

const COMMODITY_FACTOR_MAP: Record<string, string> = {
  LKOH: 'BRENT',
  ROSN: 'BRENT',
  NVTK: 'BRENT',
  TATN: 'BRENT',
  GAZP: 'BRENT',
  PLZL: 'GOLD',
  POLY: 'GOLD',
  GMKN: 'PALLADIUM',
};

function addCalendarDays(dateStr: string, days: number): string {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function hasUpcomingDividendCutoff(
  dataset: MarketDataset,
  secid: string,
  dateStr: string,
  cutoffDays: number
): string | null {
  if (cutoffDays <= 0) return null;
  const events = dataset.eventsBySecid.get(secid);
  if (!events || events.length === 0) return null;
  const horizon = addCalendarDays(dateStr, cutoffDays);
  const hit = events.find(
    (ev) => ev.eventType === 'dividend' && ev.exDate >= dateStr && ev.exDate <= horizon
  );
  return hit ? hit.exDate : null;
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

function stdDev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    s += d * d;
  }
  return Math.sqrt(s / (arr.length - 1));
}

function computeBetaAndCorr(x: number[], y: number[]): { beta: number; corr: number } {
  if (x.length !== y.length || x.length < 10) return { beta: 1, corr: 0 };
  const mx = mean(x);
  const my = mean(y);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const beta = vx > 1e-12 ? cov / vx : 1;
  const corr = vx > 1e-12 && vy > 1e-12 ? cov / Math.sqrt(vx * vy) : 0;
  return { beta: Math.max(-2, Math.min(3, beta)), corr };
}

function getAvgTurnover(bars: BarPoint[], idx: number, window = 20): number {
  const start = Math.max(0, idx - window + 1);
  let sum = 0;
  let cnt = 0;
  for (let i = start; i <= idx; i++) {
    sum += bars[i].turnoverRub;
    cnt++;
  }
  return cnt > 0 ? sum / cnt : 0;
}

export function getTurnoverRatio40d(bars: BarPoint[], idx: number): number {
  if (idx < 40) return 1.0;
  let sum = 0;
  for (let i = idx - 40; i < idx; i++) {
    sum += bars[i].turnoverRub;
  }
  const avg = sum / 40;
  return avg > 0 ? bars[idx].turnoverRub / avg : 1.0;
}

export interface SignalEvaluationResult {
  signals: EvaluatedSignal[];
  regimeFilteredCount: number;
  dividendFilteredCount: number;
}

export function evaluateSignalsWithStats(
  dataset: MarketDataset,
  strategyCode: string,
  params: StrategyParamSchema,
  dateStr: string
): SignalEvaluationResult {
  const signals: EvaluatedSignal[] = [];
  const lookback = Math.max(15, params.lookbackDays);
  const zThresh = params.zScoreThreshold;
  const holdingDays = Math.max(1, params.holdingDays);
  const minTurnover = params.minTurnoverRub;
  const allowShort = params.allowShort !== false;
  const skipDivDays = params.skipDividendCutoffDays ?? 2;
  const useRegimeFilter = params.useRegimeFilter ?? false;
  const maxRvi = params.maxRviThreshold ?? 40;

  let regimeFilteredCount = 0;
  let dividendFilteredCount = 0;

  // Market Regime Filter via real MOEX RVI Volatility Index
  const rviBar = dataset.barBySecidDate.get('RVI')?.get(dateStr);
  const currentRvi = rviBar?.close ?? null;
  if (useRegimeFilter && currentRvi !== null && currentRvi > maxRvi) {
    return { signals: [], regimeFilteredCount: 1, dividendFilteredCount: 0 };
  }

  // Evaluate Equities for H2, H3, H4, H5, H6
  if (strategyCode !== 'H1') {
    const equityMetas = Array.from(dataset.instrumentsBySecid.values()).filter(
      (inst) =>
        (inst.assetType === 'stock' || inst.assetType === 'pref') &&
        inst.listingStartDate <= dateStr &&
        (!inst.delistingDate || dateStr <= inst.delistingDate)
    );

    for (const inst of equityMetas) {
      const dateMap = dataset.barBySecidDate.get(inst.secid);
      const barToday = dateMap?.get(dateStr);
      if (!barToday || !barToday.isValid) continue;

      // Dividend ex-date guard (prevents false mean-reversion triggers on dividend gaps)
      const nearExDate = hasUpcomingDividendCutoff(dataset, inst.secid, dateStr, skipDivDays);
      if (nearExDate) {
        dividendFilteredCount++;
        continue;
      }

      const stockBars = dataset.barsBySecid.get(inst.secid) ?? [];
      const barIdx = stockBars.findIndex((b) => b.tradeDate === dateStr);
      if (barIdx < lookback + 3) continue;

      const avgTurn20 = getAvgTurnover(stockBars, barIdx, 20);
      if (avgTurn20 < minTurnover) continue;

      const turnoverRatio40d = getTurnoverRatio40d(stockBars, barIdx);
      const dataQualityFlag: 'OK' | 'Data Warning' =
        barToday.qualityFlag === 'DATA_WARNING' ? 'Data Warning' : 'OK';

      // --- H2: Stock vs Sector (Leave-One-Out Basket or Sector Index) ---
      if (strategyCode === 'H2') {
        const mode = params.benchmarkMode ?? 'equal_weight_basket';
        const peerMetas = equityMetas.filter((p) => p.sector === inst.sector && p.secid !== inst.secid);
        const sectorIdxSecid = SECTOR_INDEX_MAP[inst.sector] ?? 'IMOEX';

        const stockRets: number[] = [];
        const benchRets: number[] = [];

        for (let k = barIdx - lookback + 1; k <= barIdx; k++) {
          const dCur = stockBars[k].tradeDate;
          const dPrev = stockBars[k - 1].tradeDate;
          const rStock = stockBars[k].adjClose / stockBars[k - 1].adjClose - 1;
          let rBench = 0;

          if (mode === 'sector_index' || peerMetas.length === 0) {
            const idxMap = dataset.barBySecidDate.get(sectorIdxSecid);
            const b1 = idxMap?.get(dCur);
            const b0 = idxMap?.get(dPrev);
            if (b1 && b0 && b0.adjClose > 0) rBench = b1.adjClose / b0.adjClose - 1;
          } else {
            let wSum = 0;
            let rSum = 0;
            for (const peer of peerMetas) {
              const pMap = dataset.barBySecidDate.get(peer.secid);
              const pb1 = pMap?.get(dCur);
              const pb0 = pMap?.get(dPrev);
              if (pb1 && pb0 && pb0.adjClose > 0) {
                const w = mode === 'cap_weight_basket' ? Math.max(1, pb0.turnoverRub) : 1;
                rSum += w * (pb1.adjClose / pb0.adjClose - 1);
                wSum += w;
              }
            }
            if (wSum > 0) rBench = rSum / wSum;
          }
          stockRets.push(rStock);
          benchRets.push(rBench);
        }

        const { beta, corr } = computeBetaAndCorr(benchRets, stockRets);
        const residuals = stockRets.map((r, i) => r - beta * benchRets[i]);
        // Rolling 3-day residual momentum dislocation
        const cumResiduals: number[] = [];
        for (let i = 2; i < residuals.length; i++) {
          cumResiduals.push(residuals[i] + residuals[i - 1] + residuals[i - 2]);
        }
        const latestCumRes = cumResiduals[cumResiduals.length - 1] ?? 0;
        const sd = stdDev(cumResiduals);
        const zScore = sd > 1e-6 ? (latestCumRes - mean(cumResiduals)) / sd : 0;

        if (Math.abs(zScore) >= zThresh) {
          const direction: SignalDirection = zScore < 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          const strength = Math.min(99, Math.round(52 + (Math.abs(zScore) - zThresh) * 26));
          signals.push({
            secid: inst.secid,
            pairSecid: mode === 'sector_index' ? sectorIdxSecid : `Корзина(${inst.sector})`,
            strategyCode: 'H2',
            direction,
            signalDate: dateStr,
            signalStrength: strength,
            deviationMetricName: 'Z-score остаточной доходности (3д)',
            deviationValue: Number(zScore.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            reasonSummary: `${inst.shortName} отклонилась от сектора «${inst.sector}» (beta=${beta.toFixed(2)}, corr=${corr.toFixed(2)}, 3д residual=${(latestCumRes * 100).toFixed(2)}%, Z=${zScore.toFixed(2)}).`,
            riskNotes: [
              `Остаточная дисперсия сектора (корр. ${corr.toFixed(2)})`,
              direction === 'Short' ? 'Ограничения маржинального шорта и ставка РЕПО' : 'Риск корпоративных новостей по эмитенту',
              `Средний дневной оборот ${(avgTurn20 / 1e9).toFixed(2)} млрд ₽`,
            ],
            paramsSnapshot: {
              lookbackDays: lookback,
              zScoreThreshold: zThresh,
              holdingDays,
              beta: Number(beta.toFixed(3)),
              corr: Number(corr.toFixed(3)),
              residual3dPct: Number((latestCumRes * 100).toFixed(2)),
              benchmarkMode: mode,
            },
          });
        }
      }

      // --- H3: Stock vs Commodity & FX Factors ---
      if (strategyCode === 'H3') {
        const factorSecid =
          params.factorCode && params.factorCode !== 'AUTO_EXPORT'
            ? params.factorCode
            : COMMODITY_FACTOR_MAP[inst.secid];
        if (!factorSecid) continue;

        const factorMap = dataset.barBySecidDate.get(factorSecid);
        const fxMap = dataset.barBySecidDate.get('USDRUB');
        if (!factorMap || !fxMap) continue;

        const stockRets: number[] = [];
        const factorRubRets: number[] = [];

        for (let k = barIdx - lookback + 1; k <= barIdx; k++) {
          const dCur = stockBars[k].tradeDate;
          const dPrev = stockBars[k - 1].tradeDate;
          const f1 = factorMap.get(dCur);
          const f0 = factorMap.get(dPrev);
          const fx1 = fxMap.get(dCur);
          const fx0 = fxMap.get(dPrev);
          if (!f1 || !f0 || !fx1 || !fx0 || f0.close <= 0 || fx0.close <= 0) continue;

          const rStock = stockBars[k].adjClose / stockBars[k - 1].adjClose - 1;
          const rFactorRub = (f1.close * fx1.close) / (f0.close * fx0.close) - 1;
          stockRets.push(rStock);
          factorRubRets.push(rFactorRub);
        }

        if (stockRets.length < 25) continue;
        const { beta, corr } = computeBetaAndCorr(factorRubRets, stockRets);
        const residuals = stockRets.map((r, i) => r - beta * factorRubRets[i]);
        const cumRes3d: number[] = [];
        for (let i = 2; i < residuals.length; i++) {
          cumRes3d.push(residuals[i] + residuals[i - 1] + residuals[i - 2]);
        }
        const latest = cumRes3d[cumRes3d.length - 1] ?? 0;
        const sd = stdDev(cumRes3d);
        const zScore = sd > 1e-6 ? (latest - mean(cumRes3d)) / sd : 0;

        if (Math.abs(zScore) >= zThresh) {
          const direction: SignalDirection = zScore < 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          const strength = Math.min(98, Math.round(50 + (Math.abs(zScore) - zThresh) * 25));
          signals.push({
            secid: inst.secid,
            pairSecid: `${factorSecid}+USDRUB`,
            strategyCode: 'H3',
            direction,
            signalDate: dateStr,
            signalStrength: strength,
            deviationMetricName: `Z-score факторного спреда (${factorSecid}·RUB)`,
            deviationValue: Number(zScore.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            reasonSummary: `Отставание/опережение ${inst.shortName} относительно рублевой цены ${factorSecid} (rolling beta=${beta.toFixed(2)}, corr=${corr.toFixed(2)}, Z=${zScore.toFixed(2)}).`,
            riskNotes: [
              'Различие торговых календарей ICE/LME и Московской биржи',
              'Лаг валютной переоценки и экспортных пошлин',
              `Корреляция на окне ${lookback}д: ${corr.toFixed(2)}`,
            ],
            paramsSnapshot: {
              lookbackDays: lookback,
              zScoreThreshold: zThresh,
              holdingDays,
              factor: `${factorSecid}+USDRUB`,
              beta: Number(beta.toFixed(3)),
              corr: Number(corr.toFixed(3)),
            },
          });
        }
      }

      // --- H4: Stock vs Own Historical PIT Valuation ---
      if (strategyCode === 'H4') {
        const snapshots = (dataset.pitBySecid.get(inst.secid) ?? []).filter(
          (p) => p.effectiveTradeDate <= dateStr
        );
        if (snapshots.length < 2) continue;

        const latestPit = snapshots[snapshots.length - 1];
        // Find price on latestPit.effectiveTradeDate to derive dynamic live P/E strictly from PIT EPS
        const pubBar = dataset.barBySecidDate.get(inst.secid)?.get(latestPit.effectiveTradeDate);
        if (!pubBar || pubBar.close <= 0) continue;

        const impliedPeToday = latestPit.pe * (barToday.close / pubBar.close);
        const histPeValues = snapshots.map((s) => s.pe);
        const meanPe = mean(histPeValues);
        const sdPe = Math.max(0.4, stdDev(histPeValues));
        const peZ = (impliedPeToday - meanPe) / sdPe;

        if (peZ <= -zThresh && latestPit.fcfYield > 5 && latestPit.debtEbitda < 2.8) {
          const strength = Math.min(95, Math.round(48 + (Math.abs(peZ) - zThresh) * 22));
          signals.push({
            secid: inst.secid,
            pairSecid: `PIT(${latestPit.reportPeriod})`,
            strategyCode: 'H4',
            direction: 'Long',
            signalDate: dateStr,
            signalStrength: strength,
            deviationMetricName: 'Z-score P/E (Point-in-Time)',
            deviationValue: Number(peZ.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag: latestPit.isRestatement ? 'Data Warning' : dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            reasonSummary: `Текущий PIT P/E=${impliedPeToday.toFixed(2)}x ниже исторического среднего ${meanPe.toFixed(2)}x (Z=${peZ.toFixed(2)}) по отчётности ${latestPit.reportPeriod}, раскрытой ${latestPit.publicationDate}.`,
            riskNotes: [
              `Использована отчётность ${latestPit.standard} за ${latestPit.reportPeriod} (вступила в силу ${latestPit.effectiveTradeDate})`,
              'Фундаментальная недооценка может сохраняться дольше горизонта сделки',
              `FCF Yield: ${latestPit.fcfYield.toFixed(1)}%, Debt/EBITDA: ${latestPit.debtEbitda.toFixed(2)}x`,
            ],
            paramsSnapshot: {
              pitPeriod: latestPit.reportPeriod,
              publicationDate: latestPit.publicationDate,
              impliedPe: Number(impliedPeToday.toFixed(2)),
              histMeanPe: Number(meanPe.toFixed(2)),
              fcfYield: latestPit.fcfYield,
            },
          });
        }
      }

      // --- H5: Bollinger Bands (Closed Hypothesis) ---
      if (strategyCode === 'H5') {
        const period = params.bbPeriod ?? 20;
        const stdMult = params.bbStdDev ?? 2.0;
        if (barIdx < period) continue;
        const windowCloses = stockBars.slice(barIdx - period + 1, barIdx + 1).map((b) => b.adjClose);
        const sma = mean(windowCloses);
        const sd = stdDev(windowCloses);
        if (sd <= 0) continue;
        const bbZ = (barToday.adjClose - sma) / sd;
        if (Math.abs(bbZ) >= stdMult) {
          const direction: SignalDirection = bbZ < 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          signals.push({
            secid: inst.secid,
            pairSecid: null,
            strategyCode: 'H5',
            direction,
            signalDate: dateStr,
            signalStrength: Math.min(90, Math.round(45 + Math.abs(bbZ) * 12)),
            deviationMetricName: `Bollinger Z (${period}д / ${stdMult}σ)`,
            deviationValue: Number(bbZ.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            reasonSummary: `Закрытие за границей полосы Боллинджера (${period}/${stdMult}σ, Z=${bbZ.toFixed(2)}). Закрытая гипотеза.`,
            riskNotes: ['Закрытая исследовательская гипотеза: отрицательное матожидание после издержек'],
            paramsSnapshot: { bbPeriod: period, bbStdDev: stdMult, holdingDays },
          });
        }
      }

      // --- H6: Abnormal 40d Turnover (Closed Hypothesis) ---
      if (strategyCode === 'H6') {
        const ratioThresh = params.turnoverRatioThreshold ?? 1.5;
        if (barIdx < 41) continue;
        const prevRatio = getTurnoverRatio40d(stockBars, barIdx - 1);
        if (turnoverRatio40d >= ratioThresh && prevRatio >= ratioThresh) {
          const priceChg = stockBars[barIdx].close / stockBars[barIdx - 1].close - 1;
          const direction: SignalDirection = priceChg >= 0 ? 'Long' : allowShort ? 'Short' : 'Neutral';
          if (direction === 'Neutral') continue;
          signals.push({
            secid: inst.secid,
            pairSecid: null,
            strategyCode: 'H6',
            direction,
            signalDate: dateStr,
            signalStrength: Math.min(85, Math.round(40 + turnoverRatio40d * 15)),
            deviationMetricName: 'Отношение оборота к 40д среднему',
            deviationValue: Number(turnoverRatio40d.toFixed(2)),
            closePrice: barToday.close,
            holdingDays,
            dataQualityFlag,
            turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
            avgTurnoverRub: Math.round(avgTurn20),
            reasonSummary: `2 дня подряд оборот выше ${ratioThresh}x среднего 40д (${turnoverRatio40d.toFixed(2)}x). Закрытая гипотеза.`,
            riskNotes: ['Используется только как описательный индикатор активности'],
            paramsSnapshot: { ratioThresh, consecutiveDays: 2, holdingDays },
          });
        }
      }
    }
  }

  // --- H1: Stock vs Single-Stock Future ---
  if (strategyCode === 'H1') {
    const futures = Array.from(dataset.instrumentsBySecid.values()).filter(
      (i) => i.assetType === 'future' && i.underlyingSecid && i.listingStartDate <= dateStr
    );

    for (const fut of futures) {
      const spotSecid = fut.underlyingSecid!;
      const spotMeta = dataset.instrumentsBySecid.get(spotSecid);
      if (!spotMeta) continue;

      const nearExDate = hasUpcomingDividendCutoff(dataset, spotSecid, dateStr, skipDivDays + 1);
      if (nearExDate) {
        dividendFilteredCount++;
        continue;
      }

      const futBars = dataset.barsBySecid.get(fut.secid) ?? [];
      const fIdx = futBars.findIndex((b) => b.tradeDate === dateStr);
      if (fIdx < lookback + 2) continue;

      const futBar = futBars[fIdx];
      const spotMap = dataset.barBySecidDate.get(spotSecid);
      const spotBar = spotMap?.get(dateStr);
      if (!spotBar || !futBar.isValid || !spotBar.isValid) continue;

      const avgFutTurn = getAvgTurnover(futBars, fIdx, 20);
      if (avgFutTurn < minTurnover * 0.5) continue;

      const basisSeries: number[] = [];
      for (let k = fIdx - lookback + 1; k <= fIdx; k++) {
        const d = futBars[k].tradeDate;
        const sb = spotMap?.get(d);
        if (!sb || sb.close <= 0) continue;
        const futUnit = futBars[k].close / fut.lotSize;
        const basisPct = (futUnit / sb.close - 1) * 100;
        basisSeries.push(basisPct);
      }
      if (basisSeries.length < 15) continue;

      const latestBasisPct = basisSeries[basisSeries.length - 1];
      const m = mean(basisSeries);
      const sd = Math.max(0.05, stdDev(basisSeries));
      const zScore = (latestBasisPct - m) / sd;

      if (Math.abs(zScore) >= zThresh) {
        const strength = Math.min(97, Math.round(52 + (Math.abs(zScore) - zThresh) * 24));
        const futUnit = futBar.close / fut.lotSize;
        const basisRub = futUnit - spotBar.close;
        const spotBars = dataset.barsBySecid.get(spotSecid) ?? [];
        const sIdx = spotBars.findIndex((b) => b.tradeDate === dateStr);
        const turnoverRatio40d = sIdx >= 0 ? getTurnoverRatio40d(spotBars, sIdx) : 1.0;

        signals.push({
          secid: spotSecid,
          pairSecid: fut.secid,
          strategyCode: 'H1',
          direction: 'Pair / Spread',
          signalDate: dateStr,
          signalStrength: strength,
          deviationMetricName: 'Z-score базиса акция/фьючерс',
          deviationValue: Number(zScore.toFixed(2)),
          closePrice: spotBar.close,
          holdingDays,
          dataQualityFlag: futBar.qualityFlag === 'DATA_WARNING' || spotBar.qualityFlag === 'DATA_WARNING' ? 'Data Warning' : 'OK',
          turnoverRatio40d: Number(turnoverRatio40d.toFixed(2)),
          avgTurnoverRub: Math.round(Math.min(avgFutTurn, spotMeta.avgDailyTurnoverRub || avgFutTurn)),
          reasonSummary: `${zScore > 0 ? 'Расширение' : 'Сжатие'} базиса ${spotSecid}/${fut.secid}: ${basisRub.toFixed(2)} ₽ (${latestBasisPct.toFixed(2)}%, среднее ${m.toFixed(2)}%, Z=${zScore.toFixed(2)}). ${zScore > 0 ? 'Long акция + Short фьючерс' : 'Short акция + Long фьючерс'}.`,
          riskNotes: [
            `Срок до экспирации контракта ${fut.expiryDate ?? '2026-12-17'} и риск дивидендной отсечки`,
            'Риск несинхронного исполнения двух ног (вечерняя сессия FORTS)',
            `Оборот фьючерса: ${(avgFutTurn / 1e9).toFixed(2)} млрд ₽/день`,
          ],
          paramsSnapshot: {
            basisPct: Number(latestBasisPct.toFixed(3)),
            meanBasisPct: Number(m.toFixed(3)),
            basisRub: Number(basisRub.toFixed(2)),
            futLotSize: fut.lotSize,
            zScore: Number(zScore.toFixed(2)),
          },
        });
      }
    }
  }

  return {
    signals,
    regimeFilteredCount,
    dividendFilteredCount,
  };
}

export function evaluateSignalsForDate(
  dataset: MarketDataset,
  strategyCode: string,
  params: StrategyParamSchema,
  dateStr: string
): EvaluatedSignal[] {
  return evaluateSignalsWithStats(dataset, strategyCode, params, dateStr).signals;
}
