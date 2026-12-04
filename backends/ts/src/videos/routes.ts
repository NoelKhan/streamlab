import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errors } from '../errors.js';
import { enqueue } from '../jobs/queue.js';
import { mediaPrefix, sourceKey, type Storage } from '../storage.js';
import {
  decodeCursor,
  deleteVideo,
  encodeCursor,
  getResumeAt,
  getVideo,
  insertDraft,
  listCatalog,
  listOwned,
  markUploaded,
  newVideoId,
  parseVideoId,
  saveProgress,
  updateVideo,
  type SummaryRow,
  type VideoRow,
} from './repo.js';
import { canView } from './visibility.js';

const MAX_SOURCE_BYTES = 2 * 1024 ** 3;

/** Postgres text cannot hold NUL; reject it here instead of failing the query with a 500. */
const text = (max?: number) => {
  const base = z.string().refine((v) => !v.includes('\0'), 'must not contain NUL bytes');
  return max === undefined ? base : base.max(max);
};

const visibility = z.enum(['private', 'unlisted', 'public']);
const title = text(200).refine((v) => v.length >= 1, 'must not be empty');
const description = text(5000);
const tags = z.array(text(40).refine((v) => v.length >= 1, 'must not be empty')).max(20);

const createBody = z
  .object({
    title,
    description: description.default(''),
    tags: tags.default([]),
    visibility: visibility.default('private'),
    size_bytes: z.number().int().min(1).max(MAX_SOURCE_BYTES),
  })
  .strict();

const patchBody = z
  .object({
    title: title.optional(),
    description: description.optional(),
    tags: tags.optional(),
    visibility: visibility.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'at least one field is required');

const listQuery = z
  .object({
    q: text(200).optional(),
    tag: text().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

const progressBody = z.object({ position_s: z.number().min(0) }).strict();

function playback(storage: Storage, id: string) {
  const prefix = mediaPrefix(id);
  return {
    hls: storage.publicUrl(`${prefix}master.m3u8`),
    poster: storage.publicUrl(`${prefix}poster.jpg`),
    thumbnails_vtt: storage.publicUrl(`${prefix}thumbnails.vtt`),
  };
}

function videoJson(storage: Storage, row: VideoRow, resumeAt?: number | null) {
  return {
    id: row.id,
    owner_id: row.owner_id,
    title: row.title,
    description: row.description,
    tags: row.tags,
    visibility: row.visibility,
    status: row.status,
    progress: row.progress,
    duration_s: row.duration_s,
    width: row.width,
    height: row.height,
    origin: row.origin,
    error: row.error,
    created_at: row.created_at,
    published_at: row.published_at,
    // optional fields are omitted, never null
    ...(row.status === 'ready' ? { playback: playback(storage, row.id) } : {}),
    ...(resumeAt != null ? { resume_at: resumeAt } : {}),
  };
}

function summaryJson(storage: Storage, row: SummaryRow) {
  return {
    id: row.id,
    title: row.title,
    tags: row.tags,
    duration_s: row.duration_s,
    // the catalog only holds ready videos, which always have a poster
    poster: storage.publicUrl(`${mediaPrefix(row.id)}poster.jpg`),
    created_at: row.created_at,
    published_at: row.published_at,
  };
}

export async function videoRoutes(app: FastifyInstance): Promise<void> {
  const { pool, storage } = app;
  const creatorOnly = { preHandler: app.requireRole('creator', 'admin') };

  /** Loads the video for an owner-only operation: 404 when missing or not the owner's. */
  async function loadOwned(req: Parameters<typeof app.requireOwner>[0], rawId: string) {
    const id = parseVideoId(rawId);
    const row = await getVideo(pool, id);
    if (!row) throw errors.notFound();
    app.requireOwner(req, row.owner_id);
    return row;
  }

  app.get('/api/videos', async (req) => {
    const query = listQuery.parse(req.query);
    const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    const rows = await listCatalog(pool, { ...query, cursor });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => summaryJson(storage, r)),
      next_cursor: rows.length > query.limit && last ? encodeCursor(last) : null,
    };
  });

  app.post('/api/videos', creatorOnly, async (req, reply) => {
    const user = app.requireUser(req);
    const body = createBody.parse(req.body);
    const id = newVideoId();
    // signing is local, so do it before the insert: a failure leaves no orphan draft
    const put = await storage.presignPut('uploads', sourceKey(id), body.size_bytes);
    const row = await insertDraft(pool, {
      id,
      ownerId: user.id,
      title: body.title,
      description: body.description,
      tags: body.tags,
      visibility: body.visibility,
    });
    return reply.status(201).send({
      video: videoJson(storage, row),
      upload: { url: put.url, method: 'PUT', headers: put.headers },
    });
  });

  app.get('/api/videos/:id', async (req) => {
    const { id: rawId } = req.params as { id: string };
    const row = await getVideo(pool, parseVideoId(rawId));
    if (!row || !canView(row, req.user)) throw errors.notFound();
    const resumeAt = req.user ? await getResumeAt(pool, req.user.id, row.id) : null;
    return videoJson(storage, row, resumeAt);
  });

  app.patch('/api/videos/:id', creatorOnly, async (req) => {
    const { id } = req.params as { id: string };
    const owned = await loadOwned(req, id);
    const patch = patchBody.parse(req.body);
    const row = await updateVideo(pool, owned.id, patch);
    if (!row) throw errors.notFound();
    return videoJson(storage, row);
  });

  app.delete('/api/videos/:id', creatorOnly, async (req, reply) => {
    const { id } = req.params as { id: string };
    const owned = await loadOwned(req, id);
    // objects first: if storage fails the row survives and the delete can simply be retried
    await storage.deletePrefix('uploads', `${owned.id}/`);
    await storage.deletePrefix('media', mediaPrefix(owned.id));
    await deleteVideo(pool, owned.id);
    return reply.status(204).send();
  });

  app.post('/api/videos/:id/upload-complete', creatorOnly, async (req, reply) => {
    const { id } = req.params as { id: string };
    const owned = await loadOwned(req, id);
    if (owned.status !== 'draft') throw errors.conflict('upload already completed');
    if (!(await storage.head('uploads', sourceKey(owned.id)))) {
      throw errors.validation('source object has not been uploaded');
    }
    const client = await pool.connect();
    try {
      await client.query('begin');
      if (!(await markUploaded(client, owned.id))) {
        await client.query('rollback');
        throw errors.conflict('upload already completed');
      }
      await enqueue(client, 'transcode', { video_id: owned.id });
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return reply.status(202).send();
  });

  app.put('/api/videos/:id/progress', async (req, reply) => {
    const user = app.requireUser(req);
    const { id: rawId } = req.params as { id: string };
    const row = await getVideo(pool, parseVideoId(rawId));
    if (!row || !canView(row, user)) throw errors.notFound();
    const body = progressBody.parse(req.body);
    await saveProgress(pool, user.id, row.id, body.position_s);
    return reply.status(204).send();
  });

  app.get('/api/me/videos', creatorOnly, async (req) => {
    const user = app.requireUser(req);
    return (await listOwned(pool, user.id)).map((r) => videoJson(storage, r));
  });
}
