import { expect, it } from 'vitest';
import { estimatedSize, outputDimensions, redundantConversion } from '../../frontend/src/matches/qualities/presets';
import type { SourceVideo } from '../../frontend/src/matches/qualities/presets';

const source: SourceVideo = {
  width: 3840, height: 2160, durationMs: 60_000, videoBitrate: 6_000_000, bitrateEstimated: true,
  audioBitrate: 96_000, fps: 25, videoCodec: 'avc', audioCodec: 'aac', hasAudio: true, canKeepOriginal: true, canConvert: true,
};

it('preserves orientation and aspect ratio without upscaling', () => {
  expect(outputDimensions(source, '1080-balanced')).toEqual({ width: 1920, height: 1080 });
  expect(outputDimensions({ width: 1080, height: 1920 }, '720-low')).toEqual({ width: 720, height: 1280 });
  expect(outputDimensions({ width: 1440, height: 1080 }, '1080-high')).toEqual({ width: 1440, height: 1080 });
  expect(outputDimensions({ width: 1280, height: 720 }, '1080-data-saver')).toBeUndefined();
  expect(outputDimensions({ width: 640, height: 480 }, '720-low')).toBeUndefined();
});

it('estimates selected output sizes from duration, target rates and available audio information', () => {
  expect(estimatedSize(source, '1080-balanced')).toBe(31_027_200);
  expect(estimatedSize({ ...source, hasAudio: false }, '720-low')).toBe(11_362_500);
  expect(redundantConversion(source, '1080-high')).toBe(false);
  expect(redundantConversion({ ...source, videoBitrate: 4_500_000 }, '1080-high')).toBe(true);
});
