export function readDuration(file: File, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const video = document.createElement('video');
    const source = URL.createObjectURL(file);
    const timeout = window.setTimeout(() => finish(new Error('The browser timed out reading MP4 metadata. Try a fast-start H.264 MP4.')), 15_000);
    const onAbort = () => finish(signal.reason ?? new DOMException('File selection cancelled', 'AbortError'));
    const finish = (error?: Error, duration?: number) => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(source);
      if (error) reject(error);
      else if (duration !== undefined) resolve(duration);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    video.onloadedmetadata = () => {
      const duration = Math.round(video.duration * 1000);
      if (!Number.isFinite(duration) || duration < 1 || !video.videoWidth || !video.videoHeight) {
        finish(new Error('This file has no usable video metadata. Use H.264 video in an MP4 container.'));
      } else finish(undefined, duration);
    };
    video.onerror = () => finish(new Error('This browser could not open the file. Use an MP4 with H.264 video and AAC or no audio.'));
    video.preload = 'metadata';
    video.src = source;
  });
}
