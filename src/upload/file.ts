import type { HttpClient } from '../http/client';
import type { AttachmentResponse, UploadInput } from '../types';
import { VFSError } from '../types/errors';
import { executePreflight } from './preflight';
import type { PreparedUpload } from './prepared';
import { uploadSessionFile } from './session';
import { uploadSingleFile } from './single';
import { openUploadSource } from './source';

/**
 * Uploads one file exactly once: hash and preflight happen here, then the bytes
 * take the protocol the server asked for. A preflight duplicate stops before any
 * transfer; an `edge-chunks-v1` server gets a resumable session instead of one
 * large multipart request.
 */
export async function uploadFile(
  http: HttpClient,
  input: UploadInput,
  defaultBucket: string = 'default'
): Promise<AttachmentResponse> {
  const bucketId = input.bucketId || defaultBucket;

  input.onProgress?.({ loaded: 0, total: 0, percent: 5, phase: 'hashing' });

  const source = await openUploadSource(input);
  try {
    let prepared: PreparedUpload = { bucketId, source };

    if (input.preflight !== false) {
      input.onProgress?.({ loaded: 0, total: source.size, percent: 15, phase: 'preflight' });

      const preflight = await executePreflight(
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

      if (preflight.duplicate) {
        input.onProgress?.({ loaded: source.size, total: source.size, percent: 100, phase: 'complete' });
        return preflight.duplicate;
      }

      if (!preflight.allowed) {
        throw new VFSError(preflight.reason || 'Upload rejected by server preflight check', { status: 400 });
      }

      prepared = { ...prepared, preflight };
    }

    // Trust the server's protocol hint, not just the caller's `resumable` flag: an
    // edge deployment cannot accept a whole archive in one request.
    if (input.resumable || prepared.preflight?.upload_protocol === 'edge-chunks-v1') {
      return await uploadSessionFile(http, input, bucketId, prepared);
    }

    return await uploadSingleFile(http, input, bucketId, prepared);
  } finally {
    await source.close();
  }
}
