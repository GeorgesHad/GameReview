-- Existing notes were visible whenever their match allowed it. Historical
-- authors and publication times are unknown and stay null.
alter table public.notes
  add column publication text not null default 'published' check (publication in ('draft','published')),
  add column creator_id uuid references public.profiles(user_id),
  add column publisher_id uuid references public.profiles(user_id),
  add column published_at timestamptz,
  add constraint notes_publication_attribution check (
    (publisher_id is null and published_at is null) or
    (publication = 'published' and publisher_id is not null and published_at is not null)
  );
alter table public.notes alter column publication set default 'draft';
alter table public.match_imports add column publication text check (publication in ('draft','published'));

create table public.note_views (
  note_id uuid not null references public.notes(id) on delete cascade,
  membership_id uuid not null references public.team_memberships(id),
  first_viewed_at timestamptz not null default now(),
  primary key (note_id, membership_id)
);
alter table public.note_views enable row level security;
revoke all on public.note_views from public, anon, authenticated;
grant select, insert on public.note_views to service_role;

-- Shared eligibility query for staff summaries. Former assignments keep the
-- original view row but are outside the current eligible recipient set.
create function public.app_note_view_recipients(p_team uuid, p_category uuid, p_match uuid, p_notes uuid[])
returns table(note_id uuid, player_id uuid, name text, viewed_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select n.id, p.id, p.name, v.first_viewed_at
  from public.recordings r join public.notes n on n.recording_id = r.id
  cross join public.app_match_players(p_team, p_category) p
  left join public.note_views v on v.note_id = n.id and v.membership_id = p.id
  where r.team_id = p_team and r.match_id = p_match and not r.deleting
    and n.publication = 'published' and (p_notes is null or n.id = any(p_notes))
    and (n.audience = 'category' or exists (
      select from public.note_assignments a where a.note_id = n.id and a.membership_id = p.id
    ));
$$;

create function public.app_list_match_notes(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_role text, p_data jsonb)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with actor as (
    select m.id from public.team_memberships m where m.team_id = p_team and m.user_id = p_actor and m.active
  ), cursor_note as (
    select r.display_order, n.start_ms, n.id from public.notes n join public.recordings r on r.id = n.recording_id
    where r.match_id = p_match and n.id = (p_data->>'after')::uuid
  ), counts as (
    select v.note_id, count(*) as total, count(v.viewed_at) as viewed,
      bool_or(v.viewed_at is not null) filter (where v.player_id = (p_data->>'player')::uuid) as personal
    from public.app_note_view_recipients(p_team, p_category, p_match, null) v
    where p_role <> 'player' and p_data->>'viewing' is not null
    group by v.note_id
  ), page as (
    select n.*, r.display_order, v.first_viewed_at
    from public.notes n join public.recordings r on r.id = n.recording_id
    left join counts tally on tally.note_id = n.id
    left join public.note_views v on p_role = 'player' and v.note_id = n.id and v.membership_id = (select id from actor)
    where r.match_id = p_match and not r.deleting
      and (p_role <> 'player' or (n.publication = 'published'
        and public.app_match_recording_row(p_match, r.id)->>'status' = 'ready'
        and (n.audience = 'category' or exists (
          select from public.note_assignments a where a.note_id = n.id and a.membership_id = (select id from actor)
        ))))
      and (p_data->>'after' is null or (r.display_order, n.start_ms, n.id) > (select display_order,start_ms,id from cursor_note))
      and (p_data->>'recording' is null or n.recording_id = (p_data->>'recording')::uuid)
      and (p_data->>'at' is null or (p_data->>'at')::bigint between n.start_ms and n.end_ms)
      and (p_role = 'player' or p_data->>'publication' is null or n.publication = p_data->>'publication')
      and (p_role = 'player' or p_data->>'q' is null or strpos(lower(n.feedback),lower(p_data->>'q')) > 0)
      and (p_data->>'player' is null or (p_role <> 'player'
        and exists (select from public.app_match_players(p_team, p_category) ep where ep.id = (p_data->>'player')::uuid)
        and (n.audience = 'category' or exists (
          select from public.note_assignments a where a.note_id = n.id and a.membership_id = (p_data->>'player')::uuid
        ))))
      and (p_role = 'player' or p_data->>'viewing' is null or (n.publication = 'published' and
        case p_data->>'viewing'
          when 'viewed' then coalesce(tally.personal, false)
          when 'unviewed' then not coalesce(tally.personal, false)
          when 'none' then coalesce(tally.viewed, 0) = 0
          when 'partial' then tally.viewed > 0 and tally.viewed < tally.total
          when 'all' then tally.viewed > 0 and tally.viewed = tally.total
          else false
        end))
    order by r.display_order, n.start_ms, n.id limit 51
  ), page_counts as (
    select v.note_id, count(*) as total, count(v.viewed_at) as viewed,
      bool_or(v.viewed_at is not null) filter (where v.player_id = (p_data->>'player')::uuid) as personal
    from public.app_note_view_recipients(p_team,p_category,p_match,array(select id from page)) v
    where p_role <> 'player'
    group by v.note_id
  )
  select coalesce(jsonb_agg(
    jsonb_build_object('id', p.id, 'recording', p.recording_id, 'startMs', p.start_ms, 'endMs', p.end_ms,
      'text', p.feedback, 'audience', p.audience, 'publication', p.publication,
      'publisher', publisher.display_name, 'publishedAt', p.published_at,
      'players', case when p_role = 'player' then '[]'::jsonb else coalesce((
        select jsonb_agg(jsonb_build_object('id', tm.id, 'name', coalesce(cm.display_name, tm.display_name, profile.display_name)) order by tm.id)
        from public.note_assignments a join public.team_memberships tm on tm.id = a.membership_id and tm.team_id = a.team_id
        join public.profiles profile on profile.user_id = tm.user_id
        left join public.category_memberships cm on cm.membership_id = tm.id and cm.category_id = p_category
        where a.note_id = p.id
      ), '[]') end)
    || case when p_role = 'player' then jsonb_build_object('viewedAt', p.first_viewed_at)
      else jsonb_build_object('creator', creator.display_name, 'createdAt', p.created_at, 'viewing',
        case when p.publication = 'published' then jsonb_build_object(
          'viewed', coalesce(tally.viewed, 0), 'total', coalesce(tally.total, 0), 'personal', tally.personal
        ) end)
      end order by p.display_order, p.start_ms, p.id), '[]')
  from page p left join page_counts tally on tally.note_id = p.id
  left join public.profiles creator on creator.user_id = p.creator_id
  left join public.profiles publisher on publisher.user_id = p.publisher_id;
$$;

create function public.app_publish_match_notes(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_ids uuid[])
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare changed integer;
begin
  perform pg_advisory_xact_lock(771912, 1);
  perform public.app_lock_match(p_actor,p_team,p_category,p_match);
  if p_ids is not null and (select count(*) from public.notes n join public.recordings r on r.id = n.recording_id
      where n.id = any(p_ids) and r.match_id = p_match and not r.deleting) <> cardinality(p_ids) then
    raise sqlstate 'PT404' using message = 'NOTE_NOT_FOUND';
  end if;
  if exists (
    select from public.notes n join public.recordings r on r.id = n.recording_id
    where r.match_id = p_match and n.publication = 'draft' and (p_ids is null or n.id = any(p_ids))
      and (public.app_match_recording_row(p_match,r.id)->>'status' is distinct from 'ready'
        or (n.audience = 'assigned' and (not exists (select from public.note_assignments a where a.note_id = n.id)
          or exists (select from public.note_assignments a where a.note_id = n.id and not exists (
            select from public.app_match_players(p_team,p_category) p where p.id = a.membership_id
          )))))
  ) then raise sqlstate 'PT409' using message = 'NOTE_PUBLICATION_INVALID'; end if;
  update public.notes n set publication = 'published', publisher_id = p_actor, published_at = now(), updated_at = now()
    from public.recordings r where r.id = n.recording_id and r.match_id = p_match and not r.deleting
    and n.publication = 'draft' and (p_ids is null or n.id = any(p_ids));
  get diagnostics changed = row_count;
  return jsonb_build_object('published', changed);
end;
$$;

create function public.app_player_note_action(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_note uuid, p_view boolean)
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
  join public.recording_assets a on a.recording_id = r.id and a.status = 'available' and a.cleanup_after is null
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

revoke all on function public.app_note_view_recipients(uuid,uuid,uuid,uuid[]), public.app_list_match_notes(uuid,uuid,uuid,uuid,text,jsonb),
  public.app_publish_match_notes(uuid,uuid,uuid,uuid,uuid[]), public.app_player_note_action(uuid,uuid,uuid,uuid,uuid,boolean)
  from public, anon, authenticated;
grant execute on function public.app_note_view_recipients(uuid,uuid,uuid,uuid[]), public.app_list_match_notes(uuid,uuid,uuid,uuid,text,jsonb),
  public.app_publish_match_notes(uuid,uuid,uuid,uuid,uuid[]), public.app_player_note_action(uuid,uuid,uuid,uuid,uuid,boolean)
  to service_role;

create or replace function public.app_write_match_note(p_team uuid, p_id uuid, p_note jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  note_id uuid := coalesce(p_id, gen_random_uuid());
  keep_assignments boolean := coalesce((p_note->>'keepAssignments')::boolean, false);
begin
  if p_id is not null and not keep_assignments then
    delete from public.note_assignments where note_assignments.note_id = p_id;
  end if;
  insert into public.notes (id, team_id, recording_id, recording_duration_ms, start_ms, end_ms, feedback, audience, publication, creator_id, publisher_id, published_at)
  values (note_id, p_team, (p_note->>'recording')::uuid, (p_note->>'durationMs')::bigint,
    (p_note->>'startMs')::bigint, (p_note->>'endMs')::bigint, p_note->>'text', p_note->>'audience',
    coalesce(p_note->>'publication','draft'), (p_note->>'actor')::uuid,
    case when p_note->>'publication' = 'published' then (p_note->>'actor')::uuid end,
    case when p_note->>'publication' = 'published' then now() end)
  on conflict (id) do update set recording_id = excluded.recording_id, recording_duration_ms = excluded.recording_duration_ms,
    start_ms = excluded.start_ms, end_ms = excluded.end_ms, feedback = excluded.feedback, audience = excluded.audience, updated_at = now();
  if not keep_assignments then
    insert into public.note_assignments (team_id, note_id, membership_id)
      select p_team, note_id, (player->>'id')::uuid from jsonb_array_elements(p_note->'players') player;
  end if;
  return note_id;
end;
$$;

create or replace function public.app_match_analysis(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_action text, p_data jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  role text := public.app_match_role(p_actor, p_team, p_category, p_action <> 'list');
  item public.matches;
  note_ref uuid := (p_data->>'id')::uuid;
  import_ref uuid := (p_data->>'importId')::uuid;
  receipt public.match_imports;
  checked jsonb;
  invalid boolean;
  entries jsonb;
  publication text := coalesce(p_data->>'publication','draft');
begin
  if p_action = 'players' then
    if not exists (select from public.matches where id = p_match and team_id = p_team and category_id = p_category and deleting_at is null) then
      raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND';
    end if;
    return (select coalesce(jsonb_agg(to_jsonb(p) order by p.name, p.id), '[]') from public.app_match_players(p_team, p_category) p);
  end if;
  if p_action in ('list', 'preview', 'viewing-summary', 'viewing-recipients') then
    select * into item from public.matches where id = p_match and team_id = p_team and category_id = p_category
      and deleting_at is null and (role <> 'player' or public.app_player_match_visible(matches, clock_timestamp()));
    if not found then raise sqlstate 'PT404' using message = 'MATCH_NOT_FOUND'; end if;
  else
    -- Roster changes use this lock. Keep access and recipient checks valid through the note transaction.
    perform pg_advisory_xact_lock(771912, 1);
    item := public.app_lock_match(p_actor, p_team, p_category, p_match);
  end if;
  if p_action = 'list' then
    return public.app_list_match_notes(p_actor,p_team,p_category,p_match,role,p_data);
  end if;
  if p_action = 'viewing-summary' then
    return (select coalesce(jsonb_agg(to_jsonb(tally) order by tally.name,tally.id),'[]') from (
      select p.id,p.name,count(v.note_id) as total,count(v.viewed_at) as viewed
      from public.app_match_players(p_team,p_category) p
      left join public.app_note_view_recipients(p_team,p_category,p_match,null) v on v.player_id = p.id
      group by p.id,p.name
    ) tally);
  elsif p_action = 'viewing-recipients' then
    if not exists (select from public.notes n join public.recordings r on r.id=n.recording_id
      where r.match_id=p_match and not r.deleting and n.id=note_ref and n.publication='published') then
      raise sqlstate 'PT404' using message = 'NOTE_NOT_FOUND';
    end if;
    return (select coalesce(jsonb_agg(jsonb_build_object('id',v.player_id,'name',v.name,'viewedAt',v.viewed_at) order by v.name,v.player_id),'[]')
      from public.app_note_view_recipients(p_team,p_category,p_match,array[note_ref]) v);
  end if;
  if item.status = 'archived' and p_action not in ('save', 'delete') then
    raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED';
  end if;
  if p_action in ('preview', 'import') then
    if p_action = 'import' then
      select * into receipt from public.match_imports where match_id = p_match and id = import_ref;
      if found then
        if receipt.sha256 <> p_data->>'sha256' or (receipt.publication is not null and receipt.publication <> publication) then raise sqlstate 'PT409' using message = 'IMPORT_ID_REUSED'; end if;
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
    insert into public.match_imports (match_id, id, sha256, note_count, publication)
      values (p_match, import_ref, p_data->>'sha256', jsonb_array_length(entries), publication);
    perform public.app_write_match_note(p_team, null, entry || jsonb_build_object('actor',p_actor,'publication',publication)) from jsonb_array_elements(entries) entry;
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
    if note_ref is null and publication = 'published'
      and public.app_match_recording_row(p_match,(checked->>'recording')::uuid)->>'status' is distinct from 'ready' then
      raise sqlstate 'PT409' using message = 'NOTE_PUBLICATION_INVALID';
    end if;
    return checked || jsonb_build_object('id', public.app_write_match_note(p_team, note_ref,
      checked || jsonb_build_object('actor',p_actor,'publication',case when note_ref is null then publication else 'draft' end)));
  end if;
  raise sqlstate 'PT422' using message = 'INVALID_ACTION';
end;
$$;
