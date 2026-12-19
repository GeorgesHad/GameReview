import { ALL_FORMATS, BlobSource, Conversion, Input, MP4, Mp4OutputFormat, Output, Quality, StreamTarget } from 'mediabunny';
import type { ConversionResult, ConversionRequest } from './conversion-protocol';
import { audioBitrate, compressionPresets, outputDimensions } from './presets';
import type { SourceVideo } from './presets';
import { createIntegerDownscaler, integerDownscaleFactor } from './downscale';

let cancelled = false;
let conversion: Conversion | undefined;
let cancellation: Promise<void> | undefined;

function post(result: ConversionResult) {
  self.postMessage(result);
}

function open(file: File) {
  return new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
}

function positive(value: number | null, max = Infinity) {
  return value !== null && Number.isFinite(value) && value > 0 && value <= max ? value : null;
}

async function metadata(input: ReturnType<typeof open>, file: File): Promise<SourceVideo> {
  const [video, audio, duration, format] = await Promise.all([
    input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack(), input.computeDuration(), input.getFormat(),
  ]);
  if (!video || !positive(duration, 86400)) throw new Error('This file has no usable video timeline, or exceeds the 24-hour limit.');
  const [width, height, videoCodec, audioCodec, stats, averageBitrate, audioStats] = await Promise.all([
    video.getDisplayWidth(), video.getDisplayHeight(), video.getCodec(), audio?.getCodec() ?? null,
    video.computePacketStats(120), video.getAverageBitrate(), audio?.computePacketStats(120),
  ]);
  if (!positive(width, 16384) || !positive(height, 16384)) throw new Error('This video has unsupported dimensions.');
  const bitrate = positive(averageBitrate, 2_147_483_647);
  const measuredAudio = audioStats ? positive(audioStats.averageBitrate) : null;
  const estimatedVideo = positive(Math.round(stats.averageBitrate), 2_147_483_647)
    ?? positive(Math.round(file.size * 8 / duration - (measuredAudio ?? 0)), 2_147_483_647);
  return {
    width, height, durationMs: Math.round(duration * 1000), videoCodec, audioCodec, hasAudio: !!audio,
    videoBitrate: bitrate ?? estimatedVideo, bitrateEstimated: bitrate === null,
    audioBitrate: measuredAudio, fps: positive(stats.averagePacketRate),
    canKeepOriginal: format === MP4 && /\.mp4$/i.test(file.name) && videoCodec === 'avc' && (!audio || audioCodec === 'aac'),
    canConvert: typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined' && typeof OffscreenCanvas !== 'undefined' &&
      await video.canDecode().catch(() => false),
  };
}

async function convert(request: Extract<ConversionRequest, { type: 'convert' }>) {
  const { file, directory, quality, source } = request;
  const dimensions = outputDimensions(source, quality);
  if (!dimensions) throw new Error('This preset would upscale the source.');
  const input = open(file);
  const stem = file.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 120).trim() || 'recording';
  const name = `${stem}-${quality}-${crypto.randomUUID().slice(0, 8)}.mp4`;
  let writer: FileSystemWritableFileStream | undefined;
  let created = false;
  let saved = false;
  try {
    const [sourceVideo, sourceAudio] = await Promise.all([input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()]);
    const factor = integerDownscaleFactor(source, dimensions);
    const useIntegerScale = factor && sourceVideo && await sourceVideo.getRotation() === 0 && !await sourceVideo.getFlip();
    const sizeOptions = useIntegerScale ? {
      processedWidth: dimensions.width, processedHeight: dimensions.height,
      process: createIntegerDownscaler(dimensions, factor),
    } : dimensions;
    const handle = await directory.getFileHandle(name, { create: true });
    created = true;
    if (!handle.createWritable) throw new Error('This browser cannot write compressed files locally. Upload the original or convert it externally.');
    writer = await handle.createWritable();
    const sink = writer;
    const target = new StreamTarget(new WritableStream({
      write: (chunk) => sink.write(chunk),
      close: () => sink.close(),
    }), { chunked: true, chunkSize: 4 * 1024 * 1024 });
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'reserve' }), target });
    conversion = await Conversion.init({
      input, output, tracks: 'primary', trim: { start: 0 },
      video: {
        // Mediabunny probes the actual codec config. Its acceleration hint also applies to the source decoder.
        // Leave frameRate unset so conversion keeps source timestamps, including variable-rate footage.
        ...sizeOptions, fit: 'contain', codec: 'avc', keyFrameInterval: 2,
        quality: new Quality({ bitrate: compressionPresets[quality].bitrate, bitrateMode: 'variable' }),
        allowTransformationMetadata: false, forceTranscode: true,
      },
      audio: source.audioCodec === 'aac' ? { codec: 'aac' } : { codec: 'aac', bitrate: audioBitrate },
      showWarnings: false,
    });
    if (cancelled) return;
    if (!conversion.isValid || !conversion.utilizedTracks.some((track) => track.type === 'video') ||
        (source.hasAudio && !conversion.utilizedTracks.some((track) => track.type === 'audio'))) {
      const reason = conversion.discardedTracks.map(({ track, reason }) => `${track.type}: ${reason.replaceAll('_', ' ')}`).join(', ');
      throw new Error(`This browser cannot convert the source to H.264 MP4 with its audio intact${reason ? ` (${reason})` : ''}. Use external conversion.`);
    }
    let lastReport = -Infinity;
    conversion.onProgress = (fraction) => {
      const now = performance.now();
      if (fraction < 1 && now - lastReport < 100) return;
      lastReport = now;
      post({ type: 'progress', fraction });
    };
    await conversion.execute();
    if (cancelled) return;
    const result = await handle.getFile();
    const resultInput = open(result);
    try {
      const resultSource = await metadata(resultInput, result);
      const tolerance = Math.max(50, Math.ceil(1000 / (source.fps ?? 20)));
      const [resultVideo, resultAudio] = await Promise.all([resultInput.getPrimaryVideoTrack(), resultInput.getPrimaryAudioTrack()]);
      const [videoStart, audioStart, resultVideoStart, resultAudioStart] = await Promise.all([
        sourceVideo?.getFirstTimestamp() ?? 0, sourceAudio?.getFirstTimestamp() ?? 0,
        resultVideo?.getFirstTimestamp() ?? 0, resultAudio?.getFirstTimestamp() ?? 0,
      ]);
      if (!resultSource.canKeepOriginal || resultSource.hasAudio !== source.hasAudio ||
          Math.abs(resultSource.durationMs - source.durationMs) > tolerance ||
          Math.abs(Math.max(0, videoStart) - resultVideoStart) * 1000 > tolerance ||
          Math.abs(Math.max(0, audioStart) - resultAudioStart) * 1000 > tolerance ||
          resultSource.width !== dimensions.width || resultSource.height !== dimensions.height) {
        throw new Error('The converted file did not preserve the expected video timeline, tracks or dimensions. Try external conversion.');
      }
      if (cancelled) return;
      saved = true;
      post({ type: 'converted', file: result, source: resultSource });
    } finally { resultInput.dispose(); }
  } finally {
    await cancellation;
    if (conversion && conversion.state !== 'done' && conversion.state !== 'canceled') await conversion.cancel().catch(() => undefined);
    input.dispose();
    if (!saved && created) {
      await writer?.abort().catch(() => undefined);
      await directory.removeEntry(name).catch(() => undefined);
    }
  }
}

self.onmessage = async ({ data }: MessageEvent<ConversionRequest>) => {
  if (data.type === 'cancel') {
    cancelled = true;
    if (conversion?.state === 'executing') cancellation = conversion.cancel().catch(() => undefined);
    return;
  }
  try {
    if (data.type === 'inspect') {
      const input = open(data.file);
      try { post({ type: 'source', source: await metadata(input, data.file) }); }
      finally { input.dispose(); }
    } else await convert(data);
  } catch (cause) {
    if (!cancelled) {
      const message = cause instanceof DOMException && cause.name === 'QuotaExceededError'
        ? 'There is insufficient local disk space to write this quality. Free space or choose a different folder.'
        : cause instanceof DOMException && cause.name === 'NotAllowedError'
          ? 'The browser could not write to the selected folder. Choose a writable folder and try again.'
          : cause instanceof Error ? cause.message : 'The selected video could not be read or converted.';
      post({ type: 'error', message });
    }
  } finally {
    if (cancelled) post({ type: 'cancelled' });
  }
};
