-- Remove the old service entry points before changing their inputs and role model.
drop function public.app_roster(uuid, uuid, uuid);
drop function public.app_update_member(uuid, uuid, uuid, text, text, smallint, text, boolean);
drop function public.app_add_player(uuid, uuid, uuid, text, text, smallint, boolean);
drop function public.app_check_player_creation(uuid, uuid, text);
drop function public.app_begin_password_reset(uuid, uuid, uuid);
drop function public.app_require_team_admin(uuid, uuid);

alter table public.team_memberships drop constraint team_memberships_role_check;
update public.team_memberships set role = 'elevated_coach' where role = 'admin';
alter table public.team_memberships add constraint team_memberships_role_check check (role in ('player', 'coach', 'elevated_coach'));
alter table public.team_memberships drop column player_code, drop column shirt_number;

create table public.categories (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  created_at timestamptz not null default now(),
  unique (team_id, id)
);
create unique index categories_team_name_idx on public.categories(team_id, lower(btrim(name)));

create table public.category_memberships (
  team_id uuid not null,
  category_id uuid not null,
  membership_id uuid not null,
  display_name text check (char_length(btrim(display_name)) between 1 and 120),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (category_id, membership_id),
  foreign key (team_id, category_id) references public.categories(team_id, id),
  foreign key (team_id, membership_id) references public.team_memberships(team_id, id)
);
create index category_memberships_member_idx on public.category_memberships(membership_id, category_id) where active;

insert into public.categories (team_id, name) select id, 'General' from public.teams;
insert into public.category_memberships (team_id, category_id, membership_id, active)
  select m.team_id, c.id, m.id, m.active from public.team_memberships m
  join public.categories c on c.team_id = m.team_id where m.role = 'player';

alter table public.matches add column category_id uuid;
update public.matches m set category_id = c.id from public.categories c where c.team_id = m.team_id;
alter table public.matches alter column category_id set not null,
  add constraint matches_team_category_fkey foreign key (team_id, category_id) references public.categories(team_id, id);
create index matches_category_date_idx on public.matches(category_id, match_date desc, id);

alter table public.notes drop constraint notes_audience_check;
update public.notes set audience = 'category' where audience = 'team';
alter table public.notes add constraint notes_audience_check check (audience in ('assigned', 'category'));

-- Historical assignments retain their UUID references when category access ends.
-- New assignments must target a player in the recording's match category.
create function public.check_note_assignment_category() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if not exists (
    select from public.notes n join public.recordings r on r.team_id = n.team_id and r.id = n.recording_id
    join public.matches m on m.team_id = r.team_id and m.id = r.match_id
    join public.category_memberships cm on cm.team_id = m.team_id and cm.category_id = m.category_id
    join public.team_memberships tm on tm.team_id = cm.team_id and tm.id = cm.membership_id
    where n.team_id = new.team_id and n.id = new.note_id and tm.id = new.membership_id
      and cm.active and tm.active and tm.role = 'player'
  ) then raise check_violation using message = 'Note assignment requires a player in the match category'; end if;
  return new;
end;
$$;
create trigger note_assignment_category_check before insert or update of team_id, note_id, membership_id
  on public.note_assignments for each row execute function public.check_note_assignment_category();
revoke all on function public.check_note_assignment_category() from public, anon, authenticated;
grant execute on function public.check_note_assignment_category() to service_role;

alter table public.categories enable row level security;
alter table public.category_memberships enable row level security;
revoke all on public.categories, public.category_memberships from public, anon, authenticated;
grant select, insert, update, delete on public.categories, public.category_memberships to service_role;
