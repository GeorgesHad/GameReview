alter table public.matches add column deleting_at timestamptz;
alter table public.recordings add column deleting boolean not null default false, add column cleanup_until timestamptz;
alter table public.upload_sessions add column busy_until timestamptz;
create unique index recording_assets_current_idx on public.recording_assets(recording_id) where status <> 'archived';
create index matches_scoped_date_idx on public.matches(team_id, category_id, match_date desc, id desc);

create function public.app_storage_totals() returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  used bigint;
  reserved bigint;
  lab_used bigint;
  lab_reserved bigint;
begin
  select coalesce(sum(size_bytes), 0) into used from public.recording_assets where status = 'available';
  select coalesce(sum(u.reserved_bytes), 0) into reserved from public.upload_sessions u
    join public.recording_assets a on a.id = u.asset_id
    where a.status = 'pending' and u.status in ('starting', 'uploading', 'completing', 'aborting');
  if to_regclass('public.video_poc_recordings') is not null then
    execute 'select coalesce(sum(size_bytes) filter (where status = ''ready''), 0),
      coalesce(sum(size_bytes) filter (where status <> ''ready''), 0) from public.video_poc_recordings'
      into lab_used, lab_reserved;
  end if;
  return jsonb_build_object('used', used + coalesce(lab_used, 0), 'reserved', reserved + coalesce(lab_reserved, 0));
end;
$$;

create function public.app_match_role(p_actor uuid, p_team uuid, p_category uuid, p_write boolean) returns text
language plpgsql stable security invoker set search_path = '' as $$
declare role text := public.app_team_role(p_actor, p_team);
begin
  if not public.app_category_access(p_actor, p_team, p_category) or (p_write and role = 'player') then
    raise sqlstate 'PT403' using message = 'MATCH_SCOPE_REQUIRED';
  end if;
  return role;
end;
$$;

-- Every mutation locks the same match before acting on its recordings or notes.
create function public.app_lock_match(p_actor uuid, p_team uuid, p_category uuid, p_match uuid,
  p_allow_deleting boolean default false) returns public.matches
language plpgsql volatile security invoker set search_path = '' as $$
declare item public.matches;
begin
  perform public.app_match_role(p_actor, p_team, p_category, true);
  select * into item from public.matches where id = p_match and team_id = p_team and category_id = p_category for update;
  if not found then raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND'; end if;
  if item.deleting_at is not null and not p_allow_deleting then raise sqlstate 'PT409' using message = 'MATCH_DELETING'; end if;
  return item;
end;
$$;

create function public.app_match_json(item public.matches) returns jsonb
language sql immutable security invoker set search_path = '' as $$
  select jsonb_build_object('id', item.id, 'opponent', item.opponent, 'date', item.match_date,
    'competition', item.competition, 'result', item.result, 'venue', item.venue,
    'status', item.status, 'deleting', item.deleting_at is not null);
$$;

create function public.app_match_recording_row(p_match uuid, p_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id', r.id, 'filename', r.original_filename, 'size_bytes', r.original_size_bytes,
    'duration_ms', r.duration_ms, 'sha256', r.original_sha256, 'object_key', a.object_key,
    'status', case when r.deleting then 'deleting' when a.status = 'available' then 'ready'
      when a.id is null or u.id is null then 'archived' else u.status end,
    'busy_until', case when r.deleting then r.cleanup_until else u.busy_until end,
    'expires_at', coalesce(u.expires_at, r.created_at), 'upload_id', u.provider_upload_id)
  from public.recordings r
  left join public.recording_assets a on a.recording_id = r.id and a.status <> 'archived'
  left join lateral (
    select s.* from public.upload_sessions s where s.asset_id = a.id and s.status <> 'aborted'
    order by s.created_at desc, s.id limit 1
  ) u on true
  where r.match_id = p_match and r.id = p_id;
$$;

create function public.app_matches(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_action text, p_data jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  role text := public.app_match_role(p_actor, p_team, p_category, p_action not in ('list', 'detail', 'playback'));
  item public.matches;
  recording uuid := (p_data->>'id')::uuid;
  result jsonb;
begin
  if p_action = 'list' then
    select coalesce(jsonb_agg(public.app_match_json(m) order by m.match_date desc, m.id desc), '[]') into result
    from (
      select * from public.matches where team_id = p_team and category_id = p_category
        and (role <> 'player' or (status = 'published' and deleting_at is null))
        and (p_match is null or (match_date, id) < (select match_date, id from public.matches
          where id = p_match and team_id = p_team and category_id = p_category
            and (role <> 'player' or (status = 'published' and deleting_at is null))))
      order by match_date desc, id desc limit 51
    ) m;
    return result;
  end if;
  if p_action = 'create' then
    insert into public.matches (team_id, category_id, opponent, match_date, competition, result, venue)
      values (p_team, p_category, p_data->>'opponent', (p_data->>'date')::date, p_data->>'competition', p_data->>'result', p_data->>'venue')
      returning * into item;
    return public.app_match_json(item);
  end if;
  if p_action in ('detail', 'playback') then
    select * into item from public.matches where id = p_match and team_id = p_team and category_id = p_category
      and (role <> 'player' or (status = 'published' and deleting_at is null));
    if not found then raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND'; end if;
    if p_action = 'playback' then
      if item.deleting_at is not null or item.status = 'archived' then return null; end if;
      result := public.app_match_recording_row(p_match, recording);
      if result->>'status' <> 'ready' then return null; end if;
      return result;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.original_filename, 'size', r.original_size_bytes,
      'durationMs', r.duration_ms, 'sha256', r.original_sha256, 'importKey', r.import_key, 'title', r.title,
      'order', r.display_order, 'status', v.row->>'status', 'busyUntil', v.row->'busy_until', 'expiresAt', v.row->'expires_at')
      || case when role = 'player' then '{}'::jsonb else jsonb_build_object('noteCount',
        (select count(*) from public.notes n where n.recording_id = r.id)) end
      order by r.display_order), '[]') into result
      from public.recordings r cross join lateral (select public.app_match_recording_row(p_match, r.id) as row) v
      where r.match_id = p_match and (role <> 'player' or v.row->>'status' = 'ready');
    return public.app_match_json(item) || jsonb_build_object('recordings', result)
      || case when role <> 'player' then jsonb_build_object('storage', public.app_storage_totals()) else '{}'::jsonb end;
  end if;
  item := public.app_lock_match(p_actor, p_team, p_category, p_match, p_action = 'delete');
  if p_action = 'delete' then
    update public.matches set deleting_at = coalesce(deleting_at, now()), status = 'draft',
      published_at = null, expires_at = null, updated_at = now() where id = p_match;
    select id into recording from public.recordings where match_id = p_match order by display_order limit 1;
    if recording is null then delete from public.matches where id = p_match; end if;
    return jsonb_build_object('recordingId', recording);
  end if;
  if item.status = 'archived' then raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED'; end if;
  case p_action
    when 'update' then
      update public.matches set opponent = p_data->>'opponent', match_date = (p_data->>'date')::date,
        competition = p_data->>'competition', result = p_data->>'result', venue = p_data->>'venue', updated_at = now()
        where id = p_match;
    when 'unpublish' then
      update public.matches set status = 'draft', published_at = null, expires_at = null, updated_at = now() where id = p_match;
    when 'publish' then
      if not exists (select from public.recordings where match_id = p_match)
        or exists (select from public.recordings r where r.match_id = p_match
          and public.app_match_recording_row(p_match, r.id)->>'status' is distinct from 'ready')
        or exists (select from public.recordings r join public.recording_assets a on a.recording_id = r.id
          join public.upload_sessions u on u.asset_id = a.id
          where r.match_id = p_match and u.status in ('starting', 'uploading', 'completing', 'aborting')) then
        raise sqlstate 'PT409' using message = 'MATCH_INCOMPLETE';
      end if;
      update public.matches set status = 'published', published_at = coalesce(published_at, now()), updated_at = now() where id = p_match;
    when 'rename' then
      update public.recordings set title = p_data->>'title' where match_id = p_match and id = recording and not deleting;
      if not found then raise sqlstate 'PT404' using message = 'RECORDING_NOT_FOUND'; end if;
    when 'reorder' then
      if jsonb_array_length(p_data->'ids') <> (select count(*) from public.recordings where match_id = p_match)
        or (select count(distinct value) from jsonb_array_elements_text(p_data->'ids')) <> jsonb_array_length(p_data->'ids')
        or exists (select from jsonb_array_elements_text(p_data->'ids') ids(value)
          where not exists (select from public.recordings where match_id = p_match and id = ids.value::uuid)) then
        raise sqlstate 'PT409' using message = 'RECORDING_ORDER_CHANGED';
      end if;
      update public.recordings r set display_order = (ids.position - 1)::int
        from jsonb_array_elements_text(p_data->'ids') with ordinality ids(value, position)
        where r.match_id = p_match and r.id = ids.value::uuid;
    else raise sqlstate 'PT422' using message = 'INVALID_ACTION';
  end case;
  return null;
end;
$$;

revoke all on function public.app_storage_totals(), public.app_match_role(uuid, uuid, uuid, boolean),
  public.app_lock_match(uuid, uuid, uuid, uuid, boolean), public.app_match_json(public.matches),
  public.app_match_recording_row(uuid, uuid), public.app_matches(uuid, uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.app_storage_totals(), public.app_match_role(uuid, uuid, uuid, boolean),
  public.app_lock_match(uuid, uuid, uuid, uuid, boolean), public.app_match_json(public.matches),
  public.app_match_recording_row(uuid, uuid), public.app_matches(uuid, uuid, uuid, uuid, text, jsonb) to service_role;
