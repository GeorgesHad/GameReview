import type { QualityPreset } from '../../../../shared/contracts/matches';
import type { Recording } from '../../../../shared/contracts/video-poc';
import { applicationApi } from '../../application/api';
import { uploadMultipart } from '../../video-poc/multipart';

export function qualityApi(base: string, quality: QualityPreset) {
  return <T,>(route: string, init?: RequestInit) => applicationApi<T>(`${base}${route}${route.includes('?') ? '&' : '?'}quality=${quality}`, init);
}

export async function transferQuality(base: string, id: string, quality: QualityPreset, file: File, sha256: string,
  signal: AbortSignal, report: (label: string, fraction: number) => void) {
  const api = qualityApi(base, quality);
  report('Starting upload', 0);
  const row = await applicationApi<Recording>(`${base}/${id}/qualities/${quality}`, {
    method: 'POST', body: JSON.stringify({ size: file.size, sha256 }), signal,
  });
  if (row.status === 'ready') return;
  if (row.status === 'completing') {
    await api(`/${id}/complete`, { method: 'POST', signal });
    return;
  }
  if (row.status !== 'uploading') {
    throw new Error('This quality is waiting for upload setup or cleanup. Refresh the match for its current status.');
  }
  if (Date.parse(row.expiresAt) <= Date.now()) throw new Error('This quality’s upload expired. Cancel it before trying again with the exact same file.');
  await uploadMultipart(file, id, api, signal, report);
  signal.throwIfAborted();
  report('Verifying the uploaded object', 1);
  await api(`/${id}/complete`, { method: 'POST', signal });
}
