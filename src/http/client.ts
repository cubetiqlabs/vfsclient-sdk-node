import type { VFSClientOptions } from '../types';
import { VFSError } from '../types/errors';
import { parseHttpError } from './error';
import { getUserAgent } from '../version';

export interface RequestOptions {
  headers?: Record<string, string>;
  params?: Record<string, string | number | boolean | undefined | null>;
  body?: BodyInit | null;
  timeout?: number;
  signal?: AbortSignal;
  skipAuth?: boolean;
  /**
   * Force or suppress retries for this request. By default only methods that
   * can be replayed safely (GET, HEAD, PUT, DELETE, OPTIONS) are retried.
   */
  retryable?: boolean;
  /**
   * Follow redirects manually while never forwarding credentials to another
   * origin. Required for CDN-backed downloads.
   */
  followRedirects?: boolean;
}

export interface HttpResponse<T = unknown> {
  data: T;
  status: number;
  statusText: string;
  headers: Headers;
  totalCount?: number;
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const MAX_REDIRECTS = 5;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost');
}

/**
 * Validates the endpoint before any credential can be sent to it. Plain HTTP is
 * only allowed for loopback hosts or when the caller explicitly opts out.
 */
function normalizeEndpoint(raw: string, allowInsecure: boolean): string {
  const value = raw.trim();
  if (!value) throw new VFSError('Endpoint URL is required', { status: 400 });

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new VFSError('Endpoint must be an absolute URL such as https://vfs.example.com', { status: 400 });
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new VFSError('Endpoint must use http or https', { status: 400 });
  }
  if (url.username || url.password) {
    throw new VFSError('Endpoint must not contain embedded credentials', { status: 400 });
  }
  if (url.search || url.hash) {
    throw new VFSError('Endpoint must not contain a query string or fragment', { status: 400 });
  }
  if (url.protocol === 'http:' && !allowInsecure && !isLoopbackHost(url.hostname)) {
    throw new VFSError(
      'Refusing to send credentials over plain HTTP. Use an https:// endpoint, or pass allowInsecure: true for a trusted private network.',
      { status: 400 }
    );
  }

  return value.replace(/\/+$/, '');
}

interface LinkedSignal {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

function linkAbortSignal(external: AbortSignal | undefined, timeoutMs: number): LinkedSignal {
  const controller = new AbortController();
  let timedOut = false;

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error('Request timed out'));
        }, timeoutMs)
      : undefined;

  const onAbort = () => controller.abort(external?.reason);

  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onAbort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

export class HttpClient {
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly apiHash?: string;
  private readonly accessToken?: string;
  private readonly defaultTimeout: number;
  private readonly fetchImpl: typeof fetch;
  private readonly debug?: (message: string, ...args: unknown[]) => void;
  private readonly maxRetries: number;
  private readonly retryDelay: number;
  private readonly retryOnStatus: number[];
  private readonly retryNonIdempotent: boolean;

  constructor(options: VFSClientOptions) {
    this.endpoint = normalizeEndpoint(options.endpoint, options.allowInsecure === true);
    this.apiKey = options.apiKey;
    this.apiHash = options.apiHash;
    this.accessToken = options.accessToken;
    this.defaultTimeout = options.timeout ?? 30000;
    const rawFetch = options.fetch ?? globalThis.fetch;
    if (typeof rawFetch !== 'function') {
      throw new VFSError('No fetch implementation is available in this runtime; pass options.fetch', { status: 500 });
    }
    this.fetchImpl = rawFetch.bind(globalThis);

    if (typeof options.debug === 'function') {
      this.debug = options.debug;
    } else if (options.debug === true) {
      this.debug = (msg, ...args) => console.debug(`[VFSClient] ${msg}`, ...args);
    }

    this.maxRetries = Math.max(0, options.retry?.maxRetries ?? 2);
    this.retryDelay = Math.max(0, options.retry?.retryDelay ?? 500);
    this.retryOnStatus = options.retry?.retryOnStatus ?? [502, 503, 504];
    this.retryNonIdempotent = options.retry?.retryNonIdempotent === true;
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  getApiKey(): string | undefined {
    return this.apiKey;
  }

  getApiHash(): string | undefined {
    return this.apiHash;
  }

  private buildUrl(path: string, params?: Record<string, string | number | boolean | undefined | null>): string {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.endpoint}${cleanPath}`);

    if (params) {
      for (const [key, val] of Object.entries(params)) {
        if (val !== undefined && val !== null) {
          url.searchParams.append(key, String(val));
        }
      }
    }

    return url.toString();
  }

  private buildHeaders(customHeaders?: Record<string, string>, skipAuth?: boolean): Headers {
    const headers = new Headers();

    const ua = getUserAgent();
    try {
      headers.set('User-Agent', ua);
    } catch {
      // Browser environment may restrict setting User-Agent header
    }
    headers.set('x-user-agent', ua);

    if (!skipAuth) {
      if (this.accessToken) headers.set('Authorization', `Bearer ${this.accessToken}`);
      if (this.apiKey) headers.set('x-api-key', this.apiKey);
      if (this.apiHash) headers.set('x-api-hash', this.apiHash);
    }

    if (customHeaders) {
      for (const [key, value] of Object.entries(customHeaders)) {
        headers.set(key, value);
      }
    }

    return headers;
  }

  /** Headers safe to send to a different origin: no credentials, no VFS identity. */
  private stripCredentials(headers: Headers): Headers {
    const safe = new Headers(headers);
    safe.delete('Authorization');
    safe.delete('x-api-key');
    safe.delete('x-api-hash');
    return safe;
  }

  private shouldRetry(method: string, options: RequestOptions, attempt: number): boolean {
    if (attempt >= this.maxRetries) return false;
    if (options.retryable === false) return false;
    if (options.retryable === true) return true;
    if (options.body instanceof ReadableStream) return false;
    return this.retryNonIdempotent || IDEMPOTENT_METHODS.has(method.toUpperCase());
  }

  private async backoff(attempt: number): Promise<void> {
    if (this.retryDelay <= 0) return;
    const delay = this.retryDelay * Math.pow(2, Math.max(0, attempt - 1));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path, options.params);
    const headers = this.buildHeaders(options.headers, options.skipAuth);
    const timeoutMs = options.timeout ?? this.defaultTimeout;

    let attempt = 0;

    while (true) {
      const linked = linkAbortSignal(options.signal, timeoutMs);

      this.debug?.(`${method} ${url} (Attempt ${attempt + 1}/${this.maxRetries + 1})`);

      try {
        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body,
          signal: linked.signal,
          redirect: options.skipAuth ? 'follow' : 'error',
          ...(options.body instanceof ReadableStream ? { duplex: 'half' } : {}),
        } as RequestInit);

        if (!res.ok) {
          if (this.shouldRetry(method, options, attempt) && this.retryOnStatus.includes(res.status)) {
            if (res.body) await res.body.cancel().catch(() => undefined);
            attempt++;
            this.debug?.(`HTTP ${res.status} on ${method} ${url}. Retrying in ${this.retryDelay * Math.pow(2, attempt - 1)}ms...`);
            await this.backoff(attempt);
            continue;
          }

          throw await parseHttpError(res);
        }

        let data: T;
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          data = (await res.json()) as T;
        } else if (contentType.includes('text/')) {
          data = (await res.text()) as unknown as T;
        } else {
          data = res as unknown as T;
        }

        let totalCount: number | undefined;
        const totalCountHeader = res.headers.get('x-total-count');
        if (totalCountHeader) {
          const parsed = parseInt(totalCountHeader, 10);
          if (!isNaN(parsed)) totalCount = parsed;
        }

        return {
          data,
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
          totalCount,
        };
      } catch (err: unknown) {
        if (err instanceof VFSError) throw err;

        if (options.signal?.aborted) {
          throw new VFSError('Request was aborted by caller', { status: 499, cause: err });
        }

        if (this.shouldRetry(method, options, attempt)) {
          attempt++;
          this.debug?.(
            `${linked.timedOut() ? 'Request timed out' : 'Network error'} on ${method} ${url}. Retrying in ${this.retryDelay * Math.pow(2, attempt - 1)}ms...`,
            err
          );
          await this.backoff(attempt);
          continue;
        }

        throw new VFSError(
          linked.timedOut() ? 'Request timed out' : err instanceof Error ? err.message : 'Network request failed',
          { status: 0, cause: err }
        );
      } finally {
        linked.cleanup();
      }
    }
  }

  get<T = unknown>(path: string, options?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>('GET', path, options);
  }

  post<T = unknown>(path: string, body?: BodyInit | null, options?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>('POST', path, { ...options, body });
  }

  put<T = unknown>(path: string, body?: BodyInit | null, options?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>('PUT', path, { ...options, body });
  }

  delete<T = unknown>(path: string, options?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>('DELETE', path, options);
  }

  /**
   * Fetches a raw Response object directly (useful for streaming file downloads).
   * With `followRedirects`, credentials are only re-sent while the redirect stays
   * on the VFS origin, and a redirect to a non-HTTPS URL is refused.
   */
  async fetchRaw(path: string, options: RequestOptions = {}): Promise<Response> {
    const origin = new URL(this.endpoint).origin;
    let url = this.buildUrl(path, options.params);
    let headers = this.buildHeaders(options.headers, options.skipAuth);
    const timeoutMs = options.timeout ?? this.defaultTimeout;
    const linked = linkAbortSignal(options.signal, timeoutMs);

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          headers,
          signal: linked.signal,
          redirect: options.followRedirects ? 'manual' : options.skipAuth ? 'follow' : 'error',
        });

        if (options.followRedirects && res.type === 'opaqueredirect') {
          // Browsers hide the Location of a manual redirect, so credentials cannot be
          // kept off the next origin. Fail closed rather than replay them blindly.
          throw new VFSError(
            'The server redirected this download and the browser hides the target. Use getUrl() to obtain a direct link instead.',
            { status: 0 }
          );
        }

        if (options.followRedirects && res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) throw new VFSError('Redirect response without a Location header', { status: res.status });

          const next = new URL(location, url);
          if (next.protocol !== 'https:' && !(next.protocol === 'http:' && isLoopbackHost(next.hostname))) {
            throw new VFSError('Refusing to follow a redirect to a non-HTTPS URL', { status: res.status });
          }
          if (res.body) await res.body.cancel().catch(() => undefined);

          if (next.origin !== origin) headers = this.stripCredentials(headers);
          url = next.toString();
          continue;
        }

        if (!res.ok) throw await parseHttpError(res);
        return res;
      }

      throw new VFSError('Too many redirects while downloading', { status: 0 });
    } catch (err: unknown) {
      if (err instanceof VFSError) throw err;
      if (options.signal?.aborted) {
        throw new VFSError('Request was aborted by caller', { status: 499, cause: err });
      }
      throw new VFSError(
        linked.timedOut() ? 'Request timed out' : err instanceof Error ? err.message : 'Download failed',
        { status: 0, cause: err }
      );
    } finally {
      linked.cleanup();
    }
  }
}
