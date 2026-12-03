/**
 * @file SVG-компоненты визуализации: график цены и маркеров сигналов, двойная кривая капитала (Gross/Net, TRAIN/TEST)
 * и график ежедневной оценки стоимости портфеля.
 */
import React, { useState } from 'react';

interface PricePoint {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  turnoverRub: number;
}

interface SignalMarker {
  signalDate: string;
  direction: string;
  netReturnPct: number;
}

/** Интерактивный линейный SVG-график цены закрытия за 90 сессий с маркерами исторических сигналов. */
export function PriceSignalChart({
  bars,
  markers = [],
}: {
  bars: PricePoint[];
  markers?: SignalMarker[];
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  if (bars.length === 0) {
    return (
      <div className="h-56 flex items-center justify-center border border-slate-200 bg-slate-50 text-sm text-slate-500">
        Нет ценовых данных за период
      </div>
    );
  }

  const W = 760;
  const H = 220;
  const padL = 56;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const minP = Math.min(...bars.map((b) => b.low)) * 0.99;
  const maxP = Math.max(...bars.map((b) => b.high)) * 1.01;
  const spanP = Math.max(1e-6, maxP - minP);

  const xAt = (idx: number) => padL + (idx / Math.max(1, bars.length - 1)) * innerW;
  const yAt = (price: number) => padT + ((maxP - price) / spanP) * innerH;

  const linePath = bars
    .map((b, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(b.close).toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L ${xAt(bars.length - 1).toFixed(1)} ${padT + innerH} L ${xAt(0).toFixed(1)} ${padT + innerH} Z`;

  const markerMap = new Map(markers.map((m) => [m.signalDate, m]));
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => minP + spanP * t);
  const activeBar = hoverIdx !== null ? bars[hoverIdx] : bars[bars.length - 1];

  return (
    <div className="border border-slate-200 bg-white rounded-md p-4">
      <div className="flex items-center justify-between text-xs text-slate-600 mb-2">
        <span className="font-medium text-slate-800">
          Динамика закрытия и исторические сигналы (90 сессий)
        </span>
        <span className="font-mono tabular-nums text-slate-700">
          {activeBar.tradeDate} · Закрытие {activeBar.close.toFixed(2)} ₽ · Оборот{' '}
          {(activeBar.turnoverRub / 1e9).toFixed(2)} млрд ₽
        </span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-56 select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id="priceFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#1E40AF" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#1E40AF" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {yTicks.map((val, idx) => {
          const y = yAt(val);
          return (
            <g key={idx}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="#E2E8F0" strokeDasharray="3 3" />
              <text
                x={padL - 8}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-500 text-[10px] font-mono"
              >
                {val.toFixed(val >= 1000 ? 0 : 1)}
              </text>
            </g>
          );
        })}

        <path d={areaPath} fill="url(#priceFill)" />
        <path d={linePath} fill="none" stroke="#1E40AF" strokeWidth="1.8" />

        {bars.map((b, i) => {
          const m = markerMap.get(b.tradeDate);
          if (!m) return null;
          const cx = xAt(i);
          const cy = yAt(b.close);
          const isLong = m.direction === 'Long';
          return (
            <g key={b.tradeDate}>
              <circle
                cx={cx}
                cy={cy}
                r={4.5}
                fill={isLong ? '#16A34A' : '#DC2626'}
                stroke="#FFFFFF"
                strokeWidth="1.5"
              />
            </g>
          );
        })}

        {hoverIdx !== null && (
          <line
            x1={xAt(hoverIdx)}
            y1={padT}
            x2={xAt(hoverIdx)}
            y2={padT + innerH}
            stroke="#64748B"
            strokeWidth="1"
            strokeDasharray="2 2"
          />
        )}

        {/* Invisible hover columns */}
        {bars.map((b, i) => (
          <rect
            key={b.tradeDate}
            x={xAt(i) - innerW / Math.max(1, bars.length) / 2}
            y={padT}
            width={Math.max(4, innerW / Math.max(1, bars.length))}
            height={innerH}
            fill="transparent"
            onMouseEnter={() => setHoverIdx(i)}
          />
        ))}

        {/* X Axis ticks */}
        {[0, Math.floor(bars.length / 2), bars.length - 1].map((idx) => (
          <text
            key={idx}
            x={xAt(idx)}
            y={H - 8}
            textAnchor={idx === 0 ? 'start' : idx === bars.length - 1 ? 'end' : 'middle'}
            className="fill-slate-500 text-[10px] font-mono"
          >
            {bars[idx]?.tradeDate}
          </text>
        ))}
      </svg>
    </div>
  );
}

/** Сравнительная кривая капитала (база = 100) до и после издержек с границей разделения TRAIN/TEST и полосой просадки. */
export function DualEquityChart({
  points,
  trainEndDate,
}: {
  points: Array<{ date: string; netEquity: number; grossEquity: number; split: 'TRAIN' | 'TEST' }>;
  trainEndDate: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length < 2) {
    return (
      <div className="h-60 flex items-center justify-center border border-slate-200 bg-slate-50 text-sm text-slate-500">
        Недостаточно сделок для построения кривой доходности
      </div>
    );
  }

  const W = 760;
  const H = 276;
  const padL = 52;
  const padR = 16;
  const padT = 18;
  const eqH = 172;
  const ddTop = 204;
  const ddH = 44;
  const innerW = W - padL - padR;

  const allVals = points.flatMap((p) => [p.netEquity, p.grossEquity]);
  const minV = Math.min(...allVals) * 0.985;
  const maxV = Math.max(...allVals) * 1.015;
  const spanV = Math.max(1e-6, maxV - minV);

  // Вычисляем текущую просадку (%) по чистой кривой капитала
  let peak = points[0].netEquity;
  const drawdowns = points.map((p) => {
    if (p.netEquity > peak) peak = p.netEquity;
    return peak > 0 ? ((p.netEquity - peak) / peak) * 100 : 0;
  });
  const minDd = Math.min(-1, ...drawdowns);

  const xAt = (idx: number) => padL + (idx / (points.length - 1)) * innerW;
  const yAt = (v: number) => padT + ((maxV - v) / spanV) * eqH;
  const ddYAt = (dd: number) => ddTop + (Math.abs(dd) / Math.abs(minDd)) * ddH;

  const grossPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.grossEquity).toFixed(1)}`)
    .join(' ');
  const netPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.netEquity).toFixed(1)}`)
    .join(' ');
  const ddLine = drawdowns
    .map((dd, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${ddYAt(dd).toFixed(1)}`)
    .join(' ');
  const ddArea = `M ${xAt(0).toFixed(1)} ${ddTop} ${drawdowns
    .map((dd, i) => `L ${xAt(i).toFixed(1)} ${ddYAt(dd).toFixed(1)}`)
    .join(' ')} L ${xAt(points.length - 1).toFixed(1)} ${ddTop} Z`;

  const splitIdx = points.findIndex((p) => p.date > trainEndDate);
  const splitX = splitIdx > 0 ? xAt(splitIdx) : null;
  const baseLineY = yAt(100);
  const activeIdx = hoverIdx !== null ? hoverIdx : points.length - 1;
  const activePt = points[activeIdx];
  const activeDd = drawdowns[activeIdx];

  return (
    <div className="border border-slate-200 bg-white rounded-md p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs mb-2">
        <span className="font-medium text-slate-800">
          Кривая капитала (база = 100): TRAIN vs TEST (OOS)
        </span>
        <div className="flex flex-wrap items-center gap-4 text-slate-600">
          <span className="font-mono tabular-nums text-slate-700">
            {activePt.date} · Net {activePt.netEquity.toFixed(1)} · Gross {activePt.grossEquity.toFixed(1)} · DD{' '}
            {activeDd.toFixed(2)}% ({activePt.split})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-slate-400 inline-block" /> Валовая
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-blue-700 inline-block" /> Чистая
          </span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-64 select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((t, idx) => {
          const val = minV + spanV * t;
          const y = yAt(val);
          return (
            <g key={idx}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="#E2E8F0" strokeDasharray="3 3" />
              <text x={padL - 8} y={y + 3} textAnchor="end" className="fill-slate-500 text-[10px] font-mono">
                {val.toFixed(1)}
              </text>
            </g>
          );
        })}

        <line x1={padL} y1={baseLineY} x2={W - padR} y2={baseLineY} stroke="#CBD5E1" strokeWidth="1" />

        {splitX !== null && (
          <g>
            <rect x={splitX} y={padT} width={W - padR - splitX} height={eqH} fill="#F1F5F9" opacity="0.7" />
            <line x1={splitX} y1={padT} x2={splitX} y2={ddTop + ddH} stroke="#0F172A" strokeDasharray="4 3" strokeWidth="1.2" />
            <text x={splitX + 6} y={padT + 12} className="fill-slate-700 text-[10px] font-mono font-semibold">
              TEST / OOS
            </text>
          </g>
        )}

        <path d={grossPath} fill="none" stroke="#94A3B8" strokeWidth="1.4" strokeDasharray="3 2" />
        <path d={netPath} fill="none" stroke="#1D4ED8" strokeWidth="2" />

        {/* Полоса просадки */}
        <line x1={padL} y1={ddTop} x2={W - padR} y2={ddTop} stroke="#CBD5E1" strokeWidth="1" />
        <text x={padL - 8} y={ddTop + 8} textAnchor="end" className="fill-slate-400 text-[9px] font-mono">
          DD%
        </text>
        <text x={padL - 8} y={ddTop + ddH} textAnchor="end" className="fill-rose-600 text-[9px] font-mono">
          {minDd.toFixed(1)}%
        </text>
        <path d={ddArea} fill="#FECDD3" opacity="0.65" />
        <path d={ddLine} fill="none" stroke="#E11D48" strokeWidth="1.2" />

        {hoverIdx !== null && (
          <g>
            <line
              x1={xAt(hoverIdx)}
              y1={padT}
              x2={xAt(hoverIdx)}
              y2={ddTop + ddH}
              stroke="#64748B"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle cx={xAt(hoverIdx)} cy={yAt(activePt.netEquity)} r={3.5} fill="#1D4ED8" stroke="#FFFFFF" strokeWidth="1.5" />
            <circle cx={xAt(hoverIdx)} cy={yAt(activePt.grossEquity)} r={3} fill="#64748B" stroke="#FFFFFF" strokeWidth="1.2" />
          </g>
        )}

        {points.map((p, i) => (
          <rect
            key={`${p.date}_${i}`}
            x={xAt(i) - innerW / Math.max(1, points.length) / 2}
            y={padT}
            width={Math.max(4, innerW / Math.max(1, points.length))}
            height={ddTop + ddH - padT}
            fill="transparent"
            onMouseEnter={() => setHoverIdx(i)}
          />
        ))}

        {[0, Math.floor(points.length / 2), points.length - 1].map((idx) => (
          <text
            key={idx}
            x={xAt(idx)}
            y={H - 6}
            textAnchor={idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle'}
            className="fill-slate-500 text-[10px] font-mono"
          >
            {points[idx]?.date}
          </text>
        ))}
      </svg>
    </div>
  );
}

/** График динамики стоимости мультилинейного портфеля в рублях, бенчмарка IMOEX и полосы просадки. */
export function PortfolioEquityChart({
  points,
  benchmarkLabel = 'IMOEX (база портфеля)',
}: {
  points: Array<{
    date: string;
    equityRub: number;
    drawdownPct: number;
    investedPct: number;
    benchmarkRub?: number;
  }>;
  benchmarkLabel?: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length < 2) return null;

  const W = 760;
  const H = 286;
  const padL = 74;
  const padR = 16;
  const padT = 18;
  const eqH = 180;
  const ddTop = 212;
  const ddH = 44;
  const innerW = W - padL - padR;

  const hasBenchmark = points.some((p) => typeof p.benchmarkRub === 'number' && p.benchmarkRub > 0);
  const allVals = points.flatMap((p) =>
    typeof p.benchmarkRub === 'number' && p.benchmarkRub > 0 ? [p.equityRub, p.benchmarkRub] : [p.equityRub]
  );
  const minE = Math.min(...allVals) * 0.985;
  const maxE = Math.max(...allVals) * 1.015;
  const spanE = Math.max(1, maxE - minE);
  const minDd = Math.min(-1, ...points.map((p) => p.drawdownPct));

  const xAt = (idx: number) => padL + (idx / (points.length - 1)) * innerW;
  const yAt = (v: number) => padT + ((maxE - v) / spanE) * eqH;
  const ddYAt = (dd: number) => ddTop + (Math.abs(dd) / Math.abs(minDd)) * ddH;

  const eqPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.equityRub).toFixed(1)}`)
    .join(' ');
  const areaPath = `${eqPath} L ${xAt(points.length - 1).toFixed(1)} ${padT + eqH} L ${xAt(0).toFixed(1)} ${padT + eqH} Z`;
  const benchPath = hasBenchmark
    ? points
        .filter((p) => typeof p.benchmarkRub === 'number' && p.benchmarkRub > 0)
        .map((p) => {
          const idx = points.indexOf(p);
          return `${idx === 0 ? 'M' : 'L'} ${xAt(idx).toFixed(1)} ${yAt(p.benchmarkRub as number).toFixed(1)}`;
        })
        .join(' ')
    : '';
  const ddLine = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${ddYAt(p.drawdownPct).toFixed(1)}`)
    .join(' ');
  const ddArea = `M ${xAt(0).toFixed(1)} ${ddTop} ${points
    .map((p, i) => `L ${xAt(i).toFixed(1)} ${ddYAt(p.drawdownPct).toFixed(1)}`)
    .join(' ')} L ${xAt(points.length - 1).toFixed(1)} ${ddTop} Z`;

  const activeIdx = hoverIdx !== null ? hoverIdx : points.length - 1;
  const activePt = points[activeIdx];

  return (
    <div className="border border-slate-200 bg-white rounded-md p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs mb-2">
        <span className="font-medium text-slate-800">Ежедневная оценка стоимости портфеля (₽)</span>
        <div className="flex flex-wrap items-center gap-4 text-slate-600">
          <span className="font-mono tabular-nums text-slate-700">
            {activePt.date} · Портфель {(activePt.equityRub / 1e6).toFixed(2)}M ₽
            {hasBenchmark && activePt.benchmarkRub
              ? ` · IMOEX ${(activePt.benchmarkRub / 1e6).toFixed(2)}M ₽`
              : ''}
            {` · Просадка ${activePt.drawdownPct.toFixed(2)}% · Загрузка ${activePt.investedPct.toFixed(0)}%`}
          </span>
          {hasBenchmark && (
            <span className="inline-flex items-center gap-1.5 text-slate-500">
              <span className="w-3 h-0.5 bg-slate-500 inline-block border-t border-dashed border-slate-500" />
              {benchmarkLabel}
            </span>
          )}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-64 select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id="portFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0F766E" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#0F766E" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((t, idx) => {
          const val = minE + spanE * t;
          const y = yAt(val);
          return (
            <g key={idx}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="#E2E8F0" strokeDasharray="3 3" />
              <text x={padL - 8} y={y + 3} textAnchor="end" className="fill-slate-500 text-[10px] font-mono">
                {(val / 1e6).toFixed(2)}M
              </text>
            </g>
          );
        })}

        <path d={areaPath} fill="url(#portFill)" />
        {benchPath && (
          <path d={benchPath} fill="none" stroke="#64748B" strokeWidth="1.4" strokeDasharray="4 3" />
        )}
        <path d={eqPath} fill="none" stroke="#0F766E" strokeWidth="2" />

        {/* Полоса просадки портфеля */}
        <line x1={padL} y1={ddTop} x2={W - padR} y2={ddTop} stroke="#CBD5E1" strokeWidth="1" />
        <text x={padL - 8} y={ddTop + 8} textAnchor="end" className="fill-slate-400 text-[9px] font-mono">
          DD%
        </text>
        <text x={padL - 8} y={ddTop + ddH} textAnchor="end" className="fill-rose-600 text-[9px] font-mono">
          {minDd.toFixed(1)}%
        </text>
        <path d={ddArea} fill="#FECDD3" opacity="0.6" />
        <path d={ddLine} fill="none" stroke="#E11D48" strokeWidth="1.2" />

        {hoverIdx !== null && (
          <g>
            <line
              x1={xAt(hoverIdx)}
              y1={padT}
              x2={xAt(hoverIdx)}
              y2={ddTop + ddH}
              stroke="#64748B"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle cx={xAt(hoverIdx)} cy={yAt(activePt.equityRub)} r={3.5} fill="#0F766E" stroke="#FFFFFF" strokeWidth="1.5" />
            {hasBenchmark && activePt.benchmarkRub ? (
              <circle cx={xAt(hoverIdx)} cy={yAt(activePt.benchmarkRub)} r={3} fill="#64748B" stroke="#FFFFFF" strokeWidth="1.2" />
            ) : null}
          </g>
        )}

        {points.map((p, i) => (
          <rect
            key={`${p.date}_${i}`}
            x={xAt(i) - innerW / Math.max(1, points.length) / 2}
            y={padT}
            width={Math.max(4, innerW / Math.max(1, points.length))}
            height={ddTop + ddH - padT}
            fill="transparent"
            onMouseEnter={() => setHoverIdx(i)}
          />
        ))}

        {[0, Math.floor(points.length / 2), points.length - 1].map((idx) => (
          <text
            key={idx}
            x={xAt(idx)}
            y={H - 6}
            textAnchor={idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle'}
            className="fill-slate-500 text-[10px] font-mono"
          >
            {points[idx]?.date}
          </text>
        ))}
      </svg>
    </div>
  );
}
