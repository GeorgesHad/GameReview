import { createHash, createHmac } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, Response } from 'miniflare';
import type { Request } from 'miniflare';
import { expect, it } from 'vitest';
import { videoPocPath } from '../../shared/contracts/video-poc';

it.each(['lab', 'match'])('creates a %s multipart upload with the real Workers Request and valid SigV4', async (workflow) => {
  const lab = workflow === 'lab';
  const team = '8be46735-cf65-4baf-8610-a300114ecf48';
  const owner = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
  const id = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
  const category = '11223344-4321-4000-8000-123456789abc';
  const match = 'a1122334-4321-4000-8000-123456789abc';
  const path = lab ? videoPocPath : `/api/v1/teams/${team}/categories/${category}/matches/${match}/recordings`;
  const objectKey = `${lab ? 'video-poc' : 'recordings'}/${id}.mp4`;
  const account = 'a'.repeat(32);
  const supabase = 'https://fixture.supabase.co';
  const key = 'fixture-signing-secret';
  const metadata = { id, name: 'clip.mp4', size: 24_900_000, durationMs: 6000, sha256: 'a'.repeat(64) };
  const reservation = { id, filename: metadata.name, size_bytes: metadata.size, duration_ms: metadata.durationMs,
    sha256: metadata.sha256, expires_at: new Date(Date.now() + 60_000).toISOString(), status: 'starting', busy_until: new Date().toISOString(), upload_id: null };
  const bundle = await build({ entryPoints: ['backend/src/index.ts'], bundle: true, format: 'esm', write: false });
  const outbound: [string, string][] = [];
  const bindings = {
    APP_ENV: 'dev', SUPABASE_URL: supabase, SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
    SUPABASE_SERVER_SECRET_KEY: 'fixture-db-secret', VIDEO_POC_TEAM_ID: team,
    R2_ACCOUNT_ID: account, R2_BUCKET_NAME: 'fixture-bucket', R2_ACCESS_KEY_ID: 'fixture-key', R2_SECRET_ACCESS_KEY: key,
  };

  async function outboundHandler(request: Request) {
    const url = new URL(request.url);
    outbound.push([url.pathname, request.method]);
    if (url.origin === supabase) {
      switch (url.pathname) {
        case '/auth/v1/user': return Response.json({ id: owner });
        case '/rest/v1/team_memberships': return Response.json([{ user_id: owner }]);
        case '/rest/v1/rpc/app_match_upload': {
          const requestData = await request.json() as { p_action: string; p_data: object };
          expect(requestData).toMatchObject({ p_actor: owner, p_team: team, p_category: category, p_match: match, p_recording: id });
          if (requestData.p_action === 'reserve') {
            expect(requestData.p_data).toMatchObject({ ...metadata, title: 'First half', cap: 250_000_000 });
            return Response.json({ result: 'created', row: { ...reservation, object_key: objectKey } });
          }
          expect(requestData).toMatchObject({ p_action: 'change', p_data: { previous: 'starting', status: 'uploading', upload_id: 'fixture-upload' } });
          return Response.json({ ...reservation, status: 'uploading', busy_until: null, upload_id: 'fixture-upload' });
        }
        case '/rest/v1/rpc/video_poc_reserve': return Response.json({ result: 'created', row: reservation });
        case '/rest/v1/video_poc_recordings': {
          expect(await request.json()).toMatchObject({ status: 'uploading', upload_id: 'fixture-upload' });
          return Response.json([{ ...reservation, status: 'uploading', busy_until: null, upload_id: 'fixture-upload' }]);
        }
      }
    }
    expect(url.hostname).toBe(`${account}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/fixture-bucket/${objectKey}`);
    expect(url.searchParams.has('uploads')).toBe(true);
    expect(request.method).toBe('POST');
    expect(request.headers.get('Content-Type')).toBe('video/mp4');
    expect(request.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await request.text()).toBe('');
    const auth = /^AWS4-HMAC-SHA256 Credential=fixture-key\/(\d{8}\/auto\/s3\/aws4_request), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '');
    expect(auth).not.toBeNull();
    const [, scope, signedHeaders, signature] = auth!;
    const headers = signedHeaders!.split(';').map((name) => `${name}:${name === 'host' ? url.host : request.headers.get(name)}\n`).join('');
    const canonical = ['POST', url.pathname, 'uploads=', headers, signedHeaders, request.headers.get('x-amz-content-sha256')].join('\n');
    const hash = createHash('sha256').update(canonical).digest('hex');
    const date = scope!.split('/')[0]!;
    const signingKey = [date, 'auto', 's3', 'aws4_request'].reduce<Buffer>((secret, value) => createHmac('sha256', secret).update(value).digest(), Buffer.from(`AWS4${key}`));
    const toSign = ['AWS4-HMAC-SHA256', request.headers.get('x-amz-date'), scope, hash].join('\n');
    expect(signature).toBe(createHmac('sha256', signingKey).update(toSign).digest('hex'));
    return new Response('<InitiateMultipartUploadResult><UploadId>fixture-upload</UploadId></InitiateMultipartUploadResult>', {
      headers: { 'Content-Type': 'application/xml', 'x-amz-request-id': 'provider-fixture' },
    });
  }

  const mf = new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    workers: [{
      config: {
        name: 'r2-fixture', compatibilityDate: '2026-11-27',
        manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: bundle.outputFiles[0]!.text } } },
        env: Object.fromEntries(Object.entries(bindings).map(([name, value]) => [name, { type: 'text', value }])),
      },
      dev: { outboundService: { type: 'fetcher', handler: outboundHandler } },
    }],
  });
  try {
    const claims = { iss: `${supabase}/auth/v1`, aud: 'authenticated', sub: owner, exp: Math.floor(Date.now() / 1000) + 60 };
    const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
    const response = await mf.dispatchFetch(`http://localhost${path}`, {
      method: 'POST', body: JSON.stringify(lab ? metadata : { ...metadata, title: 'First half' }), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    expect(response.status, JSON.stringify(outbound)).toBe(200);
    expect(await response.json()).toMatchObject({ id, status: 'uploading' });
    expect(outbound).toHaveLength(lab ? 5 : 4);
  } finally {
    await mf.dispose();
  }
}, 30_000);
