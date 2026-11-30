import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { partBytes } from '../../shared/contracts/video-poc';
import { uploadConcurrency, uploadMultipart } from '../../frontend/src/video-poc/multipart';
import type { UploadApi } from '../../frontend/src/video-poc/multipart';
import { uploadFile } from '../../frontend/src/video-poc/upload';

vi.mock('../../frontend/src/video-poc/media-file', () => ({ readDuration: async () => 6000 }));

type Put = {
  part: number;
  attempt: number;
  size: number;
  aborted: boolean;
  progress: (bytes: number) => void;
  finish: (status?: number, saved?: boolean) => void;
  disconnect: (saved?: boolean) => void;
};

function fixture(initial: number[] = [], delay = 0, receive?: (put: Put) => void) {
  const stored = new Set(initial);
  const calls: string[] = [];
  const puts: Put[] = [];
  const inFlight = new Set<number>();
  let peak = 0;
  const api: UploadApi = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(path);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    init?.signal?.throwIfAborted();
    const part = Number(path.split('/parts/')[1]);
    if (part) {
      const attempt = calls.filter((entry) => entry === path).length;
      return { url: `https://r2.example.test/${part}/${attempt}`, expiresIn: 900 } as T;
    }
    const check = Number(new URLSearchParams(path.split('?')[1]).get('part'));
    return { completed: check ? (stored.has(check) ? [check] : []) : [...stored] } as T;
  };

  class FakeXhr {
    status = 0;
    timeout = 0;
    upload: { onprogress?: (event: { loaded: number }) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    onloadend?: () => void;
    put?: Put;
    private url = '';

    open(method: string, url: string) { expect(method).toBe('PUT'); this.url = url; }
    getResponseHeader(name: string) { return name === 'ETag' ? '"abcd"' : null; }

    send(blob: Blob) {
      const [, value, attempt] = new URL(this.url).pathname.split('/');
      const part = Number(value);
      expect(inFlight.has(part)).toBe(false);
      inFlight.add(part);
      peak = Math.max(peak, inFlight.size);
      const settle = (callback: (() => void) | undefined, saved: boolean) => {
        if (this.put?.aborted) throw new Error('Cannot finish a cancelled request');
        inFlight.delete(part);
        if (saved) stored.add(part);
        callback?.();
        this.onloadend?.();
      };
      this.put = {
        part, attempt: Number(attempt), size: blob.size, aborted: false,
        progress: (loaded) => this.upload.onprogress?.({ loaded }),
        finish: (status = 200, saved = status === 200) => { this.status = status; settle(this.onload, saved); },
        disconnect: (saved = false) => settle(this.onerror, saved),
      };
      puts.push(this.put);
      receive?.(this.put);
    }

    abort() {
      if (!this.put || !inFlight.has(this.put.part)) return;
      this.put.aborted = true;
      inFlight.delete(this.put.part);
      this.onabort?.();
      this.onloadend?.();
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  return { api, calls, puts, stored, inFlight, peak: () => peak };
}

// Exercise production slice offsets without allocating a multi-gigabyte fixture.
function recording(parts: number, tail = partBytes): Pick<Blob, 'size' | 'slice'> {
  const size = partBytes * (parts - 1) + tail;
  return {
    size,
    slice(start = 0, end = size) {
      const blob = new Blob();
      Object.defineProperty(blob, 'size', { value: Math.min(size, end) - start });
      return blob;
    },
  };
}

const range = (from: number, through: number) => Array.from({ length: through - from + 1 }, (_, index) => from + index);
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([[1, 1], [10, 1], [11, 2], [30, 3], [50, 5], [80, 8], [100, 10], [107, 10], [200, 10]])(
  'schedules up to %i parts with adaptive concurrency %i', (total, expected) => {
    expect(uploadConcurrency(total)).toBe(expected);
  });

it('starts the next part when one slot is confirmed, with no duplicate ordinals or eager signing', async () => {
  const network = fixture(range(13, 107));
  const controller = new AbortController();
  const result = uploadMultipart(recording(107), 'recording', network.api, controller.signal, vi.fn());
  await flush();
  expect(network.puts.map(({ part }) => part)).toEqual(range(1, 10));
  expect(network.calls).toHaveLength(11); // Initial list and ten grants.
  network.puts[6]!.finish();
  await flush();
  expect(network.puts.at(-1)?.part).toBe(11);
  expect(network.inFlight.has(1)).toBe(true);
  network.puts[1]!.finish();
  await flush();
  expect(network.puts.at(-1)?.part).toBe(12);
  expect(network.peak()).toBe(10);
  expect(new Set(network.puts.map(({ part }) => part)).size).toBe(12);
  for (const put of [...network.puts].reverse()) if (network.inFlight.has(put.part)) put.finish();
  await result;
  expect(network.inFlight.size).toBe(0);
  expect(network.stored.size).toBe(107);
});

it('reports confirmed and in-flight bytes together, including a short final part, with throttled updates', async () => {
  const network = fixture(range(3, 10));
  const report = vi.fn<(label: string, fraction: number) => void>();
  const file = recording(11, 1024);
  const result = uploadMultipart(file, 'recording', network.api, new AbortController().signal, report);
  await flush();
  expect(report.mock.lastCall).toEqual(['Uploading — 8/11 parts completed · 2 active', 8 * partBytes / file.size]);
  network.puts[0]!.progress(partBytes / 2);
  for (let index = 1; index <= 20; index++) network.puts[1]!.progress(partBytes * index / 20);
  expect(report).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(100);
  expect(report.mock.lastCall?.[1]).toBe(9.5 * partBytes / file.size);
  network.puts[1]!.finish();
  await flush();
  const tail = network.puts.at(-1)!;
  expect(tail).toMatchObject({ part: 11, size: 1024 });
  tail.progress(512);
  await vi.advanceTimersByTimeAsync(100);
  expect(report.mock.lastCall).toEqual(['Uploading — 9/11 parts completed · 2 active', (9.5 * partBytes + 512) / file.size]);
  network.puts[0]!.finish();
  tail.finish();
  await result;
  expect(report.mock.lastCall).toEqual(['Uploading — 11/11 parts completed · 0 active', 1]);
});

it('checks a lost response once and independently retries only a genuinely missing part with a fresh grant', async () => {
  const network = fixture(range(4, 11));
  const report = vi.fn<(label: string, fraction: number) => void>();
  vi.spyOn(Math, 'random').mockReturnValue(0.8);
  const result = uploadMultipart(recording(11), 'recording', network.api, new AbortController().signal, report);
  await flush();
  network.puts[0]!.progress(partBytes);
  network.puts[0]!.disconnect();
  network.puts[1]!.disconnect(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(report.mock.lastCall).toEqual(['Uploading — 9/11 parts completed · 2 active', 9 / 11]);
  expect(network.puts.map(({ part, attempt }) => [part, attempt])).toEqual([[1, 1], [2, 1], [3, 1]]);
  network.puts[2]!.finish();
  await vi.advanceTimersByTimeAsync(800);
  expect(network.puts.at(-1)).toMatchObject({ part: 1, attempt: 2 });
  network.puts.at(-1)!.finish();
  await result;
  expect(network.calls.filter((path) => path.endsWith('?part=2'))).toHaveLength(1);
  expect(network.calls.filter((path) => path.endsWith('/parts/2'))).toHaveLength(1);
});

it('preserves the pause reason and resumes only provider-missing parts, including parts saved before an interrupted confirmation', async () => {
  const network = fixture(range(5, 14));
  const controller = new AbortController();
  const result = uploadMultipart(recording(14), 'recording', network.api, controller.signal, vi.fn());
  const paused = expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await flush();
  network.puts[0]!.finish();
  await flush();
  expect(network.puts.map(({ part }) => part)).toEqual([1, 2, 3]);
  network.stored.add(2); // R2 completed a part just before the local pause.
  controller.abort();
  await paused;
  expect(network.puts.slice(1).every(({ aborted }) => aborted)).toBe(true);
  expect(network.inFlight.size).toBe(0);
  expect(network.calls).not.toContain('/recording/parts/4');

  const resume = uploadMultipart(recording(14), 'recording', network.api, new AbortController().signal, vi.fn());
  await flush();
  expect(network.puts.slice(3).map(({ part }) => part)).toEqual([3, 4]);
  for (const put of network.puts.slice(3)) put.finish();
  await resume;
  expect(network.stored.size).toBe(14);
});

it('stops the pool and settles every active transfer after reaching the three-attempt limit', async () => {
  const network = fixture();
  const result = uploadMultipart(recording(11), 'recording', network.api, new AbortController().signal, vi.fn());
  const failed = expect(result).rejects.toThrow('HTTP 503');
  await flush();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const put = network.puts.at(-1 - (attempt === 1 ? 1 : 0))!;
    expect(put).toMatchObject({ part: 1, attempt });
    put.finish(503);
    await vi.advanceTimersByTimeAsync(2000);
  }
  await failed;
  expect(network.puts[1]?.aborted).toBe(true);
  expect(network.inFlight.size).toBe(0);
  expect(network.calls.filter((path) => path.endsWith('?part=1'))).toHaveLength(3);
  expect(network.calls).not.toContain('/recording/parts/3');
});

it('skips all transfers when the provider already confirms every part', async () => {
  const network = fixture([2, 1, 1, 3, 99]);
  const report = vi.fn();
  await uploadMultipart(recording(3, 1024), 'recording', network.api, new AbortController().signal, report);
  expect(network.calls).toEqual(['/recording/parts']);
  expect(report.mock.lastCall).toEqual(['Uploading — 3/3 parts completed · 0 active', 1]);
});

it.each(['new', 'restoration'])('uses the pool for %s and sends one completion after all transfer slots have settled', async (workflow) => {
  const id = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
  const sha256 = 'a'.repeat(64);
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: { digest: string } }) => void;
    postMessage() { queueMicrotask(() => this.onmessage?.({ data: { digest: sha256 } })); }
    terminate() {}
  });
  const network = fixture(range(3, 11));
  const file = Object.assign(recording(11), { name: 'source.mp4' }) as File;
  const initial = workflow === 'restoration' ? `/${id}/restore` : '';
  const writes: string[] = [];
  let confirmSecond!: () => void;
  const second = new Promise<void>((resolve) => { confirmSecond = resolve; });
  const api: UploadApi = async <T>(path: string, init?: RequestInit): Promise<T> => {
    if (path === initial) {
      writes.push(path);
      expect(JSON.parse(String(init?.body))).toMatchObject({ size: file.size, sha256 });
      return { status: 'uploading' } as T;
    }
    if (path.endsWith('/complete')) {
      writes.push(path);
      expect(network.stored.size).toBe(11);
      expect(network.inFlight.size).toBe(0);
      return { status: 'ready' } as T;
    }
    if (path.endsWith('?part=2')) await second;
    return network.api<T>(path, init);
  };
  const options = { id, available: file.size, signal: new AbortController().signal, report: vi.fn(), api };
  if (workflow === 'restoration') {
    await expect(uploadFile(file, { ...options, restore: { size: file.size, sha256: 'b'.repeat(64) } })).rejects.toThrow('SHA-256');
    expect(writes).toEqual([]);
  }
  const result = uploadFile(file, { ...options, ...(workflow === 'restoration' && { restore: { size: file.size, sha256 } }) });
  await flush();
  expect(network.puts.map(({ part }) => part)).toEqual([1, 2]);
  network.puts[1]!.finish();
  network.puts[0]!.finish();
  await flush();
  expect(writes).toEqual([initial]);
  confirmSecond();
  await expect(result).resolves.toMatchObject({ status: 'ready' });
  expect(writes).toEqual([initial, `/${id}/complete`]);
});

it('benchmarks serial and adaptive scheduling on the same simulated shared network', async () => {
  const file = recording(107);
  const tickMs = 10;
  const bytesPerTick = 160 * 1024 * 1024 * tickMs / 1000;
  const apiDelayMs = 45;
  const putStartMs = 30;
  async function measure(concurrency: number) {
    let tick: ReturnType<typeof setTimeout> | undefined;
    let dataMs = 0;
    const active = new Map<Put, number>();
    function pipe() {
      tick = undefined;
      dataMs += tickMs;
      const share = bytesPerTick / active.size;
      for (const [put, sent] of active) {
        const total = sent + share;
        put.progress(Math.min(put.size, total));
        if (total + 0.001 >= put.size) {
          active.delete(put);
          put.finish();
        } else active.set(put, total);
      }
      if (active.size) tick = setTimeout(pipe, tickMs);
    }
    const network = fixture([], apiDelayMs, (put) => {
      setTimeout(() => {
        active.set(put, 0);
        tick ??= setTimeout(pipe, tickMs);
      }, putStartMs);
    });
    const start = Date.now();
    const report = vi.fn<(label: string, fraction: number) => void>();
    const result = uploadMultipart(file, 'recording', network.api, new AbortController().signal, report, concurrency);
    await vi.runAllTimersAsync();
    await result;
    const ms = Date.now() - start;
    expect(report.mock.lastCall?.[1]).toBe(1);
    expect(report.mock.calls.every(([, fraction], index) => fraction >= (report.mock.calls[index - 1]?.[1] ?? 0) && fraction <= 1)).toBe(true);
    return { ms, idleMs: ms - dataMs, mibPerSecond: Math.round(file.size / 1024 / 1024 * 1000 / ms * 10) / 10,
      peak: network.peak(), api: network.calls.length, r2Lists: network.calls.filter((path) => !/parts\/\d+$/.test(path)).length, r2Puts: network.puts.length };
  }
  const serial = await measure(1);
  const parallel = await measure(uploadConcurrency(107));
  console.info('Simulated 107 × 32 MiB part transfer', { serial, parallel });
  expect(serial).toMatchObject({ peak: 1, api: 215, r2Lists: 108, r2Puts: 107 });
  expect(parallel).toMatchObject({ peak: 10, api: serial.api, r2Lists: serial.r2Lists, r2Puts: serial.r2Puts });
  expect(parallel.ms).toBeLessThan(serial.ms * 0.8);
  expect(parallel.idleMs).toBeLessThan(serial.idleMs);
});
