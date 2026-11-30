import type { HttpClient } from '../http/client';
import type { PreflightRequest, PreflightResponse } from '../types/models';
import { VFSError } from '../types/errors';

/**
 * Checks metadata with the VFS Server preflight endpoint before uploading data.
 * Detects quota violations, file size exceedance, duplicate hits, and the upload
 * protocol the server expects for this deployment.
 */
export async function executePreflight(
  http: HttpClient,
  req: PreflightRequest,
  signal?: AbortSignal
): Promise<PreflightResponse> {
  try {
    const res = await http.post<PreflightResponse>('/api/upload/preflight', JSON.stringify(req), {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      signal,
      // Preflight is read-only, so replaying it is always safe.
      retryable: true,
    });
    return res.data;
  } catch (err: unknown) {
    // A server without the endpoint predates preflight; uploads still work.
    if (err instanceof VFSError && err.status === 404) {
      return {
        allowed: true,
        bucket_id: req.bucket_id,
        size: req.size ?? 0,
        max_upload_bytes: 0,
      };
    }
    throw err;
  }
}
