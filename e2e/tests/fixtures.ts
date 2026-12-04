import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const genMedia = path.resolve(here, '../../scripts/gen-media.sh');
// Scratch lives inside the repo checkout (git-ignored), never in the system temp dir.
const scratchRoot =
  process.env.E2E_SCRATCH ?? path.resolve(here, '../../../.local-ci/scratch/local-streaming/e2e');

export const PASSWORD = 'e2e-password-123';

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
}

export async function signUp(page: Page, email: string, role: 'viewer' | 'creator'): Promise<void> {
  await page.goto('/signup');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByLabel(role === 'creator' ? /Upload and stream/ : /Watch videos/).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText(email)).toBeVisible();
}

export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();
}

export const test = base.extend<{ clip: string }>({
  // A 5 s 1280x720 H.264/AAC clip from scripts/gen-media.sh, in a per-run dir that is removed afterwards.
  clip: async ({}, use) => {
    const dir = path.join(scratchRoot, `run-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'clip.mp4');
    try {
      execFileSync('bash', [genMedia, file, '--seconds', '5', '--size', '1280x720'], {
        stdio: 'pipe',
      });
      await use(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

export { expect };
