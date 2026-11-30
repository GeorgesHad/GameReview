import { entityId } from '../../../shared/contracts/accounts';
import { maxImportRecipients, maxNoteLength, parseTimestamp, timestamp } from '../../../shared/contracts/matches';
import type { Player, RecordingMapping } from '../../../shared/contracts/matches';

export type Recipients = 'ALL' | string[];
export type Annotation = { id: string; recording: string; startMs: number; endMs: number; recipients: Recipients; text: string };
export type Bookmark = { id: string; recording: string; at: number; text: string };
export type StudioRecording = { id: string; name: string; reference: string; durationMs: number; size: number; fingerprint: string };
export type SelectionMemory = { recent: string[]; previous: Recipients };
export const emptyMemory: SelectionMemory = { recent: [], previous: [] };
export type Capture = { recording: string; start: string; end: string; originMs: number; wasPlaying: boolean; recipients: Recipients; text: string; id?: string };
export type ImportBatch = {
  id: string; match: string; noteIds: string[]; csv: string; mappings: RecordingMapping[]; publication: 'draft';
  status: 'ready' | 'uncertain' | 'rejected' | 'confirmed'; issue?: string;
};
export type StudioSession = {
  id: string; name: string; createdAt: number; updatedAt: number; revision: number;
  recordings: StudioRecording[]; selected?: string; positions: Record<string, number>;
  match?: { id: string; label: string }; annotations: Annotation[]; bookmarks: Bookmark[]; batches: ImportBatch[]; draft?: Capture;
};

export const presets = [
  { key: '1', seconds: 5 }, { key: '2', seconds: 10 }, { key: '3', seconds: 15 }, { key: '4', seconds: 30 },
] as const;

export function newSession(name: string): StudioSession {
  const at = Date.now();
  return { id: crypto.randomUUID(), name, createdAt: at, updatedAt: at, revision: 0,
    recordings: [], positions: {}, annotations: [], bookmarks: [], batches: [] };
}

export function captureAt(recording: string, at: number, duration: number, originMs: number, wasPlaying: boolean, recipients: Recipients): Capture {
  return { recording, start: timestamp(Math.max(0, at - duration * 1000)), end: timestamp(at), originMs, wasPlaying, recipients, text: '' };
}

export function eligibleSelection(recipients: Recipients, roster: Player[]): Recipients {
  const active = new Set(roster.map(({ id }) => id));
  return recipients === 'ALL' ? 'ALL' : recipients.filter((id) => active.has(id));
}

export function orderPlayers(roster: Player[], memory: SelectionMemory) {
  const ranks = new Map(memory.recent.map((id, index) => [id, index]));
  return [...roster].sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity)
    || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function remember(recipients: Recipients, memory: SelectionMemory): SelectionMemory {
  return { previous: recipients, recent: recipients === 'ALL' ? memory.recent
    : [...recipients, ...memory.recent.filter((id) => !recipients.includes(id))] };
}

export function buildAnnotation(draft: Capture, recording: StudioRecording, roster: Player[]): Annotation {
  const startMs = parseTimestamp(draft.start.trim()), endMs = parseTimestamp(draft.end.trim());
  if (startMs === null || endMs === null || startMs >= endMs || endMs > recording.durationMs) {
    throw new Error('Enter a start before the end within the recording. Use HH:MM:SS or HH:MM:SS.mmm.');
  }
  const players = draft.recipients;
  if (players !== 'ALL' && (players.length < 1 || players.length > maxImportRecipients || new Set(players).size !== players.length
    || players.some((id) => !entityId.safeParse(id).success) || (eligibleSelection(players, roster) as string[]).length !== players.length)) {
    throw new Error('Choose up to 20 current category players or the entire team.');
  }
  const text = draft.text.trim();
  if (!text || [...text].length > maxNoteLength || text.includes('\0')) throw new Error('Enter feedback of 1–4,000 characters without null characters.');
  return { id: draft.id ?? crypto.randomUUID(), recording: recording.id, startMs, endMs, recipients: players, text };
}

export function openBatches(session: StudioSession) {
  return session.batches.filter(({ status }) => status === 'ready' || status === 'uncertain');
}

export function pendingNotes(session: StudioSession) {
  const locked = new Set(session.batches.filter(({ status }) => status !== 'rejected').flatMap(({ noteIds }) => noteIds));
  return session.annotations.filter(({ id }) => !locked.has(id));
}
