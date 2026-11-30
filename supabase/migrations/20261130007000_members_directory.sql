create function public.app_members_directory(p_actor uuid,p_team uuid,p_search text,p_role text,
  p_category uuid,p_active boolean,p_after uuid,p_unassigned boolean) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare actor_role text := public.app_team_role(p_actor,p_team);
begin
  if actor_role is null or actor_role = 'player' or (p_unassigned and actor_role <> 'admin') then
    raise sqlstate 'PT403' using message = 'ROSTER_SCOPE_REQUIRED';
  end if;
  if p_category is not null then perform public.app_require_roster(p_actor,p_team,p_category); end if;
  return coalesce((with scoped as materialized (
    select c.id from public.categories c
    where c.team_id=p_team and public.app_category_access(p_actor,p_team,c.id)
  )
  select jsonb_agg(to_jsonb(page) order by page.id) from (
    select m.id, m.user_id as "userId", coalesce(here.display_name,m.display_name,p.display_name) as "displayName",
      u.username,m.role,m.active,public.app_can_reset_player(p_actor,p_team,m.id) as "canResetPassword",
      to_jsonb(visible.ids) as "categoryIds"
    from public.team_memberships m join public.profiles p on p.user_id=m.user_id
    left join public.account_usernames u on u.user_id=m.user_id
    left join public.category_memberships here on here.membership_id=m.id and here.category_id=p_category and here.active
    cross join lateral (select array(select cm.category_id from public.category_memberships cm
      join scoped s on s.id=cm.category_id where cm.membership_id=m.id and cm.active order by cm.category_id) as ids) visible
    where m.team_id=p_team and m.removed_at is null and (p_after is null or m.id>p_after)
      and (actor_role='admin' or (m.active and (cardinality(visible.ids)>0 or (m.role='admin' and exists(select from scoped)))))
      and (p_role is null or m.role=p_role) and (p_active is null or m.active=p_active)
      and (not p_unassigned or (m.role<>'admin' and cardinality(visible.ids)=0))
      and (p_category is null or p_category=any(visible.ids) or (m.role='admin' and m.active))
      and (p_search='' or strpos(lower(coalesce(here.display_name,m.display_name,p.display_name)),lower(p_search))>0
        or strpos(u.username,lower(p_search))>0 or (p_category is null and exists (
          select from public.category_memberships cm join scoped s on s.id=cm.category_id
          where cm.membership_id=m.id and cm.active and strpos(lower(cm.display_name),lower(p_search))>0)))
    order by m.id limit 51
  ) page),'[]');
end;
$$;

create function public.app_change_member_categories(p_actor uuid,p_team uuid,p_member uuid,p_add uuid[],p_remove uuid[]) returns void
language plpgsql security invoker set search_path = '' as $$
declare actor_role text; target public.team_memberships; category uuid;
begin
  perform pg_advisory_xact_lock(771912,1);
  actor_role := public.app_team_role(p_actor,p_team);
  if actor_role is null or actor_role='player' then raise sqlstate 'PT403' using message='ROSTER_SCOPE_REQUIRED'; end if;
  foreach category in array p_add || p_remove loop
    perform public.app_require_roster(p_actor,p_team,category);
  end loop;
  select * into target from public.team_memberships where team_id=p_team and id=p_member and active;
  if not found then raise sqlstate 'PT404' using message='MEMBER_NOT_FOUND'; end if;
  if target.user_id=p_actor then raise sqlstate 'PT403' using message='SELF_MANAGEMENT_FORBIDDEN'; end if;
  if target.role='admin' or (actor_role='coach' and target.role<>'player') then
    raise sqlstate 'PT403' using message='COACH_MANAGEMENT_REQUIRED';
  end if;
  if exists (select from public.profiles where user_id=target.user_id and password_reset_lease is not null) then
    raise sqlstate 'PT409' using message='PASSWORD_RESET_PENDING';
  end if;
  insert into public.category_memberships(team_id,category_id,membership_id)
    select p_team,id,p_member from unnest(p_add) id
    on conflict (category_id,membership_id) do update set active=true;
  update public.category_memberships set active=false
    where team_id=p_team and membership_id=p_member and category_id=any(p_remove) and active;
end;
$$;

revoke all on function public.app_members_directory(uuid,uuid,text,text,uuid,boolean,uuid,boolean),
  public.app_change_member_categories(uuid,uuid,uuid,uuid[],uuid[]) from public,anon,authenticated;
grant execute on function public.app_members_directory(uuid,uuid,text,text,uuid,boolean,uuid,boolean),
  public.app_change_member_categories(uuid,uuid,uuid,uuid[],uuid[]) to service_role;
