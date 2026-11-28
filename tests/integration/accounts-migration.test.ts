import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';

const db = new PGlite();
const admin = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const otherAdmin = '7565333d-ff15-4655-ac62-7a5c8aa34e2d';
const player = '9165333d-ff15-4655-ac62-7a5c8aa34e2d';
const linked = '51b4959d-50d5-4dc5-b07d-7ba949797638';
const one = '8be46735-cf65-4baf-8610-a300114ecf48';
const two = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
const memberAdmin = 'eec328b1-8335-49c0-bbcc-763d9d388901';
const memberOther = 'eec328b1-8335-49c0-bbcc-763d9d388902';
const match = 'eec328b1-8335-49c0-bbcc-763d9d388903';
const recording = 'eec328b1-8335-49c0-bbcc-763d9d388904';
const note = 'eec328b1-8335-49c0-bbcc-763d9d388905';

beforeAll(async () => {
  await db.exec(`create schema auth; create table auth.users (id uuid primary key);
    create role anon; create role authenticated; create role service_role bypassrls;`);
  for (const file of ['20261127000000_identity_and_teams.sql', '20261129000000_core_records.sql', '20261129010000_team_administration.sql']) {
    await db.exec(await readFile(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8'));
  }
  await db.query('insert into auth.users values ($1), ($2), ($3), ($4)', [admin, otherAdmin, player, linked]);
  await db.query("insert into profiles (user_id, display_name) values ($1, 'Admin'), ($2, 'Other admin'), ($3, 'Shared player')", [admin, otherAdmin, linked]);
  await db.query("insert into teams (id, name) values ($1, 'First team'), ($2, 'Second team')", [one, two]);
  await db.query(`insert into team_memberships (id, team_id, user_id, role) values ($1, $2, $3, 'admin'), ($4, $5, $6, 'admin')`,
    [memberAdmin, one, admin, memberOther, two, otherAdmin]);
}, 25_000);

afterAll(() => db.close());

async function add(actor: string, team: string, user: string, code: string, link = false) {
  const result = await db.query<{ id: string }>("select app_add_player($1,$2,$3,'Team name',$4,12::smallint,$5) as id", [actor, team, user, code, link]);
  return result.rows[0]!.id;
}

function edit(actor: string, team: string, member: string, role: string, active: boolean, code: string | null) {
  return db.query("select app_update_member($1,$2,$3,'Changed name',$4,18::smallint,$5,$6)", [actor, team, member, code, role, active]);
}

it('keeps browser roles out of the core schema and approval/mutation RPCs', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await db.exec(`set role ${role}`);
    try {
      await expect(db.query("insert into team_link_approvals (team_id,user_id) values ($1,$2)", [one, linked])).rejects.toMatchObject({ code: '42501' });
      if (role !== 'service_role') {
        await expect(db.query('select * from recordings')).rejects.toMatchObject({ code: '42501' });
        await expect(db.query('select app_me($1)', [admin])).rejects.toMatchObject({ code: '42501' });
      }
    } finally { await db.exec('reset role'); }
  }
});

it('scopes links, roster changes and reset authority to a team and protects the last admin', async () => {
  await db.exec('set role service_role');
  let playerMember: string;
  try {
    await expect(add(admin, two, player, 'P01')).rejects.toMatchObject({ message: 'TEAM_ADMIN_REQUIRED' });
    await expect(edit(admin, one, memberOther, 'player', true, 'P07')).rejects.toMatchObject({ message: 'MEMBER_NOT_FOUND' });
    await expect(edit(admin, one, memberAdmin, 'player', true, 'P07')).rejects.toMatchObject({ message: 'LAST_TEAM_ADMIN' });
    await expect(edit(admin, one, memberAdmin, 'admin', false, null)).rejects.toMatchObject({ message: 'LAST_TEAM_ADMIN' });
    await expect(add(admin, one, linked, 'P02', true)).rejects.toMatchObject({ message: 'LINK_APPROVAL_REQUIRED' });
    playerMember = await add(admin, one, player, 'P01');
    await expect(edit(player, one, playerMember, 'admin', true, 'P01')).rejects.toMatchObject({ message: 'TEAM_ADMIN_REQUIRED' });
    await expect(edit(admin, one, playerMember, 'player', true, 'P03')).rejects.toMatchObject({ message: 'PLAYER_CODE_IMMUTABLE' });
  } finally { await db.exec('reset role'); }

  await db.query('insert into team_link_approvals (team_id,user_id) values ($1,$2), ($3,$4)', [one, linked, two, player]);
  await db.exec('set role service_role');
  try {
    const linkedMember = await add(admin, one, linked, 'P02', true);
    await expect(add(admin, one, linked, 'P09', true)).rejects.toMatchObject({ message: 'LINK_APPROVAL_REQUIRED' });
    expect((await db.query('select display_name from profiles where user_id = $1', [linked])).rows).toEqual([{ display_name: 'Shared player' }]);
    await expect(db.query('select app_begin_password_reset($1,$2,$3)', [admin, one, linkedMember])).rejects.toMatchObject({ message: 'PASSWORD_RESET_RESTRICTED' });
    const reset = await db.query<{ reset: { userId: string; lease: string } }>('select app_begin_password_reset($1,$2,$3) as reset', [admin, one, playerMember]);
    expect(reset.rows[0]?.reset.userId).toBe(player);
    await expect(add(otherAdmin, two, player, 'P01', true)).rejects.toMatchObject({ message: 'PASSWORD_RESET_PENDING' });
    await db.query('select app_finish_password_reset($1,$2)', [player, reset.rows[0]!.reset.lease]);
    const secondMembership = await add(otherAdmin, two, player, 'P01', true);
    await edit(otherAdmin, two, secondMembership, 'player', false, 'P01');
    await expect(db.query('select app_begin_password_reset($1,$2,$3)', [admin, one, playerMember])).rejects.toMatchObject({ message: 'PASSWORD_RESET_RESTRICTED' });
    await edit(admin, one, playerMember, 'player', false, 'P01');
    expect((await db.query<{ account: { teams: unknown[] } }>('select app_me($1) as account', [player])).rows[0]?.account.teams).toEqual([]);
    expect((await db.query('select active from team_memberships where id = $1', [playerMember])).rows).toEqual([{ active: false }]);
  } finally { await db.exec('reset role'); }
});

it('rejects cross-team references and preserves recording identity through archive and restore', async () => {
  const sha = 'a'.repeat(64);
  await db.query("insert into matches (id,team_id,opponent,match_date) values ($1,$2,'Rivals','2026-11-01')", [match, one]);
  const recordingInsert = `insert into recordings (id,team_id,match_id,import_key,title,display_order,duration_ms,original_filename,original_size_bytes, original_sha256)
    values ($1,$2,$3,'H1','First half',0,5000,'game.mp4',500,$4)`;
  await expect(db.query(recordingInsert, [recording, two, match, sha])).rejects.toMatchObject({ code: '23503' });
  await db.query(recordingInsert, [recording, one, match, sha]);
  const asset = `insert into recording_assets (team_id,recording_id,object_key,size_bytes,sha256,status,deleted_at) values ($1,$2,$3,500,$4,$5,$6)`;
  await expect(db.query(asset, [one, recording, 'recordings/invalid', 'b'.repeat(64), 'pending', null])).rejects.toMatchObject({ code: '23503' });
  await db.query(asset, [one, recording, 'recordings/first', sha, 'archived', new Date().toISOString()]);
  await db.query(asset, [one, recording, 'recordings/restored', sha, 'available', null]);
  await db.query("insert into notes (id,team_id,recording_id,recording_duration_ms,start_ms,end_ms,feedback,audience) values ($1,$2,$3,5000,1000,1200,'Scan','assigned')", [note, one, recording]);
  await expect(db.query('insert into note_assignments (team_id,note_id,membership_id) values ($1,$2,$3)', [one, note, memberOther])).rejects.toMatchObject({ code: '23503' });
  const restored = await db.query("select recording_id from recording_assets where status = 'available'");
  expect(restored.rows).toEqual([{ recording_id: recording }]);
});
