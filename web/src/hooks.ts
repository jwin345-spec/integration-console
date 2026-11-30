import { useCallback, useEffect, useState } from 'react';

export interface Loadable<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  reload: () => void;
}

/** Runs `load` whenever `key` changes; stale responses from an older key are dropped. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loadable<T> {
  const [state, setState] = useState<{ key: string; data?: T; error?: Error; loaded: boolean }>({
    key,
    loaded: false,
  });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => {
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let live = true;
    load().then(
      (data) => {
        if (live) setState({ key, data, loaded: true });
      },
      (error: unknown) => {
        if (live)
          setState({
            key,
            error: error instanceof Error ? error : new Error(String(error)),
            loaded: true,
          });
      },
    );
    return () => {
      live = false;
    };
    // `load` is intentionally keyed by `key` rather than identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);

  const current = state.key === key;
  return {
    data: current ? state.data : undefined,
    error: current ? state.error : undefined,
    loading: !current || !state.loaded,
    reload,
  };
}

/** Value that only updates after `ms` of quiet, for search-as-you-type. */
export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => {
      setDebounced(value);
    }, ms);
    return () => {
      clearTimeout(id);
    };
  }, [value, ms]);
  return debounced;
}

/** Minimal hash router: `#/customers/cus_1` -> ['customers', 'cus_1']. */
const readHash = (): string[] =>
  window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);

export function useHashRoute(): string[] {
  const [route, setRoute] = useState(readHash);
  useEffect(() => {
    const onChange = () => {
      setRoute(readHash());
    };
    window.addEventListener('hashchange', onChange);
    return () => {
      window.removeEventListener('hashchange', onChange);
    };
  }, []);
  return route;
}
