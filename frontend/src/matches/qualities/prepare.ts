import type { ConversionRequest, ConversionResult } from './conversion-protocol';

export function directoryPicker() {
  const picker = (window as Window & { showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  return picker && (() => picker.call(window, { mode: 'readwrite' }));
}

export function runVideoWorker<T extends Extract<ConversionResult, {type: 'source' | 'converted'}>['type']>(
  request: Exclude<ConversionRequest, { type: 'cancel' }>, expect: T, signal: AbortSignal,
  report: (fraction: number) => void = () => undefined,
): Promise<Extract<ConversionResult, { type: T }>> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./quality.worker.ts', import.meta.url), { type: 'module' });
    function stop() {
      worker.terminate();
      signal.removeEventListener('abort', cancel);
    }
    function cancel() {
      if (request.type === 'inspect') { stop(); reject(signal.reason); }
      else worker.postMessage({ type: 'cancel' } satisfies ConversionRequest);
    }
    signal.addEventListener('abort', cancel, { once: true });
    worker.onerror = () => { stop(); reject(new Error('The video worker could not process this file. Try an externally converted MP4.')); };
    worker.onmessage = ({ data }: MessageEvent<ConversionResult>) => {
      if (data.type === 'progress') { report(data.fraction); return; }
      stop();
      if (data.type === expect) resolve(data as Extract<ConversionResult, { type: T }>);
      else if (signal.aborted || data.type === 'cancelled') reject(signal.reason);
      else if (data.type === 'error') reject(new Error(data.message));
      else reject(new Error('The video worker returned an unexpected result.'));
    };
    worker.postMessage(request);
  });
}
