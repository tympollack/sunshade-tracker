import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test-supabase-tracker.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key-12345';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key-12345';
(process.env as Record<string, string | undefined>).NODE_ENV = 'test';
// Polyfill PointerEvent for jsdom if missing
if (typeof window !== 'undefined' && !window.PointerEvent) {
  window.PointerEvent = window.MouseEvent as any;
}

// Node >= 25 defines a global `localStorage` accessor that yields undefined unless
// `--localstorage-file` is provided, shadowing jsdom's Storage. Install an in-memory
// Storage in DOM tests when no working one is available (no-op on Node 22 / CI).
if (typeof window !== 'undefined') {
  let hasWorkingStorage = false;
  try {
    hasWorkingStorage = typeof globalThis.localStorage?.getItem === 'function';
  } catch {
    hasWorkingStorage = false;
  }
  if (!hasWorkingStorage) {
    const store = new Map<string, string>();
    const memoryStorage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (key: string) => (store.has(String(key)) ? store.get(String(key))! : null),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      removeItem: (key: string) => {
        store.delete(String(key));
      },
      setItem: (key: string, value: string) => {
        store.set(String(key), String(value));
      },
    };
    for (const target of [globalThis, window] as any[]) {
      Object.defineProperty(target, 'localStorage', {
        value: memoryStorage,
        configurable: true,
        writable: true,
      });
    }
  }
}

// Fallback fetch handler for relative API paths in jsdom/node test environments
if (typeof globalThis.fetch === 'function') {
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = vi.fn().mockImplementation(async (input: any, init?: any) => {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    if (urlStr.startsWith('/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ item: {} }),
        text: async () => JSON.stringify({ item: {} }),
      };
    }
    return nativeFetch(input, init);
  });
}
