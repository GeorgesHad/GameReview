import { afterEach, expect, it, vi } from 'vitest';
import app from '../../backend/src';
import { RecordingMaintenance } from '../../backend/src/matches/lifecycle';

const db = { url: 'https://fixture.supabase.co', publishableKey: 'demo', secretKey: 'server' };
const key = 'recordings/15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d.mp4';
const job = { id: 'asset', token: 'lease', key, size: 10, pending: true, recover: false, uploadId: 'upload' };

function storage() {
  return { abort: vi.fn(), abortUnknown: vi.fn(), delete: vi.fn(), head: vi.fn() };
}

function provider(value = job) {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(value)).mockResolvedValueOnce(Response.json({ finished: true }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function result(fetch: ReturnType<typeof provider>) {
  const payload = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
  expect(payload).toMatchObject({ p_asset: job.id, p_token: job.token });
  return payload.p_result;
}

afterEach(() => { vi.unstubAllGlobals(); });

it('aborts an exact generation and leaves its bytes accounted for if provider deletion is unconfirmed', async () => {
  const media = storage();
  media.head.mockResolvedValue({ bytes: 10 });
  const fetch = provider();
  const service = new RecordingMaintenance(db, media, 'request');
  expect(await service.run(job.id, 'cleanup')).toBe('retry');
  expect(result(fetch)).toBe('retry');
  expect(media.abort).toHaveBeenCalledWith(key, 'upload');
  expect(media.delete).toHaveBeenCalledWith(key);

  media.head.mockResolvedValue(null);
  const retry = provider();
  expect(await service.run(job.id, 'cleanup')).toBe('deleted');
  expect(result(retry)).toBe('deleted');
});

it('recovers a completed generation and refuses to touch an unrecognized object key', async () => {
  const media = storage();
  media.head.mockResolvedValue({ bytes: 10, type: 'video/mp4' });
  let fetch = provider({ ...job, recover: true });
  const service = new RecordingMaintenance(db, media, 'request');
  expect(await service.run(job.id, 'cleanup')).toBe('recovered');
  expect(result(fetch)).toBe('recovered');
  expect(media.delete).not.toHaveBeenCalled();

  fetch = provider({ ...job, key: 'another-project/football.mp4' });
  expect(await service.run(job.id, 'cleanup')).toBe('retry');
  expect(result(fetch)).toBe('retry');
  expect(media.delete).not.toHaveBeenCalled();
  expect(media.head).toHaveBeenCalledTimes(1);
});

it('wires the scheduled Worker to the indexed maintenance entry points and keeps PROD away from the DEV lab', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(0))
    .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal('fetch', fetch);
  await app.scheduled({}, {
    APP_ENV: 'prod', SUPABASE_URL: db.url, SUPABASE_PUBLISHABLE_KEY: db.publishableKey, SUPABASE_SERVER_SECRET_KEY: db.secretKey,
    R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET_NAME: 'fixture-prod', R2_ACCESS_KEY_ID: 'demo', R2_SECRET_ACCESS_KEY: 'demo',
    VIDEO_POC_TEAM_ID: '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d',
  });
  expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    '/rest/v1/rpc/app_retention_tick', '/rest/v1/rpc/app_asset_candidates', '/rest/v1/rpc/app_asset_candidates',
  ]);
});

it('keeps cleanup for expired legacy uploads and releases their quota only after confirming R2 deletion', async () => {
  const id = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
  const team = '8be46735-cf65-4baf-8610-a300114ecf48';
  const owner = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
  const row = { id, owner_id: owner, status: 'deleting', upload_id: 'legacy-upload', busy_until: new Date().toISOString() };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(0))
    .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([{ id, owner_id: owner }]))
    .mockResolvedValueOnce(Response.json(row)).mockResolvedValueOnce(Response.json([row]))
    .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json([row]));
  vi.stubGlobal('fetch', fetch);
  await app.scheduled({}, {
    APP_ENV: 'dev', SUPABASE_URL: db.url, SUPABASE_PUBLISHABLE_KEY: db.publishableKey, SUPABASE_SERVER_SECRET_KEY: db.secretKey,
    R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET_NAME: 'fixture-dev', R2_ACCESS_KEY_ID: 'demo', R2_SECRET_ACCESS_KEY: 'demo',
    VIDEO_POC_TEAM_ID: team,
  });
  const requests = fetch.mock.calls.map(([input, init]) => input instanceof Request ? input : new Request(input, init));
  const legacyRows = new URL(requests[3]!.url);
  expect(legacyRows.pathname).toBe('/rest/v1/video_poc_recordings');
  expect(legacyRows.searchParams.get('status')).toBe('neq.ready');
  expect(await requests[4]!.json()).toMatchObject({ p_id: id, p_team: team, p_owner: owner, p_mode: 'expire' });
  expect(requests.slice(6).map((request) => [request.method, new URL(request.url).pathname])).toEqual([
    ['DELETE', `/fixture-dev/video-poc/${id}.mp4`],
    ['DELETE', `/fixture-dev/video-poc/${id}.mp4`],
    ['HEAD', `/fixture-dev/video-poc/${id}.mp4`],
    ['DELETE', '/rest/v1/video_poc_recordings'],
  ]);
});
