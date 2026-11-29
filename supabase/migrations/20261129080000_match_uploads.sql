create function public.app_match_upload(p_actor uuid, p_team uuid, p_category uuid, p_match uuid,
  p_recording uuid, p_action text, p_data jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  row jsonb;
  totals jsonb;
  asset uuid;
  bytes bigint;
  cap bigint;
  previous text;
  lease timestamptz;
  new_lease timestamptz := clock_timestamp() + interval '3 minutes';
  next_status text := p_data->>'status';
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match, (p_action = 'get' and coalesce((p_data->>'cleanup')::boolean, false)) or p_action in ('claim', 'change', 'remove'));
  row := public.app_match_recording_row(p_match, p_recording);
  previous := row->>'status';
  lease := (row->>'busy_until')::timestamptz;
  if p_action = 'get' then return row; end if;
  if p_action = 'reserve' then
    if item.status <> 'draft' then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
    perform pg_advisory_xact_lock(771911, 1);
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
    bytes := (p_data->>'size')::bigint;
    cap := (p_data->>'cap')::bigint;
    totals := public.app_storage_totals();
    if cap not between 1 and 9750000000 or bytes < 1 or bytes > cap - (totals->>'used')::bigint - (totals->>'reserved')::bigint then
      return jsonb_build_object('result', 'quota');
    end if;
    insert into public.recordings (id, team_id, match_id, import_key, title, display_order, duration_ms,
      original_filename, original_size_bytes, original_sha256)
      values (p_recording, p_team, p_match, upper(replace(p_recording::text, '-', '')),
      p_data->>'title', (select coalesce(max(display_order), -1) + 1 from public.recordings where match_id = p_match),
      (p_data->>'durationMs')::bigint, p_data->>'name', bytes, p_data->>'sha256');
    insert into public.recording_assets (team_id, recording_id, object_key, size_bytes, sha256)
      values (p_team, p_recording, 'recordings/' || p_recording::text || '.mp4', bytes, p_data->>'sha256') returning id into asset;
    insert into public.upload_sessions (team_id, asset_id, created_by_membership_id, reserved_bytes, expires_at, busy_until)
      values (p_team, asset, (select id from public.team_memberships where team_id = p_team and user_id = p_actor),
        bytes, now() + interval '24 hours', new_lease);
    return jsonb_build_object('result', 'created', 'row', public.app_match_recording_row(p_match, p_recording));
  end if;
  if row is null then return null; end if;
  if previous is distinct from (p_data->>'previous') or lease is distinct from (p_data->>'lease')::timestamptz then return null; end if;
  select id into asset from public.recording_assets where recording_id = p_recording and status <> 'archived';
  if p_action = 'claim' then
    if lease > clock_timestamp() then return null; end if;
    if next_status = 'deleting' then
      if p_data->>'noteCount' is not null and (p_data->>'noteCount')::bigint <>
        (select count(*) from public.notes where recording_id = p_recording) then
        raise sqlstate 'PT409' using message = 'RECORDING_NOTES_CHANGED';
      end if;
      if item.status <> 'draft' then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
      update public.recordings set deleting = true, cleanup_until = new_lease where id = p_recording;
      update public.upload_sessions set status = 'aborting', busy_until = null
        where asset_id = asset and status in ('starting', 'uploading', 'completing');
    elsif next_status = 'completing' and previous in ('uploading', 'completing') and item.deleting_at is null then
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

revoke all on function public.app_match_upload(uuid, uuid, uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.app_match_upload(uuid, uuid, uuid, uuid, uuid, text, jsonb) to service_role;
