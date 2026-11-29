create function public.app_delete_match_notes(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_notes uuid[])
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  requested integer := coalesce(cardinality(p_notes), 0);
  matched integer;
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match);
  if item.status = 'archived' then raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED'; end if;
  if requested not between 1 and 500 then raise sqlstate 'PT422' using message = 'INVALID_NOTE_SELECTION'; end if;

  select count(*) into matched
    from public.notes n
    join public.recordings r on r.id = n.recording_id and r.team_id = n.team_id
    where n.id = any(p_notes) and n.team_id = p_team and r.match_id = p_match and not r.deleting;
  if matched <> requested then raise sqlstate 'PT404' using message = 'NOTE_NOT_FOUND'; end if;

  delete from public.note_assignments where team_id = p_team and note_id = any(p_notes);
  delete from public.notes where team_id = p_team and id = any(p_notes);
  return null;
end;
$$;

revoke all on function public.app_delete_match_notes(uuid, uuid, uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.app_delete_match_notes(uuid, uuid, uuid, uuid, uuid[]) to service_role;
