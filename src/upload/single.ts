import type { HttpClient } from '../http/client';
import type { AttachmentResponse, UploadInput } from '../types';
import { VFSError } from '../types/errors';
import { executePreflight } from './preflight';
import type { PreparedUpload } from './prepared';
import { openUploadSource } from './source';

function metadataField(metadata: Record<string, unknown> | undefined): string | undefined {
  if (!metadata || Object.keys(metadata).length === 0) return undefined;
  return JSON.stringify(metadata);
}

function blobOf(input: UploadInput, source: PreparedUpload['source'], bytes: Uint8Array): Blob {
  if (isBlobInput(input)) {
    return input.contentType && input.file.type !== input.contentType
      ? new Blob([input.file as Blob], { type: input.contentType })
      : input.file;
  }
  return new Blob([bytes as unknown as BlobPart], { type: source.contentType });
}

function isBlobInput(input: UploadInput): input is UploadInput & { file: Blob } {
  return typeof Blob !== 'undefined' && input.file instanceof Blob;
}

/**
 * Uploads a single object through the server's regular endpoint: a streamed raw
 * `PUT` for a file path, multipart form-data for in-memory and Blob inputs.
 */
export async function uploadSingleFile(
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
      input.onProgress?.({ loaded: 0, total: source.size, percent: 15, phase: 'preflight' });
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

    // A local file can be streamed twice: once to hash, once to send. Memory stays
    // flat no matter how large the artifact is.
    if (source.filePath) {
      const fs = await import('node:fs');
      const { Readable } = await import('node:stream');
      const nonce =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID().replace(/-/g, '')
          : Math.random().toString(16).slice(2).padEnd(32, '0');
      const key = `upload-${nonce}-${source.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const query = new URLSearchParams({
        filename: source.name,
        file_hash: source.hash,
        skip_duplicate: 'true',
      });
      const metadata = metadataField(input.metadata);
      if (metadata) query.set('metadata', metadata);
      if (preflight?.upload_token) query.set('upload_token', preflight.upload_token);

      input.onProgress?.({ loaded: 0, total: source.size, percent: 30, phase: 'uploading' });
      const body = Readable.toWeb(fs.createReadStream(source.filePath)) as ReadableStream<Uint8Array>;
      const result = await http.put<AttachmentResponse>(
        `/api/upload/${encodeURIComponent(bucketId)}/${encodeURIComponent(key)}?${query}`,
        body as unknown as BodyInit,
        { headers: { 'Content-Type': source.contentType }, signal: input.signal, timeout: 0 }
      );
      input.onProgress?.({ loaded: source.size, total: source.size, percent: 100, phase: 'complete' });
      return result.data;
    }

    // A Blob is already in memory; reading it again just to wrap it would double
    // peak memory for large browser uploads.
    const bytes = isBlobInput(input) ? new Uint8Array(0) : await source.read(0, source.size);
    const blob = blobOf(input, source, bytes);

    input.onProgress?.({ loaded: 0, total: source.size, percent: 30, phase: 'uploading' });

    const formData = new FormData();
    formData.append('file', blob, source.name);
    formData.append('bucket_id', bucketId);
    formData.append('file_hash', source.hash);

    const metadata = metadataField(input.metadata);
    if (metadata) formData.append('metadata', metadata);
    if (preflight?.upload_token) formData.append('upload_token', preflight.upload_token);

    const result = await http.post<AttachmentResponse>('/api/upload', formData, { signal: input.signal, timeout: 0 });
    input.onProgress?.({ loaded: source.size, total: source.size, percent: 100, phase: 'complete' });
    return result.data;
  } finally {
    if (ownsSource) await source.close();
  }
}
