import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.js';
import type { Queryable } from '../jobs/queue.js';
import { UUID_RE } from '../videos/repo.js';
import type { Visibility } from '../videos/visibility.js';

export const VIEWER_WINDOW_S = 30;

export interface ChannelRow {
  id: string;
  owner_id: string;
  name: string;
  recording_visibility: Visibility;
  live: boolean;
  live_since: Date | null;
  viewers: number;
  created_at: Date;
}

// viewers is read-only: distinct heartbeats in the window, forced to 0 while offline
const CHANNEL_COLUMNS = `c.id, c.owner_id, c.name, c.recording_visibility, c.live, c.live_since,
  c.created_at,
  case when c.live then (select count(*)::int from viewer_heartbeats h
                          where h.channel_id = c.id
                            and h.seen_at > now() - make_interval(secs => ${VIEWER_WINDOW_S}))
       else 0 end as viewers`;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 24 random bytes, base64url; shown to the owner once, only its sha256 is stored. */
export function newStreamKey(): { key: string; hash: string } {
  const key = randomBytes(24).toString('base64url');
  return { key, hash: sha256Hex(key) };
}

/** Constant-time comparison of two strings of any length (both are hashed to equal length). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(a).digest(),
    createHash('sha256').update(b).digest(),
  );
}

/** True when `key` hashes to the stored hex digest; compares equal-length buffers. */
export function keyMatches(key: string, storedHash: string): boolean {
  const stored = Buffer.from(storedHash, 'hex');
  const given = Buffer.from(sha256Hex(key), 'hex');
  return stored.length === given.length && timingSafeEqual(stored, given);
}

/** `live/<channelId>` -> the lowercase channel id, else null. */
export function channelIdFromPath(mediaPath: string): string | null {
  const m = /^live\/([^/]+)$/.exec(mediaPath);
  // MediaMTX paths are case-sensitive: only the canonical lowercase spelling names a channel
  return m && UUID_RE.test(m[1]!) && m[1] === m[1]!.toLowerCase() ? m[1]! : null;
}

export function playbackUrl(config: Config, channelId: string): string {
  return `${config.mediamtxHlsUrl.replace(/\/$/, '')}/live/${channelId}/index.m3u8`;
}

export function ingestInfo(config: Config, channelId: string, key: string) {
  return { server: config.rtmpIngestUrl, key: `${channelId}?key=${key}` };
}

export async function insertChannel(
  db: Queryable,
  v: { ownerId: string; name: string; recordingVisibility: Visibility; keyHash: string },
): Promise<ChannelRow> {
  const { rows } = await db.query<{ id: string }>(
    `insert into channels (owner_id, name, recording_visibility, stream_key_hash)
     values ($1, $2, $3, $4) returning id`,
    [v.ownerId, v.name, v.recordingVisibility, v.keyHash],
  );
  return (await getChannel(db, rows[0]!.id))!;
}

export async function getChannel(db: Queryable, id: string): Promise<ChannelRow | null> {
  const { rows } = await db.query<ChannelRow>(
    `select ${CHANNEL_COLUMNS} from channels c where c.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function listChannels(db: Queryable, ownerId: string): Promise<ChannelRow[]> {
  const { rows } = await db.query<ChannelRow>(
    `select ${CHANNEL_COLUMNS} from channels c where c.owner_id = $1
      order by c.created_at desc, c.id desc`,
    [ownerId],
  );
  return rows;
}

export interface LiveChannelRow {
  id: string;
  name: string;
  live_since: Date;
  viewers: number;
}

/** Channels live right now, newest first; selects no key material and no owner columns. */
export async function listLiveChannels(db: Queryable, limit = 50): Promise<LiveChannelRow[]> {
  const { rows } = await db.query<LiveChannelRow>(
    `select c.id, c.name, c.live_since,
            (select count(*)::int from viewer_heartbeats h
              where h.channel_id = c.id
                and h.seen_at > now() - make_interval(secs => ${VIEWER_WINDOW_S})) as viewers
       from channels c where c.live and c.live_since is not null
      order by c.live_since desc, c.id desc limit $1`,
    [limit],
  );
  return rows;
}

export async function getKeyHash(db: Queryable, id: string): Promise<string | null> {
  const { rows } = await db.query<{ stream_key_hash: string }>(
    'select stream_key_hash from channels where id = $1',
    [id],
  );
  return rows[0]?.stream_key_hash ?? null;
}

export async function setKeyHash(db: Queryable, id: string, hash: string): Promise<void> {
  await db.query('update channels set stream_key_hash = $2 where id = $1', [id, hash]);
}

/** Records the heartbeat and returns the distinct viewers seen in the window, this one included. */
export async function heartbeat(
  db: Queryable,
  channelId: string,
  viewerKey: string,
): Promise<number> {
  await db.query(
    `insert into viewer_heartbeats (channel_id, viewer_id) values ($1, $2)
     on conflict (channel_id, viewer_id) do update set seen_at = now()`,
    [channelId, viewerKey],
  );
  const { rows } = await db.query<{ n: number }>(
    `select count(*)::int as n from viewer_heartbeats
      where channel_id = $1 and seen_at > now() - make_interval(secs => ${VIEWER_WINDOW_S})`,
    [channelId],
  );
  return rows[0]!.n;
}
