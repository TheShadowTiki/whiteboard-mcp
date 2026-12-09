import { TOKEN, api, expect, openViewer, shared, test, toViewport } from './fixtures';

test('a nested board shows a live preview, opens on click, and offers the way back up', async ({ page, rest, canvasId, request }) => {
  const { buildElements } = await shared();
  const child = `${canvasId}-kid`;
  const headers = { Authorization: `Bearer ${TOKEN}` };
  expect((await request.put(api.canvas(child), { headers, data: { title: 'Inner workings' } })).status()).toBe(200);
  expect((await request.put(api.canvas(canvasId), { headers, data: { title: 'Outer' } })).status()).toBe(200);
  await rest.post(api.elements(child), { elements: buildElements([{ id: 'inner', type: 'rectangle', x: 0, y: 0, label: 'Inside' }], []).elements });
  await rest.post(api.elements(canvasId), { elements: buildElements([{ id: 'nest', type: 'board', board: child, x: 100, y: 100 }], []).elements });

  await openViewer(page, canvasId);
  const card = page.getByTestId('nested-board');
  await expect(card).toHaveAttribute('data-board', child);
  await expect(card).toContainText('Inner workings');
  await expect(card).toContainText('1 element');
  await expect(card.locator('svg')).toHaveCount(1);

  // The preview follows the child board.
  await rest.post(api.elements(child), { elements: buildElements([{ id: 'more', type: 'ellipse', x: 300, y: 0 }], []).elements });
  await expect(card).toContainText('2 elements', { timeout: 8000 });

  // First click selects it (Excalidraw activates the embed), the second opens the board.
  const c = await toViewport(page, 100 + 240, 100 + 160);
  await page.mouse.click(c.x, c.y);
  await page.getByTestId('open-nested-board').click();
  await page.waitForURL(`**/c/${child}/${TOKEN}/`);
  await expect(page.locator('.xl-status')).toHaveText('live');
  const up = page.getByTestId('board-up');
  await expect(up).toHaveText('↑ Outer');

  await up.click();
  await page.waitForURL(`**/c/${canvasId}/${TOKEN}/`);
  await expect(page.getByTestId('nested-board')).toBeVisible();
  await expect(page.getByTestId('board-up')).toHaveCount(0);
});

test('middle click on a nested board opens it in a new tab with the way back up; a middle drag still pans', async ({ page, rest, canvasId, request }) => {
  const { buildElements } = await shared();
  const child = `${canvasId}-tab`;
  const headers = { Authorization: `Bearer ${TOKEN}` };
  expect((await request.put(api.canvas(canvasId), { headers, data: { title: 'Outer' } })).status()).toBe(200);
  await rest.post(api.elements(canvasId), { elements: buildElements([{ id: 'nest', type: 'board', board: child, x: 100, y: 100 }], []).elements });
  await openViewer(page, canvasId);
  await expect(page.getByTestId('nested-board')).toBeVisible();

  const c = await toViewport(page, 100 + 240, 100 + 160);
  const opened = page.context().waitForEvent('page');
  await page.mouse.move(c.x, c.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.up({ button: 'middle' });
  const tab = await opened;
  await tab.waitForURL(`**/c/${child}/${TOKEN}/`);
  await expect(tab.getByTestId('board-up')).toHaveText('↑ Outer');
  await tab.close();
  // This tab stayed on its board, with its own trail untouched.
  expect(page.url()).toContain(`/c/${canvasId}/`);
  await expect(page.getByTestId('board-up')).toHaveCount(0);

  // A middle drag over the card pans and opens nothing.
  let extra = 0;
  page.context().on('page', () => extra++);
  const from = await page.getByTestId('nested-board').boundingBox();
  await page.mouse.move(c.x, c.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(c.x + 80, c.y + 40, { steps: 5 });
  await page.mouse.up({ button: 'middle' });
  await expect.poll(async () => (await page.getByTestId('nested-board').boundingBox())?.x).toBeCloseTo((from?.x ?? 0) + 80, 0);
  await page.waitForTimeout(300);
  expect(extra).toBe(0);
});

test('a nested board that does not exist yet says so', async ({ page, rest, canvasId }) => {
  const { buildElements } = await shared();
  await rest.post(api.elements(canvasId), { elements: buildElements([{ id: 'nest', type: 'board', board: `${canvasId}-missing`, x: 0, y: 0 }], []).elements });
  await openViewer(page, canvasId);
  await expect(page.getByTestId('nested-board')).toContainText('not created yet');
  // Peeking never creates it.
  expect((await rest.get('/api/canvases')).some((c: { id: string }) => c.id === `${canvasId}-missing`)).toBe(false);
});

test('the human nests a board from the menu: named after the selected shape, placed beside it, opened from it', async ({ page, rest, canvasId }) => {
  const { buildElements } = await shared();
  await rest.post(api.elements(canvasId), { elements: buildElements([{ id: 'box', type: 'rectangle', x: 0, y: 0, width: 200, height: 80, label: `Plasticity ${canvasId}` }], []).elements });
  await openViewer(page, canvasId);
  await page.evaluate(() => window.__excalidrawAPI.updateScene({ appState: { selectedElementIds: { box: true } } }));

  await page.locator('.main-menu-trigger').click();
  await page.getByTestId('nest-board').click();
  const form = page.getByTestId('nest-form');
  await expect(form.getByLabel('Nested board')).toHaveValue(`Plasticity ${canvasId}`);
  await expect(page.getByTestId('nest-hint')).toHaveText('Creates a new board');
  await form.getByRole('button', { name: 'Add' }).click();
  await expect(form).toHaveCount(0);

  const card = page.getByTestId('nested-board');
  await expect(card).toContainText(`Plasticity ${canvasId}`);
  await expect(card).toContainText('0 elements');
  // The card is a board element on the board, saved like any other: the agent sees it.
  await expect
    .poll(async () => (await rest.get(api.canvas(canvasId))).elements.find((el: { type: string }) => el.type === 'embeddable'))
    .toMatchObject({ x: 260, y: 0, link: expect.stringMatching(/^board:plasticity-/) });
  const child = (await rest.get(api.canvas(canvasId))).elements.find((el: { type: string }) => el.type === 'embeddable').link.slice('board:'.length);
  expect((await rest.get(api.canvas(child))).title).toBe(`Plasticity ${canvasId}`);

  // Alt+Shift+B with nothing selected links an existing board picked by its title.
  await page.evaluate(() => window.__excalidrawAPI.updateScene({ appState: { selectedElementIds: {} } }));
  await page.keyboard.press('Alt+Shift+B');
  await form.getByLabel('Nested board').fill(`plasticity ${canvasId}`.toUpperCase());
  await expect(page.getByTestId('nest-hint')).toContainText('Links');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('nested-board')).toHaveCount(2);
  expect((await rest.get('/api/canvases')).filter((c: { id: string }) => c.id.startsWith('plasticity-')).length).toBe(1);
});
