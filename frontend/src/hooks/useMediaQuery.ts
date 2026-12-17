import { useCallback, useSyncExternalStore } from 'react';

/** True while the media query matches. Without matchMedia (tests, old engines) it reports `fallback`. */
export const useMediaQuery = (query: string, fallback = true): boolean => {
  const subscribe = useCallback((notify: () => void) => {
    if (typeof window === 'undefined' || !window.matchMedia) return () => {};
    const list = window.matchMedia(query);
    list.addEventListener('change', notify);
    return () => list.removeEventListener('change', notify);
  }, [query]);
  const read = () => (typeof window === 'undefined' || !window.matchMedia ? fallback : window.matchMedia(query).matches);
  return useSyncExternalStore(subscribe, read, () => fallback);
};
