alter table public.video_poc_recordings
  add column confirmed_parts integer[] not null default '{}',
  add column part_until timestamptz;

create function public.video_poc_part_activity(p_id uuid, p_team uuid, p_owner uuid,
  p_mode text, p_parts jsonb, p_lease timestamptz, p_upload text) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  target public.video_poc_recordings;
  progress record;
begin
  select * into target from public.video_poc_recordings where id = p_id and team_id = p_team and owner_id = p_owner for update;
  if not found then return null; end if;
  if p_mode in ('sign', 'progress', 'reconcile') and (p_upload is null or target.upload_id is distinct from p_upload)
    then return null; end if;
  if p_mode = 'reconcile' then
    if target.status <> 'uploading' or p_lease is null or target.busy_until is distinct from p_lease
      or target.busy_until <= clock_timestamp() then return null; end if;
  elsif target.busy_until > clock_timestamp() then return null;
  end if;
  if p_mode = 'expire' then
    if target.status = 'ready' or target.expires_at > clock_timestamp() or target.part_until > clock_timestamp()
      then return null; end if;
    update public.video_poc_recordings set busy_until = clock_timestamp() + interval '3 minutes'
      where id = target.id returning * into target;
  elsif target.status <> 'uploading' then return null;
  elsif p_mode = 'sign' then
    if target.expires_at <= clock_timestamp() then return null; end if;
    update public.video_poc_recordings set part_until = greatest(part_until, clock_timestamp() + interval '135 minutes')
      where id = target.id;
  elsif p_mode in ('progress','reconcile') then
    select * into progress from public.app_upload_progress(target.confirmed_parts, target.expires_at, p_parts);
    if p_mode = 'reconcile' and progress.deadline <= clock_timestamp() then return null; end if;
    if p_mode = 'reconcile' or progress.confirmed is distinct from target.confirmed_parts then
      update public.video_poc_recordings set confirmed_parts = progress.confirmed, expires_at = progress.deadline,
        busy_until = case when p_mode = 'reconcile' then null else busy_until end where id = target.id returning * into target;
    end if;
  else return null;
  end if;
  return to_jsonb(target) - 'confirmed_parts' - 'part_until';
end;
$$;
revoke all on function public.video_poc_part_activity(uuid,uuid,uuid,text,jsonb,timestamptz,text) from public, anon, authenticated;
grant execute on function public.video_poc_part_activity(uuid,uuid,uuid,text,jsonb,timestamptz,text) to service_role;
