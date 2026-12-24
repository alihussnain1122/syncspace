'use client';

import { useSyncExternalStore } from 'react';

/**
 * Subscribes to a CSS media query. Returns `fallback` during server rendering
 * and where matchMedia is unavailable (e.g. jsdom), so callers should pass the
 * desktop value as the fallback.
 */
export function useMediaQuery(query, fallback = true) {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
      const mql = window.matchMedia(query);
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    },
    () => (typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : fallback),
    () => fallback,
  );
}
