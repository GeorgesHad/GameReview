create function public.app_storage_breakdown(p_actor uuid, p_team uuid, p_category uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare role text := public.app_match_role(p_actor, p_team, p_category, true);
begin
  return (
    with accessible as (
      select id, name from public.categories c where c.team_id = p_team
        and (role = 'admin' or public.app_category_access(p_actor, p_team, c.id))
    ), matches as (
      select m.id, m.category_id, m.opponent as name, sum(a.size_bytes)::bigint as bytes
      from accessible c join public.matches m on m.category_id = c.id and m.team_id = p_team
      join public.recordings r on r.match_id = m.id
      join public.recording_assets a on a.recording_id = r.id and a.status <> 'archived'
      group by m.id
    )
    select jsonb_build_object(
      'team', jsonb_build_object('name', (select name from public.teams where id = p_team), 'bytes', coalesce((select sum(bytes) from matches), 0)),
      'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.bytes desc, c.name, c.id) from (
        select a.id, a.name, coalesce(sum(m.bytes),0) as bytes
        from accessible a left join matches m on m.category_id = a.id group by a.id, a.name
      ) c), '[]'),
      'matches', coalesce((select jsonb_agg(to_jsonb(m) order by m.bytes desc, m.id) from (
        select id, name, bytes from matches where category_id = p_category order by bytes desc, id limit 50
      ) m), '[]')
    )
  );
end;
$$;
revoke all on function public.app_storage_breakdown(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.app_storage_breakdown(uuid,uuid,uuid) to service_role;
