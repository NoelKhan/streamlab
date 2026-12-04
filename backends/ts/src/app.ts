import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type pg from 'pg';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import { ApiError, type ErrorCode } from './errors.js';
import { authRoutes, registerAuthSupport } from './auth/routes.js';
import { internalRoutes } from './live/hooks.js';
import { channelRoutes } from './live/routes.js';
import { createMetrics } from './metrics.js';
import type { Storage } from './storage.js';
import { videoRoutes } from './videos/routes.js';

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  storage: Storage;
  logger?: FastifyServerOptions['logger'];
}

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    pool: pg.Pool;
    storage: Storage;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isApiPath(url: string): boolean {
  const path = url.split('?')[0] ?? '';
  return path === '/api' || path.startsWith('/api/');
}

function codeForStatus(status: number): ErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  return 'validation_error';
}

/** The MediaMTX hook URLs carry the internal token in the query, so keep it out of the logs. */
export function redactUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/gi, '$1[redacted]');
}

function loggerOptions(logger: AppDeps['logger']): FastifyServerOptions['logger'] {
  if (logger === false) return false;
  const base = typeof logger === 'object' ? logger : {};
  return {
    ...base,
    serializers: {
      ...base.serializers,
      req: (req: {
        method: string;
        url: string;
        headers?: Record<string, unknown>;
        ip?: string;
      }) => ({
        method: req.method,
        url: redactUrl(req.url),
        host: req.headers?.host as string | undefined,
        remoteAddress: req.ip,
      }),
    },
  };
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, pool, storage } = deps;
  const app = Fastify({
    logger: loggerOptions(deps.logger),
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
    // only trust X-Forwarded-For from these proxies (TRUST_PROXY, default loopback)
    trustProxy: config.trustProxy,
  });
  const metrics = createMetrics();

  app.decorate('config', config);
  app.decorate('pool', pool);
  app.decorate('storage', storage);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    const origin = req.headers.origin;
    if (
      !SAFE_METHODS.has(req.method) &&
      isApiPath(req.url) &&
      origin !== undefined &&
      !config.allowedOrigins.includes(origin)
    ) {
      throw new ApiError(403, 'forbidden', 'origin not allowed');
    }
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    const labels = { method: req.method, route, status: String(reply.statusCode) };
    metrics.httpRequests.inc(labels);
    metrics.httpDuration.observe(labels, reply.elapsedTime / 1000);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      const message = err.issues
        .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
        .join('; ');
      return reply.status(400).send({ error: { code: 'validation_error', message } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      return reply
        .status(status)
        .send({ error: { code: codeForStatus(status), message: (err as Error).message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply
      .status(500)
      .send({ error: { code: 'internal', message: 'internal server error' } });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'route not found' } }),
  );

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    const db = await pool.query('select 1').then(
      () => true,
      () => false,
    );
    const store = await storage.ping().catch(() => false);
    const ok = db && store;
    return reply
      .status(ok ? 200 : 503)
      .send({ status: ok ? 'ok' : 'unavailable', db, storage: store });
  });

  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  await registerAuthSupport(app);

  await app.register(authRoutes);
  await app.register(videoRoutes);
  await app.register(channelRoutes);
  await app.register(internalRoutes);

  return app;
}
