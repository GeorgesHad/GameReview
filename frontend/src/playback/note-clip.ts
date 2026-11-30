import { BufferSource, BufferTarget, Conversion, CustomSource, EncodedPacketSink, Input, MP4, Mp4OutputFormat, Output } from 'mediabunny';
import type { NoteClipGrant } from '../../../shared/contracts/matches';

const maxBytes = 48 * 1024 * 1024;
const maxRequest = 8 * 1024 * 1024;
const maxReads = 512;
const maxLeadSeconds = 2;
const maxDurationMs = 180_000;

export function clipFilename(opponent: string, startMs: number) {
  const name = opponent.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '');
  return `${name || 'match'}-note-${Math.floor(startMs)}ms.mp4`;
}

export async function prepareNoteClip(authorize: () => Promise<NoteClipGrant>, signal: AbortSignal,
  progress: (fraction: number) => void, fetcher = fetch) {
  if (!AbortSignal.any || !AbortSignal.timeout) throw new Error('Clip preparation needs a newer browser. Update your browser and retry.');
  let grant = await authorize();
  signal.throwIfAborted();
  const { size, startMs, endMs, asset, url: initialUrl } = grant;
  if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)
    || startMs < 0 || endMs <= startMs || endMs - startMs > maxDurationMs) {
    throw new Error('This note must be at most three minutes to download on this device.');
  }
  const requestController = new AbortController();
  const requestSignal = AbortSignal.any([signal, requestController.signal, AbortSignal.timeout(120_000)]);
  let fetched = 0;
  let reserved = 0;
  let reads = 0;
  let renewal: Promise<NoteClipGrant> | undefined;
  function refreshGrant() {
    renewal ??= authorize().then((next) => {
      if (next.asset !== asset || next.size !== size || next.startMs !== startMs || next.endMs !== endMs) {
        throw new Error('The note or recording changed. Reopen the match and try again.');
      }
      grant = next;
      return next;
    });
    return renewal;
  }
  const read = async (start: number, end: number) => {
    const length = end - start;
    if (length > maxRequest || reserved + length > maxBytes || ++reads > maxReads) {
      throw new Error('This clip exceeds the preparation limits. Shorter notes with nearby keyframes use less data.');
    }
    reserved += length;
    const header = `bytes=${start}-${end - 1}`;
    const send = (url: string) => fetcher(url, { headers: { Range: header }, signal: requestSignal, cache: 'no-store' });
    const retry = async () => {
      const { url } = await refreshGrant();
      return send(url).catch(() => {
        requestSignal.throwIfAborted();
        throw new Error('The video transfer failed. Check the connection and bucket CORS, then retry.');
      });
    };
    const url = grant.url;
    const current = await send(url).catch(async (error: unknown) => {
      requestSignal.throwIfAborted();
      if (url !== initialUrl) throw error;
      return retry();
    });
    const expired = url === initialUrl && (current.status === 401 || current.status === 403);
    if (expired) void current.body?.cancel().catch(() => {});
    const response = expired ? await retry() : current;
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      void response.body?.cancel().catch(() => {});
      throw new Error('The recording is unavailable or the download link has expired. Reopen the match and try again.');
    }
    if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${start}-${end - 1}/${size}` || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Storage did not return the requested video range. Check the connection and the bucket CORS policy, then retry.');
    }
    const bytes = new Uint8Array(length);
    const reader = response.body.getReader();
    let offset = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        fetched += part.value.length;
        if (fetched > maxBytes || offset + part.value.length > length) throw new Error('Storage sent more video data than requested.');
        bytes.set(part.value, offset);
        offset += part.value.length;
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (offset !== length) throw new Error('The video transfer was interrupted. Retry the clip.');
    return bytes;
  };
  const input = new Input({ formats: [MP4], source: new CustomSource({ getSize: () => size, read,
    prefetchProfile: size < 256 * 1024 ? 'none' : 'fileSystem', maxCacheSize: 4 * 1024 * 1024, handleUnhandledError: () => {} }) });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  let conversion: Conversion | undefined;
  const abort = () => { void conversion?.cancel().catch(() => {}); };
  requestSignal.addEventListener('abort', abort, { once: true });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video || await video.getCodec() !== 'avc' || (audio && await audio.getCodec() !== 'aac')) {
      throw new Error('The clip needs an H.264 MP4 with AAC audio or no audio.');
    }
    const start = startMs / 1000;
    const end = endMs / 1000;
    const key = await new EncodedPacketSink(video).getKeyPacket(start, { verifyKeyPackets: true });
    if (!key || start - key.timestamp > maxLeadSeconds) throw new Error('This note starts too far from a keyframe to copy accurately.');
    conversion = await Conversion.init({
      input, output, tracks: 'primary', trim: { start: Math.max(0, key.timestamp), end }, tags: {},
      copy: { mode: 'forced', boundaryPolicy: 'expand', boundaryTolerance: maxLeadSeconds, shiftTolerance: maxLeadSeconds + 0.05 },
      showWarnings: false,
    });
    if (!conversion.isValid || !conversion.utilizedTracks.includes(video) || (audio && !conversion.utilizedTracks.includes(audio))) {
      throw new Error('The video and audio cannot be copied together at these note boundaries.');
    }
    requestSignal.throwIfAborted();
    conversion.onProgress = progress;
    await conversion.execute();
    requestSignal.throwIfAborted();
    if (!target.buffer || target.buffer.byteLength > maxBytes) throw new Error('The resulting MP4 exceeds the device preparation limit.');
    const result = new Input({ formats: [MP4], source: new BufferSource(target.buffer) });
    let duration: number;
    try { duration = await result.computeDuration(); }
    finally { result.dispose(); }
    const lead = Math.max(0, start - key.timestamp);
    if (!Number.isFinite(duration) || duration < end - start + lead - 0.15 || duration > end - start + lead + 0.25) {
      throw new Error('The prepared clip did not match the note boundaries closely enough.');
    }
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), fetched, lead, duration };
  } finally {
    requestSignal.removeEventListener('abort', abort);
    requestController.abort();
    input.dispose();
    if (conversion && conversion.state !== 'done') await conversion.cancel().catch(() => {});
  }
}
