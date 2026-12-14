-- A recording keeps its timeline and references. Each quality has one active physical generation.
alter table public.recordings add unique (team_id, id),
  add column quality_managed boolean not null default false;

alter table public.recording_assets
  drop constraint recording_assets_team_id_recording_id_size_bytes_sha256_fkey,
  add foreign key (team_id, recording_id) references public.recordings(team_id, id),
  add column quality text not null default 'original'
    check (quality in ('original','1080-high','1080-balanced','1080-data-saver','720-low')),
  add column filename text check (char_length(btrim(filename)) between 1 and 255),
  add column width int check (width between 1 and 16384),
  add column height int check (height between 1 and 16384),
  add column bitrate int check (bitrate > 0),
  add constraint recording_asset_file_identity check (size_bytes > 0 and sha256 ~ '^[a-f0-9]{64}$');

drop index public.recording_assets_available_idx;
drop index public.recording_assets_current_idx;
create unique index recording_assets_current_idx on public.recording_assets(recording_id, quality) where status <> 'archived';

create function public.app_primary_recording_asset(p_id uuid) returns uuid
language sql stable security invoker set search_path = '' as $$
  select a.id from public.recording_assets a where a.recording_id = p_id and a.status <> 'archived'
    order by (a.status = 'available' and a.cleanup_after is null) desc,
      a.width::bigint * a.height desc nulls last, a.bitrate desc nulls last,
      (a.quality = 'original') desc, a.quality, a.id limit 1;
$$;

create function public.app_recording_quality_row(p_match uuid, p_id uuid, p_quality text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id', r.id, 'filename', coalesce(a.filename, r.original_filename),
    'size_bytes', coalesce(a.size_bytes, r.original_size_bytes), 'duration_ms', r.duration_ms,
    'sha256', coalesce(a.sha256, r.original_sha256), 'quality', a.quality,
    'object_key', case when a.status <> 'archived' then a.object_key end,
    'asset_id', case when a.status <> 'archived' then a.id end, 'restoration', coalesce(a.restoration, false),
    'status', case when r.deleting or a.cleanup_after is not null then 'deleting' when a.status = 'available' then 'ready'
      when a.status is distinct from 'pending' or u.id is null then 'archived' else u.status end,
    'busy_until', greatest(r.cleanup_until, u.busy_until, a.work_until),
    'expires_at', coalesce(u.expires_at, r.created_at), 'upload_id', u.provider_upload_id)
  from public.recordings r
  left join lateral (
    select * from public.recording_assets a where a.recording_id = r.id
      and (p_quality is null and a.id = public.app_primary_recording_asset(r.id) or a.quality = p_quality)
    order by (a.status <> 'archived') desc, a.created_at desc, a.id limit 1
  ) a on true
  left join lateral (
    select s.* from public.upload_sessions s where s.asset_id = a.id and s.status <> 'aborted' and a.status <> 'archived'
    order by s.created_at desc, s.id limit 1
  ) u on true
  where r.match_id = p_match and r.id = p_id
    and (p_quality is null or a.id is not null or p_quality = 'original' and not r.quality_managed);
$$;

create or replace function public.app_match_recording_row(p_match uuid, p_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select public.app_recording_quality_row(p_match, p_id, null);
$$;

create function public.app_recording_qualities(p_match uuid, p_recording uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'quality', a.quality, 'name', v.row->'filename', 'size', v.row->'size_bytes', 'sha256', v.row->'sha256',
    'width', a.width, 'height', a.height, 'bitrate', a.bitrate, 'status', v.row->'status',
    'busyUntil', v.row->'busy_until', 'expiresAt', v.row->'expires_at',
    'primary', coalesce(a.id = public.app_primary_recording_asset(p_recording) and v.row->>'status' = 'ready', false)
  ) order by a.width::bigint * a.height desc nulls last, a.bitrate desc nulls last, a.quality), '[]')
  from (
    select distinct on (quality) * from public.recording_assets where recording_id = p_recording
    order by quality, (status <> 'archived') desc, created_at desc, id
  ) a
  cross join lateral (select public.app_recording_quality_row(p_match, p_recording, a.quality) as row) v;
$$;

-- The same global budget lock protects legacy starts, restorations and a whole quality batch.
create function public.app_reserve_recording_qualities(p_actor uuid, p_team uuid, p_category uuid, p_match uuid,
  p_recording uuid, p_data jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches := public.app_lock_match(p_actor, p_team, p_category, p_match, false);
  files jsonb := p_data->'files';
  file jsonb;
  first_file jsonb := files->0;
  totals jsonb;
  bytes bigint;
  total bigint;
  cap bigint := (p_data->>'cap')::bigint;
  asset uuid;
begin
  if item.archiving_at is not null then raise sqlstate 'PT409' using message = 'ARCHIVE_PENDING'; end if;
  if item.status <> 'draft' then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
  if jsonb_array_length(files) not between 1 and 5 or
    jsonb_array_length(files) <> (select count(distinct value->>'quality') from jsonb_array_elements(files)) then
    raise sqlstate 'PT422' using message = 'INVALID_QUALITIES';
  end if;
  if exists (select from public.recordings where id = p_recording) then
    -- A lost response may be retried using exactly the same batch identity.
    if exists (select from public.recordings where id = p_recording and match_id = p_match and quality_managed
        and not deleting and duration_ms = (p_data->>'durationMs')::bigint)
      and jsonb_array_length(public.app_recording_qualities(p_match, p_recording)) = jsonb_array_length(files)
      and not exists (
        select from jsonb_array_elements(files) f
        where not exists (select from public.recording_assets a where a.recording_id = p_recording
          and a.quality = f->>'quality' and a.filename = f->>'name' and a.size_bytes = (f->>'size')::bigint and a.sha256 = f->>'sha256')
      ) then return jsonb_build_object('id', p_recording); end if;
    raise sqlstate 'PT409' using message = 'RECORDING_CONFLICT';
  end if;
  if (select count(*) from public.recordings where match_id = p_match) >= 24 then
    raise sqlstate 'PT409' using message = 'RECORDING_LIMIT';
  end if;
  perform pg_advisory_xact_lock(771911, 1);
  totals := public.app_storage_totals();
  select sum((value->>'size')::bigint) into total from jsonb_array_elements(files);
  if cap not between 1 and 9750000000 or total < 1 or total > cap - (totals->>'used')::bigint
    - (totals->>'reserved')::bigint - (totals->>'cleanup')::bigint then
    raise sqlstate 'PT409' using message = 'QUOTA_EXCEEDED';
  end if;
  insert into public.recordings (id, team_id, match_id, import_key, title, display_order, duration_ms,
    original_filename, original_size_bytes, original_sha256, quality_managed)
  values (p_recording, p_team, p_match, upper(replace(p_recording::text, '-', '')), p_data->>'title',
    (select coalesce(max(display_order), -1) + 1 from public.recordings where match_id = p_match),
    (p_data->>'durationMs')::bigint, first_file->>'name', (first_file->>'size')::bigint, first_file->>'sha256', true);

  for file in select value from jsonb_array_elements(files) loop
    bytes := (file->>'size')::bigint;
    insert into public.recording_assets (team_id, recording_id, object_key, size_bytes, sha256, quality, filename, width, height, bitrate)
    values (p_team, p_recording, 'recordings/' || gen_random_uuid()::text || '.mp4', bytes, file->>'sha256',
      file->>'quality', file->>'name', (file->>'width')::int, (file->>'height')::int, (file->>'bitrate')::int)
    returning id into asset;
    insert into public.upload_sessions (team_id, asset_id, created_by_membership_id, reserved_bytes, expires_at)
    values (p_team, asset, (select id from public.team_memberships where team_id = p_team and user_id = p_actor),
      bytes, now() + interval '24 hours');
  end loop;
  return jsonb_build_object('id', p_recording);
end;
$$;

revoke all on function public.app_primary_recording_asset(uuid), public.app_recording_quality_row(uuid,uuid,text),
  public.app_recording_qualities(uuid,uuid), public.app_reserve_recording_qualities(uuid,uuid,uuid,uuid,uuid,jsonb)
  from public, anon, authenticated;
grant execute on function public.app_primary_recording_asset(uuid), public.app_recording_quality_row(uuid,uuid,text),
  public.app_recording_qualities(uuid,uuid), public.app_reserve_recording_qualities(uuid,uuid,uuid,uuid,uuid,jsonb)
  to service_role;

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
    select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', v.row->'filename', 'size', v.row->'size_bytes',
      'durationMs', r.duration_ms, 'sha256', v.row->'sha256', 'importKey', r.import_key, 'title', r.title,
      'order', r.display_order, 'status', v.row->>'status', 'restoration', v.row->'restoration', 'busyUntil', v.row->'busy_until', 'expiresAt', v.row->'expires_at')
      || case when role = 'player' then '{}'::jsonb else jsonb_build_object('noteCount',
        (select count(*) from public.notes n where n.recording_id = r.id))
        || case when r.quality_managed then jsonb_build_object('qualities', public.app_recording_qualities(p_match, r.id)) else '{}'::jsonb end end
      order by r.display_order), '[]') into result
      from public.recordings r cross join lateral (select public.app_match_recording_row(p_match, r.id) as row) v
      where r.match_id = p_match and (role <> 'player' or v.row->>'status' = 'ready');
    return public.app_match_json(item) || jsonb_build_object('recordings', result)
      || case when role <> 'player' then jsonb_build_object('storage', public.app_storage_totals(), 'qualityUploads', true) else '{}'::jsonb end;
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
  requested_quality text := p_data->>'quality';
  cleaning boolean := coalesce((p_data->>'cleanup')::boolean, false);
  target_quality text := coalesce(requested_quality, case when not cleaning then 'original' end);
  retired_asset public.recording_assets;
  bytes bigint;
  cap bigint;
  previous text;
  lease timestamptz;
  new_lease timestamptz := clock_timestamp() + interval '3 minutes';
  next_status text := p_data->>'status';
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match, (p_action = 'get' and cleaning) or p_action in ('claim', 'change', 'remove'));
  if exists (select from public.recordings where id = p_recording and match_id = p_match and
    (requested_quality is not null and not quality_managed or requested_quality is null and quality_managed and not cleaning)) then
    raise sqlstate 'PT404' using message = 'RECORDING_NOT_FOUND';
  end if;
  if cleaning and requested_quality is null and p_data->>'asset' is not null then
    -- Keep a cleanup request pinned to the generation it claimed even if the primary changes.
    select quality into target_quality from public.recording_assets where id = (p_data->>'asset')::uuid and recording_id = p_recording;
    if not found then return null; end if;
  end if;
  row := public.app_recording_quality_row(p_match, p_recording, target_quality);
  asset := (row->>'asset_id')::uuid;
  select * into current_asset from public.recording_assets where id = asset;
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
      perform 1 from public.recordings where id = p_recording and match_id = p_match and not deleting;
      if not found then raise sqlstate 'PT404' using message = 'RECORDING_NOT_FOUND'; end if;
      if item.status not in ('archived', 'draft') then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
      if row is null then raise sqlstate 'PT404' using message = 'RECORDING_NOT_FOUND'; end if;
      if (row->>'size_bytes')::bigint is distinct from (p_data->>'size')::bigint or
        row->>'sha256' is distinct from p_data->>'sha256' then
        raise sqlstate 'PT409' using message = 'RESTORE_FILE_MISMATCH';
      end if;
      if current_asset.cleanup_after is not null then raise sqlstate 'PT409' using message = 'ARCHIVE_PENDING'; end if;
      if asset is not null then
        if requested_quality is not null and row->>'status' = 'starting' and lease is null
          and (row->>'expires_at')::timestamptz > clock_timestamp() then
          update public.upload_sessions set busy_until = new_lease where asset_id = asset and status = 'starting';
          return jsonb_build_object('result', 'created', 'row', public.app_recording_quality_row(p_match, p_recording, target_quality));
        end if;
        return jsonb_build_object('result', 'existing', 'row', row);
      end if;
      select * into retired_asset from public.recording_assets where recording_id = p_recording and quality = target_quality
        order by created_at desc, id limit 1;
    else
      if item.status <> 'draft' then raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED'; end if;
      if row is not null then
        if row->>'filename' = p_data->>'name' and row->>'size_bytes' = p_data->>'size'
          and row->>'duration_ms' = p_data->>'durationMs' and row->>'sha256' = p_data->>'sha256' then
          return jsonb_build_object('result', 'existing', 'row', row);
        end if;
        return jsonb_build_object('result', 'conflict');
      end if;
      if requested_quality is not null or exists (select from public.recordings where id = p_recording) then return jsonb_build_object('result', 'conflict'); end if;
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
    insert into public.recording_assets (team_id, recording_id, object_key, size_bytes, sha256, restoration, quality, filename, width, height, bitrate)
      values (p_team, p_recording,
        'recordings/' || case when restoring then gen_random_uuid() else p_recording end::text || '.mp4',
        bytes, p_data->>'sha256', restoring and (requested_quality is null or item.status = 'archived') or coalesce(retired_asset.restoration, false),
        target_quality, retired_asset.filename, retired_asset.width, retired_asset.height, retired_asset.bitrate) returning id into asset;
    insert into public.upload_sessions (team_id, asset_id, created_by_membership_id, reserved_bytes, expires_at, busy_until)
      values (p_team, asset, (select id from public.team_memberships where team_id = p_team and user_id = p_actor),
        bytes, now() + interval '24 hours', new_lease);
    return jsonb_build_object('result', 'created', 'row', public.app_recording_quality_row(p_match, p_recording, target_quality));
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
      if item.deleting_at is null and item.status <> 'draft' and not coalesce(current_asset.restoration, false)
        and not (requested_quality is not null and item.status = 'archived') then
        raise sqlstate 'PT409' using message = 'DRAFT_REQUIRED';
      end if;
      if requested_quality is not null and (asset is null or current_asset.status = 'available' or
        exists (select from public.recordings where id = p_recording and deleting)) then return null; end if;
      update public.recording_assets set work_token = null, work_until = null,
        cleanup_after = case when requested_quality is not null then coalesce(cleanup_after, now()) else cleanup_after end where id = asset;
      update public.recordings set deleting = deleting or requested_quality is null, cleanup_until = new_lease where id = p_recording;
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
      if requested_quality is null then
        update public.recordings set deleting = true, cleanup_until = null where id = p_recording;
      else
        update public.recording_assets set cleanup_after = now() where id = asset;
      end if;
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
    if requested_quality is not null or current_asset.restoration and item.deleting_at is null then
      perform public.app_retire_asset(asset);
      update public.recordings set deleting = false, cleanup_until = null where id = p_recording;
      return jsonb_build_object('removed', true,
        'pending', requested_quality is null and exists (select from public.recording_assets where recording_id = p_recording and status <> 'archived'));
    end if;
    if exists (select from public.recording_assets where recording_id = p_recording and status <> 'archived' and id <> asset) then
      perform public.app_retire_asset(asset);
      update public.recordings set deleting = true, cleanup_until = null where id = p_recording;
      return jsonb_build_object('removed', true, 'pending', true);
    end if;
    delete from public.note_assignments where note_id in (select id from public.notes where recording_id = p_recording);
    delete from public.notes where recording_id = p_recording;
    delete from public.upload_sessions where asset_id in (select id from public.recording_assets where recording_id = p_recording);
    delete from public.recording_assets where recording_id = p_recording;
    delete from public.recordings where id = p_recording;
    return jsonb_build_object('removed', true);
  else return null;
  end if;
  return public.app_recording_quality_row(p_match, p_recording, target_quality);
end;
$$;

create or replace function public.app_player_note_action(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_note uuid, p_view boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  target record;
  stamp timestamptz;
begin
  if public.app_match_role(p_actor,p_team,p_category,false) <> 'player' then
    raise sqlstate 'PT403' using message = 'MATCH_SCOPE_REQUIRED';
  end if;
  select n.start_ms, n.end_ms, n.id, a.id as asset, a.object_key, a.size_bytes, tm.id as member
  into target
  from public.notes n join public.recordings r on r.id = n.recording_id
  join public.recording_assets a on a.id = public.app_primary_recording_asset(r.id) and a.status = 'available' and a.cleanup_after is null
  join public.matches m on m.id = r.match_id
  join public.team_memberships tm on tm.team_id = m.team_id and tm.user_id = p_actor and tm.active and tm.role = 'player'
  join public.category_memberships cm on cm.team_id = m.team_id and cm.category_id = m.category_id and cm.membership_id = tm.id and cm.active
  where m.id = p_match and m.team_id = p_team and m.category_id = p_category
    and public.app_player_match_visible(m, clock_timestamp()) and not r.deleting
    and n.id = p_note and n.publication = 'published'
    and (n.audience = 'category' or exists (select from public.note_assignments a where a.note_id = n.id and a.membership_id = tm.id))
  for key share of n;
  if not found then raise sqlstate 'PT404' using message = 'NOTE_NOT_FOUND'; end if;
  if not p_view then return jsonb_build_object('objectKey', target.object_key, 'size', target.size_bytes,
    'startMs', target.start_ms, 'endMs', target.end_ms, 'asset', target.asset); end if;
  select first_viewed_at into stamp from public.note_views where note_id = target.id and membership_id = target.member;
  if stamp is null then
    insert into public.note_views (note_id, membership_id) values (target.id, target.member) on conflict do nothing;
    select first_viewed_at into stamp from public.note_views where note_id = target.id and membership_id = target.member;
  end if;
  return jsonb_build_object('viewedAt', stamp);
end;
$$;

create or replace function public.app_retire_asset(p_asset uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  target uuid;
begin
  update public.recording_assets set status = 'archived', deleted_at = now(), cleanup_after = null, work_token = null, work_until = null
    where id = p_asset returning recording_id into target;
  update public.upload_sessions set status = 'aborted', finished_at = now(), busy_until = null
    where asset_id = p_asset and status not in ('completed','aborted');
  -- Scheduled work on one quality must not clear a manual deletion lease for another.
  update public.recordings set deleting = false, cleanup_until = null where id = target
    and (not quality_managed or not exists (
      select from public.recording_assets where recording_id = target and status <> 'archived'
    ));
end;
$$;

create or replace function public.app_finish_asset(p_asset uuid, p_token uuid, p_result text) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  asset public.recording_assets;
begin
  select m.* into item from public.matches m join public.recordings r on r.match_id = m.id
    join public.recording_assets a on a.recording_id = r.id where a.id = p_asset for update of m;
  if not found then return null; end if;
  select * into asset from public.recording_assets where id = p_asset and work_token = p_token and work_until > clock_timestamp() and status <> 'archived';
  if not found then return null; end if;
  if p_result = 'deleted' then
    perform public.app_retire_asset(p_asset);
    if item.archiving_at is not null and not exists (
      select from public.recording_assets a join public.recordings r on r.id = a.recording_id
      where r.match_id = item.id and a.status <> 'archived'
    ) then update public.matches set archiving_at = null where id = item.id; end if;
  elsif p_result = 'recovered' then
    if asset.status <> 'pending' or item.archiving_at is not null or item.deleting_at is not null
      or exists (select from public.recordings where id = asset.recording_id and deleting) then
      update public.recording_assets set work_token = null, work_until = null where id = p_asset;
      return null;
    end if;
    update public.upload_sessions set status = 'completed', finished_at = now(), busy_until = null
      where asset_id = p_asset and status = 'completing';
    update public.recording_assets set status = 'available', cleanup_after = null, work_token = null, work_until = null,
      verify_after = now() + interval '1 day' where id = p_asset;
  elsif p_result = 'unavailable' then
    -- Quarantine this generation. Keep playback available when another quality is ready.
    update public.recording_assets set cleanup_after = now(), work_token = null, work_until = null where id = p_asset;
    if item.status = 'published' and item.expires_at <= now() then
      perform public.app_queue_archive(item.id);
    elsif not exists (select from public.recording_assets a where a.recording_id = asset.recording_id
      and a.status = 'available' and a.cleanup_after is null) then
      update public.matches set status = 'archived', published_at = null, expires_at = null, updated_at = now()
        where id = item.id and status = 'published';
    end if;
  else
    update public.recording_assets set work_token = null, work_until = null,
      cleanup_after = case when cleanup_after is not null and p_result = 'retry' then now() + interval '15 minutes' else cleanup_after end,
      verify_after = now() + case when p_result = 'retry' then interval '1 hour' else interval '1 day' end where id = p_asset;
  end if;
  return jsonb_build_object('finished', true);
end;
$$;
