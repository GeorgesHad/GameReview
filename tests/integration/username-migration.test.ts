import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import app from '../../backend/src';

const db = new PGlite();
const id = (last: number) => `bc000000-1234-4000-8000-${String(last).padStart(12, '0')}`;
const [admin, coach, first, second, outside, newcomer, club, otherClub, adult, junior, outsideCategory, adminMember, coachMember, firstMember, secondMember, outsideMember] =
  [id(1), id(2), id(3), id(4), id(5), id(6), id(7), id(8), id(9), id(10), id(11), id(12), id(13), id(14), id(15), id(16)] as const;
const hash = 'existing-auth-hash';

async function migration(file: string) {
  await db.exec(await readFile(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8'));
}
async function scalar<T>(statement: string, ...args: unknown[]) {
  return (await db.query<{ value: T }>(statement, args)).rows[0]?.value;
}

beforeAll(async () => {
  await db.exec('create schema auth; create table auth.users (id uuid primary key, email text, encrypted_password text); create role anon; create role authenticated; create role service_role bypassrls;');
  for (const file of ['20261127000000_identity_and_teams.sql', '20261129000000_core_records.sql', '20261129010000_team_administration.sql',
    '20261129020000_categories_and_roles.sql', '20261129030000_category_administration.sql']) await migration(file);
  await db.query(`insert into auth.users values ($1,'OWNER@example.test',$6),($2,'staff@example.test',$6),
    ($3,'sam@example.test',$6),($4,'SAM@other.test',$6),($5,'elsewhere@example.test',$6)`,
    [admin, coach, first, second, outside, hash]);
  await db.query("insert into profiles(user_id,display_name) values ($1,'Owner'),($2,'Coach A'),($3,'Sam Alpha'),($4,'Mary Beta'),($5,'Sam Elsewhere')", [admin, coach, first, second, outside]);
  await db.query("insert into teams(id,name) values ($1,'Club A'),($2,'Club B')", [club, otherClub]);
  await db.query(`insert into team_memberships(id,team_id,user_id,role,active) values
    ($1,$6,$8,'elevated_coach',true),($2,$6,$9,'coach',true),($3,$6,$10,'player',true),($4,$6,$11,'player',false),($5,$7,$12,'player',true)`,
    [adminMember, coachMember, firstMember, secondMember, outsideMember, club, otherClub, admin, coach, first, second, outside]);
  await db.query("insert into categories(id,team_id,name) values ($1,$4,'Senior'),($2,$4,'Junior'),($3,$5,'Outside')", [adult, junior, outsideCategory, club, otherClub]);
  await db.query(`insert into category_memberships(team_id,category_id,membership_id,active)
    values ($1,$2,$4,true),($1,$2,$5,false),($1,$3,$5,true),($1,$3,$6,true)`, [club, adult, junior, coachMember, firstMember, secondMember]);
  await migration('20261129050000_usernames_and_team_search.sql');
  await migration('20261130001000_bulk_players.sql');
  await migration('20261130004000_remove_team_players.sql');
  await migration('20261130008000_player_username_changes.sql');
  await db.query("insert into auth.users values ($1,'user-new-name@login.gamereview.invalid',$2)", [newcomer, hash]);
  await db.exec("alter table auth.users add column raw_app_meta_data jsonb default '{}'");
}, 25_000);

afterAll(() => db.close());

it('assigns deterministic collision-safe usernames without changing Auth credentials or membership IDs', async () => {
  expect(await scalar("select app_login_identity(' OwNeR ') as value")).toEqual({ userId: admin, email: 'OWNER@example.test' });
  expect(await scalar("select app_login_identity('SAM') as value")).toEqual({ userId: first, email: 'sam@example.test' });
  const fallback = `legacy-${second.replaceAll('-', '')}`;
  expect(await scalar('select app_login_identity($1) as value', fallback)).toEqual({ userId: second, email: 'SAM@other.test' });
  expect(await scalar('select encrypted_password as value from auth.users where id = $1', admin)).toBe(hash);
  expect(await scalar('select role as value from team_memberships where id = $1', adminMember)).toBe('admin');
  expect(await scalar('select app_category_access($1,$2,$3) as value', admin, club, junior)).toBe(true);
  await db.exec('set role authenticated');
  try {
    await expect(db.query("select app_login_identity('owner')")).rejects.toMatchObject({ code: '42501' });
    await expect(db.query('select * from account_usernames')).rejects.toMatchObject({ code: '42501' });
  } finally { await db.exec('reset role'); }
});

it('searches name or username and applies directory filters only for admins of the parent club', async () => {
  const directory = (actor: string, term: string, role: string | null, category: string | null, active: boolean | null) =>
    scalar<{ id: string }[]>('select app_team_directory($1,$2,$3,$4,$5,$6,null) as value', actor, club, term, role, category, active);
  expect(await directory(admin, 'SAM', 'player', junior, true)).toMatchObject([{ id: firstMember, username: 'sam', categoryIds: [junior] }]);
  expect(await directory(admin, 'beta', 'player', junior, false)).toMatchObject([{ id: secondMember, active: false }]);
  expect(await directory(admin, 'beta', 'coach', junior, false)).toEqual([]);
  await expect(directory(coach, '', null, null, null)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
  await expect(directory(admin, '', null, outsideCategory, null)).rejects.toMatchObject({ message: 'CATEGORY_NOT_FOUND' });
});

it('lets coaches discover and reactivate only eligible team players, without expanding reset authority', async () => {
  const available = (category: string) => scalar<unknown[]>('select app_available_players($1,$2,$3,$4,null) as value', coach, club, category, 'sa');
  const assign = (category: string, member: string) => db.query('select app_assign_existing_player($1,$2,$3,$4)', [coach, club, category, member]);
  expect(await available(adult)).toEqual([{ id: firstMember, username: 'sam', displayName: 'Sam Alpha' }]);
  await expect(available(junior)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
  await expect(assign(adult, outsideMember)).rejects.toMatchObject({ message: 'MEMBER_NOT_FOUND' });
  await expect(assign(junior, firstMember)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
  await assign(adult, firstMember);
  expect(await available(adult)).toEqual([]);
  expect((await db.query('select active from category_memberships where membership_id = $1 order by category_id', [firstMember])).rows).toEqual([{ active: true }, { active: true }]);
  await expect(db.query('select app_begin_password_reset($1,$2,$3,$4)', [coach, club, adult, firstMember])).rejects.toMatchObject({ message: 'PASSWORD_RESET_RESTRICTED' });
});

it('claims a normalized username globally during provisioning and keeps the existing owner identity', async () => {
  await expect(db.query("select app_check_account_creation($1,$2,$3,'player',' OwNeR ')", [admin, club, adult])).rejects.toMatchObject({ message: 'USERNAME_TAKEN' });
  await expect(db.query("select app_create_roster_account($1,$2,$3,$4,'New player','player','OwNeR')", [admin, club, adult, newcomer])).rejects.toMatchObject({ message: 'USERNAME_TAKEN' });
  expect(await scalar('select count(*)::int as value from team_memberships where user_id = $1', newcomer)).toBe(0);
  expect(await scalar("select app_create_roster_account($1,$2,$3,$4,'New player','player',' New-Name ') as value", admin, club, adult, newcomer)).toBeTypeOf('string');
  expect(await scalar("select app_login_identity('NEW-NAME') as value")).toMatchObject({ userId: newcomer });
});

it('lets a team admin rename an eligible player’s login without changing the player identity', async () => {
  const authUser = id(115);
  const email = 'user-before-rename@login.gamereview.invalid';
  await db.query('insert into auth.users(id,email,encrypted_password) values ($1,$2,$3)', [authUser, email, hash]);
  const member = await scalar<string>(
    "select app_create_roster_account($1,$2,$3,$4,'Rename Player','player','before-rename') as value", admin, club, adult, authUser);
  const rename = (actor: string, target: string | undefined, name: string) =>
    db.query('select app_change_player_username($1,$2,$3,$4)', [actor, club, target, name]);

  await expect(rename(coach, member, 'new-login')).rejects.toMatchObject({ message: 'COACH_MANAGEMENT_REQUIRED' });
  await expect(rename(first, member, 'new-login')).rejects.toMatchObject({ message: 'COACH_MANAGEMENT_REQUIRED' });
  await expect(rename(admin, coachMember, 'new-login')).rejects.toMatchObject({ message: 'USERNAME_CHANGE_RESTRICTED' });
  await expect(rename(admin, adminMember, 'new-login')).rejects.toMatchObject({ message: 'USERNAME_CHANGE_RESTRICTED' });
  await expect(rename(admin, firstMember, 'new-login')).rejects.toMatchObject({ message: 'USERNAME_CHANGE_RESTRICTED' });
  await expect(rename(admin, secondMember, 'new-login')).rejects.toMatchObject({ message: 'USERNAME_CHANGE_RESTRICTED' });
  await expect(rename(admin, outsideMember, 'new-login')).rejects.toMatchObject({ message: 'MEMBER_NOT_FOUND' });
  await expect(rename(admin, member, 'not valid')).rejects.toMatchObject({ message: 'INVALID_INPUT' });
  await expect(rename(admin, member, ' OwNeR ')).rejects.toMatchObject({ message: 'USERNAME_TAKEN' });
  expect(await scalar("select app_login_identity('before-rename') as value")).toEqual({ userId: authUser, email });

  const lease = await scalar<{ lease: string }>('select app_begin_password_reset($1,$2,null,$3) as value', admin, club, member);
  await expect(rename(admin, member, 'new-login')).rejects.toMatchObject({ message: 'PASSWORD_RESET_PENDING' });
  await db.query('select app_finish_password_reset($1,$2)', [authUser, lease?.lease]);

  await db.exec('set role authenticated');
  try {
    await expect(rename(admin, member, 'new-login')).rejects.toMatchObject({ code: '42501' });
  } finally { await db.exec('reset role'); }
  await db.exec('set role service_role');
  try {
    await rename(admin, member, ' NEW-Login ');
    await rename(admin, member, 'new-login');
  } finally { await db.exec('reset role'); }

  expect(await scalar("select app_login_identity('new-login') as value")).toEqual({ userId: authUser, email });
  expect(await scalar("select app_login_identity('before-rename') as value")).toBeNull();
  expect(await scalar('select encrypted_password as value from auth.users where id = $1', authUser)).toBe(hash);
  expect(await scalar('select id as value from team_memberships where user_id = $1 and team_id = $2', authUser, club)).toBe(member);
  expect(await scalar('select app_category_access($1,$2,$3) as value', authUser, club, adult)).toBe(true);

  await db.query("insert into team_memberships(team_id,user_id,role,active) values ($1,$2,'player',false)", [otherClub, authUser]);
  await expect(rename(admin, member, 'shared-login')).rejects.toMatchObject({ message: 'USERNAME_CHANGE_RESTRICTED' });
});

it('checks names, recovers a tagged Auth result and assigns existing players without changing their passwords', async () => {
  const attempt = id(101);
  const authUser = id(102);
  const create = (finish: boolean, options = { actor: admin as string, username: 'bulk-player', categories: [junior, adult] as string[] }) =>
    scalar<{ memberId: string | null; userId: string | null }>(
      'select app_bulk_player_create($1,$2,$3,$4,$5,$6,$7) as value',
      options.actor, club, options.categories, attempt, options.username, 'Bulk Player', finish);
  expect(await scalar('select app_bulk_player_names($1,$2,$3,$4) as value', coach, club, [adult], ['SAM', 'OWneR', 'bulk-player']))
    .toEqual({ sam: 'existing', owner: 'taken', 'bulk-player': 'available' });
  await expect(create(false, { actor: coach, username: 'bulk-player', categories: [adult, junior] }))
    .rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
  expect(await create(false)).toEqual({ memberId: null, userId: null });
  await db.query("insert into auth.users(id,email,encrypted_password,raw_app_meta_data) values ($1,'user-bulk-player@login.gamereview.invalid',$2,$3)",
    [authUser, hash, { game_review_bulk_row: attempt }]);
  expect(await create(false)).toEqual({ memberId: null, userId: authUser });
  const result = await create(true);
  expect(result).toMatchObject({ memberId: expect.any(String), userId: authUser });
  expect(await create(true)).toEqual({ memberId: result?.memberId, userId: null });
  await expect(create(true, { actor: admin, username: 'another-player', categories: [adult, junior] }))
    .rejects.toMatchObject({ message: 'BULK_ATTEMPT_REUSED' });
  const duplicate = scalar('select app_bulk_player_create($1,$2,$3,$4,$5,$6,false) as value',
    admin, club, [adult], id(103), 'BULK-PLAYER', 'Duplicate');
  await expect(duplicate).rejects.toMatchObject({ message: 'USERNAME_TAKEN' });
  expect(await scalar('select count(*)::int as value from team_memberships where user_id = $1', authUser)).toBe(1);
  expect(await scalar('select count(*)::int as value from category_memberships where membership_id = $1', result?.memberId)).toBe(2);

  const assign = (name: string, categories: string[]) =>
    scalar('select app_bulk_assign_player($1,$2,$3,$4) as value', coach, club, categories, name);
  expect(await assign('sam', [adult])).toBe(firstMember);
  expect(await assign('SAM', [adult])).toBe(firstMember);
  await expect(assign('elsewhere', [adult])).rejects.toMatchObject({ message: 'MEMBER_NOT_FOUND' });
  await expect(assign('sam', [adult, junior])).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
  expect(await scalar('select encrypted_password as value from auth.users where id = $1', first)).toBe(hash);
  expect(await scalar("select has_function_privilege('authenticated','app_bulk_player_create(uuid,uuid,uuid[],uuid,text,text,boolean)','EXECUTE') as value")).toBe(false);
});

it('recovers a lost Auth creation response through the bulk API and never overwrites credentials', async () => {
  const authUser = id(113);
  const body = { action: 'create', categoryIds: [adult], attemptId: id(114), username: 'recovered-player',
    displayName: 'Recovered Player', role: 'player', password: 'fixture-private' };
  const env = { APP_ENV: 'local', SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable',
    SUPABASE_SERVER_SECRET_KEY: 'fixture-server-key' } as const;
  const claims = { iss: `${env.SUPABASE_URL}/auth/v1`, aud: 'authenticated', sub: admin, exp: Math.floor(Date.now() / 1000) + 600 };
  const headers = { Authorization: `Bearer fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`, 'Content-Type': 'application/json' };
  let authCreations = 0;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/auth/v1/user') return Response.json({ id: admin });
    const data = JSON.parse(String(init.body));
    if (url.pathname === '/auth/v1/admin/users') {
      authCreations++;
      expect(data.app_metadata).toEqual({ game_review_bulk_row: body.attemptId });
      await db.query('insert into auth.users(id,email,encrypted_password,raw_app_meta_data) values ($1,$2,$3,$4)',
        [authUser, data.email, hash, data.app_metadata]);
      throw new TypeError('Simulated lost Auth response');
    }
    if (url.pathname === '/auth/v1/token') {
      return data.password === body.password ? Response.json({ user: { id: authUser }, access_token: 'fixture', refresh_token: 'fixture' })
        : Response.json({}, { status: 400 });
    }
    if (url.pathname.endsWith('/app_login_identity')) {
      return Response.json(await scalar('select app_login_identity($1) as value', data.p_username) ?? null);
    }
    expect(url.pathname).toBe('/rest/v1/rpc/app_bulk_player_create');
    return Response.json(await scalar('select app_bulk_player_create($1,$2,$3,$4,$5,$6,$7) as value',
      data.p_actor, data.p_team, data.p_categories, data.p_attempt, data.p_username, data.p_name, data.p_finish));
  });
  try {
    const confirm = (password: string) => app.request(`/api/v1/teams/${club}/members/bulk`,
      { method: 'POST', body: JSON.stringify({ ...body, password }), headers }, env);
    expect((await confirm(body.password)).status).toBe(502);
    const recovered = await confirm(body.password);
    expect(recovered.status).toBe(200);
    const result = await recovered.json();
    expect(result).toEqual({ id: expect.any(String), credentialsConfirmed: true });
    expect(await (await confirm('different-password')).json()).toEqual({ id: result.id, credentialsConfirmed: false });
    expect(authCreations).toBe(1);
    expect(await scalar('select encrypted_password as value from auth.users where id=$1', authUser)).toBe(hash);
  } finally { vi.unstubAllGlobals(); }
});
