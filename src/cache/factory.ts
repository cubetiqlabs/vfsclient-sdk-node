import type { VFSCacheAdapter } from './adapter';
import { MemoryCacheAdapter } from './memory';
import { BrowserCacheAdapter } from './browser';
import { FileSystemCacheAdapter } from './filesystem';

export * from './adapter';
export * from './memory';
export * from './browser';
export * from './filesystem';

export interface DefaultCacheOptions {
  cacheDir?: string;
  cacheName?: string;
  defaultTTL?: number;
  maxEntryBytes?: number;
}

/**
 * Creates the most suitable cache adapter for the current runtime environment.
 * - Browser/Worker: CacheStorage, falling back to memory
 * - Node.js / Bun: a filesystem cache with atomic writes, falling back to memory
 * - Anything else: in-memory LRU
 */
export function createDefaultCache(options: DefaultCacheOptions = {}): VFSCacheAdapter {
  if (typeof (globalThis as { caches?: CacheStorage }).caches?.open === 'function') {
    return new BrowserCacheAdapter(options);
  }

  if (typeof process !== 'undefined' && (process.versions?.node || process.versions?.bun)) {
    return new FileSystemCacheAdapter(options);
  }

  return new MemoryCacheAdapter({ defaultTTL: options.defaultTTL });
}
