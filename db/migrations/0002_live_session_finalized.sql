-- set once a live session's recording has been turned into a video, or found to have none
alter table live_sessions add column finalized_at timestamptz;
