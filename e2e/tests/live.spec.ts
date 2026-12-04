import { spawn, type ChildProcess } from 'node:child_process';
import { expect, signUp, test, uniqueEmail } from './fixtures.js';

const MAX_PUBLISH_MS = 60_000;

test('creator goes live, viewers see it play, then it goes offline', async ({ page }) => {
  let ffmpeg: ChildProcess | undefined;
  try {
    await signUp(page, uniqueEmail('streamer'), 'creator');
    await page.goto('/studio/live');

    const name = `E2E channel ${Date.now()}`;
    await page.getByLabel('Channel name').fill(name);
    await page.getByRole('button', { name: 'Create channel' }).click();

    // The key is shown once: build the ingest URL (rtmp://host/live/<channel id>?key=...) from it.
    const secret = page.getByRole('region', { name: 'Stream key' });
    const server = (await secret.locator('code').nth(0).innerText()).trim();
    const key = (await secret.locator('code').nth(1).innerText()).trim();
    const ingest = `${server}${key.startsWith('?') || key.startsWith('/') ? '' : '/'}${key}`;
    expect(ingest).toMatch(/^rtmp:\/\/.+\/live\/[0-9a-f-]{36}/);

    const channelLink = page.getByRole('link', { name });
    await expect(channelLink).toBeVisible();
    const channelId = (await channelLink.getAttribute('href'))!.split('/').pop()!;

    // Publish a looping test pattern; ffmpeg is killed at the end of the test or after 60 s.
    ffmpeg = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-re',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-tune',
        'zerolatency',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '30',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-f',
        'flv',
        ingest,
      ],
      { stdio: 'ignore', timeout: MAX_PUBLISH_MS, killSignal: 'SIGKILL' },
    );

    await page.goto(`/live/${channelId}`);
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await expect(page.locator('.live-badge')).toHaveText('LIVE', { timeout: 30_000 });
    const video = page.locator('video');
    await video.evaluate((el: HTMLVideoElement) => {
      el.muted = true;
      return el.play();
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 30_000 })
      .toBeGreaterThan(0);

    // Stop publishing: the page notices within 30 s (it re-reads the channel every 10 s).
    ffmpeg.kill('SIGKILL');
    await expect(page.getByText('This channel is offline.')).toBeVisible({ timeout: 30_000 });
  } finally {
    ffmpeg?.kill('SIGKILL');
  }
});
