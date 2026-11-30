-- Keep removed players and coaches as membership records for historical references.
alter table public.team_memberships
  drop constraint removed_team_membership_check,
  add constraint removed_team_membership_check
  check (removed_at is null or (not active and role in ('player', 'coach')));

-- Preserve the RPC name so player removal works across the Worker and database rollout.
create or replace function public.app_remove_team_player(p_actor uuid, p_team uuid, p_member uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.team_memberships;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_require_roster(p_actor, p_team, null);
  select * into target from public.team_memberships where team_id = p_team and id = p_member;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if target.role not in ('player', 'coach') then
    raise sqlstate 'PT403' using message = 'ADMIN_REMOVAL_FORBIDDEN';
  end if;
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
