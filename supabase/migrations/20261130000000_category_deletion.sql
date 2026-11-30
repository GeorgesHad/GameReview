-- Match/category foreign keys remain restrictive. Lock the category before the
-- dependency check so a concurrent match insert must serialize with deletion.
create function public.app_category_removal(p_actor uuid, p_team uuid, p_category uuid, p_delete boolean, p_name text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  result jsonb;
  match_count integer;
  current_name text;
  pending_uploads integer;
  pending_cleanup integer;
begin
  if p_delete then perform pg_advisory_xact_lock(771912, 1); end if;
  if public.app_team_role(p_actor, p_team) is distinct from 'admin' then
    raise sqlstate 'PT403' using message = 'COACH_MANAGEMENT_REQUIRED';
  end if;
  select name into current_name from public.categories where team_id = p_team and id = p_category for update;
  if not found then raise sqlstate 'PT404' using message = 'CATEGORY_NOT_FOUND'; end if;
  select count(*) into match_count from public.matches where team_id = p_team and category_id = p_category;
  select count(*) filter (where u.status not in ('completed','aborted')),
    count(*) filter (where a.cleanup_after is not null or r.deleting or m.deleting_at is not null)
  into pending_uploads, pending_cleanup
  from public.matches m join public.recordings r on r.match_id = m.id
  join public.recording_assets a on a.recording_id = r.id and a.status <> 'archived'
  left join public.upload_sessions u on u.asset_id = a.id and u.status not in ('completed','aborted')
  where m.team_id = p_team and m.category_id = p_category;
  select jsonb_build_object(
    'players', count(*) filter (where tm.role = 'player' and tm.active and cm.active),
    'coaches', count(*) filter (where tm.role in ('coach','admin') and tm.active and cm.active),
    'matches', match_count, 'pendingUploads', pending_uploads, 'pendingCleanup', pending_cleanup
  ) into result
  from public.category_memberships cm join public.team_memberships tm
    on tm.team_id = cm.team_id and tm.id = cm.membership_id
  where cm.team_id = p_team and cm.category_id = p_category;
  if p_delete then
    if btrim(current_name) is distinct from p_name then raise sqlstate 'PT409' using message = 'CATEGORY_CHANGED'; end if;
    if match_count <> 0 then raise sqlstate 'PT409' using message = 'CATEGORY_HAS_MATCHES'; end if;
    delete from public.category_memberships where team_id = p_team and category_id = p_category;
    delete from public.categories where team_id = p_team and id = p_category;
  end if;
  return result;
end;
$$;
revoke all on function public.app_category_removal(uuid,uuid,uuid,boolean,text) from public, anon, authenticated;
grant execute on function public.app_category_removal(uuid,uuid,uuid,boolean,text) to service_role;
