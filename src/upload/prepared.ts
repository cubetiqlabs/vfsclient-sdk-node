import type { PreflightResponse } from '../types/models';
import type { SeekableUploadSource } from './source';

/**
 * A file that has already been hashed (and usually preflighted) once. Passing it
 * down to the transfer avoids hashing or buffering the same bytes a second time.
 */
export interface PreparedUpload {
  bucketId: string;
  source: SeekableUploadSource;
  preflight?: PreflightResponse;
}
