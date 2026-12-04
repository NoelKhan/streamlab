import { expect, signOut, signUp, test, uniqueEmail } from './fixtures.js';

test('creator uploads a clip, a viewer watches it and resumes', async ({ page, clip }) => {
  const title = `E2E clip ${Date.now()}`;

  // Creator: sign up, upload, wait for processing.
  await signUp(page, uniqueEmail('creator'), 'creator');
  await expect(page.getByRole('heading', { name: 'Studio' })).toBeVisible();
  const upload = page.getByRole('form', { name: 'Upload a video' });
  await upload.getByLabel('Title').fill(title);
  await upload.getByLabel('Video file').setInputFiles(clip);
  await upload.getByRole('button', { name: 'Upload' }).click();

  const card = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: title }) });
  await expect(card).toBeVisible();
  await expect(card).toContainText('ready', { timeout: 120_000 });

  // Make it public.
  await card.getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { name: 'Edit video' })).toBeVisible();
  await page.getByLabel('Visibility').selectOption('public');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await signOut(page);

  // Viewer: find it on the home page and play it.
  await signUp(page, uniqueEmail('viewer'), 'viewer');
  await page.goto('/');
  await page.getByRole('link', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const video = page.locator('video');
  await video.evaluate((el: HTMLVideoElement) => {
    el.muted = true;
    return el.play();
  });
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(1);

  // Pausing saves the position; reloading resumes from it.
  const saved = page.waitForResponse(
    (res) => res.url().includes('/progress') && res.request().method() === 'PUT' && res.ok(),
  );
  await video.evaluate((el: HTMLVideoElement) => el.pause());
  const position = (await saved).request().postDataJSON().position_s as number;
  expect(position).toBeGreaterThan(1);

  await page.reload();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect
    .poll(() => page.locator('video').evaluate((el: HTMLVideoElement) => el.currentTime), {
      timeout: 30_000,
    })
    .toBeGreaterThanOrEqual(position - 1);
});
