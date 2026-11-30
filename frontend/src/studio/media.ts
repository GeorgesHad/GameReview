import { readDuration } from '../video-poc/media-file';
import type { StudioRecording } from './model';

// Sample the beginning, end and evenly spaced points without streaming gigabytes
// on every attachment. Small files are verified using their complete byte range.
export async function fingerprint(file: File, signal: AbortSignal) {
  const window = 128 * 1024;
  const count = 9;
  const data = new Uint8Array(Math.min(file.size, window * count));
  if (file.size <= data.length) data.set(new Uint8Array(await file.arrayBuffer()));
  else {
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted();
      const start = Math.floor(index * (file.size - window) / (count - 1));
      data.set(new Uint8Array(await file.slice(start, start + window).arrayBuffer()), index * window);
    }
  }
  signal.throwIfAborted();
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function inspectRecording(file: File, signal: AbortSignal) {
  if (!file.size) throw new Error('Choose a non-empty video file.');
  const [durationMs, identity] = await Promise.all([readDuration(file, signal), fingerprint(file, signal)]);
  return { size: file.size, durationMs, fingerprint: identity };
}

export function matchesFile(recording: StudioRecording, file: Pick<StudioRecording, 'size' | 'durationMs' | 'fingerprint'>) {
  return recording.size === file.size && recording.durationMs === file.durationMs && recording.fingerprint === file.fingerprint;
}

export function recordingReference(name: string, existing: StudioRecording[]) {
  const ref = name.replaceAll('\0', '').trim().slice(0, 160) || 'Recording';
  const taken = new Set(existing.map(({ reference }) => reference));
  let candidate = ref;
  for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${ref} (${suffix})`;
  return candidate;
}
