create function public.app_team_role(p_actor uuid, p_team uuid) returns text
language sql stable security invoker set search_path = '' as $$
  select m.role from public.team_memberships m join public.teams t on t.id = m.team_id
  where m.team_id = p_team and m.user_id = p_actor and m.active and t.active;
$$;

-- For future match/media/note queries, this is the shared category access predicate.
create function public.app_category_access(p_actor uuid, p_team uuid, p_category uuid) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.categories c join public.teams t on t.id = c.team_id
    join public.team_memberships m on m.team_id = t.id
    where c.team_id = p_team and c.id = p_category and m.user_id = p_actor and t.active and m.active
      and (m.role = 'elevated_coach' or exists (
        select from public.category_memberships cm where cm.category_id = c.id and cm.membership_id = m.id and cm.active
      ))
  );
$$;

create function public.app_require_roster(p_actor uuid, p_team uuid, p_category uuid) returns text
language plpgsql stable security invoker set search_path = '' as $$
declare actor_role text := public.app_team_role(p_actor, p_team);
begin
  if actor_role is null or actor_role = 'player' or (p_category is null and actor_role <> 'elevated_coach')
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

create function public.app_update_profile(p_actor uuid, p_name text) returns void
language sql security invoker set search_path = '' as $$
  insert into public.profiles (user_id, display_name) values (p_actor, p_name)
  on conflict (user_id) do update set display_name = excluded.display_name, updated_at = now();
$$;

create function public.app_save_category(p_actor uuid, p_team uuid, p_category uuid, p_name text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare saved uuid;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, null);
  if p_category is null then
    insert into public.categories(team_id, name) values (p_team, p_name) returning id into saved;
  else
    update public.categories set name = p_name where team_id = p_team and id = p_category returning id into saved;
    if not found then raise sqlstate 'PT404' using message = 'CATEGORY_NOT_FOUND'; end if;
  end if;
  return saved;
exception when unique_violation then
  raise sqlstate 'PT409' using message = 'CATEGORY_NAME_TAKEN';
end;
$$;

create function public.app_can_reset_player(p_actor uuid, p_team uuid, p_member uuid) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.team_memberships m join public.profiles p on p.user_id = m.user_id
    where m.team_id = p_team and m.id = p_member and m.user_id <> p_actor and m.active and m.role = 'player'
      and p.managed_by_team_id = p_team
      and public.app_team_role(p_actor, p_team) in ('coach', 'elevated_coach')
      and not exists (select from public.team_memberships other where other.user_id = m.user_id and other.team_id <> p_team)
      and not exists (
        select from public.category_memberships cm where cm.membership_id = m.id and cm.active
          and not public.app_category_access(p_actor, p_team, cm.category_id)
      )
  );
$$;

create function public.app_org_roster(p_actor uuid, p_team uuid, p_category uuid, p_after uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_require_roster(p_actor, p_team, p_category);
  return coalesce((
    select jsonb_agg(to_jsonb(roster) order by roster.id)
    from (
      select m.id, m.user_id as "userId", coalesce(here.display_name, m.display_name, p.display_name) as "displayName",
        m.role, m.active, public.app_can_reset_player(p_actor, p_team, m.id) as "canResetPassword",
        coalesce((select jsonb_agg(cm.category_id order by cm.category_id) from public.category_memberships cm
          where cm.membership_id = m.id and cm.active and public.app_category_access(p_actor, p_team, cm.category_id)), '[]'::jsonb) as "categoryIds"
      from public.team_memberships m join public.profiles p on p.user_id = m.user_id
      left join public.category_memberships here on here.membership_id = m.id and here.category_id = p_category and here.active
      where m.team_id = p_team and (p_after is null or m.id > p_after)
        and (p_category is null or (m.active and (here.membership_id is not null or m.role = 'elevated_coach')))
      order by m.id limit 51
    ) roster
  ), '[]'::jsonb);
end;
$$;

create function public.app_check_provisioning(p_actor uuid, p_team uuid, p_category uuid, p_role text) returns text
language plpgsql stable security invoker set search_path = '' as $$
declare actor_role text := public.app_require_roster(p_actor, p_team, p_category);
begin
  if p_category is null or p_role not in ('player', 'coach') or (p_role = 'coach' and actor_role <> 'elevated_coach') then
    raise sqlstate 'PT403' using message = 'COACH_MANAGEMENT_REQUIRED';
  end if;
  return actor_role;
end;
$$;

create function public.app_org_add_member(p_actor uuid, p_team uuid, p_category uuid, p_user uuid,
  p_name text, p_role text, p_link boolean) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  target public.team_memberships;
  actor_role text;
begin
  perform pg_advisory_xact_lock(771912, 1);
  actor_role := public.app_check_provisioning(p_actor, p_team, p_category, p_role);
  if p_user = p_actor then raise sqlstate 'PT403' using message = 'SELF_MANAGEMENT_FORBIDDEN'; end if;
  if exists (select from public.profiles where user_id = p_user and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  select * into target from public.team_memberships where team_id = p_team and user_id = p_user;
  if found then
    if actor_role = 'coach' and target.role <> 'player' then raise sqlstate 'PT403' using message = 'COACH_MANAGEMENT_REQUIRED'; end if;
    if not p_link or not target.active then raise sqlstate 'PT409' using message = 'MEMBERSHIP_UNAVAILABLE'; end if;
    -- An assignment never changes a parent role or profile.
  else
    if p_link then
      delete from public.team_link_approvals where team_id = p_team and user_id = p_user and expires_at > now();
      if not found then raise sqlstate 'PT403' using message = 'LINK_APPROVAL_REQUIRED'; end if;
    end if;
    insert into public.profiles(user_id, display_name, managed_by_team_id)
      values (p_user, p_name, case when p_link then null else p_team end) on conflict (user_id) do nothing;
    insert into public.team_memberships(team_id, user_id, role, display_name)
      values (p_team, p_user, p_role, p_name) returning * into target;
  end if;
  insert into public.category_memberships(team_id, category_id, membership_id)
    values (p_team, p_category, target.id) on conflict (category_id, membership_id) do update set active = true;
  return target.id;
end;
$$;

create function public.app_update_category_member(p_actor uuid, p_team uuid, p_category uuid, p_member uuid,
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
  if target.role = 'elevated_coach' or (actor_role = 'coach' and target.role <> 'player') then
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

create function public.app_update_team_member(p_actor uuid, p_team uuid, p_member uuid, p_name text,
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
  if target.active and target.role = 'elevated_coach' and (p_role <> 'elevated_coach' or not p_active) and not exists (
    select from public.team_memberships m where m.team_id = p_team and m.id <> target.id and m.active and m.role = 'elevated_coach'
  ) then raise sqlstate 'PT409' using message = 'LAST_ELEVATED_COACH'; end if;
  if (target.role = 'player' and p_role = 'elevated_coach') or (target.role = 'elevated_coach' and p_role = 'player') then
    raise sqlstate 'PT409' using message = 'COACH_TRANSITION_REQUIRED';
  end if;
  update public.team_memberships set display_name = p_name, role = p_role, active = p_active where team_id = p_team and id = p_member;
end;
$$;

create function public.app_begin_password_reset(p_actor uuid, p_team uuid, p_category uuid, p_member uuid) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  target public.team_memberships;
  lease uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, p_category);
  select * into target from public.team_memberships m where m.team_id = p_team and m.id = p_member and (p_category is null or exists (
    select from public.category_memberships cm where cm.membership_id = m.id and cm.category_id = p_category and cm.active
  ));
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if not public.app_can_reset_player(p_actor, p_team, p_member) then
    raise sqlstate 'PT403' using message = 'PASSWORD_RESET_RESTRICTED';
  end if;
  update public.profiles set password_reset_lease = lease, password_reset_until = now() + interval '2 minutes'
    where user_id = target.user_id and (password_reset_until is null or password_reset_until <= now());
  if not found then raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING'; end if;
  return jsonb_build_object('userId', target.user_id, 'lease', lease);
end;
$$;

revoke all on function public.app_team_role(uuid, uuid), public.app_category_access(uuid, uuid, uuid),
  public.app_require_roster(uuid, uuid, uuid), public.app_update_profile(uuid, text), public.app_save_category(uuid, uuid, uuid, text),
  public.app_can_reset_player(uuid, uuid, uuid), public.app_org_roster(uuid, uuid, uuid, uuid),
  public.app_check_provisioning(uuid, uuid, uuid, text), public.app_org_add_member(uuid, uuid, uuid, uuid, text, text, boolean),
  public.app_update_category_member(uuid, uuid, uuid, uuid, text, boolean), public.app_update_team_member(uuid, uuid, uuid, text, text, boolean),
  public.app_begin_password_reset(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.app_team_role(uuid, uuid), public.app_category_access(uuid, uuid, uuid),
  public.app_require_roster(uuid, uuid, uuid), public.app_update_profile(uuid, text), public.app_save_category(uuid, uuid, uuid, text),
  public.app_can_reset_player(uuid, uuid, uuid), public.app_org_roster(uuid, uuid, uuid, uuid),
  public.app_check_provisioning(uuid, uuid, uuid, text), public.app_org_add_member(uuid, uuid, uuid, uuid, text, text, boolean),
  public.app_update_category_member(uuid, uuid, uuid, uuid, text, boolean), public.app_update_team_member(uuid, uuid, uuid, text, text, boolean),
  public.app_begin_password_reset(uuid, uuid, uuid, uuid) to service_role;
