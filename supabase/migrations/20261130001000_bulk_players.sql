-- A durable receipt owns an Auth attempt. Passwords and tokens never enter it.
create table public.bulk_player_attempts (
  id uuid primary key,
  actor_id uuid not null references auth.users(id) on delete cascade,
  team_id uuid not null references public.teams(id),
  username text not null,
  display_name text not null,
  category_ids uuid[] not null,
  member_id uuid references public.team_memberships(id) on delete cascade
);
alter table public.bulk_player_attempts enable row level security;
revoke all on public.bulk_player_attempts from public, anon, authenticated;

create function public.app_bulk_player_scope(p_actor uuid, p_team uuid, p_categories uuid[]) returns void
language plpgsql stable security invoker set search_path = '' as $$
declare category uuid;
begin
  if coalesce(cardinality(p_categories), 0) not between 1 and 12 then
    raise sqlstate 'PT422' using message = 'INVALID_INPUT';
  end if;
  foreach category in array p_categories loop
    perform public.app_check_provisioning(p_actor, p_team, category, 'player');
  end loop;
end;
$$;

create function public.app_bulk_player_names(p_actor uuid, p_team uuid, p_categories uuid[], p_names text[]) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.app_bulk_player_scope(p_actor, p_team, p_categories);
  if coalesce(cardinality(p_names), 0) not between 1 and 30 then
    raise sqlstate 'PT422' using message = 'INVALID_INPUT';
  end if;
  return (select jsonb_object_agg(name, case when u.user_id is null then 'available'
    when m.id is not null then 'existing' else 'taken' end)
    from (select distinct lower(btrim(value)) as name from unnest(p_names) value) proposed
    left join public.account_usernames u on u.username = proposed.name
    left join public.team_memberships m on m.team_id = p_team and m.user_id = u.user_id and m.active and m.role = 'player');
end;
$$;

create function public.app_bulk_player_create(p_actor uuid, p_team uuid, p_categories uuid[], p_attempt uuid,
  p_username text, p_name text, p_finish boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  receipt public.bulk_player_attempts;
  auth_user uuid;
  marker text;
  address text;
  member uuid;
  category uuid;
begin
  perform pg_advisory_xact_lock(771912, 1);
  select array_agg(distinct value order by value) into p_categories from unnest(p_categories) value;
  perform public.app_bulk_player_scope(p_actor, p_team, p_categories);
  p_username := lower(btrim(p_username));
  if p_username is null or p_username !~ '^[a-z0-9][a-z0-9_-]{2,47}$' or
    p_name is null or char_length(btrim(p_name)) not between 1 and 120 then
    raise sqlstate 'PT422' using message = 'INVALID_INPUT';
  end if;
  insert into public.bulk_player_attempts(id,actor_id,team_id,username,display_name,category_ids)
    values(p_attempt,p_actor,p_team,p_username,p_name,p_categories) on conflict (id) do nothing;
  select * into receipt from public.bulk_player_attempts where id = p_attempt for update;
  if (receipt.actor_id,receipt.team_id,receipt.username,receipt.display_name,receipt.category_ids)
     is distinct from (p_actor,p_team,p_username,p_name,p_categories) then
    raise sqlstate 'PT409' using message = 'BULK_ATTEMPT_REUSED';
  end if;
  if receipt.member_id is not null then
    return jsonb_build_object('memberId', receipt.member_id, 'userId', null);
  end if;
  if exists (select from public.account_usernames where username = p_username) then
    raise sqlstate 'PT409' using message = 'USERNAME_TAKEN';
  end if;
  address := 'user-' || p_username || '@login.gamereview.invalid';
  select id, raw_app_meta_data->>'game_review_bulk_row' into auth_user, marker
    from auth.users where email = address limit 1;
  if auth_user is not null and marker is distinct from p_attempt::text then
    raise sqlstate 'PT409' using message = 'USERNAME_TAKEN';
  end if;
  if not p_finish then return jsonb_build_object('userId', auth_user, 'memberId', null); end if;
  if auth_user is null then raise sqlstate 'PT409' using message = 'BULK_AUTH_PENDING'; end if;
  member := public.app_create_roster_account(p_actor, p_team, p_categories[1], auth_user, p_name, 'player', p_username);
  foreach category in array p_categories[2:] loop
    perform public.app_assign_existing_player(p_actor, p_team, category, member);
  end loop;
  update public.bulk_player_attempts set member_id = member where id = p_attempt;
  return jsonb_build_object('userId', auth_user, 'memberId', member);
end;
$$;

create function public.app_bulk_assign_player(p_actor uuid, p_team uuid, p_categories uuid[], p_username text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare member uuid; category uuid;
begin
  perform pg_advisory_xact_lock(771912, 1);
  select array_agg(distinct value order by value) into p_categories from unnest(p_categories) value;
  perform public.app_bulk_player_scope(p_actor, p_team, p_categories);
  select m.id into member from public.account_usernames u join public.team_memberships m on m.user_id = u.user_id
    where u.username = lower(btrim(p_username)) and m.team_id = p_team and m.active and m.role = 'player';
  if not found then raise sqlstate 'PT404' using message = 'MEMBER_NOT_FOUND'; end if;
  foreach category in array p_categories loop
    perform public.app_assign_existing_player(p_actor, p_team, category, member);
  end loop;
  return member;
end;
$$;
revoke all on function public.app_bulk_player_scope(uuid,uuid,uuid[]),
  public.app_bulk_player_names(uuid,uuid,uuid[],text[]),
  public.app_bulk_player_create(uuid,uuid,uuid[],uuid,text,text,boolean),
  public.app_bulk_assign_player(uuid,uuid,uuid[],text) from public, anon, authenticated;
grant execute on function public.app_bulk_player_scope(uuid,uuid,uuid[]),
  public.app_bulk_player_names(uuid,uuid,uuid[],text[]),
  public.app_bulk_player_create(uuid,uuid,uuid[],uuid,text,text,boolean),
  public.app_bulk_assign_player(uuid,uuid,uuid[],text) to service_role;
