'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, ApiError, loginUrl } from './api';

/**
 * Loads the signed-in user. Redirects to /login when there is no session.
 * status: 'loading' | 'ready' | 'error'
 */
export function useSession({ redirectTo } = {}) {
  const router = useRouter();
  // mail: { available } — whether the server can send verification email (M4).
  const [state, setState] = useState({ status: 'loading', user: null, mail: null, error: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const { user, mail } = await api('/api/auth/me');
      setState({ status: 'ready', user, mail: mail ?? null, error: null });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace(loginUrl(redirectTo ?? window.location.pathname + window.location.search));
        return;
      }
      setState({ status: 'error', user: null, mail: null, error: err });
    }
  }, [router, redirectTo]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  const logout = useCallback(async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } finally {
      router.replace('/login');
    }
  }, [router]);

  return { ...state, reload: load, logout };
}
