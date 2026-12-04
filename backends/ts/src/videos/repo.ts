import { randomUUID } from 'node:crypto';
import { errors } from '../errors.js';
import type { Queryable } from '../jobs/queue.js';
import type { Visibility, VideoStatus } from './visibility.js';

export interface VideoRow {
  id: string;
  owner_id: string;
  title: string;
  description: string;
  tags: string[];
  visibility: Visibility;
  status: VideoStatus;
  progress: number;
  duration_s: number | null;
  width: number | null;
  height: number | null;
  origin: 'upload' | 'live';
  error: string | null;
  created_at: Date;
  published_at: Date | null;
}

export interface SummaryRow {
  id: string;
  title: string;
  tags: string[];
  duration_s: number | null;
  created_at: Date;
  published_at: Date | null;
  /** created_at at full microsecond precision, used for the keyset cursor */
  created_at_raw: string;
}

const VIDEO_COLUMNS = `id, owner_id, title, description, tags, visibility, status, progress,
  duration_s::float8 as duration_s, width, height, origin, error, created_at, published_at`;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Malformed uuids are 404, not 400, so a bad id and an unknown id look the same. */
export function parseVideoId(raw: string): string {
  if (!UUID_RE.test(raw)) throw errors.notFound();
  return raw.toLowerCase();
}

export function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.toLowerCase()))];
}

export interface NewVideo {
  id: string;
  ownerId: string;
  title: string;
  description: string;
  tags: string[];
  visibility: Visibility;
}

export function newVideoId(): string {
  return randomUUID();
}

export async function insertDraft(db: Queryable, v: NewVideo): Promise<VideoRow> {
  const { rows } = await db.query<VideoRow>(
    `insert into videos (id, owner_id, title, description, tags, visibility, source_key)
     values ($1, $2, $3, $4, $5, $6, $7)
     returning ${VIDEO_COLUMNS}`,
    [
      v.id,
      v.ownerId,
      v.title,
      v.description,
      normalizeTags(v.tags),
      v.visibility,
      `${v.id}/source`,
    ],
  );
  return rows[0]!;
}

export async function getVideo(db: Queryable, id: string): Promise<VideoRow | null> {
  const { rows } = await db.query<VideoRow>(`select ${VIDEO_COLUMNS} from videos where id = $1`, [
    id,
  ]);
  return rows[0] ?? null;
}

export interface VideoPatch {
  title?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  visibility?: Visibility | undefined;
}

/** Applies the patch; the first time a ready video is public it also gets `published_at`. */
export async function updateVideo(
  db: Queryable,
  id: string,
  patch: VideoPatch,
): Promise<VideoRow | null> {
  const { rows } = await db.query<VideoRow>(
    `update videos set
            title = coalesce($2::text, title),
            description = coalesce($3::text, description),
            tags = coalesce($4::text[], tags),
            visibility = coalesce($5::text, visibility),
            published_at = case
              when published_at is null and status = 'ready'
                   and coalesce($5::text, visibility) = 'public' then now()
              else published_at end,
            updated_at = now()
      where id = $1
      returning ${VIDEO_COLUMNS}`,
    [
      id,
      patch.title ?? null,
      patch.description ?? null,
      patch.tags ? normalizeTags(patch.tags) : null,
      patch.visibility ?? null,
    ],
  );
  return rows[0] ?? null;
}

export async function deleteVideo(db: Queryable, id: string): Promise<void> {
  await db.query('delete from videos where id = $1', [id]);
}

/** draft -> uploaded; false when another request already moved it. */
export async function markUploaded(db: Queryable, id: string): Promise<boolean> {
  const res = await db.query(
    `update videos set status = 'uploaded', updated_at = now()
      where id = $1 and status = 'draft'`,
    [id],
  );
  return res.rowCount === 1;
}

export async function listOwned(db: Queryable, ownerId: string): Promise<VideoRow[]> {
  const { rows } = await db.query<VideoRow>(
    `select ${VIDEO_COLUMNS} from videos where owner_id = $1 order by created_at desc, id desc`,
    [ownerId],
  );
  return rows;
}

export async function getResumeAt(
  db: Queryable,
  userId: string,
  videoId: string,
): Promise<number | null> {
  const { rows } = await db.query<{ position_s: number }>(
    'select position_s::float8 as position_s from watch_progress where user_id = $1 and video_id = $2',
    [userId, videoId],
  );
  return rows[0]?.position_s ?? null;
}

export async function saveProgress(
  db: Queryable,
  userId: string,
  videoId: string,
  positionS: number,
): Promise<void> {
  await db.query(
    `insert into watch_progress (user_id, video_id, position_s) values ($1, $2, $3)
     on conflict (user_id, video_id)
     do update set position_s = excluded.position_s, updated_at = now()`,
    [userId, videoId, positionS],
  );
}

// ---- public catalog -------------------------------------------------------------------

export interface Cursor {
  createdAt: string;
  id: string;
}

const TS_RE =
  /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.\d{1,6})?(?:Z|[+-](\d\d)(?::?(\d\d))?)$/;

/** True when the text is a real calendar date and time, so the ::timestamptz cast cannot throw. */
function isValidTimestamp(text: string): boolean {
  const m = TS_RE.exec(text);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const offHour = Number(m[7] ?? 0);
  const offMin = Number(m[8] ?? 0);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (offHour > 15 || offMin > 59) return false;
  const d = new Date(Date.UTC(2000, month - 1, day)); // 2000 is a leap year; fix the year below
  d.setUTCFullYear(year);
  return day >= 1 && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function encodeCursor(row: Pick<SummaryRow, 'created_at_raw' | 'id'>): string {
  return Buffer.from(`${row.created_at_raw}|${row.id}`, 'utf8').toString('base64url');
}

/** Throws a 400 for anything that is not a cursor this server produced. */
export function decodeCursor(raw: string): Cursor {
  const bad = () => errors.validation('cursor: invalid cursor');
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const sep = text.lastIndexOf('|');
  const createdAt = text.slice(0, sep);
  const id = text.slice(sep + 1);
  if (sep < 0 || !isValidTimestamp(createdAt) || !UUID_RE.test(id)) throw bad();
  return { createdAt, id: id.toLowerCase() };
}

export function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export interface CatalogQuery {
  q?: string | undefined;
  tag?: string | undefined;
  cursor?: Cursor | undefined;
  limit: number;
}

/** Public, ready videos newest first; fetches one extra row so the caller can tell if more exist. */
export async function listCatalog(db: Queryable, query: CatalogQuery): Promise<SummaryRow[]> {
  const where = [`visibility = 'public'`, `status = 'ready'`];
  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (query.q) where.push(`title ilike ${add(`%${escapeLike(query.q)}%`)}`);
  if (query.tag) where.push(`tags @> array[${add(query.tag.toLowerCase())}]::text[]`);
  if (query.cursor) {
    where.push(
      `(created_at, id) < (${add(query.cursor.createdAt)}::timestamptz, ${add(query.cursor.id)}::uuid)`,
    );
  }
  const { rows } = await db.query<SummaryRow>(
    `select id, title, tags, duration_s::float8 as duration_s, created_at, published_at,
            created_at::text as created_at_raw
       from videos
      where ${where.join(' and ')}
      order by created_at desc, id desc
      limit ${add(query.limit + 1)}`,
    params,
  );
  return rows;
}
