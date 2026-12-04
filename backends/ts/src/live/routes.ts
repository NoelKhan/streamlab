import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errors } from '../errors.js';
import { hit } from '../auth/rate-limit.js';
import { UUID_RE, parseVideoId as parseId } from '../videos/repo.js';
import {
  getChannel,
  heartbeat,
  ingestInfo,
  insertChannel,
  listChannels,
  listLiveChannels,
  newStreamKey,
  playbackUrl,
  setKeyHash,
  type ChannelRow,
} from './channels.js';

const HEARTBEAT_IP_LIMIT = 300;
const HEARTBEAT_WINDOW_S = 60;
const LIVE_LIST_IP_LIMIT = 120;
const LIVE_LIST_WINDOW_S = 60;

const noNul = (v: string): boolean => !v.includes('\0');
const createBody = z
  .object({
    name: z.string().min(1).max(100).refine(noNul, 'must not contain NUL bytes'),
    recording_visibility: z.enum(['private', 'unlisted', 'public']).default('private'),
  })
  .strict();
const heartbeatBody = z
  .object({ viewer_id: z.string().refine((v) => UUID_RE.test(v), 'must be a uuid') })
  .strict();

export async function channelRoutes(app: FastifyInstance): Promise<void> {
  const { pool, config } = app;
  const creatorOnly = { preHandler: app.requireRole('creator', 'admin') };

  const channelJson = (c: ChannelRow) => ({
    id: c.id,
    owner_id: c.owner_id,
    name: c.name,
    recording_visibility: c.recording_visibility,
    live: c.live,
    live_since: c.live_since,
    viewers: c.viewers,
    created_at: c.created_at,
    // optional fields are omitted, never null
    ...(c.live ? { playback: { hls: playbackUrl(config, c.id) } } : {}),
  });

  app.post('/api/channels', creatorOnly, async (req, reply) => {
    const user = app.requireUser(req);
    const body = createBody.parse(req.body);
    const { key, hash } = newStreamKey();
    const channel = await insertChannel(pool, {
      ownerId: user.id,
      name: body.name,
      recordingVisibility: body.recording_visibility,
      keyHash: hash,
    });
    return reply.status(201).send({
      channel: channelJson(channel),
      stream_key: key,
      ingest: ingestInfo(config, channel.id, key),
    });
  });

  app.get('/api/me/channels', creatorOnly, async (req) => {
    const user = app.requireUser(req);
    return (await listChannels(pool, user.id)).map(channelJson);
  });

  app.get('/api/live', async (req) => {
    if (!(await hit(pool, `live-ip:${req.ip}`, LIVE_LIST_IP_LIMIT, LIVE_LIST_WINDOW_S))) {
      throw errors.rateLimited();
    }
    return listLiveChannels(pool);
  });

  app.get('/api/channels/:id', async (req) => {
    const { id } = req.params as { id: string };
    const channel = await getChannel(pool, parseId(id));
    if (!channel) throw errors.notFound();
    return channelJson(channel);
  });

  app.post('/api/channels/:id/rotate-key', creatorOnly, async (req) => {
    const { id } = req.params as { id: string };
    const channel = await getChannel(pool, parseId(id));
    if (!channel) throw errors.notFound();
    app.requireOwner(req, channel.owner_id);
    const { key, hash } = newStreamKey();
    await setKeyHash(pool, channel.id, hash);
    return { stream_key: key, ingest: ingestInfo(config, channel.id, key) };
  });

  // viewers are keyed by session user id when signed in, else by the client's anonymous id
  app.post('/api/channels/:id/heartbeat', async (req) => {
    const { id } = req.params as { id: string };
    const channelId = parseId(id);
    if (!(await hit(pool, `heartbeat-ip:${req.ip}`, HEARTBEAT_IP_LIMIT, HEARTBEAT_WINDOW_S))) {
      throw errors.rateLimited();
    }
    const body = heartbeatBody.parse(req.body);
    if (!(await getChannel(pool, channelId))) throw errors.notFound();
    const viewerKey = req.user ? `u:${req.user.id}` : `a:${body.viewer_id.toLowerCase()}`;
    return { viewers: await heartbeat(pool, channelId, viewerKey) };
  });
}
