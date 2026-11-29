import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseNotesCsv } from '../../backend/src/matches/csv';

const db = new PGlite();
const id = (n: number) => `ab123456-4321-4000-8000-${String(n).padStart(12, '0')}`;
const [admin, coach, first, second, outsider, team, otherTeam, category, otherCategory, awayCategory,
  adminM, coachM, firstM, secondM, outsiderM] = Array.from({ length: 15 }, (_, index) => id(index + 1)) as [
  string, string, string, string, string, string, string, string, string, string, string, string, string, string, string,
];
const sha256 = 'a'.repeat(64);
const metadata = { opponent: 'Rovers', date: '2026-11-29', competition: null, result: null, venue: 'home' };
const migrationDirs = ['migrations', 'dev-only/migrations'];

async function sql<T = unknown>(query: string, ...params: unknown[]) {
  return (await db.query<{ value: T }>(query, params)).rows[0]!.value;
}

beforeAll(async () => {
  await db.exec('create schema auth; create table auth.users (id uuid primary key, email text, encrypted_password text); create role anon; create role authenticated; create role service_role bypassrls;');
  const migrations = (await Promise.all(migrationDirs.map(async (dir) => {
    const root = new URL(`../../supabase/${dir}/`, import.meta.url);
    return (await readdir(root)).map((file) => ({ file, url: new URL(file, root) }));
  }))).flat().sort((a, b) => a.file.localeCompare(b.file));
  for (const migration of migrations) await db.exec(await readFile(migration.url, 'utf8'));
  await db.query('insert into auth.users (id,email) select u, u::text || \'@example.test\' from unnest($1::uuid[]) u',
    [[admin, coach, first, second, outsider]]);
  await db.query('insert into profiles(user_id,display_name) select u, n from unnest($1::uuid[], $2::text[]) as a(u,n)',
    [[admin, coach, first, second, outsider], ['Admin', 'Coach', 'First Player', 'Second Player', 'Outside Player']]);
  await db.query("insert into teams(id,name) values ($1,'Club'),($2,'Away Club')", [team, otherTeam]);
  await db.query(`insert into team_memberships(id,team_id,user_id,role) values
    ($1,$6,$8,'admin'),($2,$6,$9,'coach'),($3,$6,$10,'player'),($4,$6,$11,'player'),($5,$7,$12,'player')`,
    [adminM, coachM, firstM, secondM, outsiderM, team, otherTeam, admin, coach, first, second, outsider]);
  await db.query("insert into categories(id,team_id,name) values ($1,$4,'First'),($2,$4,'Other'),($3,$5,'Away')",
    [category, otherCategory, awayCategory, team, otherTeam]);
  await db.query('insert into category_memberships(team_id,category_id,membership_id) values ($1,$2,$4),($1,$2,$5),($1,$2,$6),($1,$3,$6),($7,$8,$9)',
    [team, category, otherCategory, coachM, firstM, secondM, otherTeam, awayCategory, outsiderM]);
}, 25_000);
afterAll(() => db.close());

function matches<T>(actor: string, match: string | null, action: string, data: object = {}, scope = category, club = team) {
  return sql<T>('select app_matches($1,$2,$3,$4,$5,$6) as value', actor, club, scope, match, action, data);
}
function uploads<T>(match: string, recording: string, action: string, data: object = {}, actor = coach) {
  return sql<T>('select app_match_upload($1,$2,$3,$4,$5,$6,$7) as value', actor, team, category, match, recording, action, data);
}
function analysis<T>(actor: string, match: string, action: string, data: object = {}) {
  return sql<T>('select app_match_analysis($1,$2,$3,$4,$5,$6) as value', actor, team, category, match, action, data);
}
type Upload = { status: string; busy_until: string | null };
const reserve = (name: string, size: number, cap = 100) => ({ name, title: name, cap, size, durationMs: 5000, sha256 });
const state = (row: Upload) => ({ previous: row.status, lease: row.busy_until });
const totals = () => sql('select app_storage_totals() as value');
async function makeMatch() { return (await matches<{ id: string }>(coach, null, 'create', metadata)).id; }
async function available(match: string, recording: string, row: Upload, providerId: string) {
  const uploading = await uploads<Upload>(match, recording, 'change', { ...state(row), status: 'uploading', upload_id: providerId });
  const completing = await uploads<Upload>(match, recording, 'claim', { ...state(uploading), status: 'completing' });
  expect(completing.status).toBe('completing');
  expect(await uploads(match, recording, 'claim', { ...state(completing), status: 'deleting' })).toBeNull();
  return uploads<Upload>(match, recording, 'change', { ...state(completing), status: 'ready' });
}

it('scopes CRUD to allowed categories and roles', async () => {
  const match = await makeMatch();
  await expect(matches(coach, null, 'list', {}, otherCategory)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(matches(admin, null, 'list', {}, awayCategory, otherTeam)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(matches(admin, match, 'detail', {}, otherCategory)).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  await expect(matches(first, null, 'create', metadata)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(matches(first, match, 'detail')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  expect(await matches(first, null, 'list')).toEqual([]);
  await matches(admin, match, 'update', { ...metadata, opponent: 'Town' });
  expect(await matches(coach, match, 'detail')).toMatchObject({ opponent: 'Town', recordings: [], status: 'draft' });
  await expect(matches(coach, match, 'publish')).rejects.toMatchObject({ message: 'MATCH_INCOMPLETE' });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: null });
  await expect(matches(coach, match, 'detail')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
});

it('accounts for both upload paths, preserves recording identities and hides incomplete matches', async () => {
  const [match, another] = await Promise.all([makeMatch(), makeMatch()]);
  const rec = id(21);
  const next = id(22);
  const lab = id(23);
  expect(await sql('select video_poc_reserve($1,$2,$3,\'lab.mp4\',25,5000,$4,100) as value', lab, team, admin, sha256)).toMatchObject({ result: 'created' });
  const outcomes = await Promise.all([uploads<{ result: string; row: Upload }>(match, rec, 'reserve', reserve('first.mp4', 50)),
    uploads<{ result: string }>(another, id(24), 'reserve', reserve('over.mp4', 50))]);
  const created = outcomes[0].result === 'created';
  expect(outcomes.map((result) => result.result).sort()).toEqual(['created', 'quota']);
  if (!created) {
    const contender = await uploads<Upload>(another, id(24), 'get');
    await uploads(another, id(24), 'remove', state(contender));
  }
  const firstUpload = created ? outcomes[0] : await uploads<{ row: Upload }>(match, rec, 'reserve', reserve('first.mp4', 50));
  expect(await uploads(match, rec, 'reserve', reserve('first.mp4', 50))).toMatchObject({ result: 'existing' });
  expect(await totals()).toEqual({ used: 0, reserved: 75 });
  expect(await sql('select video_poc_reserve($1,$2,$3,\'large.mp4\',26,5000,$4,100) as value', id(25), team, admin, sha256)).toEqual({ result: 'quota' });
  const secondUpload = await uploads<{ row: Upload }>(match, next, 'reserve', reserve('second.mp4', 25));
  await expect(uploads(match, next, 'get', {}, first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect((await available(match, rec, firstUpload.row, 'one')).status).toBe('ready');
  expect(await totals()).toEqual({ used: 50, reserved: 50 });
  await expect(matches(coach, match, 'publish')).rejects.toMatchObject({ message: 'MATCH_INCOMPLETE' });
  expect((await available(match, next, secondUpload.row, 'two')).status).toBe('ready');
  expect(await totals()).toEqual({ used: 75, reserved: 25 });
  const detail = await matches<{ recordings: { id: string; importKey: string }[] }>(coach, match, 'detail');
  const key = detail.recordings[0]!.importKey;
  await matches(coach, match, 'rename', { id: rec, title: 'New title' });
  await matches(coach, match, 'reorder', { ids: [next, rec] });
  expect(await matches(coach, match, 'detail')).toMatchObject({ recordings: [{ id: next, order: 0 },
    { id: rec, order: 1, title: 'New title', importKey: key }] });
  await matches(coach, match, 'publish');
  expect(await matches(first, match, 'playback', { id: rec })).toMatchObject({ object_key: `recordings/${rec}.mp4` });
  expect(await matches(first, match, 'detail')).not.toHaveProperty('storage');
  expect(await matches(first, match, 'detail')).toMatchObject({ recordings: [{ id: next }, { id: rec }] });
  await expect(uploads(match, id(31), 'reserve', reserve('late.mp4', 1))).rejects.toMatchObject({ message: 'DRAFT_REQUIRED' });
  await matches(coach, match, 'unpublish');
  await expect(matches(first, match, 'playback', { id: rec })).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });

  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: next });
  const ready = await uploads<Upload>(match, next, 'get', { cleanup: true });
  const cleanup = await uploads<Upload>(match, next, 'claim', { ...state(ready), status: 'deleting' });
  expect(await totals()).toEqual({ used: 75, reserved: 25 });
  const retry = await uploads<Upload>(match, next, 'change', { ...state(cleanup), busy_until: null });
  expect(retry).toMatchObject({ status: 'deleting', busy_until: null });
  expect(await uploads(match, next, 'remove', state(cleanup))).toBeNull();
  const reclaimed = await uploads<Upload>(match, next, 'claim', { ...state(retry), status: 'deleting' });
  expect(await uploads(match, next, 'remove', state(reclaimed))).toEqual({ removed: true });
  expect(await totals()).toEqual({ used: 50, reserved: 25 });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: rec });
});

it('validates CSV again, commits atomically, deduplicates retries and scopes note CRUD and reads', async () => {
  const match = await makeMatch();
  const rec = id(40);
  const { row } = await uploads<{ row: Upload }>(match, rec, 'reserve', reserve('analysis.mp4', 10, 1000));
  await available(match, rec, row, 'analysis-upload');
  const detail = await matches<{ recordings: { importKey: string }[] }>(coach, match, 'detail');
  const key = detail.recordings[0]!.importKey;
  const csv = `\uFEFFVideo,Start,End,Players,Note\r\n${key},00:00:00.125,00:00:01,${firstM};${secondM},"Press, then\r\nrecover"\r\n${key},00:00:01,00:00:03,ALL,Team shape`;
  const rows = parseNotesCsv(csv);
  expect(await analysis(coach, match, 'preview', { rows })).toMatchObject({ valid: true, rows: [
    { startMs: 125, endMs: 1000, players: [{ id: firstM, name: 'First Player' }, { id: secondM }], text: 'Press, then\r\nrecover' },
    { audience: 'category', players: [] },
  ] });
  await db.query('update category_memberships set active = false where category_id = $1 and membership_id = $2', [category, secondM]);
  const batch = { rows, importId: id(41), sha256 };
  expect(await analysis(coach, match, 'import', batch)).toMatchObject({ valid: false });
  expect(await analysis(coach, match, 'list')).toEqual([]);
  await db.query('update category_memberships set active = true where category_id = $1 and membership_id = $2', [category, secondM]);
  expect(await analysis(coach, match, 'import', batch)).toEqual({ imported: 2, replayed: false });
  expect(await analysis(coach, match, 'import', batch)).toEqual({ imported: 2, replayed: true });
  await expect(analysis(coach, match, 'import', { ...batch, sha256: 'b'.repeat(64) })).rejects.toMatchObject({ message: 'IMPORT_ID_REUSED' });
  await expect(analysis(first, match, 'list')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  await matches(coach, match, 'publish');
  const input = { recording: rec, startMs: 2000, endMs: 3000, audience: 'assigned', players: [firstM], text: 'Private channel' };
  expect(await analysis(coach, match, 'save', { ...input, players: [outsiderM] })).toMatchObject({ errors: [expect.stringContaining('active player')] });
  expect(await analysis(coach, match, 'save', { ...input, endMs: 9000 })).toMatchObject({ errors: [expect.stringContaining('duration')] });
  const note = await analysis<{ id: string }>(coach, match, 'save', input);
  expect(await analysis(first, match, 'list', { at: 2500 })).toEqual(expect.arrayContaining([{ ...input, id: note.id, players: [] }]));
  expect(await analysis<{ id: string }[]>(second, match, 'list')).toHaveLength(2);
  await expect(analysis(first, match, 'save', input)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(analysis(outsider, match, 'list')).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await analysis(coach, match, 'save', { ...input, id: note.id, audience: 'category', players: [], text: 'New wording' });
  expect(await analysis(second, match, 'list')).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'New wording' })]));
  await analysis(coach, match, 'delete', { id: note.id });
  expect(await analysis<{ id: string }[]>(first, match, 'list')).toHaveLength(2);
  await matches(coach, match, 'unpublish');
  const ready = await uploads<Upload>(match, rec, 'get');
  await expect(uploads(match, rec, 'claim', { ...state(ready), status: 'deleting', noteCount: 0 }))
    .rejects.toMatchObject({ message: 'RECORDING_NOTES_CHANGED' });
  const cleanup = await uploads<Upload>(match, rec, 'claim', { ...state(ready), status: 'deleting', noteCount: 2 });
  await uploads(match, rec, 'remove', state(cleanup));
  expect(await analysis(coach, match, 'list')).toEqual([]);
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: null });
  await db.exec('set role authenticated');
  try {
    await expect(matches(coach, null, 'list')).rejects.toMatchObject({ code: '42501' });
    await expect(db.query('select * from match_imports')).rejects.toMatchObject({ code: '42501' });
  } finally { await db.exec('reset role'); }
});
