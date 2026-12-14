import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/mini';
import type { ZodMiniType } from 'zod/mini';
import { entityId } from '../../../shared/contracts/accounts';
import { csvImportInput, csvPreviewInput, deleteNotesInput, matchInput, maxCsvBytes, noteInput, noteRecordingInput, orderInput, parseTimestamp, publication, publishNotesInput, qualityPreset, recordingInput, recordingQualitiesInput, recordingTitle, restoreInput, retentionInput, timestamp, viewingFilter } from '../../../shared/contracts/matches';
import type { ImportResult, MatchDetail, MatchSummary, Note, NoteRecordingResult, Page, Player } from '../../../shared/contracts/matches';
import { authConfig } from '../accounts/routes';
import { verifySupabaseUser } from '../accounts/supabase';
import { ApiError } from '../error';
import type { AppEnv } from '../types';
import { r2Config, storageLimit } from '../video-poc/config';
import { R2VideoStore } from '../video-poc/r2';
import { VideoService } from '../video-poc/service';
import type { VideoRow } from '../video-poc/supabase';
import { exportCsv, importContent, noteColumns, parseNotesCsv } from './csv';
import { RecordingMaintenance } from './lifecycle';
import { MatchRepository, MatchUploadRepository } from './repository';

export const matchRoutes = new Hono<AppEnv>();
const base = '/teams/:teamId/categories/:categoryId/matches';
const match = `${base}/:matchId`;
const recordings = `${match}/recordings`;
const recording = `${recordings}/:recordingId`;
const recordingQuality = `${recording}/qualities/:quality`;
const notes = `${match}/notes`;
const csv = `${match}/csv`;

const titleInput = z.strictObject({ title: recordingTitle });
const confirmed = z.strictObject({ confirm: z.literal(true) });
const confirmArchive = z.strictObject({ ...confirmed.shape, version: z.iso.datetime({ offset: true }) });
const confirmRecording = z.strictObject({ confirm: z.literal(true), noteCount: z.int().check(z.minimum(0)) });

function limit(maxSize: number) {
  return bodyLimit({ maxSize, onError: () => { throw new ApiError(413, 'REQUEST_TOO_LARGE', 'The request is too large.'); } });
}
const metadataBody = limit(32_768);
// Mapping keys can repeat the CSV text in the request. Allow for JSON escaping of both.
const csvBody = limit(maxCsvBytes * 12 + 4096);

function id(value: string | undefined) {
  const parsed = entityId.safeParse(value);
  if (!parsed.success) throw new ApiError(422, 'INVALID_ID', 'Enter a valid identifier.');
  return parsed.data.toLowerCase();
}

async function input<T>(c: Context<AppEnv>, schema: ZodMiniType<T>) {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(422, 'INVALID_INPUT', 'Check the required fields and try again.');
  return parsed.data;
}

async function repository(c: Context<AppEnv>, matchId?: string): Promise<MatchRepository> {
  const config = authConfig(c);
  const actor = await verifySupabaseUser(config, c.req.header('Authorization'));
  return new MatchRepository(config, {
    p_actor: actor, p_team: id(c.req.param('teamId')), p_category: id(c.req.param('categoryId')),
    p_match: matchId === undefined ? null : id(matchId),
  });
}

const matchRepository = (c: Context<AppEnv>) => repository(c, c.req.param('matchId')!);
const recordingId = (c: Context<AppEnv>) => id(c.req.param('recordingId'));

function capacity(c: Context<AppEnv>) {
  const bytes = storageLimit(c.env, c.env.APP_ENV);
  if (!bytes) throw new ApiError(503, 'STORAGE_UNCONFIGURED', 'Check the environment storage limit.');
  return bytes;
}

function storage(c: Context<AppEnv>) {
  const config = r2Config(c.env);
  if (!config) throw new ApiError(503, 'STORAGE_UNCONFIGURED', 'Private video storage is not configured for this environment.');
  return new R2VideoStore(config, c.get('requestId'), (value) => value.startsWith('recordings/') ? value : `recordings/${value}.mp4`);
}

function upload(c: Context<AppEnv>, db: MatchRepository, title?: string, cleanup?: boolean) {
  const cap = capacity(c);
  const value = c.req.query('quality');
  return new VideoService(new MatchUploadRepository(db, cap, title, cleanup, undefined, false,
    value === undefined || cleanup ? undefined : parseQuality(value)), storage(c));
}

function parseQuality(value: string | undefined) {
  const parsed = qualityPreset.safeParse(value);
  if (!parsed.success) throw new ApiError(422, 'INVALID_QUALITY', 'Choose a supported recording quality.');
  return parsed.data;
}

function page<T extends { id: string }>(rows: T[]): Page<T> {
  const items = rows.slice(0, 50);
  return { items, next: rows.length > items.length ? items.at(-1)!.id : null };
}

matchRoutes.get('/matches/:matchId/scope', async (c) => {
  const config = authConfig(c);
  const actor = await verifySupabaseUser(config, c.req.header('Authorization'));
  return c.json(await MatchRepository.resolveScope(config, actor, id(c.req.param('matchId'))));
});

matchRoutes.get(base, async (c) => {
  const after = c.req.query('after');
  const search = c.req.query('search')?.trim() ?? '';
  if (search.length > 120) throw new ApiError(422, 'INVALID_SEARCH', 'Use 120 characters or fewer.');
  return c.json(page(await (await repository(c, after)).matches<MatchSummary[]>('list', {
    archived: c.req.query('archived') === 'true', search,
  })));
});
matchRoutes.get(`${base}/storage`, async (c) => {
  const totals = await (await repository(c)).storage();
  return c.json({ ...totals, limit: capacity(c) });
});
matchRoutes.get(`${base}/storage/breakdown`, async (c) => c.json(await (await repository(c)).breakdown()));
matchRoutes.post(base, metadataBody, async (c) => {
  const db = await repository(c);
  return c.json(await db.matches<MatchSummary>('create', await input(c, matchInput)), 201);
});
matchRoutes.get(match, async (c) => {
  const data = await (await matchRepository(c)).matches<MatchDetail>('detail');
  if (data.storage) data.storage.limit = capacity(c);
  return c.json(data);
});
matchRoutes.patch(match, metadataBody, async (c) => {
  await (await matchRepository(c)).matches('update', await input(c, matchInput));
  return c.body(null, 204);
});
matchRoutes.post(`${match}/publish`, metadataBody, async (c) => {
  const db = await matchRepository(c);
  await db.matches('publish', c.req.raw.body ? await input(c, retentionInput) : { retentionDays: null });
  return c.body(null, 204);
});
matchRoutes.post(`${match}/unpublish`, async (c) => {
  await (await matchRepository(c)).matches('unpublish');
  return c.body(null, 204);
});
matchRoutes.patch(`${match}/retention`, metadataBody, async (c) => {
  const db = await matchRepository(c);
  await db.matches('retention', await input(c, retentionInput));
  return c.body(null, 204);
});
for (const action of ['archive', 'retry', 'cancel'] as const) {
  const path = action === 'archive' ? 'archive' : action === 'retry' ? 'archive/retry' : 'restore/cancel';
  matchRoutes.post(`${match}/${path}`, metadataBody, async (c) => {
    const db = await matchRepository(c);
    let version: string | null = null;
    if (action === 'retry') await input(c, confirmed);
    else version = (await input(c, confirmArchive)).version;
    const state = await db.archive(action, version);
    if (!state.pending) return c.json({ ...state, progress: false });
    const job = new RecordingMaintenance(authConfig(c), storage(c), c.get('requestId'));
    const matchId = id(c.req.param('matchId'));
    const [next] = await job.candidates('cleanup', matchId);
    const progress = next ? await job.run(next, 'cleanup', matchId) === 'deleted' : false;
    return c.json({ ...await db.archive('retry'), progress });
  });
}
matchRoutes.delete(match, metadataBody, async (c) => {
  const db = await matchRepository(c);
  await input(c, confirmed);
  const { recordingId } = await db.matches<{ recordingId: string | null }>('delete');
  if (!recordingId) return c.body(null, 204);
  await upload(c, db, undefined, true).delete(recordingId);
  return c.json({ pending: true }, 202);
});

matchRoutes.post(recordings, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const { title, ...metadata } = await input(c, recordingInput);
  return c.json(await upload(c, db, title).start(metadata));
});
matchRoutes.post(`${recordings}/qualities`, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const { id: recording, ...metadata } = await input(c, recordingQualitiesInput);
  storage(c);
  return c.json(await db.reserveQualities(recording, { ...metadata, cap: capacity(c) }), 201);
});
matchRoutes.post(recordingQuality, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const quality = parseQuality(c.req.param('quality'));
  const file = await input(c, restoreInput);
  const service = new VideoService(new MatchUploadRepository(db, capacity(c), '', false, undefined, true, quality), storage(c));
  return c.json(await service.start({ ...file, id: recordingId(c), durationMs: 0, name: '' }));
});
matchRoutes.delete(recordingQuality, metadataBody, async (c) => {
  const db = await matchRepository(c);
  await input(c, confirmed);
  const quality = parseQuality(c.req.param('quality'));
  const service = new VideoService(new MatchUploadRepository(db, capacity(c), '', true, undefined, false, quality), storage(c));
  await service.delete(recordingId(c));
  return c.body(null, 204);
});
matchRoutes.post(`${recording}/restore`, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const original = await input(c, restoreInput);
  const cap = capacity(c);
  const service = new VideoService(new MatchUploadRepository(db, cap, '', false, undefined, true), storage(c));
  // The database copies the source metadata from the stable recording row.
  const result = await service.start({ ...original, id: recordingId(c), durationMs: 0, name: '' });
  console.info({ event: 'recording.restore', requestId: c.get('requestId'), result: result.status });
  return c.json(result);
});
matchRoutes.patch(`${recordings}/order`, metadataBody, async (c) => {
  await (await matchRepository(c)).matches('reorder', await input(c, orderInput));
  return c.body(null, 204);
});
matchRoutes.patch(recording, metadataBody, async (c) => {
  await (await matchRepository(c)).matches('rename', { id: recordingId(c), ...await input(c, titleInput) });
  return c.body(null, 204);
});
matchRoutes.delete(recording, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const { noteCount } = await input(c, confirmRecording);
  const cap = capacity(c);
  const repository = new MatchUploadRepository(db, cap, '', true, noteCount);
  const service = new VideoService(repository, storage(c));
  await service.delete(recordingId(c));
  return repository.pendingDeletion ? c.json({ pending: true }, 202) : c.body(null, 204);
});
matchRoutes.get(`${recording}/parts`, async (c) =>
  c.json(await upload(c, await matchRepository(c)).listParts(recordingId(c), c.req.query('part') === undefined ? undefined : Number(c.req.query('part')))));
matchRoutes.post(`${recording}/parts/:part`, async (c) => {
  const db = await matchRepository(c);
  const part = c.req.param('part');
  if (!/^[1-9][0-9]{0,2}$/.test(part)) throw new ApiError(422, 'INVALID_PART', 'Enter a valid part number.');
  return c.json(await upload(c, db).partUrl(recordingId(c), Number(part)));
});
matchRoutes.post(`${recording}/complete`, async (c) =>
  c.json(await upload(c, await matchRepository(c)).complete(recordingId(c))));
matchRoutes.post(`${recording}/playback`, async (c) => {
  const row = await (await matchRepository(c)).matches<VideoRow | null>('playback', { id: recordingId(c) });
  if (!row?.object_key) throw new ApiError(404, 'RECORDING_NOT_FOUND', 'No playable recording was found.');
  return c.json(await storage(c).signPlayback(row.object_key));
});

matchRoutes.post(`${recording}/share`, async (c) => {
  const db = await matchRepository(c);
  await db.requireStaff();
  const row = await db.matches<VideoRow | null>('playback', { id: recordingId(c) });
  if (!row?.object_key || row.status !== 'ready') throw new ApiError(404, 'RECORDING_NOT_FOUND', 'This recording is unavailable for sharing.');
  return c.json(await storage(c).signDownload(row.object_key));
});

matchRoutes.get(notes, async (c) => {
  const db = await matchRepository(c);
  const filter = (key: string) => c.req.query(key) ? id(c.req.query(key)) : null;
  const at = c.req.query('at');
  const time = at ? parseTimestamp(at) : null;
  if (at && time === null) throw new ApiError(422, 'INVALID_TIMESTAMP', 'Use HH:MM:SS or HH:MM:SS.mmm.');
  const state = publication.safeParse(c.req.query('publication') || undefined);
  const viewing = viewingFilter.safeParse(c.req.query('viewing') || undefined);
  const q = c.req.query('q')?.trim() || null;
  if ((c.req.query('publication') && !state.success) || (c.req.query('viewing') && !viewing.success) || (q && q.length > 120)) {
    throw new ApiError(422, 'INVALID_INPUT', 'Check the note filters and use up to 120 characters for search.');
  }
  return c.json(page(await db.analysis<Note[]>('list', {
    recording: filter('recording'), player: filter('player'), after: filter('after'), at: time,
    publication: state.success ? state.data : null, viewing: viewing.success ? viewing.data : null, q,
  })));
});

matchRoutes.post(`${notes}/publish`, metadataBody, async (c) => {
  const data = await input(c, publishNotesInput);
  return c.json(await (await matchRepository(c)).publishNotes('notes' in data ? data.notes.map((value) => value.toLowerCase()) : null));
});
matchRoutes.get(`${notes}/viewing-summary`, async (c) =>
  c.json(await (await matchRepository(c)).analysis('viewing-summary')));
matchRoutes.get(`${notes}/:noteId/recipients`, async (c) =>
  c.json(await (await matchRepository(c)).analysis('viewing-recipients', { id: id(c.req.param('noteId')) })));
matchRoutes.post(`${notes}/:noteId/viewed`, async (c) =>
  c.json(await (await matchRepository(c)).playerNote(id(c.req.param('noteId')), true)));
matchRoutes.post(`${notes}/:noteId/clip`, async (c) => {
  const { objectKey, size, startMs, endMs, asset } = await (await matchRepository(c))
    .playerNote<{ objectKey: string; size: number; startMs: number; endMs: number; asset: string }>(id(c.req.param('noteId')), false);
  return c.json({ ...(await storage(c).signPlayback(objectKey)), size, startMs, endMs, asset });
});

matchRoutes.post(`${notes}/delete-selected`, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const { notes: selected } = await input(c, deleteNotesInput);
  await db.deleteNotes(selected);
  return c.body(null, 204);
});

matchRoutes.post(`${notes}/change-recording`, metadataBody, async (c) => {
  const db = await matchRepository(c);
  const data = await input(c, noteRecordingInput);
  return c.json(await db.changeNoteRecording<NoteRecordingResult>(data.recording, data.notes));
});

for (const method of ['POST', 'PATCH'] as const) {
  const path = method === 'POST' ? notes : `${notes}/:noteId`;
  matchRoutes.on(method, path, metadataBody, async (c) => {
    const db = await matchRepository(c);
    const data = await input(c, noteInput);
    if (data.players.length > 100) throw new ApiError(422, 'INVALID_INPUT', 'Choose up to 100 players or use the category-wide audience.');
    const result = await db.analysis<{ id?: string; errors: string[] }>('save', {
      ...data, players: data.players.map((player) => player.toLowerCase()), id: method === 'PATCH' ? id(c.req.param('noteId')) : null,
    });
    if (result.errors.length) throw new ApiError(422, 'INVALID_NOTE', result.errors.join(' '));
    return c.json({ id: result.id }, method === 'POST' ? 201 : 200);
  });
}
matchRoutes.delete(`${notes}/:noteId`, async (c) => {
  await (await matchRepository(c)).analysis('delete', { id: id(c.req.param('noteId')) });
  return c.body(null, 204);
});
matchRoutes.get(`${match}/players`, async (c) => c.json(await (await matchRepository(c)).analysis<Player[]>('players')));

async function digest(csv: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(csv));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

matchRoutes.post(`${csv}/preview`, csvBody, async (c) => {
  const db = await matchRepository(c);
  const { csv, mappings } = await input(c, csvPreviewInput);
  return c.json(await db.analysis<ImportResult>('preview', { rows: parseNotesCsv(csv, mappings) }));
});
matchRoutes.post(`${csv}/import`, csvBody, async (c) => {
  const db = await matchRepository(c);
  const { csv, importId, mappings = [], publication } = await input(c, csvImportInput);
  const rows = parseNotesCsv(csv, mappings);
  const result = await db.analysis<ImportResult>('import', { importId, rows, ...(publication && { publication }), sha256: await digest(importContent(csv, mappings)) });
  return c.json(result);
});

matchRoutes.get(`${csv}/:kind`, async (c) => {
  const db = await matchRepository(c);
  const kind = c.req.param('kind');
  const data = await db.matches<MatchDetail>('detail');
  if (!data.storage) throw new ApiError(403, 'MATCH_SCOPE_REQUIRED', 'Match CSV files are available to staff.');
  let body: string;
  if (kind === 'roster') {
    const players = await db.analysis<Player[]>('players');
    body = exportCsv(['Display Name', 'Username', 'Membership ID'], players.map((p) => [p.name, p.username ?? '', p.id]));
  } else if (kind === 'recordings') {
    body = exportCsv(['Video', 'Title', 'Duration'], data.recordings.map((r) => [r.importKey, r.title, timestamp(r.durationMs)]));
  } else if (kind === 'template') {
    body = exportCsv(noteColumns, [[data.recordings.find((item) => item.status === 'ready')?.importKey ?? 'First Half', '00:00:00', '00:00:01', 'ALL', 'Example feedback']]);
  } else return c.notFound();
  return c.body(`\uFEFF${body}`, 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${kind}.csv"`,
  });
});
