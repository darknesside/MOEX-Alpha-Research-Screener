/**
 * @file Корневой компонент пользовательского интерфейса MOEX-Alpha-Research.
 * Реализует боковую навигацию (6 модулей), синхронизацию с MOEX ISS,
 * глобальное состояние активных сигналов, гипотез и выбранного брокерского тарифа.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  BookOpen,
  Briefcase,
  Database,
  FileSpreadsheet,
  HelpCircle,
  Menu,
  RefreshCw,
  X,
} from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import { ScreenerSignalRow, ScreenerView } from './components/ScreenerView.tsx';
import { SignalCardModal } from './components/SignalCardModal.tsx';
import { BacktestLabView, StrategyMeta } from './components/BacktestLabView.tsx';
import { PortfolioView } from './components/PortfolioView.tsx';
import { ExperimentRow, RegistryView } from './components/RegistryView.tsx';
import { DataQualityView } from './components/DataQualityView.tsx';
import { PaperTradingView } from './components/PaperTradingView.tsx';
import { HelpGuideView } from './components/HelpGuideView.tsx';

type NavTab = 'screener' | 'backtest' | 'portfolio' | 'registry' | 'paper' | 'data' | 'help';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'screener', label: 'Скринер сигналов', icon: Activity },
  { id: 'backtest', label: 'Исследования и бэктест', icon: BarChart3 },
  { id: 'portfolio', label: 'Симулятор портфеля', icon: Briefcase },
  { id: 'registry', label: 'Реестр экспериментов', icon: FileSpreadsheet },
  { id: 'paper', label: 'Дневник сделок', icon: BookOpen },
  { id: 'data', label: 'Данные и качество', icon: Database },
  { id: 'help', label: 'Справка и инструкция', icon: HelpCircle },
];

/** Основная рабочая оболочка с навигацией по разделам и загрузкой данных скринера. */
function WorkspaceShell() {
  const { apiFetch, user, authLoading, signIn, signOut } = useAuth();
  const [activeTab, setActiveTab] = useState<NavTab>('screener');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [signals, setSignals] = useState<ScreenerSignalRow[]>([]);
  const [strategies, setStrategies] = useState<StrategyMeta[]>([]);
  const [experiments, setExperiments] = useState<ExperimentRow[]>([]);
  const [signalDate, setSignalDate] = useState('2026-12-01');
  const [plannedEntryDate, setPlannedEntryDate] = useState('2026-12-02');

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncingMoex, setSyncingMoex] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [selectedSignalId, setSelectedSignalId] = useState<number | null>(null);
  const [brokerTariffId, setBrokerTariffId] = useState<string>('bcs_trader');

  const loadWorkspaceData = useCallback(async () => {
    setLoading(true);
    setGlobalError(null);
    try {
      const [screenerRes, expRes] = await Promise.all([
        apiFetch<{
          signals: ScreenerSignalRow[];
          strategies: StrategyMeta[];
          signalDate: string;
          plannedEntryDate: string;
        }>('/api/screener/signals'),
        apiFetch<ExperimentRow[]>('/api/research/experiments'),
      ]);
      setSignals(screenerRes.signals);
      setStrategies(screenerRes.strategies);
      setSignalDate(screenerRes.signalDate);
      setPlannedEntryDate(screenerRes.plannedEntryDate);
      setExperiments(expRes);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Ошибка загрузки рабочего пространства');
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    if (user) loadWorkspaceData();
  }, [loadWorkspaceData, user]);

  const handleRefreshScreener = async () => {
    setRefreshing(true);
    setGlobalError(null);
    try {
      await apiFetch('/api/screener/refresh', { method: 'POST' });
      await loadWorkspaceData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Не удалось пересчитать сигналы');
    } finally {
      setRefreshing(false);
    }
  };

  const handleSyncMoex = async () => {
    setSyncingMoex(true);
    setGlobalError(null);
    try {
      await apiFetch('/api/data/sync-moex', { method: 'POST' });
      await loadWorkspaceData();
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Не удалось синхронизировать с MOEX ISS');
    } finally {
      setSyncingMoex(false);
    }
  };

  const currentNavLabel = NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? '';

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-sm text-slate-600">
        Проверка авторизации...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 shadow-sm">
          <div className="text-xl font-bold text-slate-900">MOEX Alpha</div>
          <p className="mt-2 text-sm text-slate-600">
            Войдите через Google, чтобы открыть исследовательское рабочее пространство.
          </p>
          {globalError && <p className="mt-4 text-sm text-red-700">{globalError}</p>}
          <button
            type="button"
            onClick={() => void signIn().catch((err) => setGlobalError(err instanceof Error ? err.message : 'Не удалось выполнить вход.'))}
            className="mt-6 w-full rounded-md bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-700"
          >
            Войти через Google
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 bg-white border-r border-slate-200">
        <div className="h-14 px-5 flex items-center border-b border-slate-200">
          <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            MOEX Alpha
          </span>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs text-slate-500">
          Московская биржа · Дневной режим
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/40 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        >
          <aside
            className="w-64 h-full bg-white border-r border-slate-200 flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200">
              <span className="font-display text-base font-bold text-slate-900">MOEX Alpha</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-xs font-medium rounded-md ${
                      active ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200 text-xs text-slate-500">
              Московская биржа · Дневной режим
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 hover:bg-slate-100 rounded"
              aria-label="Открыть меню"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs text-slate-500 truncate">
              <span>MOEX Alpha</span>
              <span className="mx-1.5">/</span>
              <span className="font-semibold text-slate-900">{currentNavLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline text-xs text-slate-500">{user.email}</span>
            <button
              type="button"
              onClick={() => void signOut().catch((err) => setGlobalError(err instanceof Error ? err.message : 'Не удалось выйти.'))}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              Выйти
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('help')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'help'
                  ? 'border-slate-900 bg-slate-900 text-white'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <HelpCircle className="w-3.5 h-3.5" />
              Справка
            </button>
            <button
              type="button"
              onClick={handleSyncMoex}
              disabled={syncingMoex}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white text-slate-800 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingMoex ? 'animate-spin' : ''}`} />
              {syncingMoex ? 'Синхронизация...' : 'Обновить MOEX ISS'}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-[1400px] w-full mx-auto space-y-6">
          {globalError && (
            <div className="p-3 border border-red-200 bg-red-50 text-red-800 text-xs rounded-md flex items-center justify-between gap-4">
              <span>{globalError}</span>
              <button
                type="button"
                onClick={() => setGlobalError(null)}
                className="text-red-700 font-medium underline shrink-0"
              >
                Скрыть
              </button>
            </div>
          )}

          {activeTab === 'screener' && (
            <ScreenerView
              signals={signals}
              signalDate={signalDate}
              plannedEntryDate={plannedEntryDate}
              loading={loading}
              refreshing={refreshing}
              onRefresh={handleRefreshScreener}
              onSelectSignal={(id) => setSelectedSignalId(id)}
              onNavigateToBacktest={() => setActiveTab('backtest')}
              brokerTariffId={brokerTariffId}
              onChangeBrokerTariff={setBrokerTariffId}
            />
          )}

          {activeTab === 'backtest' && (
            <BacktestLabView
              strategies={strategies}
              onExperimentSaved={loadWorkspaceData}
            />
          )}

          {activeTab === 'portfolio' && <PortfolioView />}

          {activeTab === 'registry' && <RegistryView experiments={experiments} />}

          {activeTab === 'paper' && <PaperTradingView brokerTariffId={brokerTariffId} />}

          {activeTab === 'data' && <DataQualityView onDataSynced={loadWorkspaceData} />}

          {activeTab === 'help' && <HelpGuideView onNavigateTab={(tab) => setActiveTab(tab)} />}
        </main>
      </div>

      <SignalCardModal
        signalId={selectedSignalId}
        brokerTariffId={brokerTariffId}
        onClose={() => setSelectedSignalId(null)}
      />
    </div>
  );
}

/** Корневой компонент приложения, оборачивающий интерфейс в провайдер API-контекста. */
export default function App() {
  return (
    <AuthProvider>
      <WorkspaceShell />
    </AuthProvider>
  );
}
