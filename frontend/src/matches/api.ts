import { applicationApi, applicationResponse } from '../application/api';

export function send<T>(path: string, method: 'POST' | 'PATCH' | 'DELETE', payload?: object) {
  return applicationApi<T>(path, { method, ...(payload && { body: JSON.stringify(payload) }) });
}

export async function downloadCsv(path: string, name: string) {
  const response = await applicationResponse(path);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
