create or replace function public.app_match_json(item public.matches) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id', item.id, 'opponent', item.opponent, 'date', item.match_date,
    'competition', item.competition, 'result', item.result, 'venue', item.venue,
    'status', item.status, 'deleting', item.deleting_at is not null, 'version', item.updated_at, 'expiresAt', item.expires_at,
    'archiving', item.archiving_at is not null,
    'cleanupPending', exists (select from public.recording_assets a join public.recordings r on r.id = a.recording_id
      where r.match_id = item.id and a.cleanup_after is not null));
$$;

create or replace function public.app_match_recording_row(p_match uuid, p_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id', r.id, 'filename', r.original_filename, 'size_bytes', r.original_size_bytes,
    'duration_ms', r.duration_ms, 'sha256', r.original_sha256, 'object_key', a.object_key, 'asset_id', a.id, 'restoration', coalesce(a.restoration, false),
    'status', case when r.deleting or a.cleanup_after is not null then 'deleting' when a.status = 'available' then 'ready'
      when a.id is null or u.id is null then 'archived' else u.status end,
    'busy_until', greatest(r.cleanup_until, u.busy_until, a.work_until),
    'expires_at', coalesce(u.expires_at, r.created_at), 'upload_id', u.provider_upload_id)
  from public.recordings r
  left join public.recording_assets a on a.recording_id = r.id and a.status <> 'archived'
  left join lateral (
    select s.* from public.upload_sessions s where s.asset_id = a.id and s.status <> 'aborted'
    order by s.created_at desc, s.id limit 1
  ) u on true
  where r.match_id = p_match and r.id = p_id;
$$;

create or replace function public.app_matches(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_action text, p_data jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  role text := public.app_match_role(p_actor, p_team, p_category, p_action not in ('list', 'detail', 'playback'));
  item public.matches;
  recording uuid := (p_data->>'id')::uuid;
  result jsonb;
  days int := (p_data->>'retentionDays')::int;
  archived boolean := coalesce((p_data->>'archived')::boolean, false);
  search text := coalesce(p_data->>'search', '');
  at_time timestamptz := clock_timestamp();
begin
  if p_action = 'list' then
    select coalesce(jsonb_agg(public.app_match_json(m) order by m.match_date desc, m.id desc), '[]') into result
    from (
      select * from public.matches where team_id = p_team and category_id = p_category
        and (role <> 'player' or public.app_player_match_visible(matches, at_time))
        and (p_match is null or (match_date, id) < (select match_date, id from public.matches
          where id = p_match and team_id = p_team and category_id = p_category
            and (role <> 'player' or public.app_player_match_visible(matches, at_time))))
        and (role = 'player' or ((status = 'archived') = archived))
        and (search = '' or strpos(lower(opponent), lower(search)) > 0 or strpos(lower(coalesce(competition, '')), lower(search)) > 0)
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
      and (role <> 'player' or public.app_player_match_visible(matches, at_time));
    if not found then raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND'; end if;
    if p_action = 'playback' then
      if item.deleting_at is not null or item.archiving_at is not null or item.status = 'archived'
        or (item.expires_at is not null and item.expires_at <= at_time) then return null; end if;
      result := public.app_match_recording_row(p_match, recording);
      if result->>'status' <> 'ready' then return null; end if;
      return result;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.original_filename, 'size', r.original_size_bytes,
      'durationMs', r.duration_ms, 'sha256', r.original_sha256, 'importKey', r.import_key, 'title', r.title,
      'order', r.display_order, 'status', v.row->>'status', 'restoration', v.row->'restoration', 'busyUntil', v.row->'busy_until', 'expiresAt', v.row->'expires_at')
      || case when role = 'player' then '{}'::jsonb else jsonb_build_object('noteCount',
        (select count(*) from public.notes n where n.recording_id = r.id)) end
      order by r.display_order), '[]') into result
      from public.recordings r cross join lateral (select public.app_match_recording_row(p_match, r.id) as row) v
      where r.match_id = p_match and (role <> 'player' or v.row->>'status' = 'ready');
    return public.app_match_json(item) || jsonb_build_object('recordings', result)
      || case when role <> 'player' then jsonb_build_object('storage', public.app_storage_totals()) else '{}'::jsonb end;
  end if;
  item := public.app_lock_match(p_actor, p_team, p_category, p_match, p_action = 'delete');
  at_time := clock_timestamp();
  if item.archiving_at is not null then raise sqlstate 'PT409' using message = 'ARCHIVE_PENDING'; end if;
  if p_action = 'delete' then
    update public.matches set deleting_at = coalesce(deleting_at, now()),
      status = case when status = 'archived' then 'archived' else 'draft' end,
      published_at = null, expires_at = null, updated_at = now() where id = p_match;
    select id into recording from public.recordings where match_id = p_match order by display_order limit 1;
    if recording is null then delete from public.matches where id = p_match; end if;
    return jsonb_build_object('recordingId', recording);
  end if;
  if item.expires_at is not null and item.expires_at <= at_time then raise sqlstate 'PT409' using message = 'MATCH_EXPIRED'; end if;
  if item.status = 'archived' and p_action not in ('publish', 'update') then
    raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED';
  end if;
  if days is not null and days not in (7, 14, 30) then raise sqlstate 'PT422' using message = 'INVALID_RETENTION'; end if;
  case p_action
    when 'update' then
      update public.matches set opponent = p_data->>'opponent', match_date = (p_data->>'date')::date,
        competition = p_data->>'competition', result = p_data->>'result', venue = p_data->>'venue', updated_at = now()
        where id = p_match;
    when 'unpublish' then
      update public.matches set status = 'draft', published_at = null, expires_at = null, updated_at = now() where id = p_match;
    when 'retention' then
      if item.status <> 'published' then raise sqlstate 'PT409' using message = 'MATCH_NOT_PUBLISHED'; end if;
      update public.matches set expires_at = at_time + make_interval(days => days), updated_at = now() where id = p_match;
    when 'publish' then
      if item.status = 'published' then return null; end if;
      if not exists (select from public.recordings where match_id = p_match)
        or exists (select from public.recordings r where r.match_id = p_match
          and public.app_match_recording_row(p_match, r.id)->>'status' is distinct from 'ready')
        or exists (select from public.recordings r join public.recording_assets a on a.recording_id = r.id
          join public.upload_sessions u on u.asset_id = a.id
          where r.match_id = p_match and u.status in ('starting', 'uploading', 'completing', 'aborting')) then
        raise sqlstate 'PT409' using message = 'MATCH_INCOMPLETE';
      end if;
      update public.matches set status = 'published', published_at = at_time, expires_at = at_time + make_interval(days => days), updated_at = now() where id = p_match;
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

create or replace function public.app_match_analysis(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_action text, p_data jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  role text := public.app_match_role(p_actor, p_team, p_category, p_action <> 'list');
  member uuid;
  item public.matches;
  note_ref uuid := (p_data->>'id')::uuid;
  import_ref uuid := (p_data->>'importId')::uuid;
  receipt public.match_imports;
  checked jsonb;
  invalid boolean;
  entries jsonb;
begin
  if p_action = 'players' then
    if not exists (select from public.matches where id = p_match and team_id = p_team and category_id = p_category and deleting_at is null) then
      raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND';
    end if;
    return (select coalesce(jsonb_agg(to_jsonb(p) order by p.name, p.id), '[]') from public.app_match_players(p_team, p_category) p);
  end if;
  if p_action in ('list', 'preview') then
    select * into item from public.matches where id = p_match and team_id = p_team and category_id = p_category
      and deleting_at is null and (role <> 'player' or public.app_player_match_visible(matches, clock_timestamp()));
    if not found then raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND'; end if;
  else
    -- Roster changes use this lock. Keep access and recipient checks valid through the note transaction.
    perform pg_advisory_xact_lock(771912, 1);
    item := public.app_lock_match(p_actor, p_team, p_category, p_match);
  end if;
  if p_action = 'list' then
    select id into member from public.team_memberships where team_id = p_team and user_id = p_actor and active;
    return coalesce((select jsonb_agg(to_jsonb(page) order by page.id) from (
      select n.id, n.recording_id as recording, n.start_ms as "startMs", n.end_ms as "endMs",
        n.feedback as text, n.audience, case when role = 'player' then '[]'::jsonb else coalesce((
          select jsonb_agg(jsonb_build_object('id', tm.id, 'name', coalesce(cm.display_name, tm.display_name, p.display_name))
            order by tm.id)
          from public.note_assignments a join public.team_memberships tm on tm.id = a.membership_id and tm.team_id = a.team_id
          join public.profiles p on p.user_id = tm.user_id
          left join public.category_memberships cm on cm.membership_id = tm.id and cm.category_id = p_category
          where a.note_id = n.id), '[]') end as players
      from public.notes n join public.recordings r on r.id = n.recording_id
      where r.match_id = p_match and not r.deleting
        and (role <> 'player' or (public.app_match_recording_row(p_match, r.id)->>'status' = 'ready'
          and (n.audience = 'category' or exists (select from public.note_assignments a where a.note_id = n.id and a.membership_id = member))))
        and (p_data->>'after' is null or n.id > (p_data->>'after')::uuid)
        and (p_data->>'recording' is null or n.recording_id = (p_data->>'recording')::uuid)
        and (p_data->>'at' is null or (p_data->>'at')::bigint between n.start_ms and n.end_ms)
        and (p_data->>'player' is null or (role <> 'player' and (n.audience = 'category' or exists (
          select from public.note_assignments a where a.note_id = n.id and a.membership_id = (p_data->>'player')::uuid))))
      order by n.id limit 51
    ) page), '[]');
  end if;
  if item.status = 'archived' and p_action not in ('save', 'delete') then
    raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED';
  end if;
  if p_action in ('preview', 'import') then
    if p_action = 'import' then
      select * into receipt from public.match_imports where match_id = p_match and id = import_ref;
      if found then
        if receipt.sha256 <> p_data->>'sha256' then raise sqlstate 'PT409' using message = 'IMPORT_ID_REUSED'; end if;
        return jsonb_build_object('imported', receipt.note_count, 'replayed', true);
      end if;
    end if;
    select jsonb_agg(v.entry order by input.position), coalesce(bool_or(jsonb_array_length(v.entry->'errors') > 0), true)
      into entries, invalid
      from jsonb_array_elements(p_data->'rows') with ordinality input(value, position)
      cross join lateral (select public.app_validate_match_note(p_team, p_category, p_match, input.value, true) as entry) v;
    if p_action = 'preview' or invalid then
      return jsonb_build_object('rows', coalesce(entries, '[]'), 'valid', not invalid);
    end if;
    insert into public.match_imports (match_id, id, sha256, note_count)
      values (p_match, import_ref, p_data->>'sha256', jsonb_array_length(entries));
    perform public.app_write_match_note(p_team, null, entry) from jsonb_array_elements(entries) entry;
    return jsonb_build_object('imported', jsonb_array_length(entries), 'replayed', false);
  end if;
  if note_ref is not null and not exists (
    select from public.notes n join public.recordings r on r.id = n.recording_id
    where n.id = note_ref and r.match_id = p_match and not r.deleting
  ) then raise sqlstate 'PT404' using message = 'NOTE_NOT_FOUND'; end if;
  if p_action = 'delete' and note_ref is not null then
    delete from public.note_assignments where note_id = note_ref;
    delete from public.notes where id = note_ref;
    return null;
  elsif p_action = 'save' then
    checked := public.app_validate_match_note(p_team, p_category, p_match, p_data, false);
    if jsonb_array_length(checked->'errors') > 0 then return checked; end if;
    return checked || jsonb_build_object('id', public.app_write_match_note(p_team, note_ref, checked));
  end if;
  raise sqlstate 'PT422' using message = 'INVALID_ACTION';
end;
$$;

create or replace function public.app_match_upload(p_actor uuid, p_team uuid, p_category uuid, p_match uuid,
  p_recording uuid, p_action text, p_data jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  row jsonb;
  totals jsonb;
  asset uuid;
  current_asset public.recording_assets;
  restoring boolean := coalesce((p_data->>'restore')::boolean, false);
  original public.recordings;
  bytes bigint;
  cap bigint;
  previous text;
  lease timestamptz;
  new_lease timestamptz := clock_timestamp() + interval '3 minutes';
  next_status text := p_data->>'status';
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match, (p_action = 'get' and coalesce((p_data->>'cleanup')::boolean, false)) or p_action in ('claim', 'change', 'remove'));
  row := public.app_match_recording_row(p_match, p_recording);

  select * into current_asset from public.recording_assets where recording_id = p_recording and status <> 'archived';
  asset := current_asset.id;
  if p_action = 'get' then return row; end if;
  previous := row->>'status';
  lease := (row->>'busy_until')::timestamptz;
  if current_asset.cleanup_after is not null and p_action = 'change' and p_data->>'previous' in ('starting','completing')
    and exists (select from public.upload_sessions where asset_id = asset and status = p_data->>'previous'
      and busy_until = (p_data->>'lease')::timestamptz) then
    previous := p_data->>'previous';
    lease := (p_data->>'lease')::timestamptz;
  end if;
  if p_action = 'reserve' then
    if item.archiving_at is not null then raise sqlstate 'PT409' using message = 'ARCHIVE_PENDING'; end if;
    if restoring then
      select * into original from public.recordings where id = p_recording and match_id = p_match and not deleting;
      if not found then raise sqlstate 'PT404' using message = 'RECORDING_NOT_FOUND'; end if;
      if item.status not in ('archived', 'draft') then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
      if original.original_size_bytes is distinct from (p_data->>'size')::bigint or
        original.original_sha256 is distinct from p_data->>'sha256' then
        raise sqlstate 'PT409' using message = 'RESTORE_FILE_MISMATCH';
      end if;
      if current_asset.cleanup_after is not null then raise sqlstate 'PT409' using message = 'ARCHIVE_PENDING'; end if;
      if asset is not null then return jsonb_build_object('result', 'existing', 'row', row); end if;
    else
      if item.status <> 'draft' then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
      if row is not null then
        if row->>'filename' = p_data->>'name' and row->>'size_bytes' = p_data->>'size'
          and row->>'duration_ms' = p_data->>'durationMs' and row->>'sha256' = p_data->>'sha256' then
          return jsonb_build_object('result', 'existing', 'row', row);
        end if;
        return jsonb_build_object('result', 'conflict');
      end if;
      if exists (select from public.recordings where id = p_recording) then return jsonb_build_object('result', 'conflict'); end if;
      if (select count(*) from public.recordings where match_id = p_match) >= 24 then
        raise sqlstate 'PT409' using message = 'RECORDING_LIMIT';
      end if;
    end if;
    perform pg_advisory_xact_lock(771911, 1);
    bytes := (p_data->>'size')::bigint;
    cap := (p_data->>'cap')::bigint;
    totals := public.app_storage_totals();
    if cap not between 1 and 9750000000 or bytes < 1 or bytes > cap - (totals->>'used')::bigint - (totals->>'reserved')::bigint - (totals->>'cleanup')::bigint then
      return jsonb_build_object('result', 'quota');
    end if;
    if not restoring then
      insert into public.recordings (id, team_id, match_id, import_key, title, display_order, duration_ms,
      original_filename, original_size_bytes, original_sha256)
      values (p_recording, p_team, p_match, upper(replace(p_recording::text, '-', '')),
      p_data->>'title', (select coalesce(max(display_order), -1) + 1 from public.recordings where match_id = p_match),
      (p_data->>'durationMs')::bigint, p_data->>'name', bytes, p_data->>'sha256');
    end if;
    insert into public.recording_assets (team_id, recording_id, object_key, size_bytes, sha256, restoration)
      values (p_team, p_recording,
        'recordings/' || case when restoring then gen_random_uuid() else p_recording end::text || '.mp4',
        bytes, p_data->>'sha256', restoring) returning id into asset;
    insert into public.upload_sessions (team_id, asset_id, created_by_membership_id, reserved_bytes, expires_at, busy_until)
      values (p_team, asset, (select id from public.team_memberships where team_id = p_team and user_id = p_actor),
        bytes, now() + interval '24 hours', new_lease);
    return jsonb_build_object('result', 'created', 'row', public.app_match_recording_row(p_match, p_recording));
  end if;
  if row is null then return null; end if;
  if previous is distinct from (p_data->>'previous') or lease is distinct from (p_data->>'lease')::timestamptz then return null; end if;
  if p_data ? 'asset' and asset is distinct from (p_data->>'asset')::uuid then return null; end if;
  if current_asset.work_until > clock_timestamp() then return null; end if;
  if p_action = 'claim' then
    if lease > clock_timestamp() then return null; end if;
    if next_status = 'deleting' then
      if item.archiving_at is not null then return null; end if;
      if p_data->>'noteCount' is not null and (p_data->>'noteCount')::bigint <>
        (select count(*) from public.notes where recording_id = p_recording) then
        raise sqlstate 'PT409' using message = 'RECORDING_NOTES_CHANGED';
      end if;
      if item.deleting_at is null and item.status <> 'draft' and not coalesce(current_asset.restoration, false) then
        raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED';
      end if;
      update public.recording_assets set work_token = null, work_until = null where id = asset;
      update public.recordings set deleting = true, cleanup_until = new_lease where id = p_recording;
      update public.upload_sessions set status = 'aborting', busy_until = null
        where asset_id = asset and status in ('starting', 'uploading', 'completing');
    elsif next_status = 'completing' and previous in ('uploading', 'completing') and item.deleting_at is null and item.archiving_at is null and current_asset.cleanup_after is null then
      update public.upload_sessions set status = 'completing', busy_until = new_lease
        where asset_id = asset and status in ('uploading', 'completing');
    else return null;
    end if;
  elsif p_action = 'change' then
    if previous = 'deleting' and next_status is null then
      update public.recordings set cleanup_until = null where id = p_recording;
    elsif previous = 'completing' and next_status = 'deleting' then
      update public.recordings set deleting = true, cleanup_until = null where id = p_recording;
      update public.upload_sessions set status = 'aborting', busy_until = null where asset_id = asset and status = 'completing';
    elsif previous = 'starting' and next_status = 'uploading' then
      update public.upload_sessions set status = 'uploading', provider_upload_id = p_data->>'upload_id', busy_until = null
        where asset_id = asset and status = 'starting';
    elsif previous = 'completing' and next_status = 'uploading' then
      update public.upload_sessions set status = 'uploading', busy_until = null where asset_id = asset and status = 'completing';
    elsif previous = 'completing' and next_status = 'ready' then
      update public.upload_sessions set status = 'completed', finished_at = now(), busy_until = null
        where asset_id = asset and status = 'completing';
      update public.recording_assets set status = 'available' where id = asset and status = 'pending';
    else return null;
    end if;
  elsif p_action = 'remove' and previous in ('deleting', 'starting') and lease is not null then
    if item.archiving_at is not null then return null; end if;
    if current_asset.restoration and item.deleting_at is null then
      perform public.app_retire_asset(asset);
      return jsonb_build_object('removed', true);
    end if;
    delete from public.note_assignments where note_id in (select id from public.notes where recording_id = p_recording);
    delete from public.notes where recording_id = p_recording;
    delete from public.upload_sessions where asset_id in (select id from public.recording_assets where recording_id = p_recording);
    delete from public.recording_assets where recording_id = p_recording;
    delete from public.recordings where id = p_recording;
    return jsonb_build_object('removed', true);
  else return null;
  end if;
  return public.app_match_recording_row(p_match, p_recording);
end;
$$;
