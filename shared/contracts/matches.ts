import { z } from 'zod/mini';
import { entityId } from './accounts';
import { newRecording } from './video-poc';
import type { Recording } from './video-poc';

const text = (max: number) => z.string().check(z.trim(), z.minLength(1), z.maxLength(max), z.refine((value) => !value.includes('\0')));
export const recordingTitle = text(160);
export const matchInput = z.strictObject({
  opponent: text(160),
  date: z.iso.date().check(z.refine((date) => !date.startsWith('0000-'))),
  competition: z.nullable(text(160)),
  result: z.nullable(text(80)),
  venue: z.nullable(z.enum(['home', 'away', 'neutral'])),
});
export const recordingInput = z.strictObject({ ...newRecording.shape, title: recordingTitle });
export const qualityPreset = z.enum(['original', '1080-high', '1080-balanced', '1080-data-saver', '720-low']);
export type QualityPreset = z.infer<typeof qualityPreset>;
const dimension = z.int().check(z.minimum(1), z.maximum(16384));
const qualityFile = z.strictObject({
  quality: qualityPreset, name: newRecording.shape.name, size: newRecording.shape.size, sha256: newRecording.shape.sha256,
  width: dimension, height: dimension, bitrate: z.nullable(z.int().check(z.minimum(1), z.maximum(2_147_483_647))),
});
export type QualityFile = z.infer<typeof qualityFile>;
export const recordingQualitiesInput = z.strictObject({
  id: newRecording.shape.id, title: recordingTitle, durationMs: newRecording.shape.durationMs,
  files: z.array(qualityFile).check(z.minLength(1), z.maxLength(5), z.refine((files) =>
    new Set(files.map(({ quality }) => quality)).size === files.length)),
});
export const retentionInput = z.strictObject({ retentionDays: z.nullable(z.union([z.literal(7), z.literal(14), z.literal(30)])) });
export type RetentionDays = z.infer<typeof retentionInput>['retentionDays'];
export const restoreInput = z.strictObject({ size: newRecording.shape.size, sha256: newRecording.shape.sha256 });
export const orderInput = z.strictObject({ ids: z.array(entityId).check(z.maxLength(24)) });
export const noteColumns = ['Video', 'Start', 'End', 'Players', 'Note'] as const;
export const maxNoteLength = 4000;
export const maxCsvBytes = 32_768;
export const maxImportRows = 50;
export const maxImportRecipients = 20;
export const maxRecordingChanges = 500;
const selectedNotes = z.array(entityId).check(z.minLength(1), z.maxLength(maxRecordingChanges),
  z.refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length));
export const noteRecordingInput = z.strictObject({ recording: entityId, notes: selectedNotes });
export const deleteNotesInput = z.strictObject({ notes: selectedNotes, confirm: z.literal(true) });
export const publication = z.enum(['draft', 'published']);
export const viewingFilter = z.enum(['viewed', 'unviewed', 'none', 'partial', 'all']);
export const publishNotesInput = z.union([
  z.strictObject({ notes: selectedNotes }),
  z.strictObject({ all: z.literal(true), confirm: z.literal(true) }),
]);
export const noteInput = z.strictObject({
  recording: entityId,
  startMs: z.int().check(z.minimum(0), z.maximum(86_400_000)),
  endMs: z.int().check(z.minimum(0), z.maximum(86_400_000)),
  audience: z.enum(['assigned', 'category']),
  players: z.array(entityId),
  text: text(maxNoteLength),
  publication: z.optional(publication),
});
const recordingMapping = z.strictObject({ reference: text(maxCsvBytes), recording: entityId });
export const csvPreviewInput = z.strictObject({
  csv: z.string().check(z.minLength(1), z.maxLength(maxCsvBytes)),
  mappings: z.optional(z.array(recordingMapping).check(z.maxLength(maxImportRows))),
});
export const csvImportInput = z.strictObject({ ...csvPreviewInput.shape, importId: entityId, publication: z.optional(publication) });

export type MatchScope = { teamId: string; categoryId: string };
export type MatchMetadata = z.infer<typeof matchInput>;
export type MatchSummary = MatchMetadata & { id: string; status: 'draft' | 'published' | 'archived'; deleting: boolean; archiving?: boolean; version?: string; cleanupPending?: boolean; expiresAt?: string | null };
export type StorageTotals = { used: number; reserved: number; cleanup?: number; limit: number };
export type StorageBreakdown = {
  team: { name: string; bytes: number };
  categories: { id: string; name: string; bytes: number }[];
  matches: { id: string; name: string; bytes: number }[];
};
export type MatchRecording = Omit<Recording, 'status'> & {
  status: Recording['status'] | 'archived'; importKey: string; title: string; order: number; restoration?: boolean; noteCount?: number;
  qualities?: RecordingQuality[];
};
export type RecordingQuality = Omit<QualityFile, 'width' | 'height'> & {
  width: number | null; height: number | null; primary: boolean; status: MatchRecording['status']; busyUntil: string | null; expiresAt: string;
};
export type MatchDetail = MatchSummary & { recordings: MatchRecording[]; storage?: StorageTotals; qualityUploads?: boolean };
export type Player = { id: string; name: string; username: string | null };
export type NoteInput = z.infer<typeof noteInput>;
export type Note = Omit<NoteInput, 'players'> & {
  id: string; players: Pick<Player, 'id' | 'name'>[];
  creator?: string | null; createdAt?: string; publisher?: string | null; publishedAt?: string | null;
  viewedAt?: string | null; viewing?: { viewed: number; total: number; personal: boolean | null } | null;
};
export type NoteViewingSummary = { id: string; name: string; viewed: number; total: number };
export type NoteRecipient = { id: string; name: string; viewedAt: string | null };
export type NoteClipGrant = { url: string; expiresIn: number; size: number; startMs: number; endMs: number; asset: string };
export type RecordingShare = { url: string; expiresIn: number; expiresAt: string };
export type RecordingMapping = z.infer<typeof recordingMapping>;
export type NoteRecordingResult = { moved: number } | { conflicts: { id: string; endMs: number }[]; durationMs: number };
export type ImportRow = {
  row: number; recording: string | null; recordingTitle: string | null; reference: string;
  startMs: number | null; endMs: number | null; audience: NoteInput['audience'];
  players: Note['players']; text: string; errors: string[];
};
export type ImportPreview = { valid: boolean; rows: ImportRow[]; error?: string };
export type ImportResult = ImportPreview | { imported: number; replayed: boolean };
export type Page<T> = { items: T[]; next: string | null };

export function parseTimestamp(input: string): number | null {
  if (!/^\d{2}:[0-5]\d:[0-5]\d(?:\.\d{1,3})?$/.test(input)) return null;
  const [hours, minutes, seconds] = input.split(':').map(Number);
  return Math.round(((hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0)) * 1000);
}

export function timestamp(ms: number) {
  const segments = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60];
  return segments.map((part) => String(part).padStart(2, '0')).join(':') + (ms % 1000 ? `.${String(ms % 1000).padStart(3, '0')}` : '');
}
