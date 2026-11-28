alter table public.team_memberships add column display_name text check (char_length(btrim(display_name)) between 1 and 120);
alter table public.profiles
  add column managed_by_team_id uuid references public.teams(id),
  add column password_reset_lease uuid,
  add column password_reset_until timestamptz,
  add constraint profiles_reset_lease_pair check ((password_reset_lease is null) = (password_reset_until is null));

-- The trusted owner approves a particular existing identity for one team.
create table public.team_link_approvals (
  team_id uuid not null references public.teams(id),
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '7 days',
  primary key (team_id, user_id)
);
alter table public.team_link_approvals enable row level security;
revoke all on public.team_link_approvals from public, anon, authenticated, service_role;
grant select, delete on public.team_link_approvals to service_role;

create function public.app_require_team_admin(p_actor uuid, p_team uuid) returns void
language plpgsql stable security invoker set search_path = '' as $$
begin
  if not exists (
    select from public.team_memberships m join public.teams t on t.id = m.team_id
    where m.team_id = p_team and m.user_id = p_actor and m.role = 'admin' and m.active and t.active
  ) then
    raise sqlstate 'PT403' using message = 'TEAM_ADMIN_REQUIRED';
  end if;
end;
$$;

create function public.app_me(p_actor uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'userId', p_actor,
    'displayName', (select p.display_name from public.profiles p where p.user_id = p_actor),
    'teams', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'role', m.role) order by t.name, t.id)
      from public.team_memberships m join public.teams t on t.id = m.team_id
      where m.user_id = p_actor and m.active and t.active
    ), '[]'::jsonb)
  );
$$;

create function public.app_roster(p_actor uuid, p_team uuid, p_after uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_require_team_admin(p_actor, p_team);
  return coalesce((
    select jsonb_agg(to_jsonb(roster) order by roster.id)
    from (
      select m.id, m.user_id as "userId", coalesce(m.display_name, p.display_name) as "displayName",
        m.role, m.active, m.player_code as "playerCode", m.shirt_number as "shirtNumber",
        (m.active and m.role = 'player' and coalesce(p.managed_by_team_id = p_team, false) and not exists (
          select from public.team_memberships other where other.user_id = m.user_id and other.team_id <> p_team
        )) as "canResetPassword"
      from public.team_memberships m join public.profiles p on p.user_id = m.user_id
      where m.team_id = p_team and (p_after is null or m.id > p_after)
      order by m.id limit 51
    ) roster
  ), '[]'::jsonb);
end;
$$;

create function public.app_check_player_creation(p_actor uuid, p_team uuid, p_code text) returns void
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_require_team_admin(p_actor, p_team);
  if exists (select from public.team_memberships where team_id = p_team and player_code = p_code) then
    raise sqlstate 'PT409' using message = 'PLAYER_CODE_TAKEN';
  end if;
end;
$$;

-- All roster mutations and reset claims use the same lock. The timed reset
-- lease bridges the database transaction and the external Auth password write.
create function public.app_add_player(p_actor uuid, p_team uuid, p_user uuid, p_name text, p_code text,
  p_shirt smallint, p_link boolean) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare member_id uuid;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_check_player_creation(p_actor, p_team, p_code);
  if exists (select from public.profiles where user_id = p_user and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  if p_link then
    delete from public.team_link_approvals where team_id = p_team and user_id = p_user and expires_at > now();
    if not found then raise sqlstate 'PT403' using message = 'LINK_APPROVAL_REQUIRED'; end if;
  end if;
  if exists (select from public.team_memberships where user_id = p_user and team_id = p_team) then
    raise sqlstate 'PT409' using message = 'ALREADY_MEMBER';
  end if;
  insert into public.profiles(user_id, display_name, managed_by_team_id)
    values (p_user, p_name, case when p_link then null else p_team end)
    on conflict (user_id) do nothing;
  insert into public.team_memberships(team_id, user_id, role, display_name, player_code, shirt_number)
    values (p_team, p_user, 'player', p_name, p_code, p_shirt) returning id into member_id;
  return member_id;
end;
$$;

create function public.app_update_member(p_actor uuid, p_team uuid, p_member uuid, p_name text,
  p_code text, p_shirt smallint, p_role text, p_active boolean) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.team_memberships;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_team_admin(p_actor, p_team);
  select * into target from public.team_memberships where team_id = p_team and id = p_member;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if exists (select from public.profiles where user_id = target.user_id and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  if target.role = 'admin' and target.active and (p_role <> 'admin' or not p_active) and not exists (
    select from public.team_memberships m where m.team_id = p_team and m.id <> target.id and m.active and m.role = 'admin'
  ) then
    raise sqlstate 'PT409' using message = 'LAST_TEAM_ADMIN';
  end if;
  if target.player_code is not null and target.player_code is distinct from p_code then
    raise sqlstate 'PT409' using message = 'PLAYER_CODE_IMMUTABLE';
  end if;
  if p_code is not null and exists (
    select from public.team_memberships where team_id = p_team and player_code = p_code and id <> p_member
  ) then
    raise sqlstate 'PT409' using message = 'PLAYER_CODE_TAKEN';
  end if;
  update public.team_memberships set display_name = p_name, player_code = p_code, shirt_number = p_shirt,
    role = p_role, active = p_active where team_id = p_team and id = p_member;
end;
$$;

create function public.app_begin_password_reset(p_actor uuid, p_team uuid, p_member uuid) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  target public.team_memberships;
  lease uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_team_admin(p_actor, p_team);
  select * into target from public.team_memberships where team_id = p_team and id = p_member;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if not target.active or target.role <> 'player' or not exists (
    select from public.profiles where user_id = target.user_id and managed_by_team_id = p_team
  ) or exists (
    select from public.team_memberships where user_id = target.user_id and team_id <> p_team
  ) then
    raise sqlstate 'PT403' using message = 'PASSWORD_RESET_RESTRICTED';
  end if;
  update public.profiles set password_reset_lease = lease, password_reset_until = now() + interval '2 minutes'
    where user_id = target.user_id and (password_reset_until is null or password_reset_until <= now());
  if not found then raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING'; end if;
  return jsonb_build_object('userId', target.user_id, 'lease', lease);
end;
$$;

create function public.app_finish_password_reset(p_user uuid, p_lease uuid) returns void
language sql security invoker set search_path = '' as $$
  update public.profiles set password_reset_lease = null, password_reset_until = null
  where user_id = p_user and password_reset_lease = p_lease;
$$;

revoke all on function public.app_require_team_admin(uuid, uuid), public.app_me(uuid),
  public.app_roster(uuid, uuid, uuid), public.app_check_player_creation(uuid, uuid, text),
  public.app_add_player(uuid, uuid, uuid, text, text, smallint, boolean),
  public.app_update_member(uuid, uuid, uuid, text, text, smallint, text, boolean),
  public.app_begin_password_reset(uuid, uuid, uuid), public.app_finish_password_reset(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.app_require_team_admin(uuid, uuid), public.app_me(uuid),
  public.app_roster(uuid, uuid, uuid), public.app_check_player_creation(uuid, uuid, text),
  public.app_add_player(uuid, uuid, uuid, text, text, smallint, boolean),
  public.app_update_member(uuid, uuid, uuid, text, text, smallint, text, boolean),
  public.app_begin_password_reset(uuid, uuid, uuid), public.app_finish_password_reset(uuid, uuid)
  to service_role;
