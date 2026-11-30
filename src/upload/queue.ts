import type { HttpClient } from '../http/client';
import type { AttachmentResponse, UploadInput, UploadMultipleInput } from '../types';
import { uploadFile } from './file';

export interface QueueItem {
  id: string;
  input: UploadInput;
  status: 'pending' | 'uploading' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  response?: AttachmentResponse;
  error?: Error;
}

export interface QueueProgress {
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  overallPercent: number;
  currentFile?: string;
}

export type QueueListener = (progress: QueueProgress, item?: QueueItem) => void;

interface Waiter {
  resolve: (results: AttachmentResponse[]) => void;
  reject: (error: Error) => void;
}

export class BackgroundUploadQueue {
  private readonly http: HttpClient;
  private readonly defaultBucket: string;
  private readonly concurrency: number;
  private items: QueueItem[] = [];
  private activeCount = 0;
  private isPaused = false;
  private pumping = false;
  private abortController = new AbortController();
  private readonly listeners = new Set<QueueListener>();
  private waiters: Waiter[] = [];
  private onFileSuccessCb?: (file: UploadInput, response: AttachmentResponse) => void;
  private onFileErrorCb?: (file: UploadInput, error: Error) => void;

  constructor(http: HttpClient, options: { defaultBucket?: string; concurrency?: number } = {}) {
    this.http = http;
    this.defaultBucket = options.defaultBucket || 'default';
    this.concurrency = Math.max(1, options.concurrency || 3);
  }

  onProgress(listener: QueueListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onFileSuccess(cb: (file: UploadInput, response: AttachmentResponse) => void): this {
    this.onFileSuccessCb = cb;
    return this;
  }

  onFileError(cb: (file: UploadInput, error: Error) => void): this {
    this.onFileErrorCb = cb;
    return this;
  }

  add(input: UploadInput): string {
    const id =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
    const item: QueueItem = { id, input, status: 'pending', progress: 0 };
    this.items.push(item);
    void this.processQueue();
    return id;
  }

  addAll(inputs: UploadInput[]): string[] {
    return inputs.map((input) => this.add(input));
  }

  pause(): void {
    this.isPaused = true;
  }

  resume(): void {
    if (this.isPaused) {
      this.isPaused = false;
      void this.processQueue();
    }
  }

  cancel(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    for (const item of this.items) {
      if (item.status === 'pending' || item.status === 'uploading') item.status = 'cancelled';
    }
    this.activeCount = 0;
    this.notifyProgress();
    const error = new Error('Upload queue cancelled');
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  clear(): void {
    this.cancel();
    this.items = [];
  }

  getItems(): ReadonlyArray<QueueItem> {
    return [...this.items];
  }

  getProgress(): QueueProgress {
    const totalFiles = this.items.length;
    if (totalFiles === 0) {
      return { totalFiles: 0, completedFiles: 0, failedFiles: 0, overallPercent: 100 };
    }

    let completedFiles = 0;
    let failedFiles = 0;
    let totalPercentSum = 0;
    let currentFile: string | undefined;

    for (const item of this.items) {
      if (item.status === 'completed') {
        completedFiles++;
        totalPercentSum += 100;
      } else if (item.status === 'failed') {
        failedFiles++;
        totalPercentSum += 100;
      } else if (item.status === 'uploading') {
        currentFile = item.input.name;
        totalPercentSum += item.progress;
      }
    }

    return {
      totalFiles,
      completedFiles,
      failedFiles,
      overallPercent: Math.round(totalPercentSum / totalFiles),
      currentFile,
    };
  }

  private notifyProgress(item?: QueueItem): void {
    const progress = this.getProgress();
    for (const listener of this.listeners) {
      try {
        listener(progress, item);
      } catch {
        // A listener must never break the upload queue.
      }
    }
  }

  private isIdle(): boolean {
    return this.activeCount === 0 && !this.items.some((i) => i.status === 'pending' || i.status === 'uploading');
  }

  private results(): AttachmentResponse[] {
    return this.items.filter((i) => i.status === 'completed' && i.response).map((i) => i.response!);
  }

  private processQueue(): void {
    if (this.pumping) return;
    this.pumping = true;

    try {
      while (!this.isPaused && this.activeCount < this.concurrency) {
        const nextItem = this.items.find((i) => i.status === 'pending');
        if (!nextItem) break;

        this.activeCount++;
        nextItem.status = 'uploading';
        this.notifyProgress(nextItem);

        void this.uploadItem(nextItem).finally(() => {
          this.activeCount--;
          this.notifyProgress(nextItem);
          this.processQueue();
          this.checkCompletion();
        });
      }
    } finally {
      this.pumping = false;
    }

    this.checkCompletion();
  }

  private async uploadItem(item: QueueItem): Promise<void> {
    const inputWithProgress: UploadInput = {
      ...item.input,
      signal: item.input.signal || this.abortController.signal,
      onProgress: (p) => {
        item.progress = p.percent;
        item.input.onProgress?.(p);
        this.notifyProgress(item);
      },
    };

    try {
      const result = await uploadFile(this.http, inputWithProgress, this.defaultBucket);
      item.status = 'completed';
      item.progress = 100;
      item.response = result;
      this.onFileSuccessCb?.(item.input, result);
    } catch (err: unknown) {
      item.status = 'failed';
      item.error = err instanceof Error ? err : new Error(String(err));
      this.onFileErrorCb?.(item.input, item.error);
    }
  }

  private checkCompletion(): void {
    if (!this.isIdle() || this.waiters.length === 0) return;

    const results = this.results();
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.resolve(results);
  }

  /**
   * Resolves when every item currently in the queue has settled. The successful
   * responses are returned in insertion order; failed items are reported through
   * `onFileError`.
   */
  async wait(): Promise<AttachmentResponse[]> {
    if (this.isIdle()) return this.results();

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

/**
 * Uploads multiple files with concurrency control and progress tracking.
 */
export async function uploadMultipleFiles(
  http: HttpClient,
  input: UploadMultipleInput,
  defaultBucket: string = 'default'
): Promise<AttachmentResponse[]> {
  const queue = new BackgroundUploadQueue(http, {
    defaultBucket: input.bucketId || defaultBucket,
    concurrency: input.concurrency || 3,
  });

  if (input.onProgress) queue.onProgress((p) => input.onProgress?.(p));
  if (input.onFileSuccess) queue.onFileSuccess(input.onFileSuccess);
  if (input.onFileError) queue.onFileError(input.onFileError);

  if (input.signal) {
    if (input.signal.aborted) queue.cancel();
    else input.signal.addEventListener('abort', () => queue.cancel(), { once: true });
  }

  queue.addAll(input.files);
  return queue.wait();
}
