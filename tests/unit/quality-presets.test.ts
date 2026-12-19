import { expect, it } from 'vitest';
import { estimatedSize, outputDimensions, redundantConversion } from '../../frontend/src/matches/qualities/presets';
import type { SourceVideo } from '../../frontend/src/matches/qualities/presets';
import { downscalePlane, integerDownscaleFactor } from '../../frontend/src/matches/qualities/downscale';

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

it('uses direct integer scaling for exact 4K reductions', () => {
  expect(integerDownscaleFactor(source, { width: 1920, height: 1080 })).toBe(2);
  expect(integerDownscaleFactor(source, { width: 1280, height: 720 })).toBe(3);
  expect(integerDownscaleFactor({ width: 3840, height: 2080 }, { width: 1920, height: 1080 })).toBeUndefined();
  expect(integerDownscaleFactor({ width: 7680, height: 4320 }, { width: 3840, height: 2160 })).toBeUndefined();
});

it('averages complete source blocks and skips plane offsets and row padding', () => {
  const output = new Uint8Array([255, 255, 255, 255]);
  const half = new Uint8Array([255, 0, 2, 4, 6, 255, 8, 10, 12, 14, 255]);
  downscalePlane(half, output, { offset: 1, stride: 5 }, 1, 2, 1, 2);
  const third = new Uint8Array([1, 3, 5, 255, 4, 6, 8, 255, 7, 9, 11, 255]);
  downscalePlane(third, output, { offset: 0, stride: 4 }, 3, 1, 1, 3);
  expect([...output]).toEqual([255, 5, 9, 6]);
});
