alter table public.matches add column archiving_at timestamptz;
alter table public.recording_assets
  add column restoration boolean not null default false,
  add column cleanup_after timestamptz,
  add column verify_after timestamptz not null default now(),
  add column work_until timestamptz,
  add column work_token uuid;

create index recording_assets_cleanup_idx on public.recording_assets(cleanup_after, id) where cleanup_after is not null;
create index recording_assets_verify_idx on public.recording_assets(verify_after, id)
  where status = 'available' and cleanup_after is null;

create function public.app_player_match_visible(item public.matches, at_time timestamptz) returns boolean
language sql immutable security invoker set search_path = '' as $$
  select item.status = 'published' and item.deleting_at is null and item.archiving_at is null
    and (item.expires_at is null or item.expires_at > at_time);
$$;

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
        ) as pending_cleanup) flags
    where a.status <> 'archived'
  ) totals;
  if to_regclass('public.video_poc_recordings') is not null then
    execute 'select coalesce(sum(size_bytes) filter (where status = ''ready''), 0),
      coalesce(sum(size_bytes) filter (where status not in (''ready'',''deleting'') and expires_at > now()), 0),
      coalesce(sum(size_bytes) filter (where status = ''deleting'' or (status <> ''ready'' and expires_at <= now())), 0)
      from public.video_poc_recordings' into lab_used, lab_reserved, lab_cleanup;
  end if;
  return jsonb_build_object('used', (result->>'used')::bigint + coalesce(lab_used, 0),
    'reserved', (result->>'reserved')::bigint + coalesce(lab_reserved, 0), 'cleanup', (result->>'cleanup')::bigint + coalesce(lab_cleanup, 0));
end;
$$;

-- Only call under the parent match lock, after the provider has confirmed disposal.
create function public.app_retire_asset(p_asset uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  target uuid;
begin
  update public.recording_assets set status = 'archived', deleted_at = now(), cleanup_after = null, work_token = null, work_until = null
    where id = p_asset returning recording_id into target;
  update public.upload_sessions set status = 'aborted', finished_at = now(), busy_until = null
    where asset_id = p_asset and status not in ('completed','aborted');
  update public.recordings set deleting = false, cleanup_until = null where id = target;
end;
$$;

-- This function and all maintenance entry points are executable only by service_role.
create function public.app_queue_archive(p_match uuid) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  update public.recording_assets a set cleanup_after = coalesce(a.cleanup_after, now())
    from public.recordings r where r.id = a.recording_id and r.match_id = p_match and a.status <> 'archived';
  update public.matches set status = 'archived', expires_at = null, published_at = null, updated_at = now(),
    archiving_at = case when exists (
      select from public.recording_assets a join public.recordings r on r.id = a.recording_id
      where r.match_id = p_match and a.status <> 'archived'
    ) then coalesce(archiving_at, now()) end
    where id = p_match;
end;
$$;

create function public.app_archive_match(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_action text, p_version timestamptz) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare item public.matches;
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match);
  if p_action = 'cancel' and item.status <> 'archived' then raise sqlstate 'PT409' using message = 'MATCH_NOT_ARCHIVED'; end if;
  if (p_action = 'archive' and item.status <> 'archived') or p_action = 'cancel' then
    if item.updated_at is distinct from p_version then
      raise sqlstate 'PT409' using message = 'MATCH_LIFECYCLE_CHANGED';
    end if;
    perform public.app_queue_archive(p_match);
  end if;
  return jsonb_build_object('pending', exists (
    select from public.recording_assets a join public.recordings r on r.id = a.recording_id
      where r.match_id = p_match and a.cleanup_after is not null
  ));
end;
$$;

create function public.app_retention_tick() returns int
language plpgsql security invoker set search_path = '' as $$
declare
  target uuid;
  count_archived int := 0;
begin
  for target in select id from public.matches where status = 'published' and expires_at <= now() and deleting_at is null
    order by expires_at, id limit 2 for update skip locked
  loop
    perform public.app_queue_archive(target);
    count_archived := count_archived + 1;
  end loop;
  return count_archived;
end;
$$;

create function public.app_asset_candidates(p_kind text, p_match uuid default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(job.id), '[]'::jsonb)
  from (
    (select a.id from public.recording_assets a join public.recordings r on r.id = a.recording_id
      join public.matches m on m.id = r.match_id
      where p_kind = 'cleanup' and a.cleanup_after is not null and m.deleting_at is null
        and (p_match is null and a.cleanup_after <= now() or p_match = m.id)
        and (a.work_until is null or a.work_until <= now()) and (r.cleanup_until is null or r.cleanup_until <= now())
        and not exists (select from public.upload_sessions u where u.asset_id = a.id and u.busy_until > now())
      order by a.cleanup_after, a.id limit 2)
    union all
    (select a.id from public.upload_sessions u join public.recording_assets a on a.id = u.asset_id
      join public.recordings r on r.id = a.recording_id join public.matches m on m.id = r.match_id
      where p_kind = 'cleanup' and p_match is null and u.status in ('starting','uploading','completing','aborting')
        and u.expires_at <= now() and (u.busy_until is null or u.busy_until <= now())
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

create function public.app_claim_asset(p_asset uuid, p_kind text, p_match uuid default null) returns jsonb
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
  if rec.cleanup_until > now() or upload.busy_until > now() then return null; end if;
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
    'pending', asset.status = 'pending', 'uploadId', upload.provider_upload_id, 'recover', recover);
end;
$$;

create function public.app_finish_asset(p_asset uuid, p_token uuid, p_result text) returns jsonb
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
    if asset.status <> 'pending' or item.archiving_at is not null or item.deleting_at is not null then
      update public.recording_assets set work_token = null, work_until = null where id = p_asset;
      return null;
    end if;
    update public.upload_sessions set status = 'completed', finished_at = now(), busy_until = null
      where asset_id = p_asset and status = 'completing';
    update public.recording_assets set status = 'available', cleanup_after = null, work_token = null, work_until = null,
      verify_after = now() + interval '1 day' where id = p_asset;
  elsif p_result = 'unavailable' then
    -- Quarantine the generation, hide the match and retain the other footage.
    update public.recording_assets set cleanup_after = now(), work_token = null, work_until = null where id = p_asset;
    if item.status = 'published' and item.expires_at <= now() then
      perform public.app_queue_archive(item.id);
    else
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

revoke all on function public.app_player_match_visible(public.matches,timestamptz), public.app_retire_asset(uuid),
  public.app_queue_archive(uuid), public.app_archive_match(uuid,uuid,uuid,uuid,text,timestamptz), public.app_retention_tick(),
  public.app_asset_candidates(text,uuid), public.app_claim_asset(uuid,text,uuid), public.app_finish_asset(uuid,uuid,text)
  from public, anon, authenticated;
grant execute on function public.app_player_match_visible(public.matches,timestamptz), public.app_retire_asset(uuid),
  public.app_queue_archive(uuid), public.app_archive_match(uuid,uuid,uuid,uuid,text,timestamptz), public.app_retention_tick(),
  public.app_asset_candidates(text,uuid), public.app_claim_asset(uuid,text,uuid), public.app_finish_asset(uuid,uuid,text)
  to service_role;
