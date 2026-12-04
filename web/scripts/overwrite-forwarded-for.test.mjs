import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const preload = path.join(path.dirname(fileURLToPath(import.meta.url)), 'overwrite-forwarded-for.cjs');
const PORT = 38000 + Math.floor(Math.random() * 1000);
let child;

beforeAll(async () => {
  const code = `require('node:http').createServer((q, r) => r.end(JSON.stringify(q.headers['x-forwarded-for'] ?? null))).listen(${PORT}, '127.0.0.1', () => console.log('up'));`;
  child = spawn(process.execPath, ['--require', preload, '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', resolve);
  });
});
afterAll(() => child?.kill());

const seen = async (headers) =>
  (await fetch(`http://127.0.0.1:${PORT}/`, { headers })).json();

describe('overwrite-forwarded-for preload', () => {
  it('replaces a spoofed X-Forwarded-For with the socket address', async () => {
    expect(await seen({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' })).toBe('127.0.0.1');
  });
  it('sets it when the client sent none', async () => {
    expect(await seen({})).toBe('127.0.0.1');
  });
});
