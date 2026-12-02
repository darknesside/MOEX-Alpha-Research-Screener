/**
 * @file React-контекст единой обёртки HTTP-запросов (`apiFetch`) к серверному API.
 */
import React, { createContext, useCallback, useContext } from 'react';

interface ApiContextValue {
  apiFetch: <T>(url: string, options?: RequestInit) => Promise<T>;
}

const AuthContext = createContext<ApiContextValue | null>(null);

/** Провайдер контекста API-запросов с автоматической установкой Content-Type и обработкой HTTP-ошибок. */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const apiFetch = useCallback(async <T,>(url: string, options: RequestInit = {}): Promise<T> => {
    const headers = new Headers(options.headers);
    if (options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error || data?.message || `HTTP ${res.status}`) as Error & {
        status?: number;
        payload?: unknown;
      };
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data as T;
  }, []);

  return (
    <AuthContext.Provider value={{ apiFetch }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): ApiContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
