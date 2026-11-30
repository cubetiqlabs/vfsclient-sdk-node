import { sha256 } from '@noble/hashes/sha2.js';
import type { VFSCacheAdapter, VFSCacheEntry } from './adapter';
import { MemoryCacheAdapter } from './memory';
import { bufferToHex } from '../crypto/hash';

export interface FileSystemCacheOptions {
  /**
   * Directory to store cached files (default: "./.vfs-cache").
   */
  cacheDir?: string;

  /**
   * Default TTL in seconds (default: 3600 = 1 hour).
   */
  defaultTTL?: number;

  /**
   * Skip entries larger than this many bytes (0 = no limit). A disk cache should
   * not silently fill the volume with multi-gigabyte downloads.
   */
  maxEntryBytes?: number;
}

interface StoredMeta {
  contentType?: string;
  name?: string;
  size: number;
  hash?: string;
  createdAt: number;
  expiresAt?: number;
}

type NodeModules = {
  fs: typeof import('node:fs/promises');
  path: typeof import('node:path');
};

let modulesPromise: Promise<NodeModules | null> | undefined;

async function nodeModules(): Promise<NodeModules | null> {
  if (typeof process === 'undefined' || !(process.versions?.node || process.versions?.bun)) return null;
  modulesPromise ??= Promise.all([import('node:fs/promises'), import('node:path')])
    .then(([fs, path]) => ({ fs, path }))
    .catch(() => null);
  return modulesPromise;
}

export class FileSystemCacheAdapter implements VFSCacheAdapter {
  private readonly cacheDir: string;
  private readonly defaultTTL: number;
  private readonly maxEntryBytes: number;
  private readonly fallback: MemoryCacheAdapter;
  private ready?: Promise<boolean>;

  constructor(options: FileSystemCacheOptions = {}) {
    this.cacheDir = options.cacheDir ?? './.vfs-cache';
    this.defaultTTL = options.defaultTTL ?? 3600;
    this.maxEntryBytes = options.maxEntryBytes ?? 0;
    this.fallback = new MemoryCacheAdapter({ defaultTTL: this.defaultTTL });
  }

  /**
   * Cache keys are opaque and may contain separators. A readable prefix plus a
   * digest keeps names stable, collision-free, and impossible to escape the cache
   * directory (no `..`, no path separators).
   */
  private keyName(key: string): string {
    const readable = encodeURIComponent(key).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
    const digest = bufferToHex(sha256(new TextEncoder().encode(key))).slice(0, 24);
    return `${readable}-${digest}`;
  }

  private async ensureDir(): Promise<boolean> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const mods = await nodeModules();
      if (!mods) return false;
      try {
        await mods.fs.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
        return true;
      } catch {
        return false;
      }
    })();
    return this.ready;
  }

  private async paths(key: string): Promise<{ fs: NodeModules['fs']; dataPath: string; metaPath: string } | null> {
    const mods = await nodeModules();
    if (!mods) return null;
    const name = this.keyName(key);
    return {
      fs: mods.fs,
      dataPath: mods.path.join(this.cacheDir, `${name}.bin`),
      metaPath: mods.path.join(this.cacheDir, `${name}.json`),
    };
  }

  private async readMeta(metaPath: string, fs: NodeModules['fs']): Promise<StoredMeta | null> {
    try {
      return JSON.parse(await fs.readFile(metaPath, 'utf8')) as StoredMeta;
    } catch {
      return null;
    }
  }

  async get(key: string): Promise<VFSCacheEntry | null> {
    const target = await this.paths(key);
    if (!target) return this.fallback.get(key);

    const meta = await this.readMeta(target.metaPath, target.fs);
    if (!meta) return null;

    if (meta.expiresAt && Date.now() > meta.expiresAt) {
      await Promise.allSettled([target.fs.unlink(target.dataPath), target.fs.unlink(target.metaPath)]);
      return null;
    }

    try {
      const buffer = await target.fs.readFile(target.dataPath);
      return {
        data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
        contentType: meta.contentType,
        name: meta.name,
        size: meta.size,
        hash: meta.hash,
        createdAt: meta.createdAt,
        expiresAt: meta.expiresAt,
      };
    } catch {
      return null;
    }
  }

  async set(key: string, entry: VFSCacheEntry, ttlSeconds?: number): Promise<void> {
    if (this.maxEntryBytes > 0 && entry.size > this.maxEntryBytes) return;

    const target = await this.paths(key);
    if (!target || !(await this.ensureDir())) {
      this.fallback.set(key, entry, ttlSeconds);
      return;
    }

    const ttl = ttlSeconds ?? this.defaultTTL;
    const expiresAt = ttl > 0 ? Date.now() + ttl * 1000 : undefined;
    const meta: StoredMeta = {
      contentType: entry.contentType,
      name: entry.name,
      size: entry.size,
      hash: entry.hash,
      createdAt: entry.createdAt,
      expiresAt,
    };

    // Write data first, then metadata. A crash between the two leaves an orphan
    // data file (harmless, ignored) instead of metadata pointing at no bytes.
    const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const tempData = `${target.dataPath}.${nonce}.tmp`;
    const tempMeta = `${target.metaPath}.${nonce}.tmp`;
    try {
      await target.fs.writeFile(tempData, entry.data, { mode: 0o600 });
      await target.fs.rename(tempData, target.dataPath);
      await target.fs.writeFile(tempMeta, JSON.stringify(meta), { mode: 0o600 });
      await target.fs.rename(tempMeta, target.metaPath);
    } catch {
      await Promise.allSettled([target.fs.unlink(tempData), target.fs.unlink(tempMeta)]);
      this.fallback.set(key, entry, ttlSeconds);
    }
  }

  async delete(key: string): Promise<boolean> {
    const target = await this.paths(key);
    if (!target) return this.fallback.delete(key);

    try {
      await Promise.allSettled([target.fs.unlink(target.dataPath), target.fs.unlink(target.metaPath)]);
      return true;
    } catch {
      return false;
    }
  }

  async clear(): Promise<void> {
    const mods = await nodeModules();
    if (!mods) {
      this.fallback.clear();
      return;
    }

    try {
      const files = await mods.fs.readdir(this.cacheDir);
      await Promise.allSettled(files.map((file) => mods.fs.unlink(mods.path.join(this.cacheDir, file))));
    } catch {
      this.fallback.clear();
    }
  }

  async has(key: string): Promise<boolean> {
    const target = await this.paths(key);
    if (!target) return this.fallback.has(key);

    const meta = await this.readMeta(target.metaPath, target.fs);
    if (!meta) return false;
    if (meta.expiresAt && Date.now() > meta.expiresAt) {
      await Promise.allSettled([target.fs.unlink(target.dataPath), target.fs.unlink(target.metaPath)]);
      return false;
    }
    return true;
  }
}
