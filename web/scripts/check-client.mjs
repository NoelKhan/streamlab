// Verifies that src/lib/schema.d.ts is what `npm run gen:client` would produce from the contract.
// The regenerated copy is written under web/.check-client (git-ignored), never to a system temp dir.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Runs openapi-typescript for `contract`, writing `out`. */
export function generateClient(contract, out) {
  mkdirSync(path.dirname(out), { recursive: true });
  const bin = path.join(webDir, 'node_modules', '.bin', 'openapi-typescript');
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [contract, '-o', out], { cwd: webDir, stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`openapi-typescript exited with code ${code}`))
    );
  });
}

/** Regenerates into `outDir` and compares with the committed client. Resolves `{ ok, message }`. */
export async function checkClient({ contract, committed, outDir }) {
  const fresh = path.join(outDir, 'schema.d.ts');
  await generateClient(contract, fresh);
  const same = readFileSync(fresh, 'utf8') === readFileSync(committed, 'utf8');
  return same
    ? { ok: true, message: 'client is up to date' }
    : { ok: false, message: `${path.relative(webDir, committed)} is stale: run \`npm run gen:client\` and commit it` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkClient({
    contract: path.resolve(webDir, '../contract/openapi.yaml'),
    committed: path.join(webDir, 'src/lib/schema.d.ts'),
    outDir: path.join(webDir, '.check-client/current'),
  });
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}
