import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Database, RefreshCw } from 'lucide-react';
import { useApi } from '../context/ApiContext.tsx';

type Timeframe = '1d' | '1h';

interface HistorySummary {
  timeframe: Timeframe;
  bars: number;
  instruments: number;
  instrumentsWithValidBars: number;
  okBars: number;
  warningBars: number;
  excludedBars: number;
  invalidBars: number;
  firstBar: string | null;
  lastBar: string | null;
}

interface InstrumentHistoryRow {
  secid: string;
  shortName: string;
  assetType: string;
  isActive: boolean;
  listingStartDate: string;
  delistingDate: string | null;
  timeframe: Timeframe;
  bars: number;
  okBars: number;
  warningBars: number;
  excludedBars: number;
  invalidBars: number;
  firstBar: string | null;
  lastBar: string | null;
}

interface HistoryCoverageResponse {
  generatedAt: string;
  summaries: HistorySummary[];
  instruments: InstrumentHistoryRow[];
}

const ASSET_LABELS: Record<string, string> = {
  stock: 'Акция',
  pref: 'Привилегированная',
  future: 'Фьючерс',
  index: 'Индекс',
  commodity: 'Товар',
  fx: 'Валюта',
  rate: 'Ставка',
};

const numberFormat = new Intl.NumberFormat('ru-RU');

function formatDate(value: string | null): string {
  return value ? value.slice(0, 10) : '—';
}

/** Отдельная панель фактической глубины и покрытия дневной/часовой истории. */
export function MarketHistoryCoverageView() {
  const { apiFetch } = useApi();
  const [data, setData] = useState<HistoryCoverageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [timeframe, setTimeframe] = useState<'all' | Timeframe>('all');
  const [search, setSearch] = useState('');

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const result = await apiFetch<HistoryCoverageResponse>('/api/data/history-coverage');
      setData(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить покрытие истории');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [apiFetch]);

  useEffect(() => { void load(); }, [load]);

  const filteredRows = useMemo(() => {
    const query = search.trim().toUpperCase();
    return (data?.instruments ?? [])
      .filter((row) => timeframe === 'all' || row.timeframe === timeframe)
      .filter((row) => !query || row.secid.toUpperCase().includes(query) || row.shortName.toUpperCase().includes(query))
      .sort((a, b) => a.bars - b.bars || a.secid.localeCompare(b.secid));
  }, [data, timeframe, search]);

  const summaries = data?.summaries ?? [];
  const daily = summaries.find((row) => row.timeframe === '1d');
  const hourly = summaries.find((row) => row.timeframe === '1h');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Глубина и покрытие рыночной истории</h2>
          <p className="mt-1 text-xs text-slate-500">
            Фактическое содержимое market_bars по каждому инструменту. Экран ничего не загружает и не меняет в базе.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={loading || refreshing}
          className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          Обновить данные
        </button>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-800">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      {loading && !data ? (
        <div className="rounded-md border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Загружаем статистику истории…
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {([
              { label: 'Дневные бары · 1d', row: daily },
              { label: 'Часовые бары · 1h', row: hourly },
            ] as const).map(({ label, row }) => (
              <section key={label} className="rounded-md border border-slate-200 bg-white p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-800">{label}</h3>
                  <Database className="h-4 w-4 text-slate-400" />
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-[11px] text-slate-500">Всего баров</div>
                    <div className="mt-0.5 text-xl font-semibold tabular-nums text-slate-900">{numberFormat.format(row?.bars ?? 0)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Инструментов с данными</div>
                    <div className="mt-0.5 text-xl font-semibold tabular-nums text-slate-900">{numberFormat.format(row?.instruments ?? 0)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Первая дата</div>
                    <div className="text-sm font-medium tabular-nums text-slate-800">{formatDate(row?.firstBar ?? null)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Последняя дата</div>
                    <div className="text-sm font-medium tabular-nums text-slate-800">{formatDate(row?.lastBar ?? null)}</div>
                  </div>
                </div>
                <div className="mt-3 border-t border-slate-100 pt-3">
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600">
                    <span><span className="font-semibold text-emerald-700">{numberFormat.format(row?.okBars ?? 0)}</span> OK</span>
                    <span><span className="font-semibold text-amber-700">{numberFormat.format(row?.warningBars ?? 0)}</span> предупреждений</span>
                    <span><span className="font-semibold text-red-700">{numberFormat.format(row?.excludedBars ?? 0)}</span> исключено</span>
                    <span><span className="font-semibold text-slate-800">{numberFormat.format(row?.invalidBars ?? 0)}</span> невалидных</span>
                  </div>
                </div>
              </section>
            ))}
          </div>

          <section className="overflow-hidden rounded-md border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 p-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-800">История по инструментам</h3>
                <p className="mt-0.5 text-[11px] text-slate-500">Включены инструменты без единого бара — их отсутствие не скрывается.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex rounded-md border border-slate-200 p-0.5">
                  {([
                    ['all', 'Все'],
                    ['1d', 'Дневные'],
                    ['1h', 'Часовые'],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setTimeframe(value)}
                      className={`rounded px-2.5 py-1 text-[11px] font-medium ${timeframe === value ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Тикер или название"
                  className="w-44 rounded-md border border-slate-300 px-2.5 py-1.5 text-xs outline-none focus:border-slate-500"
                />
              </div>
            </div>
            <div className="max-h-[620px] overflow-auto">
              <table className="w-full min-w-[980px] text-left text-xs">
                <thead className="sticky top-0 bg-slate-50 text-slate-500">
                  <tr>
                    <th className="px-3 py-2.5">Инструмент</th>
                    <th className="px-3 py-2.5">Тип</th>
                    <th className="px-3 py-2.5">ТФ</th>
                    <th className="px-3 py-2.5 text-right">Баров</th>
                    <th className="px-3 py-2.5">Начало истории</th>
                    <th className="px-3 py-2.5">Последний бар</th>
                    <th className="px-3 py-2.5 text-right">OK / Предупр. / Искл.</th>
                    <th className="px-3 py-2.5">Статус</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredRows.map((row) => (
                    <tr key={`${row.secid}-${row.timeframe}`} className="hover:bg-slate-50">
                      <td className="px-3 py-2">
                        <div className="font-semibold text-slate-900">{row.secid}</div>
                        <div className="max-w-56 truncate text-[11px] text-slate-500">{row.shortName}</div>
                      </td>
                      <td className="px-3 py-2 text-slate-600">{ASSET_LABELS[row.assetType] ?? row.assetType}</td>
                      <td className="px-3 py-2 font-mono">{row.timeframe}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{numberFormat.format(row.bars)}</td>
                      <td className="px-3 py-2 font-mono text-slate-600">{formatDate(row.firstBar)}</td>
                      <td className="px-3 py-2 font-mono text-slate-600">{formatDate(row.lastBar)}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{numberFormat.format(row.okBars)} / {numberFormat.format(row.warningBars)} / {numberFormat.format(row.excludedBars)}</td>
                      <td className="px-3 py-2">
                        {row.bars === 0 ? (
                          <span className="inline-flex items-center gap-1 text-red-700"><AlertTriangle className="h-3.5 w-3.5" /> Нет истории</span>
                        ) : row.invalidBars > 0 || row.excludedBars > 0 ? (
                          <span className="inline-flex items-center gap-1 text-amber-700"><AlertTriangle className="h-3.5 w-3.5" /> Требует проверки</span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" /> Есть данные</span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {filteredRows.length === 0 && (
                    <tr><td colSpan={8} className="px-3 py-8 text-center text-slate-500">По заданному фильтру ничего не найдено.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="border-t border-slate-200 px-3 py-2 text-[11px] text-slate-500">
              Показано строк: {numberFormat.format(filteredRows.length)} из {numberFormat.format(data?.instruments.length ?? 0)} · Обновлено: {data?.generatedAt ? new Date(data.generatedAt).toLocaleString('ru-RU') : '—'}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
