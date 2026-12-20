/**
 * Bounded lazy LRU+TTL in-memory cache for QuickJS (zero timers, zero top-level allocation).
 * Store only small primitives/IDs/metadata — never raw HTML or large response payloads.
 */

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

export interface LruCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T, ttlMs?: number): void;
  delete(key: string): void;
  readonly size: number;
}

export function createLruCache<T>(maxEntries = 40, defaultTtlMs = 30 * 60_000): LruCache<T> {
  let store: Map<string, CacheEntry<T>> | null = null;
  const ensure = (): Map<string, CacheEntry<T>> => (store ??= new Map());

  return {
    get(key: string): T | undefined {
      if (!store) return undefined;
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() >= entry.expiresAt) {
        store.delete(key);
        return undefined;
      }
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T, ttlMs: number = defaultTtlMs): void {
      if (maxEntries <= 0 || ttlMs <= 0) return;
      const map = ensure();
      if (map.has(key)) map.delete(key);
      while (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      map.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    delete(key: string): void {
      store?.delete(key);
    },
    get size(): number {
      return store ? store.size : 0;
    },
  };
}
