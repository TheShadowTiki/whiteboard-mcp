import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Browser } from '@playwright/test';
import { TOKEN, api, expect, openViewer, shared, test, toViewport } from './fixtures';

/** A 1×1 GIF: a real, decodable picture for the GIF path. */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/**
 * A real, seekable WebM without adding a video to the repo: Playwright's own recordVideo films a page that
 * counts for a few seconds (VP8, the codec every Chromium build plays).
 */
async function recordWebm(browser: Browser, dir: string): Promise<string> {
  const context = await browser.newContext({ recordVideo: { dir, size: { width: 320, height: 180 } }, viewport: { width: 320, height: 180 } });
  const page = await context.newPage();
  await page.setContent('<body style="margin:0;font:120px sans-serif"><div id="n">0</div></body>');
  await page.evaluate(() => {
    let i = 0;
    setInterval(() => {
      i++;
      document.getElementById('n')!.textContent = String(i);
      document.body.style.background = `hsl(${(i * 37) % 360} 70% 70%)`;
    }, 100);
  });
  await page.waitForTimeout(3000);
  const video = page.video()!;
  await context.close();
  return video.path();
}

test.describe('video on boards', () => {
  let dir: string;
  test.beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wb-e2e-media-'));
  });
  test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('a video plays in the board, and once clicked the human can pause and seek it', async ({ page, browser, rest, canvasId }) => {
    const { buildVideo } = await shared();
    const path = await recordWebm(browser, dir);
    const media = await rest.post('/api/media', { path, workspace: dirname(path) });
    expect(media.mimeType).toBe('video/webm');
    // A poster on top (as canvas_image adds it) must not stop clicks from reaching the video.
    const poster = { id: 'poster-file', mimeType: 'image/gif', dataURL: `data:image/gif;base64,${GIF.toString('base64')}`, created: Date.now() };
    const built = buildVideo({ id: 'clip', x: 100, y: 100, width: 480, height: 270, media: media.id, poster: poster.id, info: { file: 'clip.webm', mimeType: media.mimeType, bytes: media.bytes } }, []);
    await rest.post(api.elements(canvasId), { elements: built.elements, files: [poster] });

    const ranges: number[] = [];
    page.on('response', (res) => {
      if (res.url().includes(`/media/${media.id}`)) ranges.push(res.status());
    });
    await openViewer(page, canvasId);
    const card = page.getByTestId('board-media');
    await expect(card).toHaveAttribute('data-media', media.id);
    const video = card.locator('video');
    await expect(video).toHaveAttribute('src', `http://127.0.0.1:47500/c/${canvasId}/${TOKEN}/media/${media.id}`);
    // Plays by itself, like a GIF would.
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 10_000 }).toBeGreaterThan(0.2);
    await expect(video).not.toHaveAttribute('controls');

    const c = await toViewport(page, 100 + 240, 100 + 135);
    await page.mouse.click(c.x, c.y);
    await expect(video).toHaveAttribute('controls', '');
    await expect(card).toHaveClass(/xl-media--active/);

    const duration = await video.evaluate((v: HTMLVideoElement) => v.duration);
    expect(duration).toBeGreaterThan(2);
    const at = await video.evaluate(
      (v: HTMLVideoElement) =>
        new Promise<number>((resolve) => {
          v.pause();
          v.addEventListener('seeked', () => resolve(v.currentTime), { once: true });
          v.currentTime = 1.5;
        }),
    );
    expect(at).toBeCloseTo(1.5, 1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    // The browser fetched the file in byte ranges.
    expect(ranges).toContain(206);
  });

  test('the poster follows when the human moves or deletes the video', async ({ page, rest, canvasId }) => {
    const { buildVideo } = await shared();
    const path = join(dir, 'a.gif');
    writeFileSync(path, GIF);
    const media = await rest.post('/api/media', { path, workspace: dir });
    const poster = { id: 'poster-file', mimeType: 'image/gif', dataURL: `data:image/gif;base64,${GIF.toString('base64')}`, created: Date.now() };
    const built = buildVideo({ id: 'clip', x: 0, y: 0, width: 200, height: 100, media: media.id, poster: poster.id, info: { file: 'a.gif', mimeType: 'image/gif', bytes: GIF.length } }, []);
    await rest.post(api.elements(canvasId), { elements: built.elements, files: [poster] });
    await openViewer(page, canvasId);
    await expect(page.getByTestId('board-media')).toBeVisible();

    // As a drag would: the video moves and grows.
    await page.evaluate(() => {
      const a = window.__excalidrawAPI;
      a.updateScene({ elements: a.getSceneElementsIncludingDeleted().map((el: any) => (el.id === 'clip' ? { ...el, x: 300, y: 50, width: 400, height: 200, version: el.version + 1, versionNonce: el.versionNonce + 1 } : el)) });
    });
    const posterOnServer = async () => (await rest.get(api.canvas(canvasId))).elements.find((el: { id: string }) => el.id === 'clip.poster');
    await expect.poll(posterOnServer).toMatchObject({ x: 300, y: 50, width: 400, height: 200, isDeleted: false });

    await page.evaluate(() => {
      const a = window.__excalidrawAPI;
      a.updateScene({ elements: a.getSceneElementsIncludingDeleted().map((el: any) => (el.id === 'clip' ? { ...el, isDeleted: true, version: el.version + 1, versionNonce: el.versionNonce + 1 } : el)) });
    });
    await expect.poll(async () => (await rest.get(api.canvas(canvasId))).elements.some((el: { id: string }) => el.id === 'clip.poster')).toBe(false);
  });

  test.describe(() => {
    // The gone file's request fails with a 404, which Chromium logs.
    test.use({ allowedErrors: /Failed to load resource.*404/ });
    test('an animated GIF shows as a picture that animates, and a file that is gone says so', async ({ page, rest, canvasId }) => {
    const { buildVideo } = await shared();
    const path = join(dir, 'anim.gif');
    writeFileSync(path, GIF);
    const media = await rest.post('/api/media', { path, workspace: dir });
    const built = buildVideo({ id: 'anim', x: 0, y: 0, width: 200, height: 200, media: media.id, info: { file: 'anim.gif', mimeType: 'image/gif', bytes: GIF.length } }, []);
    await rest.post(api.elements(canvasId), { elements: built.elements });
    await openViewer(page, canvasId);
    const img = page.getByTestId('board-media').locator('img');
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);

    unlinkSync(path);
    await page.reload();
    await expect(page.getByTestId('board-media')).toHaveAttribute('data-state', 'missing');
    await expect(page.getByTestId('board-media')).toContainText('anim.gif is unavailable');
  });
  });
});
