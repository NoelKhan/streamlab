-- streamlab initial schema. schema_migrations is created by the migrator, not here.
create extension if not exists citext;
create extension if not exists pgcrypto;

create table users (
  id uuid primary key default gen_random_uuid(),
  email citext unique not null,
  password_hash text not null,
  role text not null default 'viewer' check (role in ('viewer', 'creator', 'admin')),
  created_at timestamptz not null default now()
);

-- token is 32 random bytes base64url; only the sha256 is stored; 30-day expiry
create table sessions (
  token_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index sessions_user_id_idx on sessions (user_id);

-- 1 hour expiry
create table password_resets (
  token_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index password_resets_user_id_idx on password_resets (user_id);

create table channels (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users (id) on delete cascade,
  name text not null,
  stream_key_hash text not null,
  recording_visibility text not null default 'private'
    check (recording_visibility in ('private', 'unlisted', 'public')),
  live boolean not null default false,
  live_since timestamptz,
  created_at timestamptz not null default now()
);
create index channels_owner_id_idx on channels (owner_id);

create table live_sessions (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null references channels (id) on delete cascade,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  video_id uuid, -- recording, set when the live session is turned into a video
  created_at timestamptz not null default now()
);
create index live_sessions_channel_id_idx on live_sessions (channel_id, started_at desc);

create table videos (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users (id) on delete cascade,
  title text not null,
  description text not null default '',
  tags text[] not null default '{}',
  visibility text not null default 'private'
    check (visibility in ('private', 'unlisted', 'public')),
  status text not null default 'draft'
    check (status in ('draft', 'uploaded', 'processing', 'ready', 'failed')),
  progress int not null default 0 check (progress between 0 and 100),
  duration_s numeric,
  width int,
  height int,
  source_key text,
  error text,
  origin text not null default 'upload' check (origin in ('upload', 'live')),
  live_session_id uuid references live_sessions (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz
);
create index videos_visibility_status_created_idx on videos (visibility, status, created_at desc);
create index videos_tags_idx on videos using gin (tags);
create index videos_owner_id_idx on videos (owner_id, created_at desc);

alter table live_sessions
  add constraint live_sessions_video_id_fkey
  foreign key (video_id) references videos (id) on delete set null;

create table watch_progress (
  user_id uuid not null references users (id) on delete cascade,
  video_id uuid not null references videos (id) on delete cascade,
  position_s numeric not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, video_id)
);

create table viewer_heartbeats (
  channel_id uuid not null references channels (id) on delete cascade,
  viewer_id text not null,
  seen_at timestamptz not null default now(),
  primary key (channel_id, viewer_id)
);
create index viewer_heartbeats_seen_idx on viewer_heartbeats (channel_id, seen_at);

create table jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  attempts int not null default 0,
  run_after timestamptz not null default now(),
  leased_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index jobs_runnable_idx on jobs (run_after) where status in ('queued', 'running');

create table rate_limits (
  key text not null,
  window_start timestamptz not null,
  count int not null default 0,
  primary key (key, window_start)
);
