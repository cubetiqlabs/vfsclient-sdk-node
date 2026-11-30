import type { VFSCacheAdapter, VFSCacheEntry } from './adapter';
import { MemoryCacheAdapter } from './memory';

export interface BrowserCacheOptions {
  cacheName?: string;
  defaultTTL?: number;
  /** Skip entries larger than this many bytes (0 = no limit). */
  maxEntryBytes?: number;
}

function cacheStorage(): CacheStorage | undefined {
  const value = (globalThis as { caches?: CacheStorage }).caches;
  return value && typeof value.open === 'function' ? value : undefined;
}

export class BrowserCacheAdapter implements VFSCacheAdapter {
  private readonly cacheName: string;
  private readonly defaultTTL: number;
  private readonly maxEntryBytes: number;
  private readonly fallback: MemoryCacheAdapter;

  constructor(options: BrowserCacheOptions = {}) {
    this.cacheName = options.cacheName ?? 'vfs-client-cache-v1';
    this.defaultTTL = options.defaultTTL ?? 3600;
    this.maxEntryBytes = options.maxEntryBytes ?? 0;
    this.fallback = new MemoryCacheAdapter({ defaultTTL: this.defaultTTL });
  }

  private urlForKey(key: string): string {
    return `https://vfs-cache.internal/${encodeURIComponent(key)}`;
  }

  async get(key: string): Promise<VFSCacheEntry | null> {
    const storage = cacheStorage();
    if (!storage) return this.fallback.get(key);

    try {
      const cache = await storage.open(this.cacheName);
      const res = await cache.match(this.urlForKey(key));
      if (!res) return null;

      const expiresHeader = res.headers.get('x-vfs-expires-at');
      const expiresAt = expiresHeader ? parseInt(expiresHeader, 10) : undefined;
      if (expiresAt !== undefined && !isNaN(expiresAt) && Date.now() > expiresAt) {
        await cache.delete(this.urlForKey(key));
        return null;
      }

      const buffer = await res.arrayBuffer();
      const createdAtHeader = res.headers.get('x-vfs-created-at');
      return {
        data: new Uint8Array(buffer),
        contentType: res.headers.get('content-type') || undefined,
        name: res.headers.get('x-vfs-name') || undefined,
        size: buffer.byteLength,
        hash: res.headers.get('x-vfs-hash') || undefined,
        createdAt: createdAtHeader ? parseInt(createdAtHeader, 10) : Date.now(),
        expiresAt: expiresAt !== undefined && !isNaN(expiresAt) ? expiresAt : undefined,
      };
    } catch {
      return this.fallback.get(key);
    }
  }

  async set(key: string, entry: VFSCacheEntry, ttlSeconds?: number): Promise<void> {
    if (this.maxEntryBytes > 0 && entry.size > this.maxEntryBytes) return;

    const storage = cacheStorage();
    if (!storage) {
      this.fallback.set(key, entry, ttlSeconds);
      return;
    }

    try {
      const ttl = ttlSeconds ?? this.defaultTTL;
      const expiresAt = ttl > 0 ? Date.now() + ttl * 1000 : undefined;

      const headers = new Headers();
      if (entry.contentType) headers.set('content-type', entry.contentType);
      if (entry.name) headers.set('x-vfs-name', entry.name);
      if (entry.hash) headers.set('x-vfs-hash', entry.hash);
      headers.set('x-vfs-created-at', String(entry.createdAt));
      if (expiresAt) headers.set('x-vfs-expires-at', String(expiresAt));

      const response = new Response(entry.data as unknown as BodyInit, { headers });
      const cache = await storage.open(this.cacheName);
      await cache.put(this.urlForKey(key), response);
    } catch {
      this.fallback.set(key, entry, ttlSeconds);
    }
  }

  async delete(key: string): Promise<boolean> {
    const storage = cacheStorage();
    if (!storage) return this.fallback.delete(key);

    try {
      const cache = await storage.open(this.cacheName);
      return await cache.delete(this.urlForKey(key));
    } catch {
      return this.fallback.delete(key);
    }
  }

  async clear(): Promise<void> {
    const storage = cacheStorage();
    if (!storage) {
      this.fallback.clear();
      return;
    }

    try {
      await storage.delete(this.cacheName);
    } catch {
      this.fallback.clear();
    }
  }

  async has(key: string): Promise<boolean> {
    const entry = await this.get(key);
    return entry !== null;
  }
}
