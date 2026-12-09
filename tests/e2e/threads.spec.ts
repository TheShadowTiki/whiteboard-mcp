import type { Page } from '@playwright/test';
import WebSocket from 'ws';
import { TOKEN, api, expect, openViewer, sceneElements, shared, test, toViewport, type Rest } from './fixtures';

const PORT = 47500;

/** A stand-in agent session on the board: records each thread notice and accepts it. */
async function fakeAgent(board: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/agent?token=${TOKEN}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const got: Array<{ canvasId: string; thread: string }> = [];
  ws.on('message', (m) => {
    const msg = JSON.parse(String(m));
    if (msg.t !== 'thread') return;
    got.push(msg);
    ws.send(JSON.stringify({ t: 'delivered', reqId: msg.reqId, ok: true }));
  });
  ws.send(JSON.stringify({ t: 'hello', boards: [board], pid: 777, name: 'Mental model' }));
  return { got, close: () => ws.close() };
}

async function seed(rest: Rest, canvasId: string, specs: unknown[]) {
  const { buildElements } = await shared();
  await rest.post(api.elements(canvasId), { elements: buildElements(specs, []).elements });
}

async function ready(page: Page, rest: Rest, canvasId: string) {
  await openViewer(page, canvasId);
  await seed(rest, canvasId, [
    { id: 'aprime', type: 'rectangle', x: 150, y: 250, width: 200, height: 90, label: "a′ diagram" },
    { id: 'mk', type: 'rectangle', x: 500, y: 250, width: 160, height: 80, label: 'mk' },
  ]);
  await expect.poll(async () => (await sceneElements(page)).length).toBe(4);
}

const threadsUrl = (board: string, id = '') => `/api/canvases/${board}/threads${id ? `/${id}` : ''}`;

test('a thread opened on a shape reaches the agent, gets its answer in place, and is resolved from the panel', async ({ page, rest, canvasId }) => {
  const agent = await fakeAgent(canvasId);
  await ready(page, rest, canvasId);

  // Right-click the shape, Comment…, ask.
  const p = await toViewport(page, 250, 295);
  await page.mouse.click(p.x, p.y, { button: 'right' });
  await page.getByTestId('handoff-menu').getByRole('button', { name: 'Comment…' }).click();
  await page.getByLabel('Start a thread').fill('how big is a batch, compared to an episode?');
  await page.getByLabel('Start a thread').press('Enter');

  await expect.poll(() => agent.got.length).toBe(1);
  expect(agent.got[0]).toMatchObject({ canvasId, thread: 't1' });
  await expect(page.getByText('Thread 1 sent to Mental model')).toBeVisible();

  const panel = page.getByTestId('threads-panel');
  await expect(panel.getByTestId('thread-view')).toContainText('how big is a batch, compared to an episode?');
  await expect(panel.locator('.xl-chip')).toHaveText('open');
  const marker = page.getByTestId('thread-marker');
  await expect(marker).toHaveText('1');
  await expect(marker).toHaveClass(/xl-marker--open/);
  // Pinned to the shape: the marker sits at its top-right corner.
  const corner = await toViewport(page, 350, 250);
  const mb = (await marker.boundingBox())!;
  expect(Math.abs(mb.x + mb.width * 0.3 - corner.x)).toBeLessThan(6);
  expect((await rest.get(threadsUrl(canvasId, 't1'))).anchor.ids).toEqual(['aprime']);

  // The agent answers in the thread; the open panel shows it at once and marks it read.
  await rest.post(threadsUrl(canvasId, 't1'), { text: 'A batch is 32 episodes; one outer step per batch.' });
  await expect(panel.getByTestId('thread-message')).toHaveCount(2);
  await expect(panel.locator('.xl-chip')).toHaveText('answered');
  await expect(marker).toHaveClass(/xl-marker--answered/);
  await expect.poll(async () => (await rest.get(threadsUrl(canvasId, 't1'))).seen.human).toBe(2);

  // The human follows up: back to open, and the agent is told again.
  await panel.getByLabel('Reply').fill('so 32 episodes share one learning rate?');
  await panel.getByRole('button', { name: 'Send' }).click();
  await expect(panel.getByTestId('thread-message')).toHaveCount(3);
  await expect(panel.locator('.xl-chip')).toHaveText('open');
  await expect.poll(() => agent.got.length).toBe(2);

  await panel.getByTestId('thread-resolve').click();
  await expect(panel.locator('.xl-chip')).toHaveText('resolved');
  await panel.getByRole('button', { name: 'Back to all threads' }).click();
  await expect(marker).toBeHidden();
  await expect(panel).toContainText('No active threads.');
  await panel.getByRole('button', { name: /^All/ }).click();
  await expect(panel.getByTestId('thread-row')).toHaveCount(1);
  agent.close();
});

test('with the panel closed, an answer lights the threads button; markers open their thread', async ({ page, rest, canvasId }) => {
  await ready(page, rest, canvasId);
  await rest.post(threadsUrl(canvasId), { text: 'worry: b learns faster because of a faster learning rate', ids: ['mk'], actor: 'human' });
  await rest.post(threadsUrl(canvasId), { text: 'P6: why the paths skirt the basin edge. Resolve with a run at lr/2.', title: 'P6 basin edge', tags: ['P6'], ids: ['aprime'] });
  const toggle = page.getByTestId('threads-toggle');
  await expect(page.getByTestId('thread-marker')).toHaveCount(2);
  // The agent's own thread is unread for the human.
  await expect(toggle).toHaveClass(/has-unread/);
  await expect(toggle).toHaveText('1');

  await rest.post(threadsUrl(canvasId, 't1'), { text: 'Same rate for both; b sees more episodes per step.' });
  await expect(toggle).toHaveText('2');

  await page.locator('[data-testid="thread-marker"][data-thread="t1"]').click();
  const panel = page.getByTestId('threads-panel');
  await expect(panel.getByTestId('thread-view')).toHaveAttribute('data-thread', 't1');
  await expect(panel.getByTestId('thread-message').last()).toContainText('b sees more episodes');
  await expect(toggle).toHaveText('1');

  await panel.getByRole('button', { name: 'Back to all threads' }).click();
  const rows = panel.getByTestId('thread-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('P6 basin edge');
  await expect(rows.first()).toContainText('P6 ·');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test("a parent board's panel lists its nested boards' threads and opens them on their board", async ({ page, rest, canvasId }) => {
  const child = `${canvasId}-child`;
  const { buildElements } = await shared();
  await rest.post(api.elements(child), { elements: buildElements([{ id: 'fig', type: 'rectangle', x: 100, y: 100, label: 'fig.real panel 3' }], []).elements });
  await rest.post(threadsUrl(child), { text: 'why do the paths skirt the edge of the basin?', ids: ['fig'], actor: 'human' });
  await rest.post(api.elements(canvasId), { elements: buildElements([{ type: 'board', board: child, x: 100, y: 100, width: 400, height: 260 }], []).elements });
  await openViewer(page, canvasId);

  await page.getByTestId('threads-toggle').click();
  const panel = page.getByTestId('threads-panel');
  const row = panel.getByTestId('thread-row');
  await expect(row).toContainText(`on ${child}`);
  await row.click();
  await panel.getByRole('button', { name: 'Open its board' }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${child}/`));
  await expect(page.getByTestId('threads-panel').getByTestId('thread-view')).toContainText('skirt the edge');
});
