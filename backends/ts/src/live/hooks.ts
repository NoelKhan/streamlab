import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errors } from '../errors.js';
import { enqueue } from '../jobs/queue.js';
import { channelIdFromPath, getKeyHash, keyMatches, safeEqual } from './channels.js';

// MediaMTX may still be closing the last recording segment when not-ready fires
const FINALIZE_DELAY_MS = 10_000;

const authBody = z.object({
  action: z.string(),
  path: z.string().default(''),
  ip: z.string().optional(),
  query: z.string().optional(),
});
const pathForm = z.object({ path: z.string() });

/** Loopback and docker-internal addresses: 127/8, ::1, 172.16/12 (compose) and 192.168.65/24 (Docker Desktop). */
export function isInternalIp(ip: string | undefined): boolean {
  if (!ip) return false;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(v4) === 6) return v4 === '::1';
  if (isIP(v4) !== 4) return false;
  const [a, b, c] = v4.split('.').map(Number) as [number, number, number];
  return a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168 && c === 65);
}

async function channelExists(app: FastifyInstance, id: string): Promise<boolean> {
  const res = await app.pool.query('select 1 from channels where id = $1', [id]);
  return res.rowCount === 1;
}

/** MediaMTX hooks. Everything here is guarded by the internal token; a bad token is a 404. */
export async function internalRoutes(app: FastifyInstance): Promise<void> {
  const { pool, config } = app;

  // wget --post-data sends a urlencoded form
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );

  // onRequest runs before the body is parsed, so a wrong token never reaches validation
  app.addHook('onRequest', async (req) => {
    const token = (req.query as { token?: unknown } | undefined)?.token;
    if (
      config.internalToken === '' ||
      typeof token !== 'string' ||
      token === '' ||
      !safeEqual(token, config.internalToken)
    ) {
      throw errors.notFound('route not found');
    }
  });

  app.post('/internal/mediamtx/auth', async (req, reply) => {
    const body = authBody.safeParse(req.body);
    if (!body.success)
      return reply.status(401).send({ error: { code: 'unauthorized', message: 'denied' } });
    const { action, path, ip, query } = body.data;
    const deny = () =>
      reply.status(401).send({ error: { code: 'unauthorized', message: 'denied' } });
    const allow = () => reply.status(200).send({});

    if (action === 'api' || action === 'metrics') return isInternalIp(ip) ? allow() : deny();
    const id = channelIdFromPath(path);
    if (!id) return deny();
    if (action === 'publish') {
      const key = new URLSearchParams(query ?? '').get('key');
      const stored = await getKeyHash(pool, id);
      return key && stored && keyMatches(key, stored) ? allow() : deny();
    }
    if (action === 'read' || action === 'playback')
      return (await channelExists(app, id)) ? allow() : deny();
    return deny();
  });

  app.post('/internal/mediamtx/ready', async (req, reply) => {
    const id = channelIdFromPath(pathForm.parse(req.body ?? {}).path);
    if (!id) return reply.status(204).send();
    const client = await pool.connect();
    try {
      await client.query('begin');
      // only the transition offline -> live opens a session, so a repeated hook changes nothing
      const moved = await client.query(
        `update channels set live = true, live_since = now() where id = $1 and not live`,
        [id],
      );
      if (moved.rowCount === 1) {
        await client.query('insert into live_sessions (channel_id) values ($1)', [id]);
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return reply.status(204).send();
  });

  app.post('/internal/mediamtx/not-ready', async (req, reply) => {
    const id = channelIdFromPath(pathForm.parse(req.body ?? {}).path);
    if (!id) return reply.status(204).send();
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`update channels set live = false, live_since = null where id = $1`, [id]);
      const ended = await client.query<{ id: string }>(
        `update live_sessions set ended_at = now()
          where channel_id = $1 and ended_at is null returning id`,
        [id],
      );
      for (const s of ended.rows) {
        await enqueue(
          client,
          'finalize_recording',
          { live_session_id: s.id },
          { runAfter: new Date(Date.now() + FINALIZE_DELAY_MS) },
        );
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return reply.status(204).send();
  });
}
