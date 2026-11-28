create table public.matches (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id),
  opponent text not null check (char_length(btrim(opponent)) between 1 and 160),
  match_date date not null,
  competition text,
  result text,
  venue text check (venue in ('home', 'away', 'neutral')),
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  published_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, id),
  check (status <> 'published' or published_at is not null),
  check (expires_at is null or (published_at is not null and expires_at > published_at))
);
create index matches_team_date_idx on public.matches(team_id, match_date desc, id);
create index matches_expiry_idx on public.matches(expires_at) where status = 'published' and expires_at is not null;

-- Original metadata and note identity survive physical object deletion and restore.
create table public.recordings (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null,
  match_id uuid not null,
  import_key text not null check (import_key ~ '^[A-Z0-9_-]{1,32}$'),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  display_order int not null check (display_order >= 0),
  duration_ms bigint not null check (duration_ms > 0),
  original_filename text not null check (char_length(btrim(original_filename)) between 1 and 255),
  original_size_bytes bigint not null check (original_size_bytes > 0),
  original_sha256 text not null check (original_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default now(),
  foreign key (team_id, match_id) references public.matches(team_id, id),
  unique (match_id, import_key),
  unique (match_id, display_order) deferrable initially immediate,
  unique (team_id, id, duration_ms),
  unique (team_id, id, original_size_bytes, original_sha256)
);

create table public.recording_assets (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null,
  recording_id uuid not null,
  object_key text not null unique check (object_key like 'recordings/%' and char_length(object_key) <= 1024),
  size_bytes bigint not null,
  sha256 text not null,
  status text not null default 'pending' check (status in ('pending', 'available', 'archived')),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  foreign key (team_id, recording_id, size_bytes, sha256)
    references public.recordings(team_id, id, original_size_bytes, original_sha256),
  unique (team_id, id, size_bytes),
  check ((status = 'archived') = (deleted_at is not null))
);
create unique index recording_assets_available_idx on public.recording_assets(recording_id) where status = 'available';
create index recording_assets_recording_idx on public.recording_assets(recording_id);

create table public.notes (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null,
  recording_id uuid not null,
  recording_duration_ms bigint not null,
  start_ms bigint not null check (start_ms >= 0),
  end_ms bigint not null check (end_ms > start_ms and end_ms <= recording_duration_ms),
  feedback text not null check (char_length(btrim(feedback)) between 1 and 4000),
  audience text not null check (audience in ('assigned', 'team')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (team_id, recording_id, recording_duration_ms) references public.recordings(team_id, id, duration_ms),
  unique (team_id, id, audience)
);
create index notes_recording_timeline_idx on public.notes(recording_id, start_ms, id);

alter table public.team_memberships add constraint team_memberships_team_member_key unique (team_id, id);
create table public.note_assignments (
  team_id uuid not null,
  note_id uuid not null,
  membership_id uuid not null,
  audience text not null default 'assigned' check (audience = 'assigned'),
  primary key (note_id, membership_id),
  foreign key (team_id, note_id, audience) references public.notes(team_id, id, audience),
  foreign key (team_id, membership_id) references public.team_memberships(team_id, id)
);
create index note_assignments_membership_idx on public.note_assignments(membership_id, note_id);

-- In-flight rows are the durable byte reservations. Completed assets are accounted
-- for by recording_assets in the later production upload service.
create table public.upload_sessions (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null,
  asset_id uuid not null,
  created_by_membership_id uuid not null,
  provider_upload_id text unique,
  reserved_bytes bigint not null check (reserved_bytes > 0),
  status text not null default 'starting' check (status in ('starting', 'uploading', 'completing', 'aborting', 'completed', 'aborted')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > created_at),
  finished_at timestamptz,
  foreign key (team_id, asset_id, reserved_bytes) references public.recording_assets(team_id, id, size_bytes),
  foreign key (team_id, created_by_membership_id) references public.team_memberships(team_id, id),
  check (status not in ('uploading', 'completing', 'completed') or provider_upload_id is not null),
  check ((status in ('completed', 'aborted')) = (finished_at is not null))
);
create unique index upload_sessions_active_asset_idx on public.upload_sessions(asset_id) where status not in ('completed', 'aborted');
create index upload_sessions_active_expiry_idx on public.upload_sessions(expires_at) where status not in ('completed', 'aborted');

alter table public.matches enable row level security;
alter table public.recordings enable row level security;
alter table public.recording_assets enable row level security;
alter table public.notes enable row level security;
alter table public.note_assignments enable row level security;
alter table public.upload_sessions enable row level security;
revoke all on public.matches, public.recordings, public.recording_assets, public.notes, public.note_assignments, public.upload_sessions from public, anon, authenticated;
grant select, insert, update, delete on public.matches, public.recordings, public.recording_assets, public.notes, public.note_assignments, public.upload_sessions to service_role;
