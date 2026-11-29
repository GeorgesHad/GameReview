create or replace function public.video_poc_usage() returns bigint
language sql stable security invoker set search_path = '' as $$
  select (totals->>'used')::bigint + (totals->>'reserved')::bigint from public.app_storage_totals() totals;
$$;

-- Share the environment storage budget with permanent match recordings.
create or replace function public.video_poc_reserve(
  p_id uuid, p_team uuid, p_owner uuid, p_filename text, p_size bigint,
  p_duration integer, p_sha256 text, p_cap bigint
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  existing public.video_poc_recordings;
  total bigint;
  recording_count bigint;
begin
  if not exists (
    select 1 from public.team_memberships m join public.teams t on t.id = m.team_id
    where m.team_id = p_team and m.user_id = p_owner and m.active and t.active and m.role = 'admin'
  ) then
    return jsonb_build_object('result', 'forbidden');
  end if;

  perform pg_advisory_xact_lock(771911, 1);
  select * into existing from public.video_poc_recordings where id = p_id;
  if found then
    if existing.team_id <> p_team or existing.owner_id <> p_owner or existing.filename <> p_filename
      or existing.size_bytes <> p_size or existing.duration_ms <> p_duration or existing.sha256 <> p_sha256 then
      return jsonb_build_object('result', 'conflict');
    end if;
    return jsonb_build_object('result', 'existing', 'row', to_jsonb(existing));
  end if;

  total := public.video_poc_usage();
  select count(*) into recording_count from public.video_poc_recordings;
  if recording_count >= 20 or p_cap not between 1 and 9750000000 or p_size > p_cap - total then
    return jsonb_build_object('result', 'quota');
  end if;

  insert into public.video_poc_recordings (id, team_id, owner_id, filename, size_bytes, duration_ms, sha256)
    values (p_id, p_team, p_owner, p_filename, p_size, p_duration, p_sha256) returning * into existing;
  return jsonb_build_object('result', 'created', 'row', to_jsonb(existing));
end;
$$;
