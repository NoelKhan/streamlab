'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from './api';
import type { components } from './schema';

export type User = components['schemas']['User'];

interface AuthState {
  /** `undefined` while loading, `null` when signed out. */
  me: User | null | undefined;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState>({ me: undefined, refresh: async () => undefined });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<User | null | undefined>(undefined);
  const refresh = useCallback(async () => {
    const { data } = await api.GET('/api/auth/me');
    setMe(data ?? null);
  }, []);
  useEffect(() => {
    let cancelled = false;
    api.GET('/api/auth/me').then(({ data }) => {
      if (!cancelled) setMe(data ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const value = useMemo(() => ({ me, refresh }), [me, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
