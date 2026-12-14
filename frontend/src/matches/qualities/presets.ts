import type { QualityPreset } from '../../../../shared/contracts/matches';

export const qualityLabels: Record<QualityPreset, string> = {
  original: 'Original quality',
  '1080-high': '1080p High Quality',
  '1080-balanced': '1080p Balanced',
  '1080-data-saver': '1080p Data Saver',
  '720-low': '720p Low Bandwidth',
};

export const compressionPresets = {
  '1080-high': { lines: 1080, bitrate: 5_000_000 },
  '1080-balanced': { lines: 1080, bitrate: 4_000_000 },
  '1080-data-saver': { lines: 1080, bitrate: 3_000_000 },
  '720-low': { lines: 720, bitrate: 1_500_000 },
} satisfies Record<Exclude<QualityPreset, 'original'>, { lines: number; bitrate: number }>;

export type CompressedQuality = keyof typeof compressionPresets;
export const compressedQualities = Object.keys(compressionPresets) as CompressedQuality[];
export const audioBitrate = 128_000;

export type SourceVideo = {
  width: number; height: number; durationMs: number; videoBitrate: number | null; bitrateEstimated: boolean;
  audioBitrate: number | null; fps: number | null; videoCodec: string | null; audioCodec: string | null;
  hasAudio: boolean; canKeepOriginal: boolean; canConvert: boolean;
};

export function outputDimensions(source: Pick<SourceVideo, 'width' | 'height'>, quality: CompressedQuality) {
  const { lines } = compressionPresets[quality];
  const shortSide = Math.min(source.width, source.height);
  if (shortSide < lines) return undefined;
  // Round down to even dimensions for H.264 with 4:2:0 chroma.
  const scale = lines / shortSide;
  return { width: Math.floor(source.width * scale / 2) * 2, height: Math.floor(source.height * scale / 2) * 2 };
}

export function estimatedSize(source: SourceVideo, quality: CompressedQuality) {
  const audio = source.hasAudio ? (source.audioCodec === 'aac' ? source.audioBitrate ?? audioBitrate : audioBitrate) : 0;
  return Math.ceil((compressionPresets[quality].bitrate + audio) * source.durationMs / 8000 * 1.01);
}

export function redundantConversion(source: SourceVideo, quality: CompressedQuality) {
  return source.videoBitrate !== null && compressionPresets[quality].bitrate >= source.videoBitrate;
}
