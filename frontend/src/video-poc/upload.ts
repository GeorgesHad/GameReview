import { newRecording } from '../../../shared/contracts/video-poc';
import type { Recording } from '../../../shared/contracts/video-poc';
import { readDuration } from './media-file';
import { uploadMultipart } from './multipart';
import type { UploadApi } from './multipart';

function aborted(signal: AbortSignal) {
  return signal.reason ?? new DOMException('Upload paused', 'AbortError');
}

export function hashFile(file: File, signal: AbortSignal, report: (bytes: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' });
    const stop = () => {
      worker.terminate();
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => { stop(); reject(aborted(signal)); };
    const failure = () => { stop(); reject(new Error('Could not read the selected file to verify its identity.')); };
    signal.addEventListener('abort', onAbort, { once: true });
    worker.onerror = failure;
    worker.onmessage = ({ data }: MessageEvent<{ bytes?: number; digest?: string; error?: true }>) => {
      if (data.error) failure();
      else if (data.digest) { stop(); resolve(data.digest); }
      else if (data.bytes !== undefined) report(data.bytes);
    };
    worker.postMessage(file);
  });
}

export async function uploadFile(
  file: File,
  options: { id: string; resume?: Recording; restore?: Pick<Recording, 'size' | 'sha256'>; available: number; signal: AbortSignal; report: (label: string, fraction: number) => void; api: UploadApi },
) {
  const { id, resume, restore, available, signal, report, api } = options;
  if ((!restore && !/\.mp4$/i.test(file.name)) || !file.size) throw new Error('Select a non-empty MP4 recording.');
  const original = restore ?? resume;
  if (original && file.size !== original.size) throw new Error('Select the original file. Its size does not match this upload.');
  if (!resume && file.size > available) throw new Error('This file exceeds available storage. Free space before starting the upload.');

  const durationMs = resume?.durationMs ?? await readDuration(file, signal);
  report('Checking file identity', 0);
  const digest = await hashFile(file, signal, (bytes) => report('Checking file identity', bytes / file.size));
  if (original && digest !== original.sha256) throw new Error('Select the original file. Its SHA-256 does not match this upload.');

  const data = newRecording.safeParse({ id, name: file.name, size: file.size, durationMs, sha256: digest });
  if (!resume && !restore && !data.success) throw new Error('The file metadata is outside the supported filename, duration or size limits.');
  const recording = resume ?? await api<Recording>(restore ? `/${id}/restore` : '', {
    method: 'POST', body: JSON.stringify(restore ? { size: file.size, sha256: digest } : data.data), signal,
  });
  if (restore && recording.status === 'ready') return recording;
  if (recording.status !== 'uploading') throw new Error('This recording is already being processed. Check the refreshed list.');
  await uploadMultipart(file, id, api, signal, report);
  signal.throwIfAborted();
  report('Verifying the uploaded object', 1);
  return api<Recording>(`/${id}/complete`, { method: 'POST', signal });
}
