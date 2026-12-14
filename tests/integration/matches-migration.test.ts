import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import app from '../../backend/src';
import { partBytes } from '../../shared/contracts/video-poc';
import type { ImportPreview, Note } from '../../shared/contracts/matches';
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
let legacy: { note: string; recording: string; createdAt: string; match: string };

async function sql<T = unknown>(query: string, ...params: unknown[]) {
  return (await db.query<{ value: T }>(query, params)).rows[0]!.value;
}

beforeAll(async () => {
  await db.exec('create schema auth; create table auth.users (id uuid primary key, email text, encrypted_password text); create role anon; create role authenticated; create role service_role bypassrls;');
  const migrations = (await Promise.all(migrationDirs.map(async (dir) => {
    const root = new URL(`../../supabase/${dir}/`, import.meta.url);
    return (await readdir(root)).map((file) => ({ file, url: new URL(file, root) }));
  }))).flat().sort((a, b) => a.file.localeCompare(b.file));
  const phase9 = '20261130006000';
  for (const migration of migrations.filter(({ file }) => file < phase9)) await db.exec(await readFile(migration.url, 'utf8'));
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
  const match = await makeMatch();
  const recording = id(990);
  await readyRecording(match, recording, 5000, 'Legacy recording');
  const { id: note } = await analysis<{ id: string }>(coach, match, 'save', {
    recording, startMs: 100, endMs: 200, audience: 'assigned', players: [firstM], text: 'Legacy note',
  });
  const createdAt = await sql<string>('select to_jsonb(created_at) as value from notes where id=$1', note);
  await matches(coach, match, 'publish');
  legacy = { match, note, recording, createdAt };
  for (const migration of migrations.filter(({ file }) => file >= phase9)) await db.exec(await readFile(migration.url, 'utf8'));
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

it('preserves legacy note publication, assignments, timestamps and IDs through migration', async () => {
  const { match, note, recording, createdAt } = legacy;
  expect(await analysis(coach, match, 'list')).toMatchObject([{ id: note, recording, startMs: 100, endMs: 200,
    text: 'Legacy note', publication: 'published', creator: null, publisher: null, publishedAt: null, createdAt,
    players: [{ id: firstM }], viewing: { viewed: 0, total: 1 } }]);
  expect(await analysis(first, match, 'list')).toMatchObject([{ id: note, publication: 'published' }]);
  expect(await analysis(second, match, 'list')).toEqual([]);
  await db.query('delete from note_assignments where note_id=$1', [note]);
  await db.query('delete from notes where id=$1', [note]);
  await db.query('delete from upload_sessions where asset_id in (select id from recording_assets where recording_id=$1)', [recording]);
  await db.query('delete from recording_assets where recording_id=$1', [recording]);
  await db.query('delete from recordings where id=$1', [recording]);
  await db.query('delete from matches where id=$1', [match]);
});

it('scopes Members search and atomically manages multiple category assignments', async () => {
  const youth = id(989);
  await db.query("insert into categories(id,team_id,name) values ($1,$2,'Youth')", [youth, team]);
  const directory = (actor: string, search: string, scope: string | null = null, unassigned = false) =>
    sql('select app_members_directory($1,$2,$3,\'player\',$4,null,null,$5) as value', actor, team, search, scope, unassigned);
  const change = (actor: string, target: string, add: string[], remove: string[] = []) =>
    sql('select app_change_member_categories($1,$2,$3,$4,$5) as value', actor, team, target, add, remove);
  try {
    expect(await directory(admin, 'second')).toMatchObject([{ id: secondM, categoryIds: [category, otherCategory] }]);
    expect(await directory(coach, 'second')).toMatchObject([{ id: secondM, categoryIds: [category] }]);
    expect(await directory(coach, 'Outside')).toEqual([]);
    await expect(directory(coach, '', otherCategory)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(directory(coach, '', null, true)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(directory(first, '')).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(change(coach, firstM, [youth], [category])).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    expect(await directory(admin, 'first')).toMatchObject([{ id: firstM, categoryIds: [category] }]);
    await change(admin, firstM, [otherCategory, youth], [category]);
    expect(await directory(coach, 'first')).toEqual([]);
    expect(await directory(admin, 'first', youth)).toMatchObject([{ id: firstM, categoryIds: [otherCategory, youth] }]);
    await change(admin, firstM, [], [otherCategory, youth]);
    expect(await directory(admin, '', null, true)).toMatchObject([{ id: firstM, categoryIds: [], active: true }]);
    await expect(change(coach, adminM, [category])).rejects.toMatchObject({ message: 'COACH_MANAGEMENT_REQUIRED' });
    await expect(change(admin, outsiderM, [category])).rejects.toMatchObject({ message: 'MEMBER_NOT_FOUND' });
  } finally {
    await change(admin, firstM, [category]);
    await db.query('delete from category_memberships where category_id=$1 or (category_id=$2 and membership_id=$3)', [youth, otherCategory, firstM]);
    await db.query('delete from categories where id=$1', [youth]);
  }
});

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

it('shares only the current ready object with scoped staff for exactly seven days', async () => {
  const match = await makeMatch();
  const recording = id(991);
  await readyRecording(match, recording, 5000, 'Share fixture');
  const restoredKey = `recordings/${id(992)}.mp4`;
  await db.query('update public.recording_assets set object_key = $1 where recording_id = $2', [restoredKey, recording]);
  await matches(coach, match, 'publish');
  const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
    SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET_NAME: 'fixture-bucket',
    R2_ACCESS_KEY_ID: 'fixture-access', R2_SECRET_ACCESS_KEY: 'fixture-secret' } as const;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/auth/v1/user') {
      const token = new Headers(init.headers).get('Authorization')!.split('.')[1]!;
      return Response.json({ id: JSON.parse(Buffer.from(token, 'base64url').toString()).sub });
    }
    const args = JSON.parse(String(init.body));
    try {
      if (url.pathname.endsWith('/app_match_role')) return Response.json(await sql('select app_match_role($1,$2,$3,$4) as value',
        args.p_actor, args.p_team, args.p_category, args.p_write));
      expect(url.pathname).toBe('/rest/v1/rpc/app_matches');
      return Response.json(await matches(args.p_actor, args.p_match, args.p_action, args.p_data, args.p_category, args.p_team));
    } catch (cause) {
      const failure = cause as { code?: string; message: string };
      if (!failure.code?.startsWith('PT')) throw cause;
      return Response.json({ message: failure.message }, { status: Number(failure.code.slice(2)) });
    }
  });
  const share = (actor = coach, group = category, target = recording, action = 'share') => {
    const claim = { sub: actor, iss: `${env.SUPABASE_URL}/auth/v1`, aud: 'authenticated', exp: Date.now() / 1000 + 600 };
    return app.request(`/api/v1/teams/${team}/categories/${group}/matches/${match}/recordings/${target}/${action}`, {
      method: 'POST', headers: { Authorization: `Bearer a.${Buffer.from(JSON.stringify(claim)).toString('base64url')}.b` },
    }, env);
  };
  try {
    for (const actor of [coach, admin]) {
      const response = await share(actor);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      const grant = await response.json() as { url: string; expiresIn: number; expiresAt: string };
      const signed = new URL(grant.url);
      expect(signed.pathname).toBe(`/fixture-bucket/${restoredKey}`);
      expect(signed.searchParams.get('X-Amz-Expires')).toBe('604800');
      expect(grant.expiresIn).toBe(604800);
      expect(Date.parse(grant.expiresAt) - Date.now()).toBeGreaterThan(604798000);
    }
    const playback = await share(first, category, recording, 'playback');
    expect(await playback.json()).toMatchObject({ expiresIn: 1800 });
    expect((await share(first)).status).toBe(403);
    expect((await share(coach, otherCategory)).status).toBe(403);
    expect((await share(coach, category, id(993))).status).toBe(404);
    await db.query('update public.recordings set deleting = true where id = $1', [recording]);
    expect((await share()).status).toBe(404);
    await db.query('update public.recordings set deleting = false where id = $1', [recording]);
    await db.query("update public.matches set published_at = now() - interval '8 days', expires_at = now() - interval '1 day' where id = $1", [match]);
    expect((await share()).status).toBe(404);
    await db.query("update public.matches set status = 'archived', expires_at = null, published_at = null where id = $1", [match]);
    expect((await share()).status).toBe(404);
  } finally {
    vi.unstubAllGlobals();
    await db.query('delete from upload_sessions where asset_id in (select id from recording_assets where recording_id = $1)', [recording]);
    await db.query('delete from recording_assets where recording_id = $1', [recording]);
    await db.query('delete from recordings where id = $1', [recording]);
    await db.query('delete from matches where id = $1', [match]);
  }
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
  expect(await totals()).toEqual({ used: 0, reserved: 75, cleanup: 0 });
  expect(await sql('select video_poc_reserve($1,$2,$3,\'large.mp4\',26,5000,$4,100) as value', id(25), team, admin, sha256)).toEqual({ result: 'quota' });
  const secondUpload = await uploads<{ row: Upload }>(match, next, 'reserve', reserve('second.mp4', 25));
  await expect(uploads(match, next, 'get', {}, first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect((await available(match, rec, firstUpload.row, 'one')).status).toBe('ready');
  expect(await totals()).toEqual({ used: 50, reserved: 50, cleanup: 0 });
  await expect(matches(coach, match, 'publish')).rejects.toMatchObject({ message: 'MATCH_INCOMPLETE' });
  expect((await available(match, next, secondUpload.row, 'two')).status).toBe('ready');
  expect(await totals()).toEqual({ used: 75, reserved: 25, cleanup: 0 });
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
  expect(await totals()).toEqual({ used: 0, reserved: 25, cleanup: 75 });
  const retry = await uploads<Upload>(match, next, 'change', { ...state(cleanup), busy_until: null });
  expect(retry).toMatchObject({ status: 'deleting', busy_until: null });
  expect(await uploads(match, next, 'remove', state(cleanup))).toBeNull();
  const reclaimed = await uploads<Upload>(match, next, 'claim', { ...state(retry), status: 'deleting' });
  expect(await uploads(match, next, 'remove', state(reclaimed))).toEqual({ removed: true });
  expect(await totals()).toEqual({ used: 0, reserved: 25, cleanup: 50 });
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
  const batch = { rows, importId: id(41), sha256, publication: 'published' };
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
  const note = await analysis<{ id: string }>(coach, match, 'save', { ...input, publication: 'published' });
  expect(await analysis(first, match, 'list', { at: 2500 })).toEqual(expect.arrayContaining([expect.objectContaining({ ...input, id: note.id, players: [], publication: 'published' })]));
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

async function readyRecording(match: string, recording: string, durationMs: number, title: string) {
  const { row } = await uploads<{ row: Upload }>(match, recording, 'reserve', { ...reserve('GOPR0012.mp4', 10, 1000), durationMs, title });
  await available(match, recording, row, `part-${recording}`);
}

it('validates reference mappings and mapping-aware import retries through the match API', async () => {
  const match = await makeMatch();
  const otherMatch = await makeMatch();
  const full = id(60);
  const short = id(61);
  const foreign = id(62);
  const pending = id(63);
  await readyRecording(match, full, 5000, 'First Half');
  await readyRecording(match, short, 1500, 'First Half');
  await readyRecording(otherMatch, foreign, 8000, 'Full match');
  await uploads(match, pending, 'reserve', reserve('pending.mp4', 10, 1000));
  const stable = short.replaceAll('-', '').toUpperCase();
  const csv = `Video,Start,End,Players,Note
"Camera 1, غرب",00:00:00,00:00:03,${firstM},Long note
"Camera 1, غرب",00:00:00,00:00:01,ALL,Shared angle
First Half,00:00:00,00:00:01,ALL,Same title on two recordings
GOPR0012.mp4,00:00:00,00:00:01,ALL,Same filename on two recordings
${stable},00:00:00,00:00:01,ALL,Existing stable key`;
  const mappings = [
    { reference: 'Camera 1, غرب', recording: full },
    { reference: 'First Half', recording: short },
    { reference: 'GOPR0012.mp4', recording: full },
  ];

  const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
    SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key' };
  vi.stubGlobal('fetch', vi.fn(async (input: URL, init: RequestInit) => {
    if (input.pathname === '/auth/v1/user') {
      const payload = new Headers(init.headers).get('authorization')?.split('.')[1];
      return Response.json({ id: JSON.parse(Buffer.from(payload!, 'base64url').toString()).sub });
    }
    expect(input.pathname).toBe('/rest/v1/rpc/app_match_analysis');
    const { p_actor, p_team, p_category, p_match, p_action, p_data } = JSON.parse(String(init.body));
    expect({ p_team, p_category, p_match }).toEqual({ p_team: team, p_category: category, p_match: match });
    try { return Response.json(await analysis(p_actor, p_match, p_action, p_data)); }
    catch (cause) {
      const error = cause as Error & { code: string };
      return Response.json({ message: error.message }, { status: Number(error.code.slice(2)) || 500 });
    }
  }));
  function request(action: string, data: object, actor = coach) {
    const claims = { sub: actor, iss: `${env.SUPABASE_URL}/auth/v1`, aud: 'authenticated', exp: Date.now() / 1000 + 600 };
    return app.request(`/api/v1/teams/${team}/categories/${category}/matches/${match}/csv/${action}`, {
      method: 'POST', headers: { Authorization: `Bearer a.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.b`,
        'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }, env);
  }

  try {
    const unresolved = await (await request('preview', { csv })).json() as ImportPreview;
    expect(unresolved.valid).toBe(false);
    expect(unresolved.rows.map((row) => row.recording)).toEqual([null, null, null, null, short]);
    expect(unresolved.rows[2]?.errors[0]).toContain('Choose an available recording');
    expect((await request('preview', { csv, mappings: [...mappings, mappings[0]] })).status).toBe(422);
    expect((await request('preview', { csv, mappings: [{ reference: 'Absent', recording: full }] })).status).toBe(422);
    expect((await request('preview', { csv, mappings }, first)).status).toBe(403);
    expect((await request('import', { csv, mappings, importId: id(64) }, outsider)).status).toBe(403);

    const valid = await (await request('preview', { csv, mappings })).json() as ImportPreview;
    expect(valid.valid).toBe(true);
    expect(valid.rows.map((row) => row.recording)).toEqual([full, full, short, full, short]);
    expect(valid.rows.every((row) => row.recordingTitle === 'First Half')).toBe(true);
    const override = { reference: stable, recording: full };
    const preview = await (await request('preview', { csv, mappings: [...mappings, override] })).json() as ImportPreview;
    expect(preview.rows.at(-1)?.recording).toBe(full);

    const importId = id(64);
    for (const target of [short, foreign, pending]) {
      const invalid = await (await request('import', { csv, importId,
        mappings: [{ ...mappings[0], recording: target }, ...mappings.slice(1)] })).json() as ImportPreview;
      expect(invalid.valid).toBe(false);
      expect(invalid.rows[0]?.errors[0]).toContain(target === short ? 'ends after' : 'Choose an available recording');
      expect(await analysis(coach, match, 'list')).toEqual([]);
    }
    expect(await (await request('import', { csv, importId, mappings })).json()).toEqual({ imported: 5, replayed: false });
    expect(await analysis(coach, match, 'list', { publication: 'draft' })).toHaveLength(5);
    expect((await request('import', { csv, importId, mappings, publication: 'published' })).status).toBe(409);
    expect(await (await request('import', { csv, importId, mappings: [...mappings].reverse() })).json()).toEqual({ imported: 5, replayed: true });
    expect((await request('import', { csv, importId, mappings: [...mappings, override] })).status).toBe(409);
    const notes = await analysis<Note[]>(coach, match, 'list');
    expect(notes).toHaveLength(5);
    expect(notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ recording: full, text: 'Long note', players: [{ id: firstM, name: 'First Player' }] }),
      expect.objectContaining({ recording: short, text: 'Existing stable key', audience: 'category' }),
    ]));
  } finally { vi.unstubAllGlobals(); }
});

it('atomically moves notes while preserving timelines, historical assignments and player visibility', async () => {
  const [match, otherMatch] = await Promise.all([makeMatch(), makeMatch()]);
  const source = id(70);
  const short = id(71);
  const next = id(72);
  const foreign = id(73);
  await readyRecording(match, source, 6000, 'Original');
  await readyRecording(match, short, 1500, 'Short');
  await readyRecording(match, next, 6000, 'Alternate');
  await readyRecording(otherMatch, foreign, 6000, 'Other match');
  const assigned = { recording: source, startMs: 1000, endMs: 3000, audience: 'assigned', players: [firstM, secondM], text: 'Personal feedback' };
  const shared = { recording: source, startMs: 200, endMs: 500, audience: 'category', players: [], text: 'Team feedback' };
  const a = await analysis<{ id: string }>(coach, match, 'save', { ...assigned, publication: 'published' });
  const b = await analysis<{ id: string }>(coach, match, 'save', { ...shared, publication: 'published' });
  const c = await analysis<{ id: string }>(coach, otherMatch, 'save', { ...shared, recording: foreign });
  await matches(coach, match, 'publish');
  await db.query('update category_memberships set active = false where category_id = $1 and membership_id = $2', [category, secondM]);
  const before = await analysis<Note[]>(coach, match, 'list');
  const move = (recording: string, notes = [a.id, b.id], actor = coach, scope = category, club = team) =>
    sql('select app_move_match_notes($1,$2,$3,$4,$5,$6) as value', actor, club, scope, match, recording, notes);

  expect(await move(short)).toEqual({ conflicts: [{ id: a.id, endMs: 3000 }], durationMs: 1500 });
  await expect(move(foreign)).rejects.toMatchObject({ message: 'RECORDING_UNAVAILABLE' });
  await expect(move(next, [a.id, c.id])).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await expect(move(next, [a.id, b.id], first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(move(next, [a.id, b.id], coach, otherCategory)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(move(next, [a.id, b.id], outsider, awayCategory, otherTeam)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect(await analysis(coach, match, 'list')).toEqual(before);

  expect(await move(next)).toEqual({ moved: 2 });
  expect(await analysis(coach, match, 'list', { recording: next })).toEqual(before.map((note) => ({ ...note, recording: next })));
  expect(await analysis(first, match, 'list')).toEqual(before.map((note) => expect.objectContaining({
    id: note.id, publication: 'published', recording: next, players: [], publisher: 'Coach', viewedAt: null,
  })));
  await expect(analysis(second, match, 'list')).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect(await move(next)).toEqual({ moved: 0 });

  expect(await analysis(coach, match, 'save', { ...assigned, id: a.id, recording: short })).toMatchObject({ errors: [expect.stringContaining('duration')] });
  expect(await analysis(coach, match, 'save', { ...assigned, id: a.id })).toMatchObject({ id: a.id, errors: [] });
  const current = await analysis<Note[]>(coach, match, 'list');
  expect(current.find((note) => note.id === a.id)).toEqual(before.find((note) => note.id === a.id));
  await db.query('update category_memberships set active = true where category_id = $1 and membership_id = $2', [category, secondM]);

  await db.exec('set role authenticated');
  try { await expect(move(next)).rejects.toMatchObject({ code: '42501' }); }
  finally { await db.exec('reset role'); }
});

it('collaborates on drafts, publishes atomically and records only first views for eligible recipients', async () => {
  const match = await makeMatch();
  const recording = id(920);
  await readyRecording(match, recording, 5000, 'Collaboration');
  const input = { recording, startMs: 100, endMs: 1500, audience: 'assigned', players: [firstM], text: 'Watch the press' };
  const { id: assigned } = await analysis<{ id: string }>(coach, match, 'save', input);
  const { id: categoryNote } = await analysis<{ id: string }>(coach, match, 'save', { ...input, startMs: 200, audience: 'category', players: [], text: 'Category press' });
  const publish = (ids: string[] | null, actor = admin) =>
    sql('select app_publish_match_notes($1,$2,$3,$4,$5) as value', actor, team, category, match, ids);
  const playerAction = (actor: string, note: string, view = true) =>
    sql('select app_player_note_action($1,$2,$3,$4,$5,$6) as value', actor, team, category, match, note, view);
  await analysis(admin, match, 'save', { ...input, id: assigned, text: 'Review the press' });
  expect(await analysis(admin, match, 'list', { publication: 'draft', player: firstM, q: 'press', recording })).toMatchObject([
    { id: assigned, publication: 'draft', creator: 'Coach', publisher: null, viewing: null },
    { id: categoryNote, publication: 'draft' },
  ]);
  expect(await analysis(admin, match, 'list', { publication: 'draft', viewing: 'none' })).toEqual([]);
  await expect(publish([assigned], first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(publish([assigned, id(999)])).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  expect(await analysis(admin, match, 'list', { publication: 'published' })).toEqual([]);
  await db.query('update category_memberships set active=false where category_id=$1 and membership_id=$2', [category, firstM]);
  await expect(publish([assigned, categoryNote])).rejects.toMatchObject({ message: 'NOTE_PUBLICATION_INVALID' });
  expect(await analysis(admin, match, 'list', { publication: 'published' })).toEqual([]);
  await db.query('update category_memberships set active=true where category_id=$1 and membership_id=$2', [category, firstM]);
  expect(await publish([assigned])).toEqual({ published: 1 });
  expect(await publish([assigned], coach)).toEqual({ published: 0 });
  await expect(playerAction(first, assigned, false)).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await matches(coach, match, 'publish');
  expect(await analysis(first, match, 'list')).toMatchObject([{ id: assigned, publisher: 'Admin', viewedAt: null }]);
  await expect(playerAction(first, categoryNote)).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await expect(playerAction(second, assigned)).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await expect(playerAction(coach, assigned)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect(await playerAction(first, assigned, false)).toMatchObject({ size: 10, startMs: 100, endMs: 1500, asset: expect.any(String) });
  expect(await sql('select count(*)::int as value from note_views where note_id=$1', assigned)).toBe(0);
  const firstView = await playerAction(first, assigned);
  expect(firstView).toMatchObject({ viewedAt: expect.any(String) });
  expect(await playerAction(first, assigned)).toEqual(firstView);
  expect(await Promise.all([publish(null), publish([categoryNote], coach)])).toEqual([{ published: 1 }, { published: 0 }]);
  await playerAction(second, categoryNote);
  expect(await analysis(coach, match, 'list', { player: firstM, viewing: 'viewed', q: 'review', publication: 'published' }))
    .toMatchObject([{ id: assigned, viewing: { personal: true, viewed: 1, total: 1 } }]);
  expect(await analysis(coach, match, 'list', { player: firstM, viewing: 'unviewed' })).toMatchObject([{ id: categoryNote }]);
  expect(await analysis(coach, match, 'list', { viewing: 'partial' })).toMatchObject([{ id: categoryNote }]);
  expect(await analysis(coach, match, 'viewing-summary')).toMatchObject([{ id: firstM, viewed: 1, total: 2 }, { id: secondM, viewed: 1, total: 1 }]);
  expect(await analysis(admin, match, 'viewing-recipients', { id: categoryNote })).toMatchObject([{ id: firstM, viewedAt: null }, { id: secondM, viewedAt: expect.any(String) }]);
  await expect(analysis(first, match, 'viewing-recipients', { id: categoryNote })).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await analysis(coach, match, 'save', { ...input, id: assigned, publication: 'draft', text: 'Edited by the coach' });
  expect(await analysis(first, match, 'list')).toMatchObject([{ id: assigned, publication: 'published', publisher: 'Admin', ...firstView as object }, { id: categoryNote }]);
  await db.query('update category_memberships set active=false where category_id=$1 and membership_id=$2', [category, secondM]);
  expect(await analysis(coach, match, 'list', { viewing: 'none' })).toMatchObject([{ id: categoryNote, viewing: { viewed: 0, total: 1 } }]);
  await db.query('update category_memberships set active=true where category_id=$1 and membership_id=$2', [category, secondM]);
  expect(await analysis(coach, match, 'list', { viewing: 'partial' })).toMatchObject([{ id: categoryNote, viewing: { viewed: 1, total: 2 } }]);
  await matches(coach, match, 'unpublish');
  await expect(playerAction(first, assigned)).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await analysis(coach, match, 'delete', { id: assigned });
  expect(await sql('select count(*)::int as value from note_views where note_id=$1', assigned)).toBe(0);
});

it('atomically deletes only selected notes and assignments from authorized draft and published matches', async () => {
  const [match, other] = await Promise.all([makeMatch(), makeMatch()]);
  const recording = id(80);
  const otherRecording = id(81);
  await readyRecording(match, recording, 8000, 'Full');
  await readyRecording(other, otherRecording, 8000, 'Other');
  const data = { recording, startMs: 0, endMs: 2000, audience: 'assigned', players: [firstM], text: 'Review the press' };
  const firstNote = await analysis<{ id: string }>(coach, match, 'save', data);
  const secondNote = await analysis<{ id: string }>(coach, match, 'save', { ...data, text: 'Team shape', audience: 'category', players: [] });
  const kept = await analysis<{ id: string }>(coach, match, 'save', { ...data, text: 'Keep this note', publication: 'published' });
  const elsewhere = await analysis<{ id: string }>(coach, other, 'save', { ...data, recording: otherRecording });
  const remove = (notes: string[], actor = coach, scope = category, target = match) =>
    sql('select app_delete_match_notes($1,$2,$3,$4,$5) as value', actor, team, scope, target, notes);

  await expect(remove([firstNote.id, elsewhere.id])).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await expect(remove([firstNote.id, id(99)])).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await expect(remove([firstNote.id, firstNote.id])).rejects.toMatchObject({ message: 'NOTE_NOT_FOUND' });
  await expect(remove([firstNote.id], first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(remove([firstNote.id], coach, otherCategory)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect(await analysis(coach, match, 'list')).toHaveLength(3);
  expect(await sql('select count(*)::int as value from note_assignments where note_id = $1', firstNote.id)).toBe(1);

  await remove([elsewhere.id], coach, category, other);
  await matches(coach, match, 'publish');
  await remove([firstNote.id, secondNote.id], admin);
  expect(await analysis(first, match, 'list')).toMatchObject([{ id: kept.id, recording, text: 'Keep this note' }]);
  expect(await analysis(second, match, 'list')).toEqual([]);
  expect(await matches(first, match, 'detail')).toMatchObject({ status: 'published', recordings: [{ id: recording }] });
  expect(await sql('select count(*)::int as value from note_assignments where note_id = $1', firstNote.id)).toBe(0);
});

function finishAsset(asset: string, token: string, result: string) {
  return sql('select app_finish_asset($1,$2,$3) as value', asset, token, result);
}
function claimAsset(asset: string, kind: 'cleanup' | 'verify', match: string | null = null) {
  return sql<{ id: string; token: string; key: string; recover: boolean; pending: boolean } | null>(
    'select app_claim_asset($1,$2,$3) as value', asset, kind, match);
}
function candidates(kind: string, match: string | null = null) {
  return sql<string[]>('select app_asset_candidates($1,$2) as value', kind, match);
}
async function archive(match: string, action = 'archive', actor = coach, scope = category, club = team, version?: string) {
  const revision = version ?? (await matches<{ version: string }>(actor, match, 'detail', {}, scope, club)).version;
  return sql('select app_archive_match($1,$2,$3,$4,$5,$6) as value', actor, club, scope, match, action, revision);
}

it('archives all generations safely, retains analysis and allows exact-file restoration before explicit republication', async () => {
  const match = await makeMatch();
  const rec = id(90);
  const other = id(91);
  await readyRecording(match, rec, 6000, 'First half');
  await readyRecording(match, other, 6000, 'Second half');
  const input = { recording: rec, startMs: 1000, endMs: 2000, audience: 'assigned', players: [firstM], text: 'Watch the press' };
  const note = await analysis<{ id: string }>(coach, match, 'save', { ...input, publication: 'published' });
  await matches(coach, match, 'publish');
  const view = await sql('select app_player_note_action($1,$2,$3,$4,$5,true) as value', first, team, category, match, note.id);
  expect(await matches(first, match, 'detail')).toMatchObject({ expiresAt: null, status: 'published' });
  const before = await totals() as { used: number; cleanup: number };
  await expect(archive(match, 'archive', first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(archive(match, 'archive', coach, otherCategory)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(archive(match, 'archive', admin, awayCategory, otherTeam)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect(await archive(match)).toEqual({ pending: true });
  expect(await archive(match)).toEqual({ pending: true });
  await expect(matches(first, match, 'detail')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  await expect(analysis(first, match, 'list')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  expect(await matches(coach, match, 'detail')).toMatchObject({ archiving: true, status: 'archived' });
  expect(await totals()).toMatchObject({ used: before.used - 20, cleanup: before.cleanup + 20 });
  expect(await matches(coach, null, 'list', { archived: true, search: 'rovers' })).toEqual(expect.arrayContaining([expect.objectContaining({ id: match })]));
  expect(await matches(coach, null, 'list', { archived: true, search: 'does not exist' })).toEqual([]);

  const asset = await sql<string>("select id as value from recording_assets where recording_id=$1 and status='available'", rec);
  const [firstClaim, secondClaim] = await Promise.all([claimAsset(asset, 'cleanup', match), claimAsset(asset, 'cleanup', match)]);
  const job = (firstClaim ?? secondClaim)!;
  expect([firstClaim, secondClaim].filter(Boolean)).toHaveLength(1);
  expect(job.key).toBe(`recordings/${rec}.mp4`);
  await finishAsset(asset, job.token, 'retry');
  expect(await totals()).toMatchObject({ cleanup: before.cleanup + 20 });
  expect(await finishAsset(asset, job.token, 'deleted')).toBeNull();
  // A coach retry can run before the next scheduled backoff.
  const retry = (await claimAsset(asset, 'cleanup', match))!;
  await finishAsset(asset, retry.token, 'deleted');
  expect(await totals()).toMatchObject({ cleanup: before.cleanup + 10 });
  for (const pending of await candidates('cleanup', match)) {
    const remaining = (await claimAsset(pending, 'cleanup', match))!;
    await finishAsset(pending, remaining.token, 'deleted');
  }
  expect(await matches(coach, match, 'detail')).toMatchObject({ archiving: false, recordings: [{ id: rec, status: 'archived' }, { id: other, status: 'archived' }] });
  const notes = await analysis<Note[]>(coach, match, 'list');
  expect(notes).toMatchObject([{ id: note.id, recording: rec, players: [{ id: firstM }] }]);
  await analysis(coach, match, 'save', { ...input, id: note.id, text: 'Keep the center closed' });

  const original = { restore: true, size: 10, sha256, name: 'renamed.mp4', cap: 1000 };
  const preservedVersion = (await matches<{ version: string }>(coach, match, 'detail')).version;
  await expect(uploads(match, rec, 'reserve', { ...original, sha256: 'b'.repeat(64) })).rejects.toMatchObject({ message: 'RESTORE_FILE_MISMATCH' });
  await expect(uploads(match, rec, 'reserve', { ...original, size: 11 })).rejects.toMatchObject({ message: 'RESTORE_FILE_MISMATCH' });
  const created = await uploads<{ result: string; row: Upload & { object_key: string } }>(match, rec, 'reserve', original);
  expect(created.result).toBe('created');
  expect(created.row.object_key).not.toBe(job.key);
  expect(await uploads(match, rec, 'reserve', original)).toMatchObject({ result: 'existing', row: { object_key: created.row.object_key } });
  await available(match, rec, created.row, 'restored-first');
  await expect(matches(coach, match, 'publish', { retentionDays: 7 })).rejects.toMatchObject({ message: 'MATCH_INCOMPLETE' });
  expect(await archive(match, 'cancel', coach, category, team, preservedVersion)).toEqual({ pending: true });
  const cancelled = (await candidates('cleanup', match))[0]!;
  const cancelJob = (await claimAsset(cancelled, 'cleanup', match))!;
  await finishAsset(cancelled, cancelJob.token, 'deleted');
  const restoredAgain = await uploads<{ row: Upload & { object_key: string } }>(match, rec, 'reserve', original);
  expect(restoredAgain.row.object_key).not.toBe(created.row.object_key);
  await expect(archive(match, 'cancel', coach, category, team, preservedVersion)).rejects.toMatchObject({ message: 'MATCH_LIFECYCLE_CHANGED' });
  expect(await finishAsset(cancelled, cancelJob.token, 'deleted')).toBeNull();
  await available(match, rec, restoredAgain.row, 'restored-again');
  const second = await uploads<{ row: Upload }>(match, other, 'reserve', original);
  await available(match, other, second.row, 'restored-second');
  await expect(matches(first, match, 'detail')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  await matches(coach, match, 'publish', { retentionDays: 7 });
  expect(await matches(first, match, 'detail')).toMatchObject({ status: 'published', recordings: [{ id: rec }, { id: other }] });
  expect(await analysis(first, match, 'list')).toMatchObject([{ id: note.id, recording: rec, text: 'Keep the center closed', players: [], ...view as object }]);
  const breakdown = await sql('select app_storage_breakdown($1,$2,$3) as value', coach, team, category);
  expect(breakdown).toMatchObject({ categories: [{ id: category }], matches: expect.arrayContaining([expect.objectContaining({ id: match, bytes: 20 })]) });
  await expect(sql('select app_storage_breakdown($1,$2,$3) as value', first, team, category)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
});

it('applies retention before scheduled cleanup and reconciles expired and missing generations', async () => {
  const [match, abandoned] = await Promise.all([makeMatch(), makeMatch()]);
  const rec = id(92);
  const interrupted = id(93);
  await readyRecording(match, rec, 5000, 'Full');
  await matches(coach, match, 'publish', { retentionDays: 14 });
  expect(await matches(first, match, 'detail')).toMatchObject({ expiresAt: expect.any(String) });
  await matches(coach, match, 'retention', { retentionDays: null });
  expect(await matches(first, match, 'detail')).toMatchObject({ expiresAt: null });
  await matches(coach, match, 'retention', { retentionDays: 30 });
  await db.query("update matches set published_at = now() - interval '8 days', expires_at = now() - interval '1 day' where id = $1", [match]);
  await expect(matches(first, match, 'playback', { id: rec })).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  await expect(analysis(first, match, 'list')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  expect(await matches<Note[]>(first, null, 'list')).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: match })]));
  await expect(matches(coach, match, 'retention', { retentionDays: 30 })).rejects.toMatchObject({ message: 'MATCH_EXPIRED' });
  const expiring = await sql<string>('select id as value from recording_assets where recording_id = $1', rec);
  expect(await claimAsset(expiring, 'verify')).toBeNull();
  expect(await sql('select app_retention_tick() as value')).toBe(1);
  expect(await sql('select app_retention_tick() as value')).toBe(0);
  const [parentAsset] = await candidates('cleanup', match);
  const archived = (await claimAsset(parentAsset!, 'cleanup', match))!;
  await finishAsset(archived.id, archived.token, 'deleted');
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: rec });
  const old = await uploads<Upload>(match, rec, 'get', { cleanup: true });
  const claim = await uploads<Upload>(match, rec, 'claim', { ...state(old), status: 'deleting' });
  await uploads(match, rec, 'remove', state(claim));
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: null });

  const started = await uploads<{ row: Upload }>(abandoned, interrupted, 'reserve', reserve('abandoned.mp4', 10, 1000));
  const uploading = await uploads<Upload>(abandoned, interrupted, 'change', { ...state(started.row), status: 'uploading', upload_id: 'interrupted-phase6' });
  await uploads(abandoned, interrupted, 'claim', { ...state(uploading), status: 'completing' });
  await db.query(`update upload_sessions set created_at = now() - interval '2 days', expires_at = now() - interval '1 day', busy_until = null
    where provider_upload_id = 'interrupted-phase6'`);
  const stale = (await candidates('cleanup')).find(Boolean)!;
  const recovering = (await claimAsset(stale, 'cleanup'))!;
  expect(recovering).toMatchObject({ recover: true, pending: true, key: `recordings/${interrupted}.mp4` });
  await finishAsset(stale, recovering.token, 'recovered');
  expect(await uploads(abandoned, interrupted, 'get')).toMatchObject({ status: 'ready' });
  await matches(coach, abandoned, 'publish');
  // Move this generation to the front of the bounded verification queue.
  await db.query("update recording_assets set verify_after = now() - interval '30 days' where id = $1", [stale]);
  expect(await candidates('verify')).toEqual([stale]);
  const verify = (await claimAsset(stale, 'verify'))!;
  const before = await totals() as { used: number; cleanup: number };
  await finishAsset(stale, verify.token, 'unavailable');
  await expect(matches(first, abandoned, 'detail')).rejects.toMatchObject({ message: 'MATCH_NOT_FOUND' });
  expect(await totals()).toMatchObject({ used: before.used - 10, cleanup: before.cleanup + 10 });
  expect(await matches(coach, abandoned, 'detail')).toMatchObject({ status: 'archived', cleanupPending: true });

  const expiredMatch = await makeMatch();
  const unfinished = id(94);
  const pending = await uploads<{ row: Upload }>(expiredMatch, unfinished, 'reserve', reserve('unfinished.mp4', 10, 1000));
  await uploads(expiredMatch, unfinished, 'change', { ...state(pending.row), status: 'uploading', upload_id: 'abandoned-phase6' });
  await db.query(`update upload_sessions set created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
    where provider_upload_id = 'abandoned-phase6'`);
  const expiredAsset = await sql<string>('select id as value from recording_assets where recording_id=$1', unfinished);
  expect(await candidates('cleanup')).toContain(expiredAsset);
  const abort = (await claimAsset(expiredAsset, 'cleanup'))!;
  expect(abort).toMatchObject({ pending: true, recover: false, uploadId: 'abandoned-phase6' });
  const onHold = await totals() as { cleanup: number };
  await finishAsset(expiredAsset, abort.token, 'deleted');
  expect(await totals()).toMatchObject({ cleanup: onHold.cleanup - 10 });
  expect(await uploads(expiredMatch, unfinished, 'get')).toMatchObject({ status: 'archived', object_key: null });
});

it('allows removing the last empty category with assignments while preserving team identities and match dependencies', async () => {
  const removable = id(170);
  const occupied = id(171);
  await db.query("insert into categories(id,team_id,name) values ($1,$3,'Removable'),($2,$3,'Occupied')", [removable, occupied, team]);
  await db.query('insert into category_memberships(team_id,category_id,membership_id) values ($1,$2,$3),($1,$2,$4)',
    [team, removable, coachM, firstM]);
  const removal = (actor: string, target: string, remove: boolean, name: string | null = null) =>
    sql('select app_category_removal($1,$2,$3,$4,$5) as value', actor, team, target, remove, name);
  await expect(removal(coach, removable, true, 'Removable')).rejects.toMatchObject({ message: 'COACH_MANAGEMENT_REQUIRED' });
  expect(await removal(admin, removable, false)).toEqual({ players: 1, coaches: 1, matches: 0, pendingUploads: 0, pendingCleanup: 0 });
  await expect(removal(admin, removable, true, 'Old name')).rejects.toMatchObject({ message: 'CATEGORY_CHANGED' });
  expect(await removal(admin, removable, true, 'Removable')).toMatchObject({ matches: 0 });
  expect(await sql('select count(*)::int as value from team_memberships where id in ($1,$2)', firstM, coachM)).toBe(2);
  expect(await sql('select count(*)::int as value from category_memberships where category_id = $1 and membership_id = $2', category, firstM)).toBe(1);
  await expect(matches(admin, null, 'create', metadata, removable)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  const { id: occupiedMatch } = await matches<{ id: string }>(admin, null, 'create', metadata, occupied);
  await expect(removal(admin, occupied, true, 'Occupied')).rejects.toMatchObject({ message: 'CATEGORY_HAS_MATCHES' });
  await db.query("update matches set status='archived' where id=$1", [occupiedMatch]);
  await expect(removal(admin, occupied, true, 'Occupied')).rejects.toMatchObject({ message: 'CATEGORY_HAS_MATCHES' });

  const last = id(172);
  const separateTeam = id(173);
  await db.query("insert into teams(id,name) values ($1,'Separate club')", [separateTeam]);
  await db.query("insert into team_memberships(team_id,user_id,role) values ($1,$2,'admin')", [separateTeam, admin]);
  await db.query("insert into categories(id,team_id,name) values ($1,$2,'Last')", [last, separateTeam]);
  expect(await sql('select app_category_removal($1,$2,$3,true,$4) as value', admin, separateTeam, last, 'Last')).toMatchObject({ matches: 0 });
  expect(await sql('select count(*)::int as value from categories where team_id=$1', separateTeam)).toBe(0);
});

it('renews a permanent upload only for new provider parts and fences cleanup across days', async () => {
  const match = await makeMatch();
  const rec = id(180);
  const { row } = await uploads<{ row: Upload }>(match, rec, 'reserve', reserve('overnight.mp4', 140 * 1024 * 1024, 500_000_000));
  await uploads(match, rec, 'change', { ...state(row), status: 'uploading', upload_id: 'overnight' });
  const asset = await sql<string>('select id as value from recording_assets where recording_id = $1', rec);
  await db.query("update upload_sessions set created_at = now() - interval '4 days', expires_at = now() - interval '3 days' where asset_id = $1", [asset]);
  const activity = (sign: boolean, parts: { number: number; modified: string }[] = []) =>
    sql<string | null>('select app_match_part_activity($1,$2,$3,$4,$5,$6,$7,$8) as value',
      coach, team, category, match, rec, asset, sign, JSON.stringify(parts));
  const when = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
  const firstPart = await activity(false, [{ number: 1, modified: when(-71) }]);
  const secondPart = await activity(false, [{ number: 2, modified: when(-47) }]);
  const thirdPart = await activity(false, [{ number: 3, modified: when(-23) }]);
  expect(Date.parse(secondPart!)).toBeGreaterThan(Date.parse(firstPart!));
  expect(Date.parse(thirdPart!)).toBeGreaterThan(Date.now());
  expect(await activity(false, [{ number: 3, modified: when(0) }])).toStrictEqual(thirdPart);
  expect(await activity(false)).toStrictEqual(thirdPart);
  expect(await activity(true)).toStrictEqual(thirdPart);
  await db.query("update upload_sessions set expires_at = now() - interval '1 minute' where asset_id = $1", [asset]);
  expect(await activity(true)).toBeNull();
  expect(await claimAsset(asset!, 'cleanup')).toBeNull();
  expect(await candidates('cleanup')).not.toContain(asset);
  expect((await sql<{ reserved: number }>('select app_storage_totals() as value')).reserved).toBeGreaterThanOrEqual(140 * 1024 * 1024);
  await db.query("update upload_sessions set part_until = now() - interval '1 minute' where asset_id = $1", [asset]);
  const claimed = await claimAsset(asset!, 'cleanup');
  expect(claimed).toMatchObject({ id: asset, checkProgress: true });
  expect(await sql('select app_reconcile_asset_progress($1,$2,$3) as value', asset, claimed?.token,
    JSON.stringify([{ number: 4, modified: when(-1) }]))).toBe(true);
  expect(Date.parse((await activity(false))!)).toBeGreaterThan(Date.now() + 22 * 3600_000);
  expect(await candidates('cleanup')).not.toContain(asset);
  await db.query("update upload_sessions set expires_at=now()-interval '1 minute' where asset_id=$1", [asset]);
  const abandoned = await claimAsset(asset!, 'cleanup');
  expect(abandoned).toMatchObject({ id: asset, checkProgress: true });
  expect(await sql('select app_reconcile_asset_progress($1,$2,$3) as value', asset, abandoned?.token,
    JSON.stringify([{ number: 4, modified: when(0) }]))).toBe(false);
  const held = await sql<{ cleanup: number }>('select app_storage_totals() as value');
  await finishAsset(asset!, abandoned!.token, 'deleted');
  expect(await totals()).toMatchObject({ cleanup: held.cleanup - 140 * 1024 * 1024 });
});

it('serializes overlapping match part confirmations and completes in numerical order', async () => {
  const match = await makeMatch();
  const rec = id(185);
  const size = 2 * partBytes + 1024;
  const { row } = await uploads<{ row: Upload & { asset_id: string } }>(match, rec, 'reserve', reserve('parallel.mp4', size, 900_000_000));
  const asset = row.asset_id;
  await uploads(match, rec, 'change', { ...state(row), status: 'uploading', upload_id: 'parallel-upload' });
  await db.query("update upload_sessions set created_at = now() - interval '3 hours', expires_at = now() + interval '2 hours' where asset_id=$1", [asset]);

  const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
    SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET_NAME: 'fixture-bucket',
    R2_ACCESS_KEY_ID: 'fixture-access', R2_SECRET_ACCESS_KEY: 'fixture-secret' } as const;
  const claim = { sub: coach, iss: `${env.SUPABASE_URL}/auth/v1`, aud: 'authenticated', exp: Date.now() / 1000 + 600 };
  const headers = { Authorization: `Bearer a.${Buffer.from(JSON.stringify(claim)).toString('base64url')}.b` };
  const base = `/api/v1/teams/${team}/categories/${category}/matches/${match}/recordings/${rec}`;
  const pending = new Map<number, (response: Response) => void>();
  let completeBody = '';
  const recent = new Date(Date.now() - 3600_000).toISOString();
  const earlier = new Date(Date.parse(recent) - 3600_000).toISOString();
  const part = (number: number) => `<Part><PartNumber>${number}</PartNumber><Size>${number === 3 ? 1024 : partBytes}</Size><ETag>"abcd${number}"</ETag><LastModified>${number === 2 ? recent : earlier}</LastModified></Part>`;
  const parts = (...numbers: number[]) => new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${numbers.map(part).join('')}</ListPartsResult>`);
  vi.stubGlobal('fetch', vi.fn(async (input: URL | Request, init?: RequestInit) => {
    if (input instanceof Request) {
      const url = new URL(input.url);
      expect(url.pathname).toBe(`/fixture-bucket/recordings/${rec}.mp4`);
      if (input.method === 'HEAD') return completeBody
        ? new Response(null, { headers: { 'Content-Length': String(size), 'Content-Type': 'video/mp4' } })
        : new Response(null, { status: 404 });
      if (input.method === 'POST') {
        completeBody = await input.text();
        return new Response('<CompleteMultipartUploadResult><ETag>abcd</ETag></CompleteMultipartUploadResult>');
      }
      if (!url.searchParams.has('part-number-marker')) return parts(3, 1, 2);
      const number = Number(url.searchParams.get('part-number-marker')) + 1;
      expect(url.searchParams.get('max-parts')).toBe('1');
      return new Promise<Response>((resolve) => pending.set(number, resolve));
    }
    if (input.pathname === '/auth/v1/user') return Response.json({ id: coach });
    const { p_actor, p_team, p_category, p_match, p_recording, p_asset, p_sign, p_parts, p_action, p_data } = JSON.parse(String(init?.body));
    expect({ p_actor, p_team, p_category, p_match, p_recording }).toEqual({ p_actor: coach, p_team: team, p_category: category, p_match: match, p_recording: rec });
    if (input.pathname === '/rest/v1/rpc/app_match_upload') return Response.json(await uploads(match, rec, p_action, p_data));
    expect(input.pathname).toBe('/rest/v1/rpc/app_match_part_activity');
    return Response.json(await sql('select app_match_part_activity($1,$2,$3,$4,$5,$6,$7,$8) as value',
      p_actor, p_team, p_category, p_match, p_recording, p_asset, p_sign, JSON.stringify(p_parts)));
  }));

  type Progress = { confirmed: number[]; deadline: string; lease: string };
  const session = () => sql<Progress>(`select jsonb_build_object('confirmed',confirmed_parts,'deadline',expires_at,'lease',part_until)
    as value from upload_sessions where asset_id=$1`, asset);
  const request = (path: string, method = 'GET') => app.request(base + path, { headers, method }, env);
  try {
    const before = await session();
    expect((await Promise.all([1, 2, 3].map((number) => request(`/parts/${number}`, 'POST')))).every((response) => response.ok)).toBe(true);
    const signed = await session();
    expect(signed.deadline).toBe(before.deadline);
    expect(Date.parse(signed.lease)).toBeGreaterThan(Date.now() + 2 * 3600_000);
    const lookup = [1, 2, 3].map((number) => request(`/parts?part=${number}`));
    await vi.waitFor(() => expect(pending.size).toBe(3));
    pending.get(2)!(parts(2));
    expect(await (await lookup[1]!).json()).toEqual({ completed: [2] });
    pending.get(3)!(parts(3));
    pending.get(1)!(parts(1));
    expect(await (await lookup[2]!).json()).toEqual({ completed: [3] });
    expect(await (await lookup[0]!).json()).toEqual({ completed: [1] });
    const merged = await session();
    expect(merged.confirmed).toEqual([1, 2, 3]);
    expect(Date.parse(merged.deadline)).toBe(Date.parse(recent) + 24 * 3600_000);
    expect(merged.lease).toBe(signed.lease);
    await db.query("update upload_sessions set expires_at = now() - interval '1 minute' where asset_id=$1", [asset]);
    expect(await claimAsset(asset, 'cleanup')).toBeNull();
    await db.query('update upload_sessions set expires_at=$2 where asset_id=$1', [asset, merged.deadline]);
    const complete = await request('/complete', 'POST');
    expect(complete.status).toBe(200);
    expect(await complete.json()).toMatchObject({ status: 'ready', size });
    expect(completeBody).toBe('<CompleteMultipartUpload>' + [1, 2, 3].map((number) =>
      `<Part><PartNumber>${number}</PartNumber><ETag>"abcd${number}"</ETag></Part>`).join('') + '</CompleteMultipartUpload>');
  } finally {
    for (const [number, resolve] of pending) resolve(parts(number));
    vi.unstubAllGlobals();
    await db.query('delete from upload_sessions where asset_id=$1', [asset]);
    await db.query('delete from recording_assets where id=$1', [asset]);
    await db.query('delete from recordings where id=$1', [rec]);
    await db.query('delete from matches where id=$1', [match]);
  }
});

it('renews restoration and DEV lab uploads using the same inactivity policy', async () => {
  const match = await makeMatch();
  const rec = id(190);
  await readyRecording(match, rec, 1000, 'Restorable');
  await matches(coach, match, 'publish');
  await archive(match);
  const [old] = await candidates('cleanup', match);
  const done = await claimAsset(old!, 'cleanup', match);
  await finishAsset(old!, done!.token, 'deleted');
  const initial = await uploads<{ row: Upload & { asset_id: string } }>(match, rec, 'reserve',
    { ...reserve('original.mp4', 10, 1000), restore: true });
  await uploads(match, rec, 'change', { ...state(initial.row), status: 'uploading', upload_id: 'restoration-overnight' });
  await db.query("update upload_sessions set created_at=now()-interval '3 days', expires_at=now()-interval '2 days' where asset_id=$1", [initial.row.asset_id]);
  const recent = new Date(Date.now() - 60_000).toISOString();
  const parts = JSON.stringify([{ number: 1, modified: recent }]);
  const activity = () => sql<string>('select app_match_part_activity($1,$2,$3,$4,$5,$6,false,$7) as value',
    coach, team, category, match, rec, initial.row.asset_id, parts);
  expect(Date.parse((await activity())!)).toBeGreaterThan(Date.now());
  expect(await matches(coach, match, 'detail')).toMatchObject({ status: 'archived', recordings: [{ id: rec, restoration: true }] });

  const lab = id(191);
  expect(await sql("select video_poc_reserve($1,$2,$3,'overnight.mp4',10,1000,$4,1000) as value", lab, team, admin, sha256))
    .toMatchObject({ result: 'created' });
  await db.query("update video_poc_recordings set status='uploading', upload_id='lab-overnight', busy_until=null, expires_at=now()-interval '1 hour' where id=$1", [lab]);
  const labActivity = (mode: string, data: string, lease: string | null = null, upload = 'lab-overnight') =>
    sql<{ expires_at: string; busy_until: string } | null>('select video_poc_part_activity($1,$2,$3,$4,$5,$6,$7) as value', lab, team, admin, mode, data, lease, upload);
  expect(await labActivity('progress', parts, null, 'discarded-generation')).toBeNull();
  const lease = await labActivity('expire', '[]');
  expect(lease?.busy_until).toBeTruthy();
  expect(await labActivity('progress', parts)).toBeNull();
  const renewed = await labActivity('reconcile', parts, lease!.busy_until);
  expect(Date.parse(renewed!.expires_at)).toBeGreaterThan(Date.now());
  expect((await labActivity('progress', parts))?.expires_at).toBe(renewed?.expires_at);
  expect((await labActivity('sign', '[]'))?.expires_at).toBe(renewed?.expires_at);
  await db.query("update video_poc_recordings set expires_at=now()-interval '1 minute' where id=$1", [lab]);
  expect(await labActivity('expire', '[]')).toBeNull();
  await db.query("update video_poc_recordings set part_until=now()-interval '1 minute' where id=$1", [lab]);
  const abandoned = await labActivity('expire', '[]');
  expect(abandoned).not.toBeNull();
  expect(await labActivity('reconcile', parts, abandoned!.busy_until)).toBeNull();
});

it('reserves qualities atomically and keeps one logical timeline through failures, playback, archive and restoration', async () => {
  const match = await makeMatch();
  const rec = id(992);
  const otherMatch = await makeMatch();
  const nextRecording = id(993);
  const before = await totals() as { used: number; reserved: number; cleanup: number };
  const floor = before.used + before.reserved + before.cleanup;
  const low = { quality: '720-low', name: 'half-720.mp4', size: 30, sha256: 'c'.repeat(64), width: 1280, height: 720, bitrate: 1_500_000 };
  const balanced = { quality: '1080-balanced', name: 'half-balanced.mp4', size: 70, sha256: 'b'.repeat(64), width: 1920, height: 1080, bitrate: 4_000_000 };
  const high = { quality: '1080-high', name: 'half-high.mp4', size: 90, sha256: 'd'.repeat(64), width: 1920, height: 1080, bitrate: 5_000_000 };
  const createBatch = (cap: number, actor = coach, scope = category, targetMatch = match, recording = rec) =>
    sql('select app_reserve_recording_qualities($1,$2,$3,$4,$5,$6) as value', actor, team, scope, targetMatch, recording,
      { cap, durationMs: 5000, title: 'First half', files: [low, balanced, high] });
  await expect(createBatch(floor + 190, first)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(createBatch(floor + 190, coach, otherCategory)).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(createBatch(floor + 189)).rejects.toMatchObject({ message: 'QUOTA_EXCEEDED' });
  expect(await matches(coach, match, 'detail')).toMatchObject({ qualityUploads: true, recordings: [] });
  expect(await totals()).toEqual(before);
  expect(await createBatch(floor + 190)).toEqual({ id: rec });
  expect(await createBatch(floor + 190)).toEqual({ id: rec });
  await expect(createBatch(floor + 190, admin, category, otherMatch, nextRecording)).rejects.toMatchObject({ message: 'QUOTA_EXCEEDED' });
  expect(await totals()).toMatchObject({ used: before.used, reserved: before.reserved + 190 });

  type Physical = Upload & { asset_id: string; object_key: string; size_bytes: number };
  const selectQuality = (quality: string) => uploads<Physical>(match, rec, 'get', { quality });
  const start = (file: typeof low, digest = file.sha256) => uploads<{ result: string; row: Physical }>(match, rec, 'reserve', {
    quality: file.quality, sha256: digest, size: file.size, cap: floor + 190, restore: true,
  });
  const transition = (file: typeof low, row: Physical, action: string, changes: object = {}) => uploads<Physical>(
    match, rec, action, { quality: file.quality, asset: row.asset_id, ...state(row), ...changes },
  );
  const complete = async (file: typeof low, row: Physical) => {
    const active = await transition(file, row, 'change', { status: 'uploading', upload_id: row.asset_id });
    const completing = await transition(file, active, 'claim', { status: 'completing' });
    return transition(file, completing, 'change', { status: 'ready' });
  };
  await expect(uploads(match, rec, 'get')).rejects.toMatchObject({ message: 'RECORDING_NOT_FOUND' });
  const lowStart = await start(low);
  expect(lowStart).toMatchObject({ result: 'created', row: { status: 'starting', size_bytes: low.size } });
  expect(await start(low)).toMatchObject({ result: 'existing' });
  const lowReady = await complete(low, lowStart.row);
  expect(await matches(coach, match, 'playback', { id: rec })).toMatchObject({ object_key: lowReady.object_key, size_bytes: low.size });
  await expect(start(balanced, sha256)).rejects.toMatchObject({ message: 'RESTORE_FILE_MISMATCH' });
  const rejected = (await start(balanced)).row;
  expect(await transition(balanced, rejected, 'remove')).toMatchObject({ removed: true });
  expect(await totals()).toMatchObject({ used: before.used + 30, reserved: before.reserved + 90 });
  expect(await selectQuality(low.quality)).toMatchObject({ status: 'ready', asset_id: lowReady.asset_id });
  const retry = (await start(balanced)).row;
  expect(retry.object_key).not.toBe(rejected.object_key);
  const balancedReady = await complete(balanced, retry);
  const highStart = (await start(high)).row;
  const highReady = await complete(high, highStart);
  expect(await matches(coach, match, 'detail')).toMatchObject({ recordings: [{
    id: rec, durationMs: 5000, qualities: [{ quality: high.quality, primary: true },
      { quality: balanced.quality, primary: false }, { quality: low.quality, primary: false }],
  }] });
  const note = await analysis<{ id: string }>(coach, match, 'save', {
    recording: rec, startMs: 1000, endMs: 3000, audience: 'category', players: [], text: 'Same logical timeline',
  });
  await sql('select app_publish_match_notes($1,$2,$3,$4,$5) as value', coach, team, category, match, [note.id]);
  await matches(coach, match, 'publish');
  const clip = () => sql('select app_player_note_action($1,$2,$3,$4,$5,false) as value', first, team, category, match, note.id);
  expect(await clip()).toMatchObject({ objectKey: highReady.object_key, size: high.size, startMs: 1000, endMs: 3000 });
  expect(await matches(first, match, 'detail')).toMatchObject({ recordings: [{ id: rec }] });
  expect(JSON.stringify(await matches(first, match, 'detail'))).not.toContain('qualities');
  await db.query("update recording_assets set verify_after=now() - interval '1 day' where id=$1", [highReady.asset_id]);
  const verify = (await claimAsset(highReady.asset_id, 'verify'))!;
  await finishAsset(verify.id, verify.token, 'unavailable');
  expect(await clip()).toMatchObject({ objectKey: balancedReady.object_key, size: balanced.size });
  expect(await matches(coach, match, 'detail')).toMatchObject({ status: 'published' });

  expect(await archive(match)).toEqual({ pending: true });
  expect(await totals()).toMatchObject({ used: before.used, cleanup: before.cleanup + 190 });
  const archived = new Set<string>();
  for (let index = 0; index < 3; index++) {
    const [id] = await candidates('cleanup', match);
    const job = (await claimAsset(id!, 'cleanup', match))!;
    await finishAsset(job.id, job.token, 'deleted');
    archived.add(job.key);
  }
  expect(archived).toEqual(new Set([lowReady.object_key, balancedReady.object_key, highReady.object_key]));
  expect(await totals()).toEqual(before);
  expect(await analysis(coach, match, 'list')).toMatchObject([{ id: note.id, recording: rec }]);
  await expect(start(low, sha256)).rejects.toMatchObject({ message: 'RESTORE_FILE_MISMATCH' });
  const restoration = (await start(low)).row;
  expect(restoration.object_key).not.toBe(lowReady.object_key);
  await complete(low, restoration);
  await matches(admin, match, 'publish');
  expect(await clip()).toMatchObject({ objectKey: restoration.object_key, size: low.size, startMs: 1000, endMs: 3000 });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: rec });
  const extra = (await start(balanced).catch(() => null));
  expect(extra).toBeNull();
  const selected = await uploads<Physical>(match, rec, 'get', { cleanup: true });
  const deletion = await uploads<Physical>(match, rec, 'claim', { ...state(selected), cleanup: true, status: 'deleting' });
  expect(await uploads(match, rec, 'remove', { ...state(deletion), cleanup: true })).toMatchObject({ removed: true });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: null });
  expect(await totals()).toEqual(before);
});

it('removes each physical quality before dropping a logical recording and releasing its remaining quota', async () => {
  const match = await makeMatch();
  const rec = id(994);
  const before = await totals() as { cleanup: number };
  const files = [
    { quality: 'original', name: 'original.mp4', size: 31, sha256, width: 1920, height: 1080, bitrate: 7_000_000 },
    { quality: '720-low', name: 'low.mp4', size: 18, sha256: 'e'.repeat(64), width: 1280, height: 720, bitrate: 1_500_000 },
  ];
  await sql('select app_reserve_recording_qualities($1,$2,$3,$4,$5,$6) as value', coach, team, category, match, rec,
    { cap: 9_750_000_000, durationMs: 5000, title: 'Disposable', files });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: rec });
  const deleteGeneration = async () => {
    const row = await uploads<Upload & { asset_id: string }>(match, rec, 'get', { cleanup: true });
    const claimed = await uploads<Upload>(match, rec, 'claim', { ...state(row), asset: row.asset_id, cleanup: true, status: 'deleting' });
    return uploads(match, rec, 'remove', { ...state(claimed), asset: row.asset_id, cleanup: true });
  };
  expect(await deleteGeneration()).toMatchObject({ pending: true });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: rec });
  expect(await totals()).toMatchObject({ cleanup: before.cleanup + 18 });
  expect(await deleteGeneration()).toMatchObject({ removed: true });
  expect(await matches(coach, match, 'delete')).toEqual({ recordingId: null });
  expect(await totals()).toMatchObject(before);
});

it('lets team admins remove players and coaches while preserving admin memberships and history', async () => {
  const player = id(210);
  const member = id(211);
  const awayMember = id(212);
  const recording = id(213);
  await db.query("insert into auth.users(id,email) values ($1,'departing-player@example.test')", [player]);
  await db.query("insert into profiles(user_id,display_name) values ($1,'Departing Player')", [player]);
  await db.query("insert into account_usernames(user_id,username) values ($1,'departing-player')", [player]);
  await db.query("insert into team_memberships(id,team_id,user_id,role) values ($1,$3,$5,'player'),($2,$4,$5,'player')",
    [member, awayMember, team, otherTeam, player]);
  await db.query("insert into category_memberships(team_id,category_id,membership_id) values ($1,$2,$4),($1,$3,$4),($5,$6,$7)",
    [team, category, otherCategory, member, otherTeam, awayCategory, awayMember]);

  const match = await makeMatch();
  const { row } = await uploads<{ row: Upload }>(match, recording, 'reserve', reserve('departure.mp4', 10, 9_500_000_000));
  await available(match, recording, row, 'departure');
  const note = await analysis<{ id: string }>(coach, match, 'save', {
    recording, startMs: 100, endMs: 900, audience: 'assigned', players: [member], text: 'Historical feedback',
  });
  await matches(coach, match, 'publish');
  expect(await matches(player, match, 'detail')).toMatchObject({ id: match });

  const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
    SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key' } as const;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/auth/v1/user') {
      const token = new Headers(init.headers).get('Authorization')!;
      const { sub } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
      return Response.json({ id: sub });
    }
    expect(url.pathname).toBe('/rest/v1/rpc/app_remove_team_player');
    const { p_actor, p_team, p_member } = JSON.parse(String(init.body));
    try {
      await db.query('select app_remove_team_player($1,$2,$3)', [p_actor, p_team, p_member]);
      return new Response(null, { status: 204 });
    } catch (cause) {
      const error = cause as Error & { code: string };
      return Response.json({ message: error.message }, { status: Number(error.code.slice(2)) });
    }
  });
  const remove = (actor: string, target = member) => {
    const claims = { iss: `${env.SUPABASE_URL}/auth/v1`, aud: 'authenticated', sub: actor, exp: Math.floor(Date.now() / 1000) + 600 };
    const headers = { Authorization: `Bearer fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture` };
    return app.request(`/api/v1/teams/${team}/members/${target}`, { method: 'DELETE', headers }, env);
  };
  try {
    expect((await remove(coach)).status).toBe(403);
    expect((await remove(coach, coachM)).status).toBe(403);
    expect((await remove(player)).status).toBe(403);
    expect((await remove(admin, awayMember)).status).toBe(404);
    expect((await remove(admin, adminM)).status).toBe(403);
    // A stale directory row can still say coach after the target was promoted.
    await db.query("select app_update_team_member($1,$2,$3,'Coach','admin',true)", [admin, team, coachM]);
    const protectedAdmin = await remove(admin, coachM);
    expect(protectedAdmin.status).toBe(403);
    expect(await protectedAdmin.json()).toMatchObject({ error: { code: 'ADMIN_REMOVAL_FORBIDDEN' } });
    expect(await sql('select active as value from team_memberships where id=$1', coachM)).toBe(true);
    await db.query("select app_update_team_member($1,$2,$3,'Coach','coach',true)", [admin, team, coachM]);
    expect((await remove(admin, coachM)).status).toBe(204);
    expect((await remove(admin, coachM)).status).toBe(204);
    await db.query("update profiles set password_reset_lease = gen_random_uuid(), password_reset_until = now() + interval '2 minutes' where user_id = $1", [player]);
    expect((await remove(admin)).status).toBe(409);
    await db.query("update profiles set password_reset_lease = null, password_reset_until = null where user_id = $1", [player]);
    expect((await remove(admin)).status).toBe(204);
    expect((await remove(admin)).status).toBe(204);
  } finally { vi.unstubAllGlobals(); }

  const directory = await sql<{ id: string }[]>("select app_team_directory($1,$2,'departing-player',null,null,null,null) as value", admin, team);
  expect(directory).toEqual([]);
  expect(await sql("select app_login_identity('departing-player') as value")).toMatchObject({ userId: player });
  expect(await sql('select app_me($1) as value', player)).toMatchObject({ teams: [expect.objectContaining({ id: otherTeam })] });
  expect(await sql('select count(*)::int as value from category_memberships where membership_id=$1 and not active', member)).toBe(2);
  await expect(matches(player, match, 'detail')).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  await expect(db.query("select app_update_team_member($1,$2,$3,'Departing Player','player',true)", [admin, team, member]))
    .rejects.toMatchObject({ message: 'MEMBER_NOT_FOUND' });
  expect(await sql('select active as value from team_memberships where id=$1', adminM)).toBe(true);
  expect(await sql("select app_me($1) as value", coach)).toMatchObject({ teams: [] });
  expect(await sql('select active as value from category_memberships where membership_id=$1 and category_id=$2', coachM, category)).toBe(false);
  await expect(matches(coach, match, 'detail')).rejects.toMatchObject({ message: 'MATCH_SCOPE_REQUIRED' });
  expect(await analysis<Note[]>(admin, match, 'list')).toMatchObject([{ id: note.id, players: [{ id: member }] }]);
  expect(await sql("select has_function_privilege('authenticated','app_remove_team_player(uuid,uuid,uuid)','EXECUTE') as value")).toBe(false);
});
