import type { HttpClient, HttpResponse } from '../http/client';
import type { AttachmentResponse, ObjectManifestResponse, SessionView, UploadInput } from '../types';
import { VFSError } from '../types/errors';
import { calculateSHA256 } from '../crypto/hash';
import { executePreflight } from './preflight';
import type { PreparedUpload } from './prepared';
import { openUploadSource } from './source';

const DEFAULT_CHUNK_SIZE = 1048576; // 1 MiB, the server's maximum session chunk
const MAX_FINALIZE_ROUNDS = 3;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SESSION_ID = /^[0-9a-f]{32}$/;

function generateSessionId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new VFSError('Upload aborted', { status: 499 });
}

function isTerminalError(err: unknown): boolean {
  return err instanceof VFSError && [400, 401, 403, 409, 410, 413, 422].includes(err.status);
}

/** Polls a queued session until the server has published it or definitively failed. */
async function waitForCompletion(
  http: HttpClient,
  session: SessionView,
  input: UploadInput
): Promise<SessionView> {
  let current = session;
  let wait = 500;

  for (let attempt = 0; attempt < 20 && current.state !== 'complete'; attempt++) {
    assertNotAborted(input.signal);
    if (current.state === 'error') {
      throw new VFSError(current.error || 'The server failed to publish the upload session', { status: 500 });
    }
    if (current.state === 'receiving' || current.state === 'paused') return current;

    await delay(wait);
    wait = Math.min(Math.ceil(wait * 1.5), 2000);

    try {
      const res = await http.get<SessionView>(`/api/upload/sessions/${current.id}`, {
        timeout: 10000,
        signal: input.signal,
        retryable: true,
      });
      current = res.data;
    } catch (err) {
      if (err instanceof VFSError && err.status === 410) throw err;
      // A transient status read must not turn a successful upload into a failure.
    }
  }

  if (current.state !== 'complete') {
    throw new VFSError('Upload session did not finish in time; call upload again with resumeId to continue', {
      status: 504,
    });
  }
  return current;
}

async function readPublished(
  http: HttpClient,
  bucketId: string,
  session: SessionView,
  input: UploadInput,
  signal?: AbortSignal
): Promise<AttachmentResponse> {
  try {
    const res = await http.get<ObjectManifestResponse>(
      `/v/${encodeURIComponent(bucketId)}/${encodeURIComponent(session.id)}`,
      {
        params: { output: 'json' },
        headers: { Accept: 'application/json' },
        signal,
        timeout: 15000,
        retryable: true,
      }
    );
    const data = res.data;
    if (data && data.file_id) {
      return {
        ...data,
        metadata: data.metadata ?? input.metadata,
        store: 'edge',
        is_stat_synced: true,
      } as AttachmentResponse;
    }
  } catch {
    // Older servers may not expose the manifest yet; fall back to the session view.
  }

  const ext = session.name.split('.').pop() || '';
  return {
    id: session.id,
    bucket_id: bucketId,
    file_id: session.id,
    file_hash: session.file_hash,
    extension: ext,
    name: session.name,
    size: session.size,
    type: 'application/octet-stream',
    metadata: input.metadata,
    created_at: new Date().toISOString(),
    url: `${http.getEndpoint()}/v/${encodeURIComponent(bucketId)}/${encodeURIComponent(session.id)}`,
    key: `edge:${session.id}`,
    store: 'edge',
    is_stat_synced: true,
  };
}

/**
 * Uploads a file using the VFS resumable chunked session protocol, which is what
 * edge deployments require. The source is hashed once and reused from the caller
 * when a preflight already ran.
 */
export async function uploadSessionFile(
  http: HttpClient,
  input: UploadInput,
  defaultBucket: string = 'default',
  prepared?: PreparedUpload
): Promise<AttachmentResponse> {
  const bucketId = input.bucketId || defaultBucket;
  const ownsSource = prepared === undefined;

  input.onProgress?.({ loaded: 0, total: 0, percent: 5, phase: 'hashing' });

  const source = prepared?.source ?? (await openUploadSource(input));
  try {
    let preflight = prepared?.preflight;
    if (!prepared && input.preflight !== false) {
      input.onProgress?.({ loaded: 0, total: source.size, percent: 10, phase: 'preflight' });
      preflight = await executePreflight(
        http,
        {
          bucket_id: bucketId,
          name: source.name,
          size: source.size,
          content_type: source.contentType,
          file_hash: source.hash,
        },
        input.signal
      );
    }

    if (preflight?.duplicate) {
      input.onProgress?.({ loaded: source.size, total: source.size, percent: 100, phase: 'complete' });
      return preflight.duplicate;
    }
    if (preflight && !preflight.allowed) {
      throw new VFSError(preflight.reason || 'Upload rejected by server preflight check', { status: 400 });
    }

    const sessionId = input.resumeId || generateSessionId();
    if (!SESSION_ID.test(sessionId)) {
      throw new VFSError('resumeId must be 32 lowercase hexadecimal characters', { status: 400 });
    }

    input.onProgress?.({ loaded: 0, total: source.size, percent: 12, phase: 'preflight' });

    // 1. Create or recover the session. The id makes this idempotent.
    let session: SessionView | undefined;
    let failures = 0;

    while (!session) {
      assertNotAborted(input.signal);

      try {
        const res = await http.post<SessionView>(
          '/api/upload/sessions',
          JSON.stringify({
            id: sessionId,
            bucket_id: bucketId,
            name: source.name,
            size: source.size,
            file_hash: source.hash,
            content_type: source.contentType,
            metadata: input.metadata && Object.keys(input.metadata).length > 0 ? input.metadata : undefined,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
            signal: input.signal,
            timeout: 15000,
            retryable: true,
          }
        );
        session = res.data;
      } catch (err: unknown) {
        if (err instanceof VFSError) {
          if (err.status === 410) {
            throw new VFSError('The upload session has expired. Start a new session.', { status: 410, cause: err });
          }
          if (isTerminalError(err)) throw err;
        }

        failures++;
        if (failures >= 5) {
          throw err instanceof VFSError
            ? err
            : new VFSError(
                `Failed to initialize upload session: ${err instanceof Error ? err.message : String(err)}`,
                { cause: err }
              );
        }

        await delay(500 * Math.pow(2, failures - 1));
      }
    }

    let current = session;

    for (let round = 0; round < MAX_FINALIZE_ROUNDS; round++) {
      let offset = current.offset;
      failures = 0;

      // 2. Send the chunks that the server has not durably stored yet.
      while (['receiving', 'paused'].includes(current.state) && offset < source.size) {
        assertNotAborted(input.signal);

        const chunkSize = Math.max(
          1,
          Math.min(current.chunk_size || input.chunkSize || DEFAULT_CHUNK_SIZE, source.size - offset)
        );
        const chunkBytes = await source.read(offset, chunkSize);
        if (chunkBytes.byteLength === 0) {
          throw new VFSError(`Upload source ended at ${offset} of ${source.size} bytes`, { status: 400 });
        }
        const chunkHash = await calculateSHA256(chunkBytes);

        input.onProgress?.({
          loaded: offset,
          total: source.size,
          percent: Math.min(95, 15 + Math.floor((offset / Math.max(1, source.size)) * 80)),
          phase: 'chunks',
        });

        try {
          const chunkRes: HttpResponse<SessionView> = await http.put<SessionView>(
            `/api/upload/sessions/${current.id}/chunks/${offset}`,
            chunkBytes as unknown as BodyInit,
            {
              headers: {
                'Content-Type': 'application/octet-stream',
                'X-Upload-SHA256': chunkHash,
              },
              signal: input.signal,
              timeout: 30000,
            }
          );

          current = chunkRes.data;
          offset = current.offset;
          failures = 0;
        } catch (err: unknown) {
          failures++;
          if (isTerminalError(err)) throw err;

          if (failures >= 6) {
            throw new VFSError(
              `Chunk upload failed at offset ${offset}: ${err instanceof Error ? err.message : 'Unknown error'}`,
              { cause: err }
            );
          }

          await delay(Math.min(500 * Math.pow(2, failures - 1), 8000));

          // The chunk may have landed before the response was lost. Ask the server
          // where it actually is instead of sending the same bytes blindly.
          try {
            const statusRes = await http.get<SessionView>(`/api/upload/sessions/${current.id}`, {
              timeout: 10000,
              signal: input.signal,
              retryable: true,
            });
            current = statusRes.data;
            offset = current.offset;
          } catch {
            // Keep the previous offset and retry the same chunk.
          }
        }
      }

      if (current.state === 'complete') break;
      if (current.state === 'error') {
        throw new VFSError(current.error || 'The server failed to publish the upload session', { status: 500 });
      }
      if (offset < source.size) continue;

      // 3. Ask the server to publish, then wait for its background worker.
      input.onProgress?.({ loaded: source.size, total: source.size, percent: 96, phase: 'finalizing' });

      try {
        const finalRes = await http.post<SessionView>(
          `/api/upload/sessions/${current.id}/finalize`,
          '{}',
          {
            headers: { 'Content-Type': 'application/json' },
            timeout: 15000,
            signal: input.signal,
            retryable: true,
          }
        );
        current = finalRes.data;
      } catch (err: unknown) {
        if (err instanceof VFSError && err.status === 409) {
          // The saved offset moved, or a worker is already publishing. Re-read the
          // session and either send the missing range or wait for completion.
          const statusRes = await http.get<SessionView>(`/api/upload/sessions/${current.id}`, {
            timeout: 10000,
            signal: input.signal,
            retryable: true,
          });
          current = statusRes.data;
          if (current.state === 'queued' || current.state === 'finalizing') {
            current = await waitForCompletion(http, current, input);
          }
          continue;
        }
        throw err instanceof VFSError
          ? err
          : new VFSError('Failed to finalize session upload', { cause: err });
      }

      current = await waitForCompletion(http, current, input);
      if (current.state === 'complete') break;
    }

    if (current.state !== 'complete') {
      throw new VFSError('Upload session is not complete; call upload again with resumeId to continue', {
        status: 504,
      });
    }

    input.onProgress?.({ loaded: source.size, total: source.size, percent: 100, phase: 'complete' });
    return await readPublished(http, bucketId, current, input, input.signal);
  } finally {
    if (ownsSource) await source.close();
  }
}
