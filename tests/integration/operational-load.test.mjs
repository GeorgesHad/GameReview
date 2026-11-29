/* global Buffer, Headers, Request, Response, URL, console */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import process from 'node:process';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import app from '../../backend/src/index.ts';
import { run, settings } from '../../scripts/load.mjs';

const db = new PGlite();
const [admin, player, viewer, team, category, adminMember, playerMember, viewerMember, recording] = Array.from({ length: 9 }, randomUUID);
const identities = { 'load-admin': admin, 'load-player': player, 'load-viewer': viewer };
const database = 'https://load-fixture.supabase.co';
const r2Account = '0'.repeat(32);
const r2Host = `${r2Account}.r2.cloudflarestorage.com`;
const origin = 'http://127.0.0.1:8787';
const clip = await readFile(new URL('../fixtures/video-poc.mp4', import.meta.url));
const sha256 = createHash('sha256').update(clip).digest('hex');
const env = {
  APP_ENV: 'dev', SUPABASE_URL: database, SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
  SUPABASE_SERVER_SECRET_KEY: 'fixture-secret', VIDEO_POC_LIMIT_BYTES: 9_500_000_000,
  R2_ACCOUNT_ID: r2Account, R2_BUCKET_NAME: 'load-fixture', R2_ACCESS_KEY_ID: 'fixture-key', R2_SECRET_ACCESS_KEY: 'fixture-r2-secret',
};
const uploads = new Map();
const objects = new Map();
const scheduledCalls = [];
const scope = { p_actor: admin, p_team: team, p_category: category };
let published;
let draft;
let rejectAbort;

async function rpc(name, args = {}) {
  // Named parameters emulate PostgREST's JSON argument mapping.
  const params = Object.keys(args).map((key, index) => `${key} => $${index + 1}`);
  const { rows } = await db.query(`select ${name}(${params.join(', ')}) as value`, Object.values(args));
  return rows[0].value;
}

function matches(action, id, data = {}) {
  return rpc('app_matches', { ...scope, p_match: id, p_action: action, p_data: data });
}

function upload(action, match, recording, data = {}) {
  return rpc('app_match_upload', { ...scope, p_match: match, p_recording: recording, p_action: action, p_data: data });
}

async function makeMatch(opponent) {
  const { id } = await matches('create', null, { opponent, date: '2026-11-29', competition: null, result: null, venue: null });
  return id;
}

const metadata = { name: 'fixture.mp4', title: 'Fixture', size: clip.length, durationMs: 4000, sha256, cap: env.VIDEO_POC_LIMIT_BYTES };

function token(id, lifetimeSeconds = 600) {
  const claims = { sub: id, iss: `${database}/auth/v1`, aud: 'authenticated', exp: Date.now() / 1000 + lifetimeSeconds };
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

async function fakeProvider(input, init) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === database) {
    if (url.pathname === '/auth/v1/token') {
      const { email, password } = await request.json();
      const id = Object.entries(identities).find(([username]) => email === `${username}@example.test`)?.[1];
      return id && password === 'fixture-only'
        ? Response.json({ user: { id }, access_token: token(id), refresh_token: 'fixture-refresh' })
        : Response.json({}, { status: 400 });
    }
    if (url.pathname === '/auth/v1/user') {
      const payload = request.headers.get('authorization')?.split('.')[1];
      const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString());
      return Response.json({ id: sub });
    }
    const name = url.pathname.split('/').at(-1);
    expect(name).toMatch(/^app_[a-z_]+$/);
    const args = await request.json();
    if (['app_retention_tick', 'app_claim_asset', 'app_finish_asset'].includes(name)) scheduledCalls.push({ name, args });
    try { return Response.json(await rpc(name, args)); }
    catch (error) { return Response.json({ message: error.message }, { status: Number(error.code?.slice(2)) || 500 }); }
  }

  expect(url.hostname).toBe(r2Host);
  const key = url.pathname;
  const uploadId = url.searchParams.get('uploadId');
  const method = request.method;
  if (method === 'POST' && url.searchParams.has('uploads')) {
    const id = randomUUID();
    uploads.set(id, { key, bytes: 0 });
    return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
  }
  if (method === 'HEAD') {
    const bytes = objects.get(key);
    return bytes ? new Response(null, { headers: { 'Content-Length': String(bytes), 'Content-Type': 'video/mp4' } })
      : new Response(null, { status: 404 });
  }
  if (method === 'DELETE') {
    if (uploadId) {
      if (uploadId === rejectAbort) {
        rejectAbort = null;
        return new Response('<Error><Code>ServiceUnavailable</Code></Error>', { status: 503 });
      }
      if (!uploads.delete(uploadId)) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
    } else objects.delete(key);
    return new Response(null, { status: 204 });
  }
  const part = uploads.get(uploadId);
  expect(part?.key).toBe(key);
  if (method === 'GET') return new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${part.bytes
    ? `<Part><PartNumber>1</PartNumber><Size>${part.bytes}</Size><ETag>aaa</ETag></Part>` : ''}</ListPartsResult>`);
  expect(method).toBe('POST');
  objects.set(key, part.bytes);
  uploads.delete(uploadId);
  return new Response('<CompleteMultipartUploadResult><ETag>aaa</ETag></CompleteMultipartUploadResult>');
}

async function fixtureFetch(url, init) {
  expect(url.origin).toBe(origin);
  if (init.method === 'PUT') {
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
    expect(url.searchParams.get('partNumber')).toBe('1');
    expect(url.searchParams.has('X-Amz-Signature')).toBe(true);
    uploads.get(url.searchParams.get('uploadId')).bytes = init.body.length;
    return new Response(null, { status: 200 });
  }
  const response = await app.fetch(new Request(url, init), env);
  if (!response.ok || !/\/parts\/1$/.test(url.pathname)) return response;
  // The signed URL stays private. Translate its fixture origin for the direct PUT.
  const data = await response.json();
  const target = new URL(data.url);
  expect(target.hostname).toBe(r2Host);
  return Response.json({ ...data, url: `${origin}${target.pathname}${target.search}` }, { headers: response.headers });
}

async function load(scenario, { localFetch = fixtureFetch, account = 'load-admin', match = published, fixture = 'Load fixture published', vus = 2 } = {}) {
  const result = await run(settings({
    LOAD_BASE_URL: origin, LOAD_SCENARIO: scenario, LOAD_PROFILE: 'smoke', LOAD_MAX_RPS: '120', LOAD_DURATION_SECONDS: '2', LOAD_VUS: String(vus),
    LOAD_ACCOUNTS_JSON: JSON.stringify((account === 'load-player' ? [account, 'load-viewer'] : [account])
      .map((username) => ({ username, password: 'fixture-only' }))), LOAD_TEAM_ID: team, LOAD_CATEGORY_ID: category,
    LOAD_MATCH_ID: match, LOAD_DISPOSABLE_LOCAL: '1', LOAD_FIXTURE_OPPONENT: fixture,
  }), localFetch);
  expect(result.failures).toEqual({});
  expect(result.totals.errors).toBe(0);
  if (process.env.LOAD_PRINT_LOCAL === '1') console.info(`Load fixture ${scenario}: ${JSON.stringify(result.totals)}`);
  return result;
}

beforeAll(async () => {
  await db.exec('create schema auth; create table auth.users (id uuid primary key, email text, encrypted_password text); create role anon; create role authenticated; create role service_role bypassrls;');
  const dirs = ['migrations', 'dev-only/migrations'];
  const files = (await Promise.all(dirs.map(async (dir) => {
    const root = new URL(`../../supabase/${dir}/`, import.meta.url);
    return (await readdir(root)).map((name) => ({ name, url: new URL(name, root) }));
  }))).flat().sort((a, b) => a.name.localeCompare(b.name));
  for (const file of files) await db.exec(await readFile(file.url, 'utf8'));
  for (const [username, userId] of Object.entries(identities)) {
    await db.query('insert into auth.users (id,email) values ($1,$2)', [userId, `${username}@example.test`]);
    await db.query('insert into account_usernames (user_id,username) values ($1,$2)', [userId, username]);
    await db.query('insert into profiles (user_id,display_name) values ($1,$2)', [userId, username]);
  }
  await db.query("insert into teams(id,name) values ($1,'Load fixtures')", [team]);
  await db.query("insert into categories(id,team_id,name) values ($1,$2,'Fixtures')", [category, team]);
  await db.query("insert into team_memberships(id,team_id,user_id,role) values ($1,$4,$5,'admin'),($2,$4,$6,'player'),($3,$4,$7,'player')",
    [adminMember, playerMember, viewerMember, team, admin, player, viewer]);
  await db.query('insert into category_memberships(team_id,category_id,membership_id) values ($1,$2,$3),($1,$2,$4)',
    [team, category, playerMember, viewerMember]);
  published = await makeMatch('Load fixture published');
  draft = await makeMatch('Load fixture draft123');
  const { row } = await upload('reserve', published, recording, metadata);
  const pending = await upload('change', published, recording, { previous: 'starting', lease: row.busy_until, status: 'uploading', upload_id: 'seed' });
  const finishing = await upload('claim', published, recording, { previous: 'uploading', lease: pending.busy_until, status: 'completing' });
  await upload('change', published, recording, { previous: 'completing', lease: finishing.busy_until, status: 'ready' });
  await matches('publish', published);
  objects.set(`/load-fixture/recordings/${recording}.mp4`, clip.length);
  vi.stubGlobal('fetch', fakeProvider);
}, 25_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.close();
});

it('paces authenticated player and coach traffic and exercises atomic CSV and note edits', async () => {
  await load('auth');
  await load('player', { account: 'load-player' });
  expect((await load('coach')).operations['staff.directory'].requests).toBeGreaterThan(0);
  await load('coach-write');
  const notes = await rpc('app_match_analysis', { ...scope, p_match: published, p_action: 'list', p_data: {} });
  expect(notes).toEqual([]);
}, 20_000);

it('uploads bounded bytes, verifies the 9.5 GB limit and releases contested reservations after confirmed deletion', async () => {
  const fixture = { match: draft, fixture: 'Load fixture draft123' };
  const response = await app.request(`/api/v1/teams/${team}/categories/${category}/matches/storage`,
    { headers: { Authorization: `Bearer ${token(admin)}` } }, env);
  expect(await response.json()).toMatchObject({ limit: 9_500_000_000 });
  const result = await load('storage', fixture);
  expect(result.operations['upload.put_part'].requests).toBe(2);
  expect(await rpc('app_storage_totals')).toEqual({ used: clip.length, reserved: 0, cleanup: 0 });
  env.VIDEO_POC_LIMIT_BYTES = clip.length * 2;
  try {
    const contention = await load('contention', fixture);
    expect(contention.reservations).toEqual({ accepted: 1, rejected: 1 });
    expect(contention.operations['upload.initiate'].status).toEqual({ 200: 1, 409: 1 });
  } finally {
    env.VIDEO_POC_LIMIT_BYTES = 9_500_000_000;
  }
  expect(await rpc('app_storage_totals')).toEqual({ used: clip.length, reserved: 0, cleanup: 0 });
  await load('lifecycle', { vus: 1 });
  expect(await matches('detail', published)).toMatchObject({ status: 'published', recordings: [{ id: recording }] });
});

it('retains capacity on a failed expired upload cleanup and retries while users list matches and notes', async () => {
  scheduledCalls.length = 0;
  const expired = randomUUID();
  const id = randomUUID();
  const { row } = await upload('reserve', draft, expired, metadata);
  await upload('change', draft, expired, { previous: 'starting', lease: row.busy_until, status: 'uploading', upload_id: id });
  await db.query(`update upload_sessions set created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
    where provider_upload_id = $1`, [id]);
  uploads.set(id, { key: `/load-fixture/recordings/${expired}.mp4`, bytes: 0 });
  rejectAbort = id;
  let tick;
  const localFetch = (url, init) => {
    if (url.pathname.endsWith('/matches')) tick ??= app.scheduled({}, env);
    return fixtureFetch(url, init);
  };
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await load('maintenance', { localFetch });
    await tick;
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'recording.maintenance', result: 'retry' }));
    expect(await rpc('app_storage_totals')).toEqual({ used: clip.length, reserved: 0, cleanup: clip.length });
    expect(uploads.has(id)).toBe(true);
    const { rows: [queued] } = await db.query('select id, cleanup_after > now() as deferred from recording_assets where recording_id = $1', [expired]);
    expect(queued.deferred).toBe(true);
    // Advance just the disposable generation past its production retry window.
    await db.query('update recording_assets set cleanup_after = now() where recording_id = $1', [expired]);
    tick = undefined;
    await Promise.all([load('maintenance', { localFetch }), load('player', { account: 'load-player' })]);
    await tick;
    expect(await rpc('app_storage_totals')).toEqual({ used: clip.length, reserved: 0, cleanup: 0 });
    expect(uploads.has(id)).toBe(false);
    const claims = scheduledCalls.filter(({ name }) => name === 'app_claim_asset');
    expect(scheduledCalls.filter(({ name }) => name === 'app_retention_tick')).toHaveLength(2);
    expect(claims.length).toBeLessThanOrEqual(8);
    expect(claims.filter(({ args }) => args.p_asset === queued.id)).toHaveLength(2);
  } finally { log.mockRestore(); }
}, 20_000);

it('rejects remote writes, unauthorised load and missing stress limits', () => {
  for (const overrides of [
    { LOAD_BASE_URL: 'https://fixture.example' },
    { LOAD_BASE_URL: 'https://fixture.example', LOAD_ALLOW_HOSTED: '1', LOAD_SCENARIO: 'storage' },
    { LOAD_PROFILE: 'stress' },
    { LOAD_MAX_RPS: '999' },
  ]) expect(() => settings(overrides)).toThrow();
});

it('rejects an expired session and accepts a new session scoped to the same player', async () => {
  const read = (access) => app.request(`/api/v1/teams/${team}/categories/${category}/matches/${published}`,
    { headers: { Authorization: `Bearer ${access}` } }, env);
  expect((await read(token(player, -1))).status).toBe(401);
  const login = await app.request('/api/v1/auth/password', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'load-player', password: 'fixture-only' }),
  }, env);
  expect(login.status).toBe(200);
  const { access_token } = await login.json();
  expect(await (await read(access_token)).json()).toMatchObject({ id: published, status: 'published' });
});
