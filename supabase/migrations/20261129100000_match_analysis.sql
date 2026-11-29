create table public.match_imports (
  match_id uuid not null references public.matches(id) on delete cascade,
  id uuid not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  note_count int not null check (note_count between 1 and 50),
  primary key (match_id, id)
);
alter table public.match_imports enable row level security;
revoke all on public.match_imports from public, anon, authenticated;
grant select, insert on public.match_imports to service_role;

create function public.app_match_players(p_team uuid, p_category uuid) returns table (id uuid, name text, username text)
language sql stable security invoker set search_path = '' as $$
  select m.id, coalesce(cm.display_name, m.display_name, p.display_name), u.username
  from public.category_memberships cm
  join public.team_memberships m on m.team_id = cm.team_id and m.id = cm.membership_id
  join public.profiles p on p.user_id = m.user_id
  left join public.account_usernames u on u.user_id = m.user_id
  where cm.team_id = p_team and cm.category_id = p_category and cm.active and m.active and m.role = 'player';
$$;

create function public.app_validate_match_note(p_team uuid, p_category uuid, p_match uuid, p_data jsonb, p_csv boolean)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  rec public.recordings;
  rec_ref text := p_data->>'recording';
  first_ms bigint := (p_data->>'startMs')::bigint;
  last_ms bigint := (p_data->>'endMs')::bigint;
  audience text := p_data->>'audience';
  feedback text := p_data->>'text';
  recipients jsonb := '[]';
  problems jsonb := coalesce(p_data->'errors', '[]');
begin
  select * into rec from public.recordings where match_id = p_match and not deleting
    and (case when p_csv then import_key = rec_ref else id = rec_ref::uuid end);
  if rec.id is null then problems := problems || '"Recording was not found in this match."'::jsonb; end if;
  if first_ms is null or last_ms is null or first_ms < 0 or last_ms <= first_ms then
    problems := problems || '"End must be later than Start. Use HH:MM:SS or HH:MM:SS.mmm."'::jsonb;
  elsif rec.id is not null and last_ms > rec.duration_ms then
    problems := problems || '"The note ends after the recording duration."'::jsonb;
  end if;
  if feedback is null or feedback !~ '[^[:space:]]' or char_length(feedback) > 4000 then
    problems := problems || '"Enter feedback between 1 and 4000 characters."'::jsonb;
  end if;
  if audience = 'assigned' then
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) order by p.name, p.id), '[]') into recipients
      from public.app_match_players(p_team, p_category) p
      where p.id::text in (select value from jsonb_array_elements_text(p_data->'players'));
    if jsonb_array_length(recipients) = 0 or jsonb_array_length(recipients) <> jsonb_array_length(p_data->'players') then
      problems := problems || '"Use unique active player membership IDs from this category, or ALL."'::jsonb;
    end if;
  elsif audience is distinct from 'category' or jsonb_array_length(p_data->'players') <> 0 then
    problems := problems || '"Use player membership IDs or ALL."'::jsonb;
  end if;
  return jsonb_build_object('row', p_data->'row', 'recording', rec.id, 'recordingTitle', rec.title, 'reference', rec_ref,
    'durationMs', rec.duration_ms, 'startMs', first_ms, 'endMs', last_ms, 'audience', audience,
    'players', recipients, 'text', feedback, 'errors', problems);
end;
$$;

create function public.app_write_match_note(p_team uuid, p_id uuid, p_note jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  note_id uuid := coalesce(p_id, gen_random_uuid());
begin
  if p_id is not null then
    delete from public.note_assignments where note_assignments.note_id = p_id;
  end if;
  insert into public.notes (id, team_id, recording_id, recording_duration_ms, start_ms, end_ms, feedback, audience)
  values (note_id, p_team, (p_note->>'recording')::uuid, (p_note->>'durationMs')::bigint,
    (p_note->>'startMs')::bigint, (p_note->>'endMs')::bigint, p_note->>'text', p_note->>'audience')
  on conflict (id) do update set recording_id = excluded.recording_id, recording_duration_ms = excluded.recording_duration_ms,
    start_ms = excluded.start_ms, end_ms = excluded.end_ms, feedback = excluded.feedback, audience = excluded.audience, updated_at = now();
  insert into public.note_assignments (team_id, note_id, membership_id)
    select p_team, note_id, (player->>'id')::uuid from jsonb_array_elements(p_note->'players') player;
  return note_id;
end;
$$;

create function public.app_match_analysis(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_action text, p_data jsonb)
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
      and deleting_at is null and (role <> 'player' or status = 'published');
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
  if item.status = 'archived' then raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED'; end if;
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

revoke all on function public.app_match_players(uuid, uuid), public.app_validate_match_note(uuid, uuid, uuid, jsonb, boolean),
  public.app_write_match_note(uuid, uuid, jsonb), public.app_match_analysis(uuid, uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.app_match_players(uuid, uuid), public.app_validate_match_note(uuid, uuid, uuid, jsonb, boolean),
  public.app_write_match_note(uuid, uuid, jsonb), public.app_match_analysis(uuid, uuid, uuid, uuid, text, jsonb) to service_role;
