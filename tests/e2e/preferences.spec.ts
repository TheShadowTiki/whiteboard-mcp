import { api as base, expect, openViewer, sceneElements, test, toViewport, type Rest } from './fixtures';

const api = {
  ...base,
  boardPreferences: (id: string) => `/api/canvases/${id}/preferences`,
  preference: (id: string) => `/api/preferences/${encodeURIComponent(id)}`,
};

// Preferences are global to the daemon that every test shares: each test adds only preferences for its own
// board, with text no other test uses, and removes them at the end.
async function addFor(rest: Rest, board: string, pref: Record<string, unknown>) {
  return rest.post('/api/preferences', { ...pref, everywhere: false, board });
}

test('the panel lists this board’s preferences and turns them on or off for it', async ({ page, rest, canvasId, request }) => {
  const tag = canvasId.slice(-6);
  const a = await addFor(rest, canvasId, { text: `Number the steps ${tag}` });
  const b = await addFor(rest, canvasId, { text: `Answer in chat ${tag}` });
  await openViewer(page, canvasId);
  await page.getByTestId('preferences-button').click();
  const panel = page.getByTestId('preferences-panel');
  const first = panel.getByRole('switch', { name: `Number the steps ${tag}` });
  await expect(first).toBeChecked();
  await expect(panel.getByRole('switch', { name: `Answer in chat ${tag}` })).toBeChecked();

  await first.click();
  // It moves to "Off for this board".
  await expect(panel.getByRole('region', { name: 'Off for this board' }).getByRole('switch', { name: `Number the steps ${tag}` })).not.toBeChecked();
  await expect.poll(async () => (await rest.get(api.boardPreferences(canvasId))).find((p: any) => p.id === a.id)?.active).toBe(false);
  // Added for this board only, so following the default means off.
  await panel.getByRole('listitem').filter({ hasText: `Answer in chat ${tag}` }).getByRole('button', { name: 'reset' }).click();
  await expect(panel.getByRole('switch', { name: `Answer in chat ${tag}` })).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  for (const id of [a.id, b.id]) await request.delete(api.preference(id), { headers: { Authorization: 'Bearer e2e-token' } });
});

test('adding a preference from the panel, for this board only', async ({ page, rest, canvasId, request }) => {
  const tag = canvasId.slice(-6);
  await openViewer(page, canvasId);
  await page.getByTestId('preferences-button').click();
  const panel = page.getByTestId('preferences-panel');
  await panel.getByRole('button', { name: '+ Add a preference' }).click();
  await panel.getByLabel('Preference', { exact: true }).fill(`Use square table cells ${tag}`);
  await panel.getByLabel('Only this board').check();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(panel.getByRole('switch', { name: `Use square table cells ${tag}` })).toBeChecked();
  const all = await rest.get('/api/preferences');
  const added = all.find((p: any) => p.text === `Use square table cells ${tag}`);
  expect(added).toMatchObject({ kind: 'instruction', everywhere: false });
  expect((await rest.get(api.boardPreferences(canvasId))).find((p: any) => p.id === added.id)).toMatchObject({ active: true, override: true });
  await request.delete(api.preference(added.id), { headers: { Authorization: 'Bearer e2e-token' } });
});

test('drawing preferences set the human’s own tools, and back when turned off', async ({ page, rest, canvasId, request }) => {
  const clean = await addFor(rest, canvasId, { setting: 'roughness', value: '0', text: `clean lines ${canvasId.slice(-6)}` });
  await openViewer(page, canvasId);
  await expect.poll(() => page.evaluate(() => window.__excalidrawAPI!.getAppState().currentItemRoughness)).toBe(0);

  await page.locator('label:has([data-testid="toolbar-rectangle"])').click();
  const a = await toViewport(page, 700, 450);
  const b = await toViewport(page, 800, 530);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await sceneElements(page)).find((e) => e.type === 'rectangle')?.roughness).toBe(0);

  await rest.post(api.boardPreferences(canvasId), { id: clean.id, active: false });
  await expect.poll(() => page.evaluate(() => window.__excalidrawAPI!.getAppState().currentItemRoughness)).toBe(1);
  await request.delete(api.preference(clean.id), { headers: { Authorization: 'Bearer e2e-token' } });
});

test('mermaid diagrams take the board’s font and line style', async ({ page, rest, canvasId }) => {
  await openViewer(page, canvasId);
  const { result } = await rest.post(api.request(canvasId), { type: 'mermaid', payload: { definition: 'flowchart LR\n  A[Start] --> B[End]', defaults: { fontFamily: 'normal', roughness: 0 } } });
  expect(result.ids.length).toBeGreaterThan(0);
  const els = await sceneElements(page);
  expect(els.filter((e) => e.type === 'text').every((e) => e.fontFamily === 6)).toBe(true);
  expect(els.filter((e) => e.type !== 'text').every((e) => e.roughness === 0)).toBe(true);
});

