import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../backend/src';
import { password, username } from '../../shared/contracts/accounts';

const actor = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const player = '9165333d-ff15-4655-ac62-7a5c8aa34e2d';
const team = '8be46735-cf65-4baf-8610-a300114ecf48';
const member = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
const category = '5d3395b2-bf06-4fe4-bf65-b0c4a5b729a4';
const base = `/api/v1/teams/${team}/categories/${category}/members`;
const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable', SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key' };
const accountInput = { displayName: 'Player', role: 'player', username: 'PLAYER_NAME', password: 'simple' };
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
  it('changes a player username using the verified actor and only the normalized alias', async () => {
    const path = `/api/v1/teams/${team}/members/${member}/username`;
    const fetch = provider(verified(), ok());
    expect((await app.request(path, { method: 'PATCH' }, env)).status).toBe(401);
    expect((await request(path, 'PATCH', { username: ' Player_New ' })).status).toBe(204);
    expect(outbound(fetch, 1)).toMatchObject({ path: '/rest/v1/rpc/app_change_player_username',
      body: { p_actor: actor, p_team: team, p_member: member, p_username: 'player_new' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed username changes and reports name conflicts', async () => {
    const path = `/api/v1/teams/${team}/members/${member}/username`;
    const fetch = provider(verified(), verified(), rejected('USERNAME_TAKEN', 409));
    expect((await request(path, 'PATCH', { username: 'bad name', role: 'admin' })).status).toBe(422);
    expect(fetch).toHaveBeenCalledTimes(1);
    const collision = await request(path, 'PATCH', { username: 'taken' });
    expect(collision.status).toBe(409);
    expect(await collision.json()).toMatchObject({ error: { code: 'USERNAME_TAKEN' } });
  });

  it('denies missing, expired and anonymous credentials and uses a verified identity for the account query', async () => {
    const account = { userId: actor, username: 'lead', displayName: 'Admin', teams: [{ id: team, name: 'My team', role: 'admin', categories: [{ id: category, name: 'Senior' }] }] };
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
    expect(outbound(fetch, 1)).toMatchObject({ path: '/rest/v1/rpc/app_check_account_creation', body: { p_actor: actor, p_team: team, p_category: category } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('creates a confirmed player and sends the password only to Supabase Auth', async () => {
    const fetch = provider(verified(), ok(), Response.json({ id: player }), Response.json(member));
    const result = await request(base, 'POST', accountInput);
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({ id: member });
    expect(outbound(fetch, 2)).toMatchObject({ path: '/auth/v1/admin/users', method: 'POST', body: {
      email: 'user-player_name@login.gamereview.invalid', password: accountInput.password, email_confirm: true,
    } });
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get('authorization')).toBe(`Bearer ${env.SUPABASE_SERVER_SECRET_KEY}`);
    expect(outbound(fetch, 3)).toMatchObject({ path: '/rest/v1/rpc/app_create_roster_account', body: {
      p_user: player, p_team: team, p_category: category, p_actor: actor, p_username: 'player_name',
    } });
    expect(JSON.stringify(outbound(fetch, 3))).not.toContain(accountInput.password);
  });

  it('requires elevated provisioning before creating a coach account in the selected category', async () => {
    const fetch = provider(verified(), rejected('COACH_MANAGEMENT_REQUIRED'), verified(), Response.json('admin'),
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
    expect((await request(base, 'POST', { ...accountInput, role: 'admin' })).status).toBe(422);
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


describe('username and directory cases', () => {
  it('normalizes usernames and accepts the hosted six-character minimum without character classes', () => {
    expect(username.parse('  Player_One  ')).toBe('player_one');
    expect(username.safeParse('real@example.com').success).toBe(false);
    expect(password.safeParse('abcdef').success).toBe(true);
    expect(password.safeParse('Ab!12').success).toBe(false);
    expect(password.safeParse('😀😀😀').success).toBe(false);
    expect(password.safeParse('a'.repeat(73)).success).toBe(false);
  });

  it('authenticates an existing username without returning the internal Auth identity', async () => {
    const fetch = provider(Response.json({ userId: actor, email: 'legacy@example.test' }),
      Response.json({ access_token: 'access', refresh_token: 'refresh', user: { id: actor, email: 'legacy@example.test' } }));
    const response = await request('/api/v1/auth/password', 'POST', { username: ' LEGACY ', password: 'existing-password' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ access_token: 'access', refresh_token: 'refresh' });
    expect(outbound(fetch, 0)).toMatchObject({ path: '/rest/v1/rpc/app_login_identity', body: { p_username: 'legacy' } });
    expect(outbound(fetch, 1)).toMatchObject({ path: '/auth/v1/token', body: { email: 'legacy@example.test', password: 'existing-password' } });
  });

  it('uses the same failure for a missing username and bad password, and preserves provider rate limiting', async () => {
    const fetch = provider(Response.json(null), rejected('invalid_credentials', 400),
      Response.json({ userId: actor, email: 'legacy@example.test' }), rejected('invalid_credentials', 400),
      Response.json(null), rejected('rate_limit', 429));
    let response;
    for (const name of ['missing', 'legacy']) {
      response = await request('/api/v1/auth/password', 'POST', { username: name, password: 'bad-password' });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } });
    }
    response = await request('/api/v1/auth/password', 'POST', { username: 'missing', password: 'bad-password' });
    expect(response.status).toBe(429);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('rejects a taken username before creating an Auth identity', async () => {
    const fetch = provider(verified(), rejected('USERNAME_TAKEN', 409));
    const response = await request(base, 'POST', accountInput);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'USERNAME_TAKEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('submits team directory filters and protects assignment with its own scoped RPC', async () => {
    const fetch = provider(verified(), Response.json([]), verified(), rejected('ROSTER_SCOPE_REQUIRED'));
    const result = await request(`/api/v1/teams/${team}/members?q=SAM&role=coach&category=${category}&status=inactive`);
    expect(result.status).toBe(200);
    expect(outbound(fetch, 1)).toMatchObject({ path: '/rest/v1/rpc/app_members_directory', body: {
      p_actor: actor, p_team: team, p_search: 'SAM', p_role: 'coach', p_category: category, p_active: false,
    } });
    expect((await request(`${base}/existing-player`, 'POST', { memberId: member })).status).toBe(403);
    expect(outbound(fetch, 3)).toMatchObject({ path: '/rest/v1/rpc/app_assign_existing_player', body: {
      p_actor: actor, p_team: team, p_category: category, p_member: member,
    } });
  });
});

describe('legacy match links', () => {
  const scope = `/api/v1/matches/${member}/scope`;
  const match = (status: string, deleting_at: string | null = null) => Response.json([{ team_id: team, category_id: category, status, deleting_at }]);

  it('returns the authorized team and category for a visible match', async () => {
    const fetch = provider(verified(), match('published'), Response.json('player'));
    expect(await (await request(scope)).json()).toEqual({ teamId: team, categoryId: category });
    expect(new URL(String(fetch.mock.calls[1]?.[0])).searchParams.get('id')).toBe(`eq.${member}`);
    expect(outbound(fetch, 2)).toMatchObject({ path: '/rest/v1/rpc/app_match_role', body: {
      p_actor: actor, p_team: team, p_category: category, p_write: false,
    } });
  });

  it('does not disclose missing, out-of-scope or player-invisible matches', async () => {
    provider(verified(), Response.json([]), verified(), match('draft'), Response.json('player'),
      verified(), match('published', '2026-11-29T00:00:00Z'), Response.json('player'),
      verified(), match('published'), rejected('MATCH_SCOPE_REQUIRED'));
    for (let index = 0; index < 4; index++) {
      const response = await request(scope);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'MATCH_NOT_FOUND' } });
    }
  });
});
