import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VFSClient } from '../src/client';
import { MemoryCacheAdapter } from '../src/cache/memory';
import { FileSystemCacheAdapter } from '../src/cache/filesystem';
import { VFSError } from '../src/types/errors';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const attachment = {
  id: 'a1',
  bucket_id: 'default',
  file_id: 'f1',
  extension: 'txt',
  name: 'a.txt',
  size: 1,
  type: 'text/plain',
  created_at: '2026-01-01T00:00:00Z',
  url: 'https://vfs.example.com/v/default/f1',
  key: 'a.txt',
};

describe('endpoint validation', () => {
  it('refuses plain http for non-loopback hosts unless allowed', () => {
    expect(() => new VFSClient({ endpoint: 'http://vfs.example.com' })).toThrow('plain HTTP');
    expect(() => new VFSClient({ endpoint: 'http://vfs.example.com', allowInsecure: true })).not.toThrow();
    expect(() => new VFSClient({ endpoint: 'http://localhost:8080' })).not.toThrow();
    expect(() => new VFSClient({ endpoint: 'http://127.0.0.1:8080' })).not.toThrow();
  });

  it('rejects embedded credentials, queries and non-http schemes', () => {
    expect(() => new VFSClient({ endpoint: 'https://u:p@vfs.example.com' })).toThrow('credentials');
    expect(() => new VFSClient({ endpoint: 'https://vfs.example.com?x=1' })).toThrow('query');
    expect(() => new VFSClient({ endpoint: 'ftp://vfs.example.com' })).toThrow('http or https');
  });
});

describe('retry policy', () => {
  it('does not replay a POST after a 503 by default', async () => {
    let calls = 0;
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      retry: { retryDelay: 0 },
      fetch: async () => {
        calls++;
        return new Response('down', { status: 503 });
      },
    });
    await expect(client.http.post('/api/x', '{}')).rejects.toBeInstanceOf(VFSError);
    expect(calls).toBe(1);
  });

  it('replays an idempotent GET', async () => {
    let calls = 0;
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      retry: { retryDelay: 0, maxRetries: 2 },
      fetch: async () => {
        calls++;
        return calls < 3 ? new Response('down', { status: 503 }) : json({ ok: true });
      },
    });
    await client.http.get('/api/x');
    expect(calls).toBe(3);
  });
});

describe('downloads', () => {
  it('streams without buffering or caching', async () => {
    const cache = new MemoryCacheAdapter();
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      cache,
      fetch: async () => new Response('payload', { headers: { 'content-type': 'text/plain' } }),
    });
    const stream = (await client.getFile('default', 'f1', { responseType: 'stream' })) as ReadableStream<Uint8Array>;
    expect(await new Response(stream).text()).toBe('payload');
    expect(await cache.has('vfs:default:f1')).toBe(false);
  });

  it('never caches transformed or download responses under the original key', async () => {
    const cache = new MemoryCacheAdapter();
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      cache,
      fetch: async (url) =>
        new Response(String(url).includes('w=') ? 'thumb' : 'original', { headers: { 'content-type': 'text/plain' } }),
    });
    await client.getFile('default', 'f1', { imgproxy: { width: 10 }, responseType: 'text' });
    expect(await client.getFile('default', 'f1', { responseType: 'text' })).toBe('original');
  });

  it('does not forward credentials to a different origin on redirect', async () => {
    const seen: Array<{ url: string; key: string | null }> = [];
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      apiKey: 'secret',
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({ url: String(url), key: headers.get('x-api-key') });
        if (seen.length === 1) {
          return new Response(null, { status: 302, headers: { location: 'https://cdn.example.net/blob' } });
        }
        return new Response('bytes');
      },
    });
    await client.getFile('default', 'f1', { responseType: 'text' });
    expect(seen[0].key).toBe('secret');
    expect(seen[1].url).toBe('https://cdn.example.net/blob');
    expect(seen[1].key).toBeNull();
  });

  it('refuses a redirect to plain http', async () => {
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      fetch: async () => new Response(null, { status: 302, headers: { location: 'http://evil.example.net/x' } }),
    });
    await expect(client.getFile('default', 'f1', { responseType: 'text' })).rejects.toThrow('non-HTTPS');
  });
});

describe('uploads', () => {
  it('rejects a fileHash that does not match the content', async () => {
    let transferred = false;
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      fetch: async (url) => {
        if (String(url).endsWith('/preflight')) return json({ allowed: true });
        transferred = true;
        return json(attachment);
      },
    });
    await expect(client.upload({ file: 'hello', name: 'a.txt', fileHash: 'a'.repeat(64) })).rejects.toThrow('fileHash');
    expect(transferred).toBe(false);
  });

  it('sends metadata with multipart uploads and preflights exactly once', async () => {
    let preflights = 0;
    let form: FormData | undefined;
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      fetch: async (url, init) => {
        if (String(url).endsWith('/preflight')) {
          preflights++;
          return json({ allowed: true, upload_token: 'tok' });
        }
        form = init?.body as FormData;
        return json(attachment);
      },
    });
    await client.upload({ file: new Blob(['hi']), name: 'a.txt', metadata: { team: 'x' } });
    expect(preflights).toBe(1);
    expect(form?.get('metadata')).toBe('{"team":"x"}');
    expect(form?.get('upload_token')).toBe('tok');
    expect(form?.get('file_hash')).toBe(createHash('sha256').update('hi').digest('hex'));
  });

  it('streams a local file via raw PUT with metadata and token', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vfsclient-'));
    try {
      const file = path.join(dir, 'blob.bin');
      await writeFile(file, 'file-bytes');
      let requested: URL | undefined;
      let method = '';
      const client = new VFSClient({
        endpoint: 'https://vfs.example.com',
        fetch: async (url, init) => {
          if (String(url).endsWith('/preflight')) return json({ allowed: true, upload_token: 'tok' });
          requested = new URL(String(url));
          method = init?.method ?? '';
          await new Response(init?.body as ReadableStream).arrayBuffer();
          return json(attachment);
        },
      });
      await client.upload({ file, metadata: { a: 1 } });
      expect(method).toBe('PUT');
      expect(requested?.pathname.startsWith('/api/upload/default/')).toBe(true);
      expect(requested?.searchParams.get('metadata')).toBe('{"a":1}');
      expect(requested?.searchParams.get('upload_token')).toBe('tok');
      expect(requested?.searchParams.get('file_hash')).toBe(createHash('sha256').update('file-bytes').digest('hex'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('switches to a chunk session when preflight advertises edge-chunks-v1', async () => {
    const hits: string[] = [];
    const session = (state: string, offset: number) => ({
      id: 'x',
      name: 'a.bin',
      state,
      offset,
      size: 4,
      chunk_size: 4,
      attempts: 0,
    });
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      fetch: async (url, init) => {
        const u = String(url);
        hits.push(`${init?.method} ${new URL(u).pathname}`);
        if (u.endsWith('/preflight')) return json({ allowed: true, upload_protocol: 'edge-chunks-v1' });
        if (u.endsWith('/api/upload/sessions')) return json(session('receiving', 0));
        if (u.includes('/chunks/')) return json(session('receiving', 4));
        if (u.endsWith('/finalize')) return json(session('queued', 4));
        if (u.includes('/api/upload/sessions/')) return json(session('complete', 4));
        if (u.includes('output=json')) return json({ ...attachment, file_id: 'x' });
        return new Response('nope', { status: 404 });
      },
    });
    const result = await client.upload({ file: new Uint8Array(4), name: 'a.bin' });
    expect(result.file_id).toBe('x');
    expect(hits.some((h) => h.includes('/chunks/'))).toBe(true);
    expect(hits.filter((h) => h.endsWith('/preflight')).length).toBe(1);
  });

  it('fails when the server reports the session in error state', async () => {
    const view = (state: string) => ({ id: 'x', name: 'a.bin', state, offset: 4, size: 4, chunk_size: 4, attempts: 1, error: 'disk full' });
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      fetch: async (url) => {
        const u = String(url);
        if (u.endsWith('/preflight')) return json({ allowed: true });
        if (u.endsWith('/finalize')) return json(view('queued'));
        if (u.includes('/api/upload/sessions/')) return json(view('error'));
        return json({ ...view('receiving'), offset: 0 });
      },
    });
    await expect(client.upload({ file: new Uint8Array(4), name: 'a.bin', resumable: true })).rejects.toThrow('disk full');
  });

  it('keeps the queue from double-processing and resolves every waiter', async () => {
    let transfers = 0;
    const client = new VFSClient({
      endpoint: 'https://vfs.example.com',
      fetch: async (url) => {
        if (String(url).endsWith('/preflight')) return json({ allowed: true });
        transfers++;
        return json(attachment);
      },
    });
    const results = await client.uploadMultiple({
      files: [
        { file: 'one', name: '1.txt' },
        { file: 'two', name: '2.txt' },
        { file: 'three', name: '3.txt' },
      ],
      concurrency: 2,
    });
    expect(results.length).toBe(3);
    expect(transfers).toBe(3);
  });
});

describe('filesystem cache', () => {
  it('keeps hostile keys inside the cache directory', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vfscache-'));
    try {
      const cache = new FileSystemCacheAdapter({ cacheDir: path.join(dir, 'c') });
      const key = '../../escape:bucket/file';
      await cache.set(key, { data: new Uint8Array([1, 2, 3]), size: 3, createdAt: Date.now(), contentType: 'x/y' });
      expect((await cache.get(key))?.data).toEqual(new Uint8Array([1, 2, 3]));
      expect(await cache.get('../../escape:bucket/other')).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
