import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Pin the workspace root to this folder, so Next doesn't pick up a lockfile in a
  // parent directory when the project is checked out inside a larger repository.
  // The Docker image sets NEXT_OUTPUT=standalone; `next start` (CI, local) keeps the default output.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  turbopack: { root: path.resolve(__dirname) },
  // The API is same-origin for the browser: /api/* is proxied to the backend.
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${process.env.API_URL ?? 'http://localhost:8080'}/api/:path*` }];
  },
};

export default nextConfig;
