import type { CompressedQuality, SourceVideo } from './presets';

export type ConversionRequest =
  | { type: 'inspect'; file: File }
  | { type: 'convert'; file: File; directory: FileSystemDirectoryHandle; quality: CompressedQuality; source: SourceVideo }
  | { type: 'cancel' };

export type ConversionResult =
  | { type: 'source'; source: SourceVideo }
  | { type: 'converted'; file: File; source: SourceVideo }
  | { type: 'progress'; fraction: number }
  | { type: 'error'; message: string }
  | { type: 'cancelled' };
