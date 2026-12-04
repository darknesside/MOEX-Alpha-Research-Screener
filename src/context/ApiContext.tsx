/**
 * @file Общий клиент REST API приложения без пользовательской авторизации.
 */
import React, { createContext, useCallback, useContext } from 'react';

interface ApiContextValue {
  apiFetch: <T>(url: string, options?: RequestInit) => Promise<T>;
}

const ApiContext = createContext<ApiContextValue | null>(null);

export function ApiProvider({ children }: { children: React.ReactNode }) {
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

  return <ApiContext.Provider value={{ apiFetch }}>{children}</ApiContext.Provider>;
}

export function useApi(): ApiContextValue {
  const ctx = useContext(ApiContext);
  if (!ctx) throw new Error('useApi must be used inside ApiProvider');
  return ctx;
}
