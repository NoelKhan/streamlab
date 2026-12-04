import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { checkClient, generateClient } from './check-client.mjs';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = path.join(webDir, '.check-client');
mkdirSync(base, { recursive: true });
const work = mkdtempSync(path.join(base, 'test-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const spec = (extra = '') => `openapi: 3.1.0
info: { title: t, version: '1' }
paths:
  /api/ping:
    get:
      operationId: ping
      responses:
        '200': { description: ok }
${extra}`;

describe('check:client', () => {
  it('passes when the committed client matches the contract', async () => {
    const contract = path.join(work, 'same.yaml');
    const committed = path.join(work, 'same.d.ts');
    writeFileSync(contract, spec());
    await generateClient(contract, committed);
    const result = await checkClient({ contract, committed, outDir: path.join(work, 'out-same') });
    expect(result.ok).toBe(true);
  });

  it('fails when the contract changed without regenerating', async () => {
    const contract = path.join(work, 'stale.yaml');
    const committed = path.join(work, 'stale.d.ts');
    writeFileSync(contract, spec());
    await generateClient(contract, committed);
    writeFileSync(
      contract,
      spec(`  /api/pong:\n    get:\n      operationId: pong\n      responses:\n        '200': { description: ok }\n`)
    );
    const result = await checkClient({ contract, committed, outDir: path.join(work, 'out-stale') });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/gen:client/);
    expect(readFileSync(committed, 'utf8')).not.toContain('/api/pong');
  });
});
