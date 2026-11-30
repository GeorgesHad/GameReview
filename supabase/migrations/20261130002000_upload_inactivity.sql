alter table public.upload_sessions
  add column confirmed_parts integer[] not null default '{}',
  add column part_until timestamptz;

-- Worker supplies only provider-reported parts of the expected size.
-- Count each ordinal once and use the provider's time, even after a delayed check.
create function public.app_upload_progress(p_known integer[], p_expires timestamptz, p_parts jsonb)
returns table(confirmed integer[], deadline timestamptz)
language sql stable security invoker set search_path = '' as $$
  with progress as (
    select part.number, least(part.modified, now()) as modified
    from jsonb_to_recordset(p_parts) as part(number integer, modified timestamptz)
    where part.number between 1 and 300 and part.modified is not null and not (part.number = any(p_known))
  )
  select array(select number from (select unnest(p_known) as number union select number from progress) parts order by number),
    greatest(p_expires, (select max(modified) from progress) + interval '24 hours');
$$;

create function public.app_match_part_activity(p_actor uuid, p_team uuid, p_category uuid, p_match uuid,
  p_recording uuid, p_asset uuid, p_sign boolean, p_parts jsonb) returns timestamptz
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  target public.upload_sessions;
  progress record;
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match);
  if item.archiving_at is not null then return null; end if;
  select u.* into target from public.upload_sessions u join public.recording_assets a on a.id = u.asset_id
    join public.recordings r on r.id = a.recording_id
    where u.asset_id = p_asset and a.status = 'pending' and a.cleanup_after is null
      and (a.work_until is null or a.work_until <= clock_timestamp()) and r.match_id = p_match
      and r.id = p_recording and not r.deleting and u.status = 'uploading'
      and (u.busy_until is null or u.busy_until <= clock_timestamp());
  if not found then return null; end if;
  if p_sign then
    if target.expires_at <= clock_timestamp() then return null; end if;
    -- Up to 15 minutes to start the signed request and two hours for the PUT.
    update public.upload_sessions set part_until = greatest(part_until, clock_timestamp() + interval '135 minutes')
      where id = target.id;
  else
    select * into progress from public.app_upload_progress(target.confirmed_parts, target.expires_at, p_parts);
    if progress.confirmed is distinct from target.confirmed_parts then
      update public.upload_sessions set confirmed_parts = progress.confirmed, expires_at = progress.deadline
        where id = target.id returning expires_at into target.expires_at;
    end if;
  end if;
  return target.expires_at;
end;
$$;

create function public.app_reconcile_asset_progress(p_asset uuid, p_token uuid, p_parts jsonb) returns boolean
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  asset public.recording_assets;
  target public.upload_sessions;
  progress record;
begin
  select m.* into item from public.recording_assets a join public.recordings r on r.id = a.recording_id
    join public.matches m on m.id = r.match_id where a.id = p_asset for update of m;
  if not found or item.deleting_at is not null or item.archiving_at is not null then return false; end if;
  select * into asset from public.recording_assets where id = p_asset and work_token = p_token
    and work_until > clock_timestamp() and status = 'pending';
  if not found then return false; end if;
  select * into target from public.upload_sessions where asset_id = p_asset and status = 'uploading';
  if not found then return false; end if;
  select * into progress from public.app_upload_progress(target.confirmed_parts, target.expires_at, p_parts);
  if progress.deadline <= clock_timestamp() then return false; end if;
  update public.upload_sessions set confirmed_parts = progress.confirmed, expires_at = progress.deadline where id = target.id;
  update public.recording_assets set work_token = null, work_until = null, cleanup_after = null where id = p_asset;
  return true;
end;
$$;

create or replace function public.app_asset_candidates(p_kind text, p_match uuid default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(job.id), '[]'::jsonb)
  from (
    (select a.id from public.recording_assets a join public.recordings r on r.id = a.recording_id
      join public.matches m on m.id = r.match_id
      where p_kind = 'cleanup' and a.cleanup_after is not null and m.deleting_at is null
        and (p_match is null and a.cleanup_after <= now() or p_match = m.id)
        and (a.work_until is null or a.work_until <= now()) and (r.cleanup_until is null or r.cleanup_until <= now())
        and not exists (select from public.upload_sessions u where u.asset_id = a.id and u.status not in ('completed','aborted') and (u.busy_until > now() or u.part_until > now()))
      order by a.cleanup_after, a.id limit 2)
    union all
    (select a.id from public.upload_sessions u join public.recording_assets a on a.id = u.asset_id
      join public.recordings r on r.id = a.recording_id join public.matches m on m.id = r.match_id
      where p_kind = 'cleanup' and p_match is null and u.status in ('starting','uploading','completing','aborting')
        and u.expires_at <= now() and (u.busy_until is null or u.busy_until <= now()) and (u.part_until is null or u.part_until <= now())
        and a.status = 'pending' and a.cleanup_after is null and m.deleting_at is null
        and (r.cleanup_until is null or r.cleanup_until <= now())
      order by u.expires_at, a.id limit 1)
    union all
    (select a.id from public.recording_assets a join public.recordings r on r.id = a.recording_id
      join public.matches m on m.id = r.match_id
      where p_kind = 'verify' and p_match is null and a.status = 'available' and a.cleanup_after is null
        and a.verify_after <= now() and (a.work_until is null or a.work_until <= now())
        and m.deleting_at is null and not r.deleting
        and (m.expires_at is null or m.expires_at > now())
      order by a.verify_after, a.id limit 1)
  ) job;
$$;

create or replace function public.app_claim_asset(p_asset uuid, p_kind text, p_match uuid default null) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  rec public.recordings;
  asset public.recording_assets;
  upload public.upload_sessions;
  recover boolean := false;
begin
  select m.* into item from public.matches m join public.recordings r on r.match_id = m.id
    join public.recording_assets a on a.recording_id = r.id where a.id = p_asset
      and (p_match is null or p_match = m.id) for update of m skip locked;
  if not found or item.deleting_at is not null then return null; end if;
  select * into asset from public.recording_assets where id = p_asset and status <> 'archived';
  if not found or asset.work_until > now() then return null; end if;
  select * into rec from public.recordings where id = asset.recording_id;
  select * into upload from public.upload_sessions where asset_id = p_asset and status not in ('completed','aborted');
  if rec.cleanup_until > now() or upload.busy_until > now() or upload.part_until > now() then return null; end if;
  if p_kind = 'cleanup' then
    recover := coalesce(upload.status = 'completing' and upload.expires_at <= now(), false)
      and item.archiving_at is null and not rec.deleting;
    if asset.cleanup_after is not null then
      if p_match is null and asset.cleanup_after > now() then return null; end if;
    elsif p_match is not null or asset.status <> 'pending' or upload.expires_at is null or upload.expires_at > now() then
      return null;
    else
      -- A completed object can exist when the final database write was interrupted.
      update public.recording_assets set cleanup_after = now() where id = p_asset;
    end if;
  elsif p_kind = 'verify' then
    if asset.status <> 'available' or asset.cleanup_after is not null or asset.verify_after > now() or rec.deleting or item.expires_at <= now() then return null; end if;
  else
    return null;
  end if;
  update public.recording_assets set work_token = gen_random_uuid(), work_until = now() + interval '3 minutes'
    where id = p_asset returning * into asset;
  return jsonb_build_object('id', p_asset, 'token', asset.work_token, 'key', asset.object_key, 'size', asset.size_bytes,
    'pending', asset.status = 'pending', 'uploadId', upload.provider_upload_id, 'recover', recover,
    'checkProgress', p_kind = 'cleanup' and p_match is null and item.archiving_at is null and not rec.deleting
      and upload.status = 'uploading' and upload.provider_upload_id is not null and upload.expires_at <= now());
end;
$$;

revoke all on function public.app_upload_progress(integer[],timestamptz,jsonb),
  public.app_match_part_activity(uuid,uuid,uuid,uuid,uuid,uuid,boolean,jsonb),
  public.app_reconcile_asset_progress(uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.app_upload_progress(integer[],timestamptz,jsonb),
  public.app_match_part_activity(uuid,uuid,uuid,uuid,uuid,uuid,boolean,jsonb),
  public.app_reconcile_asset_progress(uuid,uuid,jsonb) to service_role;

-- Keep protected in-flight parts in the reserved bucket until the lease elapses.
create or replace function public.app_storage_totals() returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  result jsonb;
  lab_used bigint;
  lab_reserved bigint;
  lab_cleanup bigint;
begin
  select to_jsonb(totals) into result from (
    select coalesce(sum(a.size_bytes) filter (where not pending_cleanup and a.status = 'available'), 0)::bigint as used,
      coalesce(sum(a.size_bytes) filter (where not pending_cleanup and a.status = 'pending'), 0)::bigint as reserved,
      coalesce(sum(a.size_bytes) filter (where pending_cleanup), 0)::bigint as cleanup
    from public.recording_assets a join public.recordings r on r.id = a.recording_id
      join public.matches m on m.id = r.match_id
      cross join lateral (select a.cleanup_after is not null or r.deleting or m.deleting_at is not null or
        (m.expires_at is not null and m.expires_at <= now()) or exists (
          select from public.upload_sessions u where a.status = 'pending' and u.asset_id = a.id
            and u.status not in ('completed','aborted') and u.expires_at <= now()
            and (u.part_until is null or u.part_until <= now())
        ) as pending_cleanup) flags
    where a.status <> 'archived'
  ) totals;
  if to_regclass('public.video_poc_recordings') is not null then
    execute 'select coalesce(sum(size_bytes) filter (where status = ''ready''), 0),
      coalesce(sum(size_bytes) filter (where status not in (''ready'',''deleting'') and greatest(expires_at, (to_jsonb(lab)->>''part_until'')::timestamptz) > now()), 0),
      coalesce(sum(size_bytes) filter (where status = ''deleting'' or (status <> ''ready'' and greatest(expires_at, (to_jsonb(lab)->>''part_until'')::timestamptz) <= now())), 0)
      from public.video_poc_recordings lab' into lab_used, lab_reserved, lab_cleanup;
  end if;
  return jsonb_build_object('used', (result->>'used')::bigint + coalesce(lab_used, 0),
    'reserved', (result->>'reserved')::bigint + coalesce(lab_reserved, 0), 'cleanup', (result->>'cleanup')::bigint + coalesce(lab_cleanup, 0));
end;
$$;
