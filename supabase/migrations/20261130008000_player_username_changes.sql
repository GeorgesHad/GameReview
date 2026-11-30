-- Serialize global sign-in alias changes with roster and account administration.
create function public.app_change_player_username(p_actor uuid, p_team uuid, p_member uuid, p_username text) returns void
language plpgsql security invoker set search_path = '' as $$
declare target_user uuid;
begin
  perform pg_advisory_xact_lock(771912, 1);
  if public.app_team_role(p_actor, p_team) is distinct from 'admin' then
    raise sqlstate 'PT403' using message = 'COACH_MANAGEMENT_REQUIRED';
  end if;
  select user_id into target_user from public.team_memberships where team_id = p_team and id = p_member and removed_at is null;
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  if not public.app_can_reset_player(p_actor, p_team, p_member) then
    raise sqlstate 'PT403' using message = 'USERNAME_CHANGE_RESTRICTED';
  end if;

  p_username := lower(btrim(p_username));
  if p_username is null or p_username !~ '^[a-z0-9][a-z0-9_-]{2,47}$' then
    raise sqlstate 'PT422' using message = 'INVALID_INPUT';
  end if;
  if exists (select from public.profiles where user_id = target_user and password_reset_until > now()) then
    raise sqlstate 'PT409' using message = 'PASSWORD_RESET_PENDING';
  end if;

  update public.account_usernames set username = p_username where user_id = target_user;
  if not found then raise sqlstate 'PT403' using message = 'USERNAME_CHANGE_RESTRICTED'; end if;
exception when unique_violation then
  raise sqlstate 'PT409' using message = 'USERNAME_TAKEN';
end;
$$;

grant update(username) on public.account_usernames to service_role;
revoke all on function public.app_change_player_username(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.app_change_player_username(uuid, uuid, uuid, text) to service_role;
