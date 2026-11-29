create or replace function public.video_poc_usage() returns bigint
language sql stable security invoker set search_path = ''
as $$
  select (totals->>'used')::bigint + (totals->>'reserved')::bigint + (totals->>'cleanup')::bigint
    from public.app_storage_totals() totals;
$$;

create index video_poc_cleanup_idx on public.video_poc_recordings(team_id, expires_at)
  where status <> 'ready';
