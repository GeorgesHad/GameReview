import { partBytes, sizeOfPart, uploadPartTimeoutMs } from '../../../shared/contracts/video-poc';
import type { SignedVideoUrl } from '../../../shared/contracts/video-poc';

const concurrencyFraction = 0.1;
const maxConcurrency = 10;
const maxAttempts = 3;
const progressIntervalMs = 100;

export function uploadConcurrency(totalParts: number) {
  return Math.min(maxConcurrency, Math.max(1, Math.ceil(totalParts * concurrencyFraction)));
}

export type UploadApi = <T>(path: string, init?: RequestInit) => Promise<T>;
type Report = (label: string, fraction: number) => void;

class PartTransferError extends Error {
  constructor(message: string, readonly retry: boolean) { super(message); }
}

function putPart(url: string, blob: Blob, signal: AbortSignal, report: (bytes: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.timeout = uploadPartTimeoutMs;
    xhr.upload.onprogress = (event) => report(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (xhr.getResponseHeader('ETag')) resolve();
        else reject(new PartTransferError('R2 did not expose ETag. Check the bucket CORS policy, then resume.', false));
      } else reject(new PartTransferError(
        `R2 rejected the part with HTTP ${xhr.status}. Check the bucket credentials and signed upload configuration, then resume.`,
        xhr.status === 429 || xhr.status >= 500 || xhr.status === 403,
      ));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new PartTransferError('Direct upload to R2 failed. Check your connection and the bucket CORS origin, then resume.', true));
    xhr.onabort = () => reject(signal.reason);
    xhr.onloadend = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    try { xhr.send(blob); }
    catch (error) { signal.removeEventListener('abort', onAbort); reject(error); }
  });
}

function retryDelay(attempt: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 500 * attempt + Math.floor(Math.random() * 500));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function transferPart(api: UploadApi, id: string, number: number, blob: Blob, signal: AbortSignal, report: (bytes: number) => void) {
  const check = async () => {
    signal.throwIfAborted();
    const { completed } = await api<{ completed: number[] }>(`/${id}/parts?part=${number}`, { signal });
    return completed.includes(number);
  };

  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    const { url } = await api<SignedVideoUrl>(`/${id}/parts/${number}`, { method: 'POST', signal });
    try {
      await putPart(url, blob, signal, report);
    } catch (error) {
      if (!(error instanceof PartTransferError) || !error.retry) throw error;
      if (await check()) return; // A lost PUT response can hide a successful transfer.
      if (attempt >= maxAttempts) throw error;
      report(0);
      await retryDelay(attempt, signal);
      continue;
    }
    if (await check()) return;
    throw new Error('R2 has not confirmed this part. Resume with the original file.');
  }
}

export async function uploadMultipart(file: Pick<Blob, 'size' | 'slice'>, id: string, api: UploadApi, signal: AbortSignal, report: Report,
  concurrency = uploadConcurrency(Math.ceil(file.size / partBytes))) {
  signal.throwIfAborted();
  const total = Math.ceil(file.size / partBytes);
  const { completed } = await api<{ completed: number[] }>(`/${id}/parts`, { signal });
  signal.throwIfAborted();

  const confirmed = new Set(completed.filter((number) => Number.isInteger(number) && number >= 1 && number <= total));
  let confirmedBytes = [...confirmed].reduce((bytes, number) => bytes + sizeOfPart(file.size, number), 0);
  const active = new Map<number, number>();
  let cursor = 1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // One cancellation signal covers signing, PUTs, provider checks and retry waits.
  const pool = new AbortController();
  const pause = () => pool.abort(signal.reason);
  signal.addEventListener('abort', pause, { once: true });

  function publish() {
    timer = undefined;
    if (pool.signal.aborted) return;
    const transferred = [...active.values()].reduce((bytes, value) => bytes + value, 0);
    report(`Uploading — ${confirmed.size}/${total} parts completed · ${active.size} active`, (confirmedBytes + transferred) / file.size);
  }

  function scheduleReport() {
    if (timer === undefined && !pool.signal.aborted) timer = setTimeout(publish, progressIntervalMs);
  }

  async function worker() {
    while (!pool.signal.aborted && cursor <= total) {
      // Advance the shared cursor before any await so each ordinal has one owner.
      const part = cursor++;
      if (confirmed.has(part)) continue;
      const blob = file.slice((part - 1) * partBytes, part * partBytes);
      active.set(part, 0);
      try {
        await transferPart(api, id, part, blob, pool.signal, (bytes) => {
          if (pool.signal.aborted || !active.has(part)) return;
          active.set(part, Math.min(blob.size, Math.max(0, bytes)));
          scheduleReport();
        });
        pool.signal.throwIfAborted();
        confirmed.add(part);
        confirmedBytes += blob.size;
      } catch (error) {
        pool.abort(error);
      } finally {
        active.delete(part);
        scheduleReport();
      }
    }
  }

  try {
    const count = Math.min(concurrency, maxConcurrency, total - confirmed.size);
    const workers = Array.from({ length: count }, () => worker().catch((error: unknown) => pool.abort(error)));
    if (count) publish();
    await Promise.all(workers);
    pool.signal.throwIfAborted();
    if (confirmed.size !== total) throw new Error('The upload did not confirm every part. Resume with the original file.');
    clearTimeout(timer);
    publish();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', pause);
  }
}
