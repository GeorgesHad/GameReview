import { expect, it, vi } from 'vitest';
import { parseNotesCsv } from '../../backend/src/matches/csv';
import { maxCsvBytes, maxImportRows, timestamp } from '../../shared/contracts/matches';
import type { MatchDetail } from '../../shared/contracts/matches';
import { csvFilename, studioCsv } from '../../frontend/src/studio/csv';
import { fingerprint, matchesFile } from '../../frontend/src/studio/media';
import { buildAnnotation, captureAt, eligibleSelection, emptyMemory, newSession, openBatches, orderPlayers, pendingNotes, presets, remember } from '../../frontend/src/studio/model';
import type { Annotation, ImportBatch, StudioRecording } from '../../frontend/src/studio/model';
import { deliverBatches, stableMappings } from '../../frontend/src/studio/submission';
import { studioScope } from '../../frontend/src/studio/storage';

vi.mock('../../frontend/src/application/api', () => ({ applicationApi: vi.fn() }));

const uuid = (n: number) => `ab123456-4321-4000-8000-${String(n).padStart(12, '0')}`;
const roster = ['Alice','Bea','Céline'].map((name, index) => ({ id: uuid(index + 1), name, username: name.toLowerCase() }));
const [alice, bea, celine] = roster.map(({ id }) => id) as [string, string, string];
const source: StudioRecording = { id: uuid(4), name: 'Camera 1', reference: 'Half, "one".mp4', durationMs: 3_600_000, size: 20, fingerprint: 'abc' };
const annotation: Annotation = { id: uuid(5), recording: source.id, startMs: 1337, endMs: 7456, recipients: [alice, bea], text: 'Béa, "regarde"\n再試一次 ⚽' };

it('captures all preset durations using recording-relative milliseconds and clamps near zero', () => {
  const at = 18 * 60000 + 42_123;
  for (const { seconds } of presets) {
    const draft = captureAt(source.id, at, seconds, at, true, [alice]);
    expect(draft).toMatchObject({ recording: source.id, end: '00:18:42.123', start: timestamp(at - seconds * 1000), originMs: at, wasPlaying: true });
  }
  expect(captureAt(source.id, 913, 10, 4000, false, 'ALL')).toMatchObject({ start: '00:00:00', end: '00:00:00.913', originMs: 4000 });
});

it('remembers recency and multi-player or entire-team choices within the eligible roster', () => {
  const memory = remember([celine, bea], remember([alice], emptyMemory));
  expect(memory.previous).toEqual([celine, bea]);
  expect(orderPlayers(roster, memory).map(({ id }) => id)).toEqual([celine, bea, alice]);
  expect(eligibleSelection(memory.previous, roster.slice(0, 2))).toEqual([bea]);
  expect(remember('ALL', memory)).toEqual({ recent: [celine, bea, alice], previous: 'ALL' });
  expect(studioScope('user-one','team','category')).not.toBe(studioScope('user-two','team','category'));
  expect(studioScope('user-one','team','category')).not.toBe(studioScope('user-one','team','other'));
});

it('enforces note text, timestamp and active player rules before saving', () => {
  const draft = { ...captureAt(source.id, 2222, 5, 2222, true, [alice]), text: ' Press ' };
  expect(buildAnnotation(draft, source, roster)).toMatchObject({ text: 'Press', recipients: [alice], startMs: 0, endMs: 2222 });
  expect(() => buildAnnotation({ ...draft, recipients: [uuid(100)] }, source, roster)).toThrow('current category');
  expect(() => buildAnnotation({ ...draft, recipients: Array.from({ length: 21 }, (_, index) => uuid(index + 20)) }, source, roster)).toThrow('up to 20');
  expect(() => buildAnnotation({ ...draft, end: '01:00:00.001' }, source, roster)).toThrow('within the recording');
  expect(() => buildAnnotation({ ...draft, end: draft.start }, source, roster)).toThrow('before the end');
  expect(() => buildAnnotation({ ...draft, text: '\0' }, source, roster)).toThrow('null characters');
  expect(() => buildAnnotation({ ...draft, text: '😀'.repeat(4001) }, source, roster)).toThrow('4,000 characters');
});

it('round-trips genuine import CSV with exact timestamps, escaped fields and Unicode', () => {
  const all = { ...annotation, id: uuid(6), recipients: 'ALL' as const, text: '=First line\r\n“Second line”' };
  const single = { ...annotation, id: uuid(7), recipients: [bea], text: 'One player' };
  const parts = studioCsv([annotation, all, single], [source]);
  expect(parts).toHaveLength(1);
  const [rowA, rowB, rowC] = parseNotesCsv(parts[0]!.csv);
  expect(rowA).toMatchObject({ recording: source.reference, startMs: 1337, endMs: 7456, players: [alice, bea], text: annotation.text, errors: [] });
  expect(rowB).toMatchObject({ audience: 'category', players: [], text: all.text, errors: [] });
  expect(rowC).toMatchObject({ players: [bea], errors: [] });
});

it('splits CSV output by row count and encoded bytes without losing note IDs', () => {
  const notes = Array.from({ length: 103 }, (_, index) => ({ ...annotation, id: uuid(10 + index) }));
  expect(studioCsv(notes, [source]).map(({ noteIds }) => noteIds.length)).toEqual([50, 50, 3]);
  const long = notes.slice(0, 8).map((note) => ({ ...note, text: '⚽'.repeat(3950) }));
  const batch = studioCsv(long, [source]);
  expect(batch).toHaveLength(4);
  expect(batch.flatMap(({ noteIds }) => noteIds)).toEqual(long.map(({ id }) => id));
  for (const part of batch) {
    expect(new TextEncoder().encode(part.csv).length).toBeLessThanOrEqual(maxCsvBytes);
    expect(parseNotesCsv(part.csv)).toHaveLength(part.noteIds.length);
    expect(part.noteIds.length).toBeLessThanOrEqual(maxImportRows);
  }
  expect(csvFilename('../U18 écrans', 1, 12)).toBe('U18-écrans-part-02-of-12.csv');
});

it('verifies bounded local file samples by content, not filename, and matches duration and size', async () => {
  const original = new Uint8Array(2_000_000);
  const signal = new AbortController().signal;
  const sample = await fingerprint(new File([original], 'start.mp4'), signal);
  expect(await fingerprint(new File([original], 'renamed.mp4'), signal)).toBe(sample);
  original[50] = 7;
  const changed = await fingerprint(new File([original], 'start.mp4'), signal);
  expect(changed).not.toBe(sample);
  const recording = { ...source, fingerprint: sample };
  expect(matchesFile(recording, { ...recording, fingerprint: changed })).toBe(false);
  expect(matchesFile(recording, { ...recording, durationMs: 25 })).toBe(false);
  expect(matchesFile(recording, { ...recording, size: 19 })).toBe(false);
});

const makeBatch = (n: number, status: ImportBatch['status'] = 'ready'): ImportBatch => ({
  id: uuid(100 + n), match: uuid(99), noteIds: [uuid(n)], csv: 'the exact CSV', mappings: [{ reference: source.reference, recording: uuid(98) }], publication: 'draft', status,
});

it('maps stable keys only to available recordings', () => {
  const recording = { id: uuid(10), importKey: 'VIDEO_001', status: 'ready' };
  const archived = { id: uuid(12), importKey: 'VIDEO_002', status: 'archived' };
  const match = { recordings: [recording, archived] } as MatchDetail;
  expect(stableMappings(['VIDEO_001','VIDEO_002','video_001','missing'], match)).toEqual({ VIDEO_001: recording.id });
});

it('persists each attempt before submission and restarts an interrupted batch with the exact payload without repeating a confirmed batch', async () => {
  const [a, b, c] = [makeBatch(1), makeBatch(2), makeBatch(3)] as [ImportBatch, ImportBatch, ImportBatch];
  const store = new Map([a,b,c].map((row) => [row.id, row]));
  const persist = async (batch: ImportBatch) => { store.set(batch.id, structuredClone(batch)); };
  const signal = new AbortController().signal;
  const submit = vi.fn(async (batch: ImportBatch) => {
    expect(store.get(batch.id)?.status).toBe('uncertain');
    if (batch.id === b.id) throw new Error('network interrupted');
    return { imported: 1, replayed: false };
  });
  await expect(deliverBatches('/matches', [a,b,c], persist, signal, submit)).rejects.toThrow('unconfirmed outcome');
  expect([...store.values()].map(({ status }) => status)).toEqual(['confirmed','uncertain','ready']);
  const recovery = vi.fn(async (batch: ImportBatch) => ({ imported: 1, replayed: batch.id === b.id }));
  await deliverBatches('/matches', [...store.values()], persist, signal, recovery);
  expect(recovery.mock.calls.map(([entry]) => entry.id)).toEqual([b.id, c.id]);
  expect(recovery.mock.calls[0]?.[0]).toMatchObject({ id: b.id, csv: b.csv, mappings: b.mappings, match: b.match });
  expect([...store.values()].every(({ status }) => status === 'confirmed')).toBe(true);
});

it('keeps authoritative rejections available for correction while holding confirmed and uncertain notes', async () => {
  const b = makeBatch(5);
  const persist = vi.fn(async () => {});
  const signal = new AbortController().signal;
  await deliverBatches('/matches', [b], persist, signal, async () => ({ valid: false, rows: [{
    row: 2, reference: source.reference, text: annotation.text, recording: null, recordingTitle: null,
    startMs: 1337, endMs: 7456, audience: 'assigned', players: [], errors: ['Use active players or ALL.', 'Recording unavailable.'],
  }] }));
  expect(persist.mock.calls.at(-1)).toEqual([expect.objectContaining({ status: 'rejected', issue: expect.stringContaining('Recording unavailable.') })]);
  const session = { ...newSession('Local'), annotations: [annotation], batches: [{ ...b, status: 'rejected' as const }] };
  expect(pendingNotes(session)).toEqual([annotation]);
  expect(openBatches({ ...session, batches: [{ ...b, status: 'uncertain' }] })).toHaveLength(1);
  expect(pendingNotes({ ...session, batches: [{ ...b, status: 'confirmed' }] })).toEqual([]);
});
