import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../backend/src';

const actor = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const player = '9165333d-ff15-4655-ac62-7a5c8aa34e2d';
const team = '8be46735-cf65-4baf-8610-a300114ecf48';
const member = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
const category = '5d3395b2-bf06-4fe4-bf65-b0c4a5b729a4';
const base = `/api/v1/teams/${team}/categories/${category}/members`;
const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable', SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key' };
const accountInput = { displayName: 'Player', role: 'player', email: 'player@example.test', password: 'fixture-only-pass' };
const ok = () => new Response(null, { status: 204 });
const verified = () => Response.json({ id: actor });
const rejected = (message: string, status = 403) => Response.json({ message }, { status });

function request(path: string, method = 'GET', body?: object, overrides = {}) {
  const claims = { sub: actor, iss: `${env.SUPABASE_URL}/auth/v1`, aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600, ...overrides };
  return app.request(path, { method, headers: { Authorization: `Bearer a.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.b`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}) }, env);
}

function provider(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function outbound(fetch: ReturnType<typeof provider>, index: number) {
  const [url, init] = fetch.mock.calls[index]!;
  return { path: new URL(String(url)).pathname, method: init?.method, redirect: init?.redirect, body: init?.body ? JSON.parse(String(init.body)) : null };
}

afterEach(() => vi.unstubAllGlobals());

describe('protected team API', () => {
  it('denies missing, expired and anonymous credentials and uses a verified identity for the account query', async () => {
    const account = { userId: actor, displayName: 'Admin', teams: [{ id: team, name: 'My team', role: 'elevated_coach', categories: [{ id: category, name: 'Senior' }] }] };
    const fetch = provider(verified(), Response.json(account));
    expect((await app.request('/api/v1/me', {}, env)).status).toBe(401);
    expect((await request('/api/v1/me', 'GET', undefined, { exp: 0 })).status).toBe(401);
    expect((await request('/api/v1/me', 'GET', undefined, { is_anonymous: true })).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
    const result = await request('/api/v1/me');
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(result.headers.get('x-request-id')).toBeTruthy();
    expect(await result.json()).toEqual(account);
    expect(outbound(fetch, 0)).toMatchObject({ path: '/auth/v1/user', redirect: 'manual' });
    expect(outbound(fetch, 1)).toMatchObject({ path: '/rest/v1/rpc/app_me', body: { p_actor: actor } });
  });

  it('rejects a player or an out-of-scope coach before contacting the Auth admin API', async () => {
    const fetch = provider(verified(), rejected('ROSTER_SCOPE_REQUIRED'));
    const result = await request(base, 'POST', accountInput);
    expect(result.status).toBe(403);
    expect(outbound(fetch, 1)).toMatchObject({ path: '/rest/v1/rpc/app_check_provisioning', body: { p_actor: actor, p_team: team, p_category: category } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('creates a confirmed player and sends the password only to Supabase Auth', async () => {
    const fetch = provider(verified(), ok(), Response.json({ id: player }), Response.json(member));
    const result = await request(base, 'POST', accountInput);
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({ id: member });
    expect(outbound(fetch, 2)).toMatchObject({ path: '/auth/v1/admin/users', method: 'POST', body: {
      email: accountInput.email, password: accountInput.password, email_confirm: true,
    } });
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get('authorization')).toBe(`Bearer ${env.SUPABASE_SERVER_SECRET_KEY}`);
    expect(outbound(fetch, 3)).toMatchObject({ path: '/rest/v1/rpc/app_org_add_member', body: {
      p_user: player, p_team: team, p_category: category, p_actor: actor, p_link: false,
    } });
    expect(JSON.stringify(outbound(fetch, 3))).not.toContain(accountInput.password);
  });

  it('requires elevated provisioning before creating a coach account in the selected category', async () => {
    const fetch = provider(verified(), rejected('COACH_MANAGEMENT_REQUIRED'), verified(), Response.json('elevated_coach'),
      Response.json({ id: player }), Response.json(member));
    const input = { ...accountInput, role: 'coach' };
    expect((await request(base, 'POST', input)).status).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await request(base, 'POST', input)).status).toBe(201);
    expect(outbound(fetch, 3)).toMatchObject({ body: { p_category: category, p_role: 'coach' } });
    expect(outbound(fetch, 5)).toMatchObject({ body: { p_category: category, p_role: 'coach', p_user: player } });
  });

  it('never alters an existing Auth identity on account collision', async () => {
    const fetch = provider(verified(), ok(), Response.json({ error_code: 'email_exists' }, { status: 422 }));
    expect((await request(base, 'POST', accountInput)).status).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('rejects an injected role on create and a membership ID from another team', async () => {
    const fetch = provider(verified(), verified(), rejected('MEMBER_NOT_FOUND', 404));
    expect((await request(base, 'POST', { ...accountInput, role: 'elevated_coach' })).status).toBe(422);
    expect((await request(`${base}/${member}`, 'PATCH', {
      displayName: 'Player',
    })).status).toBe(404);
    expect(outbound(fetch, 2)).toMatchObject({ body: { p_team: team, p_category: category, p_member: member, p_actor: actor } });
  });

  it('only calls the Auth password endpoint after the scoped reset claim', async () => {
    const fetch = provider(verified(), rejected('PASSWORD_RESET_RESTRICTED'), verified(), Response.json({ userId: player, lease: member }), ok(), ok());
    const path = `${base}/${member}/reset-password`;
    expect((await request(path, 'POST', { password: accountInput.password })).status).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await request(path, 'POST', { password: accountInput.password })).status).toBe(204);
    expect(outbound(fetch, 4)).toMatchObject({ path: `/auth/v1/admin/users/${player}`, method: 'PUT', body: { password: accountInput.password } });
    expect(outbound(fetch, 5)).toMatchObject({ path: '/rest/v1/rpc/app_finish_password_reset', body: { p_user: player, p_lease: member } });
  });
});
