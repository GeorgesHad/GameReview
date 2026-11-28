import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';

const db = new PGlite();
const uid = (n: number) => `ab000000-1234-4000-8000-${String(n).padStart(12, '0')}`;
const [owner, outsider, veteran, coach, player, elevated, team, otherTeam, ownerMember, veteranMember, match, recording, personal, audience] =
  [uid(1), uid(2), uid(3), uid(4), uid(5), uid(6), uid(7), uid(8), uid(9), uid(10), uid(11), uid(12), uid(13), uid(14)] as const;
let general: string;
let otherGeneral: string;
let senior: string;
let coachMember: string;
let playerMember: string;

async function migration(file: string) {
  await db.exec(await readFile(new URL(`../../supabase/${file}`, import.meta.url), 'utf8'));
}
async function scalar<T>(sql: string, ...args: unknown[]) {
  return (await db.query<{ value: T }>(sql, args)).rows[0]?.value;
}
const roster = (actor: string, organization: string, category: string | null) => db.query('select app_org_roster($1,$2,$3,null)', [actor, organization, category]);
const access = (actor: string, organization: string, category: string) => scalar<boolean>('select app_category_access($1,$2,$3) as value', actor, organization, category);
const add = (actor: string, organization: string, category: string, user: string, role: string, link = false) =>
  scalar<string>("select app_org_add_member($1,$2,$3,$4,'Member',$5,$6) as value", actor, organization, category, user, role, link);
const editTeam = (actor: string, organization: string, member: string, role: string, active = true) =>
  db.query("select app_update_team_member($1,$2,$3,'Member',$4,$5)", [actor, organization, member, role, active]);
const removeCategory = (actor: string, category: string, member: string) => db.query('select app_update_category_member($1,$2,$3,$4,null,true)', [actor, team, category, member]);
const reset = (actor: string, category: string, member: string) => scalar<{ userId: string; lease: string }>('select app_begin_password_reset($1,$2,$3,$4) as value', actor, team, category, member);

beforeAll(async () => {
  await db.exec('create schema auth; create table auth.users (id uuid primary key); create role anon; create role authenticated; create role service_role bypassrls;');
  for (const file of ['migrations/20261127000000_identity_and_teams.sql', 'dev-only/migrations/20261128000000_video_poc.sql',
    'migrations/20261129000000_core_records.sql', 'migrations/20261129010000_team_administration.sql']) await migration(file);
  await db.query('insert into auth.users values ($1),($2),($3),($4),($5),($6)', [owner, outsider, veteran, coach, player, elevated]);
  await db.query("insert into profiles(user_id,display_name) values ($1,'Lead'),($2,'Outside lead'),($3,'Veteran')", [owner, outsider, veteran]);
  await db.query("insert into teams(id,name) values ($1,'Club A'),($2,'Club B')", [team, otherTeam]);
  await db.query("insert into team_memberships(id,team_id,user_id,role,player_code,shirt_number) values ($1,$2,$3,'admin',null,null),($4,$2,$5,'player','OLD',10)", [ownerMember, team, owner, veteranMember, veteran]);
  await db.query("insert into team_memberships(team_id,user_id,role) values ($1,$2,'admin')", [otherTeam, outsider]);
  await db.query("insert into matches(id,team_id,opponent,match_date) values ($1,$2,'Rivals','2026-11-01')", [match, team]);
  await db.query("insert into recordings(id,team_id,match_id,import_key,title,display_order,duration_ms,original_filename,original_size_bytes,original_sha256) values ($1,$2,$3,'H1','First half',0,5000,'game.mp4',500,$4)", [recording, team, match, 'a'.repeat(64)]);
  await db.query(`insert into notes(id,team_id,recording_id,recording_duration_ms,start_ms,end_ms,feedback,audience)
    values ($1,$2,$3,5000,1000,1200,'Scan','assigned'),($4,$2,$3,5000,2000,2400,'Press','team')`, [personal, team, recording, audience]);
  await db.query('insert into note_assignments(team_id,note_id,membership_id) values ($1,$2,$3)', [team, personal, veteranMember]);
  for (const file of ['migrations/20261129020000_categories_and_roles.sql', 'migrations/20261129030000_category_administration.sql',
    'dev-only/migrations/20261129040000_video_poc_elevated_coach.sql']) await migration(file);
  general = (await scalar<string>("select id as value from categories where team_id=$1 and name='General'", team))!;
  otherGeneral = (await scalar<string>("select id as value from categories where team_id=$1 and name='General'", otherTeam))!;
}, 25_000);
afterAll(() => db.close());

it('migrates legacy roles, matches and feedback without changing any historical UUIDs', async () => {
  expect(await scalar('select role as value from team_memberships where id=$1', ownerMember)).toBe('elevated_coach');
  expect(await scalar('select category_id as value from matches where id=$1', match)).toBe(general);
  expect(await scalar('select match_id as value from recordings where id=$1', recording)).toBe(match);
  expect(await scalar('select audience as value from notes where id=$1', audience)).toBe('category');
  expect(await scalar('select membership_id as value from note_assignments where note_id=$1', personal)).toBe(veteranMember);
  expect(await scalar("select count(*)::int as value from information_schema.columns where table_name='team_memberships' and column_name in ('player_code','shirt_number')")).toBe(0);
  expect(await access(veteran, team, general)).toBe(true);
  expect(await access(owner, team, otherGeneral)).toBe(false);
  await expect(db.query('update matches set category_id=$1 where id=$2', [otherGeneral, match])).rejects.toMatchObject({ code: '23503' });
  await db.exec('set role authenticated');
  try {
    await expect(db.query('select * from category_memberships')).rejects.toMatchObject({ code: '42501' });
    await expect(roster(owner, team, general)).rejects.toMatchObject({ code: '42501' });
  } finally { await db.exec('reset role'); }
});

it('isolates category rosters and lets elevated coaches create and assign regular coaches', async () => {
  await db.exec('set role service_role');
  try {
    senior = (await scalar<string>("select app_save_category($1,$2,null,'Senior') as value", owner, team))!;
    expect(await access(owner, team, senior)).toBe(true);
    coachMember = (await add(owner, team, general, coach, 'coach'))!;
    expect(await access(coach, team, general)).toBe(true);
    expect(await access(coach, team, senior)).toBe(false);
    await expect(roster(coach, team, senior)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(roster(coach, team, null)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(roster(owner, otherTeam, otherGeneral)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(roster(owner, team, otherGeneral)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(add(coach, team, general, player, 'coach')).rejects.toMatchObject({ message: 'COACH_MANAGEMENT_REQUIRED' });
    await expect(removeCategory(coach, general, coachMember)).rejects.toMatchObject({ message: 'SELF_MANAGEMENT_FORBIDDEN' });
    await expect(add(coach, team, general, coach, 'player', true)).rejects.toMatchObject({ message: 'SELF_MANAGEMENT_FORBIDDEN' });
    await expect(add(owner, team, senior, coach, 'player', true)).resolves.toBe(coachMember);
    expect(await access(coach, team, senior)).toBe(true);
    playerMember = (await add(coach, team, general, player, 'player'))!;
    expect(await access(player, team, general)).toBe(true);
    await expect(roster(player, team, general)).rejects.toMatchObject({ message: 'ROSTER_SCOPE_REQUIRED' });
    await expect(add(coach, team, senior, player, 'player', true)).resolves.toBe(playerMember);
    expect(await access(player, team, senior)).toBe(true);
    await expect(removeCategory(coach, general, playerMember)).resolves.toBeDefined();
    expect(await access(player, team, general)).toBe(false);
    expect(await access(player, team, senior)).toBe(true);
    expect(await scalar('select user_id as value from team_memberships where id=$1', playerMember)).toBe(player);
    await expect(db.query('insert into note_assignments(team_id,note_id,membership_id) values ($1,$2,$3)', [team, personal, playerMember])).rejects.toMatchObject({ code: '23514' });
    await removeCategory(coach, general, veteranMember);
    expect(await access(veteran, team, general)).toBe(false);
    expect(await scalar('select membership_id as value from note_assignments where note_id=$1', personal)).toBe(veteranMember);
  } finally { await db.exec('reset role'); }
});

it('keeps resets in scope, denies self-authorization and serializes elevated-coach changes', async () => {
  await db.exec('set role service_role');
  try {
    await expect(editTeam(owner, team, ownerMember, 'coach')).rejects.toMatchObject({ message: 'SELF_MANAGEMENT_FORBIDDEN' });
    const elevatedMember = (await add(owner, team, general, elevated, 'coach'))!;
    await expect(removeCategory(coach, general, elevatedMember)).rejects.toMatchObject({ message: 'COACH_MANAGEMENT_REQUIRED' });
    await editTeam(owner, team, elevatedMember, 'elevated_coach');
    expect(await access(elevated, team, senior)).toBe(true);
    await editTeam(owner, team, elevatedMember, 'coach');
    expect(await access(elevated, team, senior)).toBe(false);
    await add(owner, team, general, player, 'player', true);
    await expect(reset(elevated, general, playerMember)).rejects.toMatchObject({ message: 'PASSWORD_RESET_RESTRICTED' });
    const claim = await reset(coach, general, playerMember);
    expect(claim?.userId).toBe(player);
    await expect(removeCategory(owner, senior, playerMember)).rejects.toMatchObject({ message: 'PASSWORD_RESET_PENDING' });
    await db.query('select app_finish_password_reset($1,$2)', [player, claim!.lease]);
    await editTeam(owner, team, elevatedMember, 'elevated_coach');
    const results = await Promise.allSettled([
      editTeam(owner, team, elevatedMember, 'coach'), editTeam(elevated, team, ownerMember, 'coach'),
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(await scalar("select count(*)::int as value from team_memberships where team_id=$1 and role='elevated_coach' and active", team)).toBe(1);
  } finally { await db.exec('reset role'); }
  await expect(add(outsider, otherTeam, otherGeneral, player, 'player', true)).rejects.toMatchObject({ message: 'LINK_APPROVAL_REQUIRED' });
  await db.query('insert into team_link_approvals(team_id,user_id) values ($1,$2)', [otherTeam, player]);
  await db.exec('set role service_role');
  try {
    await add(outsider, otherTeam, otherGeneral, player, 'player', true);
    await expect(reset(coach, general, playerMember)).rejects.toMatchObject({ message: 'PASSWORD_RESET_RESTRICTED' });
    expect(await access(player, otherTeam, otherGeneral)).toBe(true);
    const reservation = await scalar<{ result: string }>("select video_poc_reserve($1,$2,$3,'clip.mp4',100,2000,$4,10000) as value", uid(20), otherTeam, outsider, 'a'.repeat(64));
    expect(reservation?.result).toBe('created');
    expect((await scalar<{ result: string }>("select video_poc_reserve($1,$2,$3,'clip.mp4',100,2000,$4,10000) as value", uid(21), team, coach, 'a'.repeat(64)))?.result).toBe('forbidden');
  } finally { await db.exec('reset role'); }
});
