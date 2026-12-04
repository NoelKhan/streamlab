export interface Config {
  port: number;
  databaseUrl: string;
  s3: {
    endpoint: string;
    publicUrl: string;
    uploadsBucket: string;
    mediaBucket: string;
    accessKey: string;
    secretKey: string;
    region: string;
  };
  internalToken: string;
  allowedOrigins: string[];
  mediamtxHlsUrl: string;
  rtmpIngestUrl: string;
  recordingsDir: string;
  cookieSecure: boolean;
  /** Proxies whose X-Forwarded-For is trusted (IPs or CIDRs); default loopback only. */
  trustProxy: string[];
  workerMetricsPort: number;
  /** Interface the worker's metrics server binds to; 0.0.0.0 inside a container so Prometheus can scrape it. */
  workerMetricsHost: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return {
    port: Number(env.PORT ?? 8080),
    databaseUrl,
    s3: {
      endpoint: env.S3_ENDPOINT ?? 'http://localhost:9000',
      publicUrl: env.S3_PUBLIC_URL ?? 'http://localhost:9000',
      uploadsBucket: env.S3_UPLOADS_BUCKET ?? 'streamlab-uploads',
      mediaBucket: env.S3_MEDIA_BUCKET ?? 'streamlab-media',
      accessKey: env.S3_ACCESS_KEY ?? 'streamlab',
      secretKey: env.S3_SECRET_KEY ?? 'streamlab-secret',
      region: 'us-east-1',
    },
    internalToken: env.INTERNAL_TOKEN ?? 'dev-internal-token',
    allowedOrigins: (env.ALLOWED_ORIGINS ?? 'http://localhost:3000')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    mediamtxHlsUrl: env.MEDIAMTX_HLS_URL ?? 'http://localhost:8888',
    rtmpIngestUrl: env.RTMP_INGEST_URL ?? 'rtmp://localhost:1935/live',
    recordingsDir: env.RECORDINGS_DIR ?? '../../.data/recordings',
    cookieSecure: env.COOKIE_SECURE === 'true',
    trustProxy: (env.TRUST_PROXY ?? '127.0.0.1,::1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    workerMetricsPort: Number(env.WORKER_METRICS_PORT ?? 9464),
    workerMetricsHost: env.WORKER_METRICS_HOST ?? '127.0.0.1',
  };
}
