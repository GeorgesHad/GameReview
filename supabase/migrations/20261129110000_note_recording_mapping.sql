create or replace function public.app_validate_match_note(p_team uuid, p_category uuid, p_match uuid, p_data jsonb, p_csv boolean)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  rec public.recordings;
  rec_ref text := p_data->>'recording';
  mapped_recording text := p_data->>'targetRecording';
  note_ref uuid := (p_data->>'id')::uuid;
  prior_recording uuid;
  keep_assignments boolean := false;
  first_ms bigint := (p_data->>'startMs')::bigint;
  last_ms bigint := (p_data->>'endMs')::bigint;
  audience text := p_data->>'audience';
  feedback text := p_data->>'text';
  recipients jsonb := '[]';
  problems jsonb := coalesce(p_data->'errors', '[]');
begin
  if p_csv then
    select * into rec from public.recordings
      where team_id = p_team and match_id = p_match and not deleting
        and (case when mapped_recording is null then import_key = rec_ref else id = mapped_recording::uuid end)
        and public.app_match_recording_row(p_match, id)->>'status' = 'ready';
    if rec_ref is null or rec_ref = '' then
      problems := problems || '"Enter a non-empty video reference."'::jsonb;
    elsif rec.id is null then
      problems := problems || '"Choose an available recording in this match for this video reference."'::jsonb;
    end if;
  else
    select * into rec from public.recordings
      where team_id = p_team and match_id = p_match and not deleting and id = rec_ref::uuid;
    if rec.id is null then
      problems := problems || '"Recording was not found in this match."'::jsonb;
    elsif note_ref is not null then
      select n.recording_id into prior_recording from public.notes n join public.recordings r on r.id = n.recording_id
        where n.id = note_ref and n.team_id = p_team and r.match_id = p_match;
      if prior_recording <> rec.id and public.app_match_recording_row(p_match, rec.id)->>'status' is distinct from 'ready' then
        problems := problems || '"Choose an available recording in this match."'::jsonb;
      end if;
    end if;
  end if;
  if first_ms is null or last_ms is null or first_ms < 0 or last_ms <= first_ms then
    problems := problems || '"End must be later than Start. Use HH:MM:SS or HH:MM:SS.mmm."'::jsonb;
  elsif rec.id is not null and last_ms > rec.duration_ms then
    problems := problems || '"The note ends after the recording duration."'::jsonb;
  end if;
  if feedback is null or feedback !~ '[^[:space:]]' or char_length(feedback) > 4000 then
    problems := problems || '"Enter feedback between 1 and 4000 characters."'::jsonb;
  end if;
  if audience = 'assigned' and prior_recording is not null then
    -- Saving an unchanged audience preserves historical inactive memberships too.
    select exists (
      select from public.notes n where n.id = note_ref and n.audience = 'assigned'
        and array(select a.membership_id::text from public.note_assignments a where a.note_id = n.id order by a.membership_id::text)
          = array(select value from jsonb_array_elements_text(p_data->'players') order by value)
    ) into keep_assignments;
  end if;
  if audience = 'assigned' and not keep_assignments then
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) order by p.name, p.id), '[]') into recipients
      from public.app_match_players(p_team, p_category) p
      where p.id::text in (select value from jsonb_array_elements_text(p_data->'players'));
    if jsonb_array_length(recipients) = 0 or jsonb_array_length(recipients) <> jsonb_array_length(p_data->'players') then
      problems := problems || '"Use unique active player membership IDs from this category, or ALL."'::jsonb;
    end if;
  elsif audience is distinct from 'assigned' and
    (audience is distinct from 'category' or jsonb_array_length(p_data->'players') <> 0) then
    problems := problems || '"Use player membership IDs or ALL."'::jsonb;
  end if;
  return jsonb_build_object('row', p_data->'row', 'recording', rec.id, 'recordingTitle', rec.title, 'reference', rec_ref,
    'durationMs', rec.duration_ms, 'startMs', first_ms, 'endMs', last_ms, 'audience', audience,
    'players', recipients, 'text', feedback, 'errors', problems)
    || case when keep_assignments then '{"keepAssignments":true}'::jsonb else '{}'::jsonb end;
end;
$$;

create or replace function public.app_write_match_note(p_team uuid, p_id uuid, p_note jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  note_id uuid := coalesce(p_id, gen_random_uuid());
  keep_assignments boolean := coalesce((p_note->>'keepAssignments')::boolean, false);
begin
  if p_id is not null and not keep_assignments then
    delete from public.note_assignments where note_assignments.note_id = p_id;
  end if;
  insert into public.notes (id, team_id, recording_id, recording_duration_ms, start_ms, end_ms, feedback, audience)
  values (note_id, p_team, (p_note->>'recording')::uuid, (p_note->>'durationMs')::bigint,
    (p_note->>'startMs')::bigint, (p_note->>'endMs')::bigint, p_note->>'text', p_note->>'audience')
  on conflict (id) do update set recording_id = excluded.recording_id, recording_duration_ms = excluded.recording_duration_ms,
    start_ms = excluded.start_ms, end_ms = excluded.end_ms, feedback = excluded.feedback, audience = excluded.audience, updated_at = now();
  if not keep_assignments then
    insert into public.note_assignments (team_id, note_id, membership_id)
      select p_team, note_id, (player->>'id')::uuid from jsonb_array_elements(p_note->'players') player;
  end if;
  return note_id;
end;
$$;

create function public.app_move_match_notes(p_actor uuid, p_team uuid, p_category uuid, p_match uuid, p_recording uuid, p_notes uuid[])
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  item public.matches;
  duration bigint;
  requested integer := coalesce(cardinality(p_notes), 0);
  matched integer;
  conflicts jsonb;
  moved integer;
begin
  item := public.app_lock_match(p_actor, p_team, p_category, p_match);
  if item.status = 'archived' then raise sqlstate 'PT409' using message = 'MATCH_ARCHIVED'; end if;
  if requested not between 1 and 500 then raise sqlstate 'PT422' using message = 'INVALID_NOTE_SELECTION'; end if;

  select r.duration_ms into duration from public.recordings r
    where r.id = p_recording and r.team_id = p_team and r.match_id = p_match
      and public.app_match_recording_row(p_match, p_recording)->>'status' = 'ready';
  if not found then raise sqlstate 'PT409' using message = 'RECORDING_UNAVAILABLE'; end if;

  select count(*), jsonb_agg(jsonb_build_object('id', n.id, 'endMs', n.end_ms) order by n.id)
    filter (where n.end_ms > duration)
    into matched, conflicts
    from public.notes n
    join public.recordings r on r.id = n.recording_id and r.team_id = n.team_id
    where n.id = any(p_notes) and n.team_id = p_team and r.match_id = p_match and not r.deleting;
  if matched <> requested then raise sqlstate 'PT404' using message = 'NOTE_NOT_FOUND'; end if;
  if conflicts is not null then return jsonb_build_object('conflicts', conflicts, 'durationMs', duration); end if;

  update public.notes set recording_id = p_recording, recording_duration_ms = duration, updated_at = now()
    where id = any(p_notes) and team_id = p_team and recording_id <> p_recording;
  get diagnostics moved = row_count;
  return jsonb_build_object('moved', moved);
end;
$$;

revoke all on function public.app_move_match_notes(uuid, uuid, uuid, uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.app_move_match_notes(uuid, uuid, uuid, uuid, uuid, uuid[]) to service_role;
