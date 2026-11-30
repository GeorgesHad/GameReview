-- Keep the membership ID for historical analysis and preserve the shared Auth identity.
alter table public.team_memberships add column removed_at timestamptz,
  add constraint removed_team_membership_check
  check (removed_at is null or (not active and role = 'player'));

create function public.app_remove_team_player(p_actor uuid, p_team uuid, p_member uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.team_memberships;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, null);
  select * into target from public.team_memberships where team_id = p_team and id = p_member;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if target.role <> 'player' then raise sqlstate 'PT409' using message = 'PLAYER_REQUIRED'; end if;
  if target.removed_at is not null then return; end if;
  if exists (select from public.profiles where user_id = target.user_id and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;
  update public.team_memberships set active = false, removed_at = now() where id = target.id;
  update public.category_memberships set active = false where team_id = p_team and membership_id = target.id and active;
end;
$$;

revoke all on function public.app_remove_team_player(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.app_remove_team_player(uuid, uuid, uuid) to service_role;

create or replace function public.app_update_team_member(p_actor uuid, p_team uuid, p_member uuid, p_name text,
  p_role text, p_active boolean) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.team_memberships;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, null);
  select * into target from public.team_memberships where team_id = p_team and id = p_member and removed_at is null;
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
  update public.team_memberships set display_name = p_name, role = p_role, active = p_active where team_id = p_team and id = p_member and removed_at is null;
end;
$$;

create or replace function public.app_team_directory(p_actor uuid, p_team uuid, p_search text, p_role text,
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
    where m.team_id = p_team and m.removed_at is null and (p_after is null or m.id > p_after)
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
