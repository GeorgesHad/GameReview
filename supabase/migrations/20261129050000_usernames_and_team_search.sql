-- Internal aliases never replace or modify an existing Supabase Auth identity.
create table public.account_usernames (
  user_id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9][a-z0-9_-]{2,47}$')
);
alter table public.account_usernames enable row level security;
revoke all on public.account_usernames from public, anon, authenticated;
grant select, insert on public.account_usernames to service_role;

with candidates as (
  select id, left(trim(both '-_' from regexp_replace(lower(split_part(coalesce(email, ''), '@', 1)), '[^a-z0-9_-]+', '-', 'g')), 48) as base
  from auth.users
), ranked as (
  select id, base, row_number() over (partition by base order by id) as position from candidates
)
insert into public.account_usernames(user_id, username)
select id, case when position = 1 and base ~ '^[a-z0-9][a-z0-9_-]{2,47}$' and base !~ '^legacy-[a-f0-9]{32}$'
  then base else 'legacy-' || replace(id::text, '-', '') end from ranked;

-- Only the privileged Worker can resolve a username to an Auth identifier.
create function public.app_login_identity(p_username text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('userId', a.id, 'email', a.email)
  from public.account_usernames u join auth.users a on a.id = u.user_id
  where u.username = lower(trim(p_username)) and a.email is not null and a.email <> '';
$$;

alter table public.team_memberships drop constraint team_memberships_role_check;
update public.team_memberships set role = 'admin' where role = 'elevated_coach';
alter table public.team_memberships add constraint team_memberships_role_check check (role in ('player', 'coach', 'admin'));


create or replace function public.app_category_access(p_actor uuid, p_team uuid, p_category uuid) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.categories c join public.teams t on t.id = c.team_id
    join public.team_memberships m on m.team_id = t.id
    where c.team_id = p_team and c.id = p_category and m.user_id = p_actor and t.active and m.active
      and (m.role = 'admin' or exists (
        select from public.category_memberships cm where cm.category_id = c.id and cm.membership_id = m.id and cm.active
      ))
  );
$$;

create or replace function public.app_require_roster(p_actor uuid, p_team uuid, p_category uuid) returns text
language plpgsql stable security invoker set search_path = '' as $$
declare actor_role text := public.app_team_role(p_actor, p_team);
begin
  if actor_role is null or actor_role = 'player' or (p_category is null and actor_role <> 'admin')
     or (p_category is not null and not public.app_category_access(p_actor, p_team, p_category)) then
    raise sqlstate 'PT403' using message = 'ROSTER_SCOPE_REQUIRED';
  end if;
  return actor_role;
end;
$$;

create or replace function public.app_me(p_actor uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'userId', p_actor,
    'username', (select u.username from public.account_usernames u where u.user_id = p_actor),
    'displayName', (select p.display_name from public.profiles p where p.user_id = p_actor),
    'teams', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'role', m.role, 'categories', coalesce((
        select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.name, c.id)
        from public.categories c where c.team_id = t.id and public.app_category_access(p_actor, t.id, c.id)
      ), '[]'::jsonb)) order by t.name, t.id)
      from public.team_memberships m join public.teams t on t.id = m.team_id
      where m.user_id = p_actor and m.active and t.active
    ), '[]'::jsonb)
  );
$$;

create or replace function public.app_can_reset_player(p_actor uuid, p_team uuid, p_member uuid) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.team_memberships m join public.profiles p on p.user_id = m.user_id
    where m.team_id = p_team and m.id = p_member and m.user_id <> p_actor and m.active and m.role = 'player'
      and p.managed_by_team_id = p_team
      and public.app_team_role(p_actor, p_team) in ('coach', 'admin')
      and not exists (select from public.team_memberships other where other.user_id = m.user_id and other.team_id <> p_team)
      and not exists (
        select from public.category_memberships cm where cm.membership_id = m.id and cm.active
          and not public.app_category_access(p_actor, p_team, cm.category_id)
      )
  );
$$;

create or replace function public.app_org_roster(p_actor uuid, p_team uuid, p_category uuid, p_after uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_require_roster(p_actor, p_team, p_category);
  return coalesce((
    select jsonb_agg(to_jsonb(roster) order by roster.id)
    from (
      select m.id, m.user_id as "userId", coalesce(here.display_name, m.display_name, p.display_name) as "displayName",
        u.username, m.role, m.active, public.app_can_reset_player(p_actor, p_team, m.id) as "canResetPassword",
        coalesce((select jsonb_agg(cm.category_id order by cm.category_id) from public.category_memberships cm
          where cm.membership_id = m.id and cm.active and public.app_category_access(p_actor, p_team, cm.category_id)), '[]'::jsonb) as "categoryIds"
      from public.team_memberships m join public.profiles p on p.user_id = m.user_id
      left join public.account_usernames u on u.user_id = m.user_id
      left join public.category_memberships here on here.membership_id = m.id and here.category_id = p_category and here.active
      where m.team_id = p_team and (p_after is null or m.id > p_after)
        and (p_category is null or (m.active and (here.membership_id is not null or m.role = 'admin')))
      order by m.id limit 51
    ) roster
  ), '[]'::jsonb);
end;
$$;

create or replace function public.app_check_provisioning(p_actor uuid, p_team uuid, p_category uuid, p_role text) returns text
language plpgsql stable security invoker set search_path = '' as $$
declare actor_role text := public.app_require_roster(p_actor, p_team, p_category);
begin
  if p_category is null or p_role not in ('player', 'coach') or (p_role = 'coach' and actor_role <> 'admin') then
    raise sqlstate 'PT403' using message = 'COACH_MANAGEMENT_REQUIRED';
  end if;
  return actor_role;
end;
$$;

create or replace function public.app_update_category_member(p_actor uuid, p_team uuid, p_category uuid, p_member uuid,
  p_name text, p_remove boolean) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  target public.team_memberships;
  actor_role text;
begin
  perform pg_advisory_xact_lock(771912, 1);
  actor_role := public.app_require_roster(p_actor, p_team, p_category);
  select m.* into target from public.team_memberships m join public.category_memberships cm on cm.membership_id = m.id
    where m.team_id = p_team and m.id = p_member and m.active and cm.category_id = p_category and cm.active;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if target.user_id = p_actor then raise sqlstate 'PT403' using message = 'SELF_MANAGEMENT_FORBIDDEN'; end if;
  if target.role = 'admin' or (actor_role = 'coach' and target.role <> 'player') then
    raise sqlstate 'PT403' using message = 'COACH_MANAGEMENT_REQUIRED';
  end if;
  if exists (select from public.profiles where user_id = target.user_id and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  update public.category_memberships set active = not p_remove,
    display_name = case when p_remove then display_name else p_name end
  where team_id = p_team and category_id = p_category and membership_id = p_member;
end;
$$;

create or replace function public.app_update_team_member(p_actor uuid, p_team uuid, p_member uuid, p_name text,
  p_role text, p_active boolean) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.team_memberships;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, null);
  select * into target from public.team_memberships where team_id = p_team and id = p_member;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if target.user_id = p_actor then raise sqlstate 'PT403' using message = 'SELF_MANAGEMENT_FORBIDDEN'; end if;
  if exists (select from public.profiles where user_id = target.user_id and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  if target.active and target.role = 'admin' and (p_role <> 'admin' or not p_active) and not exists (
    select from public.team_memberships m where m.team_id = p_team and m.id <> target.id and m.active and m.role = 'admin'
  ) then raise sqlstate 'PT409' using message = 'LAST_ADMIN'; end if;
  if (target.role = 'player' and p_role = 'admin') or (target.role = 'admin' and p_role = 'player') then
    raise sqlstate 'PT409' using message = 'COACH_TRANSITION_REQUIRED';
  end if;
  update public.team_memberships set display_name = p_name, role = p_role, active = p_active where team_id = p_team and id = p_member;
end;
$$;

create function public.app_check_account_creation(p_actor uuid, p_team uuid, p_category uuid, p_role text, p_username text) returns void
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_check_provisioning(p_actor, p_team, p_category, p_role);
  if exists (select from public.account_usernames where username = lower(trim(p_username))) then
    raise sqlstate 'PT409' using message = 'USERNAME_TAKEN';
  end if;
end;
$$;

create function public.app_create_roster_account(p_actor uuid, p_team uuid, p_category uuid, p_user uuid,
  p_name text, p_role text, p_username text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare member_id uuid;
begin
  member_id := public.app_org_add_member(p_actor, p_team, p_category, p_user, p_name, p_role, false);
  insert into public.account_usernames (user_id, username) values (p_user, lower(trim(p_username)))
    on conflict (username) do nothing;
  if not found then raise sqlstate 'PT409' using message = 'USERNAME_TAKEN'; end if;
  return member_id;
end;
$$;

create function public.app_team_directory(p_actor uuid, p_team uuid, p_search text, p_role text,
  p_category uuid, p_active boolean, p_after uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_require_roster(p_actor, p_team, null);
  if p_category is not null and not public.app_category_access(p_actor, p_team, p_category) then
    raise sqlstate 'PT404' using message = 'CATEGORY_NOT_FOUND';
  end if;
  return coalesce((select jsonb_agg(to_jsonb(page) order by page.id) from (
    select m.id, m.user_id as "userId", coalesce(m.display_name, p.display_name) as "displayName", u.username, m.role, m.active,
      public.app_can_reset_player(p_actor, p_team, m.id) as "canResetPassword",
      coalesce((select jsonb_agg(cm.category_id order by cm.category_id) from public.category_memberships cm
        where cm.membership_id = m.id and cm.active), '[]'::jsonb) as "categoryIds"
    from public.team_memberships m join public.profiles p on p.user_id = m.user_id
    left join public.account_usernames u on u.user_id = m.user_id
    where m.team_id = p_team and (p_after is null or m.id > p_after)
      and (p_role is null or m.role = p_role) and (p_active is null or m.active = p_active)
      and (p_search = '' or strpos(lower(coalesce(m.display_name, p.display_name)), lower(p_search)) > 0
        or strpos(u.username, lower(p_search)) > 0)
      and (p_category is null or (m.active and m.role = 'admin') or exists (
        select from public.category_memberships cm where cm.membership_id = m.id and cm.category_id = p_category and cm.active
      ))
    order by m.id limit 51
  ) page), '[]'::jsonb);
end;
$$;

create function public.app_available_players(p_actor uuid, p_team uuid, p_category uuid, p_search text, p_after uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_require_roster(p_actor, p_team, p_category);
  return coalesce((select jsonb_agg(to_jsonb(page) order by page.id) from (
    select m.id, coalesce(m.display_name, p.display_name) as "displayName", u.username
    from public.team_memberships m join public.profiles p on p.user_id = m.user_id
    left join public.account_usernames u on u.user_id = m.user_id
    where m.team_id = p_team and m.active and m.role = 'player' and (p_after is null or m.id > p_after)
      and (p_search = '' or strpos(lower(coalesce(m.display_name, p.display_name)), lower(p_search)) > 0
        or strpos(u.username, lower(p_search)) > 0)
      and not exists (select from public.category_memberships cm where cm.category_id = p_category and cm.membership_id = m.id and cm.active)
    order by m.id limit 51
  ) page), '[]'::jsonb);
end;
$$;

create function public.app_assign_existing_player(p_actor uuid, p_team uuid, p_category uuid, p_member uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.team_memberships;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, p_category);
  select * into target from public.team_memberships where team_id = p_team and id = p_member and active and role = 'player';
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if exists (select from public.profiles where user_id = target.user_id and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  insert into public.category_memberships(team_id, category_id, membership_id) values (p_team, p_category, target.id)
  on conflict (category_id, membership_id) do update set active = true;
end;
$$;

revoke all on function public.app_login_identity(text), public.app_check_account_creation(uuid, uuid, uuid, text, text),
  public.app_create_roster_account(uuid, uuid, uuid, uuid, text, text, text), public.app_team_directory(uuid, uuid, text, text, uuid, boolean, uuid),
  public.app_available_players(uuid, uuid, uuid, text, uuid), public.app_assign_existing_player(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.app_login_identity(text), public.app_check_account_creation(uuid, uuid, uuid, text, text),
  public.app_create_roster_account(uuid, uuid, uuid, uuid, text, text, text), public.app_team_directory(uuid, uuid, text, text, uuid, boolean, uuid),
  public.app_available_players(uuid, uuid, uuid, text, uuid), public.app_assign_existing_player(uuid, uuid, uuid, uuid) to service_role;
