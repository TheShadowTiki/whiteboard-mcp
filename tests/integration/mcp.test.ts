import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTempDir } from '../helpers/cleanup.js';
import { gif, mp4, png } from '../helpers/media.js';
import WebSocket from 'ws';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repo, 'dist', 'cli.js');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'exl-mcp-')));
const home = join(root, 'home');
const workspace = join(root, 'Main Workspace');
let env: Record<string, string>;
const clients: Client[] = [];

type Result = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

async function connect(opts: { cwd?: string; roots?: string; env?: Record<string, string>; unset?: string[]; app?: boolean } = {}): Promise<Client> {
  const capabilities = {
    ...(opts.roots ? { roots: { listChanged: true } } : {}),
    // Chat apps with their own window announce that they render UI.
    ...(opts.app ? { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } : {}),
  };
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities });
  if (opts.roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(opts.roots!).href, name: 'root' }] }));
  const childEnv = { ...env, ...opts.env };
  for (const key of opts.unset ?? []) delete childEnv[key];
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: childEnv, cwd: opts.cwd ?? workspace, stderr: 'ignore' }));
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; result: Result }> {
  const result = (await client.callTool({ name, arguments: args })) as Result;
  return { text: result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), result };
}

function daemon(): { port: number; pid: number; token: string } {
  const info = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')) as { port: number; pid: number };
  return { ...info, token: readFileSync(join(home, 'token'), 'utf8').trim() };
}

async function rest(path: string, body: unknown): Promise<unknown> {
  const { port, token } = daemon();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return res.json();
}

const humanRect = (id: string) => ({ id, type: 'rectangle', x: 0, y: 400, width: 120, height: 60, version: 1, versionNonce: 7, isDeleted: false, updated: Date.now() });
const sha6 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 6);
const PIGGYBACK = /⚑ The human/;

beforeAll(async () => {
  mkdirSync(workspace, { recursive: true });
  env = {
    ...(process.env as Record<string, string>),
    WHITEBOARD_HOME: home,
    WHITEBOARD_PORT: String(await freePort()),
    WHITEBOARD_OPEN: 'none',
    WHITEBOARD_IDLE_MS: '60000',
  };
  // Ignore the identity of the agent running these tests (its chat and its editor window).
  for (const key of ['WHITEBOARD_WORKSPACE', 'WHITEBOARD_CHAT_ID', 'WHITEBOARD_CHAT_COMMAND', 'WHITEBOARD_HOST_ID', 'WINDSURF_EXT_HOST_PID']) delete env[key];
  // Set but empty: no window, and no looking for one up the process tree (the test runner's editor).
  env.WHITEBOARD_HOST_ID = '';
  delete env.WHITEBOARD_EXPORT_DIR;
});

afterAll(async () => {
  await Promise.allSettled(clients.map((c) => c.close()));
  try {
    const { pid } = daemon();
    process.kill(pid, 'SIGTERM');
    // The daemon flushes boards on shutdown; removing its folder first races with that write.
    for (let i = 0; i < 50; i++) {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 100));
    }
  } catch {
    // daemon never started or already gone
  }
  removeTempDir(root);
});

describe('MCP server over stdio (SDK client)', () => {
  let client: Client;
  let canvasId: string;

  beforeAll(async () => {
    client = await connect();
  });

  it('negotiates and lists the fourteen tools', async () => {
    expect(client.getServerVersion()?.name).toBe('whiteboard-mcp');
    expect(client.getInstructions()?.length).toBeLessThanOrEqual(700);
    expect(client.getInstructions()).toContain('open the exact board URL they give you, path included, in your in-app browser or preview tool');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['canvas_delete', 'canvas_draw', 'canvas_export', 'canvas_focus', 'canvas_guide', 'canvas_image', 'canvas_mermaid', 'canvas_open', 'canvas_preferences', 'canvas_read', 'canvas_save', 'canvas_screenshot', 'canvas_search', 'canvas_threads'].sort(),
    );
  });

  it("opens this chat's own board in the workspace and names it after the topic", async () => {
    const { text, result } = await call(client, 'canvas_open', { title: 'How MCP works' });
    expect(result.isError).toBeFalsy();
    canvasId = /This chat's board: "How MCP works" \[([a-z0-9-]+)\]/.exec(text)![1]!;
    expect(canvasId).toMatch(/^main-workspace-[0-9a-f]{6}$/);
    expect(canvasId).not.toBe(`main-workspace-${sha6(workspace)}`);
    expect(text).toContain('Nobody is watching the board');
  });

  it('draws two shapes and a labelled arrow, then reads them back', async () => {
    const draw = await call(client, 'canvas_draw', {
      elements: [
        { id: 'a', type: 'rectangle', x: 0, y: 0, label: 'Alpha' },
        { id: 'b', type: 'rectangle', x: 300, y: 0, label: 'Beta' },
        { id: 'ab', type: 'arrow', from: 'a', to: 'b', label: 'calls' },
      ],
    });
    expect(draw.result.isError).toBeFalsy();
    expect(draw.text).toContain('Created: a, b, ab');
    expect(draw.text).toContain('Nobody is watching the board');
    const read = await call(client, 'canvas_read');
    expect(read.text).toContain('[Alpha]');
    expect(read.text).toContain('[Beta]');
    expect(read.text).toMatch(/arrow "ab" a → b \[calls\]/);
    expect(read.text).toContain('No human changes since your last read.');
    expect(read.text).toMatch(/^Board "How MCP works" rev \d+/);
  });

  it('nests a board: creates the child, links it, and lists it on read', async () => {
    const draw = await call(client, 'canvas_draw', { elements: [{ id: 'kid', type: 'board', label: 'Deep Dive', x: 0, y: 600 }] });
    expect(draw.result.isError).toBeFalsy();
    expect(draw.text).toContain('Created: kid');
    expect(draw.text).toContain('New nested boards: "Deep Dive" [deep-dive]');
    expect(draw.text).toMatch(/board "kid" nested board \[deep-dive\]/);
    const again = await call(client, 'canvas_draw', { elements: [{ id: 'kid2', type: 'board', board: 'deep dive', x: 600, y: 600 }] });
    expect(again.text).not.toContain('New nested boards');
    expect(again.text).toMatch(/nested board \[deep-dive\]/);
    const read = await call(client, 'canvas_read');
    expect(read.text).toContain('Nested boards (canvas_open {board:"<id>"} to draw inside one): "Deep Dive" [deep-dive, 0 elements]');
    const self = await call(client, 'canvas_draw', { elements: [{ id: 'loop', type: 'board', board: canvasId }] });
    expect(self.result.isError).toBe(true);
    expect(self.text).toContain('cannot contain itself');
    await call(client, 'canvas_delete', { ids: ['kid', 'kid2'] });
  });

  it('moves an element when the same id is drawn again', async () => {
    const draw = await call(client, 'canvas_draw', { elements: [{ id: 'a', x: 0, y: 200 }] });
    expect(draw.text).toContain('Updated: a');
    expect(draw.text).not.toContain('Created');
    const read = await call(client, 'canvas_read', { format: 'json', ids: ['a'] });
    const json = JSON.parse(read.text.split('\n')[1]!) as Array<{ id: string; y: number; label: string }>;
    expect(json).toEqual([expect.objectContaining({ id: 'a', y: 200, label: 'Alpha' })]);
  });

  it('rejects bad arguments as tool errors', async () => {
    const empty = await call(client, 'canvas_delete');
    expect(empty.result.isError).toBe(true);
    expect(empty.text).toMatch(/ids.*all/);
    const invalid = await call(client, 'canvas_draw', { elements: 'nope' });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.text).toContain('arguments.elements must be an array');
    await expect(client.callTool({ name: 'canvas_nope', arguments: {} })).rejects.toMatchObject({ code: -32602 });
  });

  it('deletes elements', async () => {
    const del = await call(client, 'canvas_delete', { ids: ['b'] });
    expect(del.text).toContain('Deleted: b');
    const read = await call(client, 'canvas_read');
    expect(read.text).not.toContain('[Beta]');
    expect(read.text).toContain('[Alpha]');
  });

  it('explains that a screenshot needs the board on screen when nobody can be shown it', async () => {
    const shot = await call(client, 'canvas_screenshot');
    expect(shot.result.isError).toBe(true);
    expect(shot.text).toContain('needs the board on screen');
  });

  it('reports human changes once: piggyback on the next draw, details in canvas_read', async () => {
    await rest(`/api/canvases/${canvasId}/elements`, { elements: [humanRect('h1')], actor: 'human' });
    const draw = await call(client, 'canvas_draw', { elements: [{ id: 'c', type: 'ellipse', x: 600, y: 0, label: 'Gamma' }] });
    expect(draw.text).toMatch(/⚑ The human changed 1 element since your last canvas_read/);
    const read = await call(client, 'canvas_read');
    expect(read.text).toMatch(/Human changes since your last read:\nAdded \(1\):\n {2}rectangle "h1"/);
    expect(read.text).not.toContain('"c"  ');
    const again = await call(client, 'canvas_read');
    expect(again.text).toContain('No human changes since your last read.');
    const next = await call(client, 'canvas_draw', { elements: [{ id: 'c', x: 620 }] });
    expect(next.text).not.toMatch(PIGGYBACK);
  });

  it('shows human notes once', async () => {
    await rest(`/api/canvases/${canvasId}/notes`, { text: 'please add a cache' });
    const focus = await call(client, 'canvas_focus', { ids: ['a'] });
    expect(focus.result.isError).toBe(true);
    expect(focus.text).toMatch(/left 1 note/);
    const read = await call(client, 'canvas_read');
    expect(read.text).toContain('Notes from the human:\n- please add a cache');
    const again = await call(client, 'canvas_read');
    expect(again.text).not.toContain('please add a cache');
  });

  it('exports inside the workspace and refuses paths outside the allowed roots', async () => {
    const ok = await call(client, 'canvas_export', { path: 'out/board' });
    expect(ok.result.isError).toBeFalsy();
    const file = join(workspace, 'out', 'board.excalidraw');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { type: string; elements: Array<{ id: string }> };
    expect(doc.type).toBe('excalidraw');
    expect(doc.elements.map((e) => e.id)).toEqual(expect.arrayContaining(['a', 'c', 'h1']));
    const outside = join(homedir(), `.exl-should-not-exist-${process.pid}.excalidraw`);
    const refused = await call(client, 'canvas_export', { path: outside });
    expect(refused.result.isError).toBe(true);
    expect(refused.text).toContain('Refusing');
    expect(existsSync(outside)).toBe(false);
  });

  it('places a picture from a file with its data, swaps it by id, and refuses non-images', async () => {
    const png = (w: number, h: number) => {
      const b = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
      b.writeUInt32BE(13, 8);
      b.write('IHDR', 12, 'latin1');
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return b;
    };
    mkdirSync(join(workspace, 'plots'), { recursive: true });
    writeFileSync(join(workspace, 'plots', 'wide.png'), png(2400, 600));
    writeFileSync(join(workspace, 'plots', 'small.png'), png(200, 100));
    writeFileSync(join(workspace, 'plots', 'fake.png'), 'not really a png');

    const placed = await call(client, 'canvas_image', { path: 'plots/wide.png', id: 'plot', x: 0, y: 800 });
    expect(placed.result.isError).toBeFalsy();
    expect(placed.text).toContain('Created: plot (2400×600px png');
    expect(placed.text).toContain('shown 1200×300');
    const { port, token } = daemon();
    const snap = async () => (await (await fetch(`http://127.0.0.1:${port}/api/canvases/${canvasId}`, { headers: { Authorization: `Bearer ${token}` } })).json()) as {
      elements: Array<Record<string, unknown>>;
      files: Record<string, { mimeType: string; dataURL: string }>;
    };
    let board = await snap();
    const img = board.elements.find((e) => e.id === 'plot')!;
    expect(img).toMatchObject({ type: 'image', x: 0, y: 800, width: 1200, height: 300, status: 'saved' });
    const wideId = createHash('sha1').update(png(2400, 600)).digest('hex');
    expect(img.fileId).toBe(wideId);
    expect(board.files[wideId]!.mimeType).toBe('image/png');
    expect(board.files[wideId]!.dataURL).toBe(`data:image/png;base64,${png(2400, 600).toString('base64')}`);

    const swapped = await call(client, 'canvas_image', { path: 'plots/small.png', id: 'plot', width: 400 });
    expect(swapped.text).toContain('Updated: plot');
    board = await snap();
    expect(board.elements.find((e) => e.id === 'plot')).toMatchObject({ x: 0, y: 800, width: 400, height: 200 });

    const moved = await call(client, 'canvas_draw', { elements: [{ id: 'plot', x: 100 }] });
    expect(moved.result.isError).toBeFalsy();
    expect((await snap()).elements.find((e) => e.id === 'plot')).toMatchObject({ x: 100, width: 400 });

    const fake = await call(client, 'canvas_image', { path: 'plots/fake.png' });
    expect(fake.result.isError).toBe(true);
    expect(fake.text).toContain('is not a PNG, JPEG, GIF, WebP or SVG image');
    const missing = await call(client, 'canvas_image', { path: 'plots/none.png' });
    expect(missing.result.isError).toBe(true);
    expect(missing.text).toContain('Cannot read');
    const notImage = await call(client, 'canvas_image', { path: 'plots/small.png', id: 'c' });
    expect(notImage.result.isError).toBe(true);
    expect(notImage.text).toContain('not an image');
  });

  it('plays videos and animated GIFs from canvas_image, with an optional poster, still GIFs stay pictures', async () => {
    mkdirSync(join(workspace, 'clips'), { recursive: true });
    writeFileSync(join(workspace, 'clips', 'run.mp4'), mp4());
    writeFileSync(join(workspace, 'clips', 'anim.gif'), gif({ delays: [10, 10] }));
    writeFileSync(join(workspace, 'clips', 'still.gif'), gif({ delays: [0] }));
    writeFileSync(join(workspace, 'clips', 'frame.png'), png(1050, 630));
    const { port, token } = daemon();
    const snap = async () => (await (await fetch(`http://127.0.0.1:${port}/api/canvases/${canvasId}`, { headers: { Authorization: `Bearer ${token}` } })).json()) as {
      elements: Array<Record<string, any>>;
      files: Record<string, { mimeType: string }>;
    };

    const placed = await call(client, 'canvas_image', { path: 'clips/run.mp4', id: 'clip', x: 0, y: 2000, width: 600 });
    expect(placed.result.isError).toBeFalsy();
    expect(placed.text).toContain('Created: video clip, clips/run.mp4 (mp4 1050×630, 4.1 s');
    expect(placed.text).toContain('shown 600×360');
    expect(placed.text).toContain('pass poster');
    let board = await snap();
    const clip = board.elements.find((e) => e.id === 'clip')!;
    expect(clip).toMatchObject({ type: 'embeddable', x: 0, y: 2000, width: 600, height: 360, customData: { media: { file: 'clips/run.mp4', mimeType: 'video/mp4' } } });
    const media = String(clip.link).slice('media:'.length);
    const served = await fetch(`http://127.0.0.1:${port}/c/${canvasId}/${token}/media/${media}`, { headers: { Range: 'bytes=0-7' } });
    expect(served.status).toBe(206);
    expect(Buffer.from(await served.arrayBuffer()).equals(mp4().subarray(0, 8))).toBe(true);

    const withPoster = await call(client, 'canvas_image', { path: 'clips/run.mp4', id: 'clip', poster: 'clips/frame.png' });
    expect(withPoster.text).toContain('Updated: video clip');
    expect(withPoster.text).not.toContain('pass poster');
    board = await snap();
    const poster = board.elements.find((e) => e.id === 'clip.poster')!;
    expect(poster).toMatchObject({ type: 'image', locked: true, x: 0, y: 2000, width: 1050, height: 630 });
    expect(board.files[poster.fileId].mimeType).toBe('image/png');

    const read = await call(client, 'canvas_read');
    expect(read.text).toContain('video "clip" clips/run.mp4 (mp4 1050×630, 4.1 s');

    const anim = await call(client, 'canvas_image', { path: 'clips/anim.gif', id: 'anim', y: 2800 });
    expect(anim.text).toContain('Created: video anim, clips/anim.gif (gif 40×30, 0.2 s');
    const still = await call(client, 'canvas_image', { path: 'clips/still.gif', id: 'still', y: 2900 });
    expect(still.text).toContain('Created: still (40×30px gif');

    const outside = join(home, 'outside.mp4');
    writeFileSync(outside, mp4());
    const refused = await call(client, 'canvas_image', { path: outside });
    expect(refused.result.isError).toBe(true);
    expect(refused.text).toContain('outside the workspace');
    const outsideGif = join(home, 'outside.gif');
    writeFileSync(outsideGif, gif());
    const shownStill = await call(client, 'canvas_image', { path: outsideGif, id: 'og', y: 3000 });
    expect(shownStill.result.isError).toBeFalsy();
    expect(shownStill.text).toContain('Shown still, not playing');

    const del = await call(client, 'canvas_delete', { ids: ['clip', 'anim', 'still', 'og'] });
    expect(del.result.isError).toBeFalsy();
    expect((await snap()).elements.filter((e) => ['clip', 'clip.poster'].includes(e.id)).every((e) => e.isDeleted)).toBe(true);
  });

  it('returns the guide', async () => {
    const guide = await call(client, 'canvas_guide');
    expect(guide.text.length).toBeGreaterThan(500);
    expect(guide.text.length).toBeLessThanOrEqual(2500);
  });
});

describe('MCP roots', () => {
  it('uses the first file root of a roots-capable client as the workspace', async () => {
    const rootDir = join(root, 'Roots Project');
    mkdirSync(rootDir, { recursive: true });
    const client = await connect({ roots: rootDir });
    const { text } = await call(client, 'canvas_open');
    expect(text).toMatch(/\[roots-project-[0-9a-f]{6}\]/);
  });
});

describe('raw stdio', () => {
  it('only writes JSON-RPC to stdout, answers unknown methods with -32601 and exits soon after stdin closes', async () => {
    const child = spawn(process.execPath, [cli], { env, cwd: workspace, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => (out += c));
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    const send = (m: unknown) => child.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01', capabilities: {} } });
    send({ jsonrpc: '2.0', id: 3, method: 'foo/bar' });
    send({ jsonrpc: '2.0', id: 4, method: 'ping' });
    send({ jsonrpc: '2.0', id: 5, method: 'prompts/list' });
    send('{oops');
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    const lines = out.split('\n').filter(Boolean);
    const frames = lines.map((l) => JSON.parse(l) as { jsonrpc: string; id: unknown; result?: any; error?: { code: number } });
    for (const f of frames) expect(f.jsonrpc).toBe('2.0');
    const byId = new Map(frames.map((f) => [f.id, f]));
    expect(byId.get(1)!.result.protocolVersion).toBe('2025-06-18');
    expect(byId.get(1)!.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(byId.get(2)!.result.protocolVersion).toBe('2025-11-25');
    expect(byId.get(3)!.error!.code).toBe(-32601);
    expect(byId.get(4)!.result).toEqual({});
    expect(byId.get(5)!.result).toEqual({ prompts: [] });
    expect(byId.get(null)!.error!.code).toBe(-32700);
    expect(frames).toHaveLength(6);
  });
});

const boardId = (text: string): string => /board[^[]*\[([a-z0-9-]+)\]/i.exec(text)![1]!;

describe('chat scope', () => {
  it('gives each chat its own board, lists the workspace boards, and lets a chat read and draw on another one', async () => {
    const first = await connect();
    const firstId = boardId((await call(first, 'canvas_open', { title: 'Auth architecture' })).text);
    await call(first, 'canvas_draw', { elements: [{ id: 'login', type: 'rectangle', x: 0, y: 0, label: 'Login' }] });

    const second = await connect();
    const opened = await call(second, 'canvas_open');
    const secondId = boardId(opened.text);
    expect(secondId).not.toBe(firstId);
    expect(opened.text).toContain('The board is empty.');
    expect(opened.text).toMatch(new RegExp(`Other boards in this workspace.*Auth architecture \\[${firstId}`));

    const borrowed = await call(second, 'canvas_open', { board: 'auth architecture' });
    expect(borrowed.text).toContain(`Board from another chat: "Auth architecture" [${firstId}]`);
    expect(borrowed.text).toContain('[Login]');
    await call(second, 'canvas_draw', { elements: [{ id: 'token', type: 'rectangle', x: 300, y: 0, label: 'Token' }] });
    expect((await call(first, 'canvas_read')).text).toContain('[Token]');

    const back = await call(second, 'canvas_open', { board: 'own' });
    expect(boardId(back.text)).toBe(secondId);
    expect((await call(second, 'canvas_open', { board: 'nope' })).result.isError).toBe(true);
    const elsewhere = join(root, 'Other Space');
    mkdirSync(elsewhere, { recursive: true });
    const outsider = await connect({ cwd: elsewhere });
    expect((await call(outsider, 'canvas_open')).text).not.toContain('Auth architecture');
  });

  it('separates chats that share one process by the host chat id in _meta', async () => {
    const shared = await connect();
    const open = async (chat: string) => boardId(((await shared.callTool({ name: 'canvas_open', arguments: {}, _meta: { sessionId: chat } })) as Result).content[0]!.text!);
    const a = await open('chat-a');
    const b = await open('chat-b');
    expect(a).not.toBe(b);
    expect(await open('chat-a')).toBe(a);
  });

  it('keeps a chat on its board across processes via WHITEBOARD_CHAT_COMMAND (account handoffs)', async () => {
    const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write('chat-42')"`;
    const before = await connect({ env: { WHITEBOARD_CHAT_COMMAND: command } });
    const id = boardId((await call(before, 'canvas_open', { title: 'Handoff' })).text);
    await before.close();
    const after = await connect({ env: { WHITEBOARD_CHAT_COMMAND: command } });
    expect(boardId((await call(after, 'canvas_open')).text)).toBe(id);
  });
});

describe('boards from other folders', () => {
  // Codex desktop starts every task in a new folder, e.g. ~/Documents/Codex/<date>/<task-slug>.
  const task = (slug: string) => {
    const dir = join(root, 'Codex', '2026-10-23', slug);
    mkdirSync(dir, { recursive: true });
    return connect({ cwd: dir });
  };

  it('a new task opens a board an earlier task made in its own folder, by title, and draws on it', async () => {
    const first = await task('ca');
    const firstBoard = boardId((await call(first, 'canvas_open', { title: 'How Codex turns a prompt into work' })).text);
    await call(first, 'canvas_draw', { elements: [{ id: 'loop', type: 'rectangle', x: 0, y: 0, label: 'Agent loop' }] });

    const later = await task('open-the-how-codex-turns-a');
    const opened = await call(later, 'canvas_open', { board: 'how codex turns a prompt into work' });
    expect(opened.result.isError).toBeFalsy();
    expect(opened.text).toContain(`Board from another chat (from ca): "How Codex turns a prompt into work" [${firstBoard}]`);
    expect(opened.text).toContain('[Agent loop]');
    expect(opened.text).not.toContain('Other boards in this workspace');
    await call(later, 'canvas_draw', { elements: [{ id: 'tools', type: 'rectangle', x: 300, y: 0, label: 'Tools' }] });
    expect((await call(first, 'canvas_read')).text).toContain('[Tools]');
    expect((await call(later, 'canvas_open', { board: firstBoard })).text).toContain(`[${firstBoard}]`);
  });

  it('for loose wording it opens nothing and lists the closest boards and saved copies to pick by id', async () => {
    const maker = await task('make-a-board');
    const madeBoard = boardId((await call(maker, 'canvas_open', { title: 'Rate limiter design' })).text);
    await call(maker, 'canvas_draw', { elements: [{ id: 'bucket', type: 'rectangle', x: 0, y: 0, label: 'Token bucket' }] });
    const savedCopy = /\[([a-z0-9-]+)\]/.exec((await call(maker, 'canvas_save', { name: 'Limiter v1' })).text)![1]!;

    const later = await task('rate-limiter-follow-up');
    await call(later, 'canvas_open');
    const miss = await call(later, 'canvas_open', { board: 'the rate limiter' });
    expect(miss.result.isError).toBe(true);
    expect(miss.text).toMatch(new RegExp(`^No board called "the rate limiter" in any folder\\. Closest, open one by id: "Rate limiter design" \\[${madeBoard}\\] from make-a-board;`));
    expect(miss.text).toContain(`saved copy "Limiter v1" (load with saved:"${savedCopy}")`);
    expect((await call(later, 'canvas_read')).text).toMatch(/^Board this chat's board \(untitled/);
  });

  it('refuses to guess between same-titled boards of other folders, but prefers its own folder', async () => {
    for (const slug of ['alpha', 'beta']) {
      const chat = await task(slug);
      await call(chat, 'canvas_open', { title: 'How login works' });
      await call(chat, 'canvas_draw', { elements: [{ id: 'x', type: 'rectangle', x: 0, y: 0, label: `${slug} login` }] });
    }
    const outsider = await task('gamma');
    const several = await call(outsider, 'canvas_open', { board: 'How login works' });
    expect(several.result.isError).toBe(true);
    expect(several.text).toMatch(/^Several boards in other folders are called "How login works"; pass one id: \[[a-z0-9-]+\] from (alpha|beta); \[[a-z0-9-]+\] from (alpha|beta)\./);
    const beta = await task('beta');
    expect((await call(beta, 'canvas_open', { board: 'How login works' })).text).toContain('[beta login]');
  });

  it('canvas_search finds live boards of other folders by their text, next to saved copies', async () => {
    const maker = await task('search-source');
    const made = boardId((await call(maker, 'canvas_open', { title: 'Queue workers' })).text);
    await call(maker, 'canvas_draw', { elements: [{ id: 'k', type: 'text', x: 0, y: 0, text: 'Kafka consumer group' }] });
    await call(maker, 'canvas_save', { name: 'Workers snapshot' });
    const later = await task('search-later');
    const found = await call(later, 'canvas_search', { query: 'kafka' });
    expect(found.text).toMatch(new RegExp(`^1 live board matching "kafka", this workspace first \\(canvas_open \\{board:"<id>"\\} opens one\\):\\n- "Queue workers" \\[${made}\\] 1 el, changed \\d{4}-\\d\\d-\\d\\d, from search-source: "Kafka consumer group"\\n`));
    expect(found.text).toMatch(/\n1 saved board matching "kafka" \(canvas_open \{saved:"<id>"\} loads a copy into this chat's board\):\n- "Workers snapshot" \[/);
    expect((await call(later, 'canvas_search', { query: 'zebra unicorn' })).text).toBe('No boards or saved copies match "zebra unicorn".');
  });
});

describe('saved boards', () => {
  const savedId = (text: string): string => /as "[^"]+" \[([a-z0-9-]+)\]/.exec(text)![1]!;

  it('a later chat in another workspace finds a saved board and loads a frozen copy into its own board', async () => {
    const first = await connect();
    const firstBoard = boardId((await call(first, 'canvas_open', { title: 'Payments flow' })).text);
    await call(first, 'canvas_draw', { elements: [{ id: 'hook', type: 'rectangle', x: 0, y: 0, label: 'Stripe webhook' }] });
    const save = await call(first, 'canvas_save');
    expect(save.result.isError).toBeFalsy();
    expect(save.text).toMatch(/^Saved 2 elements as "Payments flow" \[payments-flow-[0-9a-f]{6}\]/);
    const id = savedId(save.text);
    await call(first, 'canvas_delete', { all: true });
    await first.close();

    const elsewhere = join(root, 'Later Space');
    mkdirSync(elsewhere, { recursive: true });
    const later = await connect({ cwd: elsewhere });
    const found = await call(later, 'canvas_search', { query: 'stripe' });
    expect(found.text).toMatch(/^1 saved board matching "stripe"/);
    expect(found.text).toContain(`- "Payments flow" [${id}] 2 el, saved `);
    expect(found.text).toContain('from Main Workspace: "Stripe webhook"');
    expect((await call(later, 'canvas_search', { query: 'nothing here' })).text).toBe('No boards or saved copies match "nothing here".');

    await call(later, 'canvas_draw', { elements: [{ id: 'mine', type: 'rectangle', x: 0, y: 0, label: 'Mine' }] });
    const refused = await call(later, 'canvas_open', { saved: id });
    expect(refused.result.isError).toBe(true);
    expect(refused.text).toMatch(/has 2 elements; loading "Payments flow" replaces them\. Pass fresh:true/);
    expect((await call(later, 'canvas_read')).text).toMatch(/^Board this chat's board \(untitled/);

    // Not the exact name or id, but the only board whose text matches.
    const loaded = await call(later, 'canvas_open', { saved: 'webhook', fresh: true });
    expect(loaded.result.isError).toBeFalsy();
    expect(loaded.text).toMatch(/^This chat's board: "Payments flow" \[later-space-[0-9a-f]{6}\]/);
    expect(loaded.text).toContain(`Loaded a copy of saved board "Payments flow" [${id}]`);
    expect(loaded.text).toContain('[Stripe webhook]');
    const read = await call(later, 'canvas_read');
    expect(read.text).toContain('[Stripe webhook]');
    expect(read.text).not.toContain('[Mine]');
    expect(boardId(loaded.text)).not.toBe(firstBoard);

    await call(later, 'canvas_draw', { elements: [{ id: 'more', type: 'ellipse', x: 300, y: 0, label: 'Retry queue' }] });
    expect((await call(later, 'canvas_search', { query: id })).text).toContain(`[${id}] 2 el,`);
  });

  it('explains what is missing: a name, content, a unique match', async () => {
    const chat = await connect();
    expect((await call(chat, 'canvas_save')).text).toBe('This board has no title yet: pass name.');
    expect((await call(chat, 'canvas_save', { name: 'Empty' })).text).toBe('The board is empty; draw something before saving it.');
    await call(chat, 'canvas_draw', { elements: [{ id: 'x', type: 'rectangle', x: 0, y: 0, label: 'X' }] });
    await call(chat, 'canvas_save', { name: 'Queue one' });
    await call(chat, 'canvas_save', { name: 'Queue two' });
    const several = await call(chat, 'canvas_open', { saved: 'queue' });
    expect(several.result.isError).toBe(true);
    expect(several.text).toMatch(/^"queue" matches several saved boards; pass one id: "Queue (one|two)"/);
    expect((await call(chat, 'canvas_open', { saved: 'zzz-none' })).text).toBe('No saved board matches "zzz-none". canvas_search lists them.');
    expect((await call(chat, 'canvas_open', { saved: 'queue one', board: 'own' })).text).toBe('Pass board or saved, not both.');
    const latest = await call(chat, 'canvas_search');
    expect(latest.text).toMatch(/\n\d+ saved boards \(canvas_open \{saved:"<id>"\} loads a copy into this chat's board\):\n- "Queue two" \[[a-z0-9-]+\] 2 el, saved \d{4}-\d\d-\d\d, this workspace\n/);
  });

  it('loads into the chat\'s own board even while it is looking at another chat\'s board', async () => {
    const owner = await connect();
    const ownerBoard = boardId((await call(owner, 'canvas_open', { title: 'Borrowed board' })).text);
    await call(owner, 'canvas_draw', { elements: [{ id: 'kept', type: 'rectangle', x: 0, y: 0, label: 'Kept' }] });
    await call(owner, 'canvas_save', { name: 'Loadable' });
    const chat = await connect();
    const own = boardId((await call(chat, 'canvas_open')).text);
    await call(chat, 'canvas_open', { board: 'Borrowed board' });
    const loaded = await call(chat, 'canvas_open', { saved: 'Loadable' });
    expect(loaded.result.isError).toBeFalsy();
    expect(boardId(loaded.text)).toBe(own);
    expect((await call(owner, 'canvas_read')).text).toMatch(new RegExp(`^Board "Borrowed board"`));
    expect(ownerBoard).not.toBe(own);
  });
});

describe('showing boards', () => {
  it('asks the panel host of this workspace to show the board and never hands the agent a URL', async () => {
    const client = await connect();
    await call(client, 'canvas_open', { open: false });
    const { port, token } = daemon();
    const host = new WebSocket(`ws://127.0.0.1:${port}/ws/host?token=${token}`);
    const shows: Array<{ reqId: string; canvasId: string }> = [];
    host.on('message', (m) => {
      const msg = JSON.parse(String(m));
      shows.push(msg);
      host.send(JSON.stringify({ t: 'shown', reqId: msg.reqId, ok: true }));
    });
    await new Promise((r) => host.once('open', r));
    host.send(JSON.stringify({ t: 'hello', folders: [workspace], focused: false }));
    await new Promise((r) => setTimeout(r, 100));
    const drawn = await call(client, 'canvas_draw', { elements: [{ id: 'x', type: 'rectangle', x: 0, y: 0, label: 'Shown' }] });
    host.close();
    expect(drawn.text).toContain('Shown to the human beside the chat.');
    expect(drawn.text).not.toMatch(/https?:\/\//);
    expect(shows).toHaveLength(1);
    expect(shows[0]!.canvasId).toBe(boardId((await call(client, 'canvas_open', { open: false })).text));
  });

  /** A panel host (editor window) that shows every board it is asked to. */
  async function panelHost(hello: { folders: string[]; hostId?: string; focused?: boolean }) {
    const { port, token } = daemon();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/host?token=${token}`);
    const shows: string[] = [];
    ws.on('message', (m) => {
      const msg = JSON.parse(String(m)) as { reqId: string; canvasId: string };
      shows.push(msg.canvasId);
      ws.send(JSON.stringify({ t: 'shown', reqId: msg.reqId, ok: true }));
    });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ t: 'hello', focused: false, ...hello }));
    await new Promise((r) => setTimeout(r, 100));
    return { shows, close: () => ws.close() };
  }

  it("shows each chat's first drawing only in the window that chat runs in, even when both windows show the same folder", async () => {
    // Desktop starts every chat's MCP server with its window's extension-host pid; the window's panel host says hello with it.
    const chatA = await connect({ env: { WINDSURF_EXT_HOST_PID: '45824', WHITEBOARD_OPEN: '' } });
    const chatB = await connect({ env: { WINDSURF_EXT_HOST_PID: '64248', WHITEBOARD_OPEN: '' } });
    const windowA = await panelHost({ folders: [workspace], hostId: '45824' });
    const windowB = await panelHost({ folders: [workspace], hostId: '64248', focused: true });
    try {
      const drawnB = await call(chatB, 'canvas_draw', { elements: [{ id: 'b', type: 'rectangle', x: 0, y: 0, label: 'B' }] });
      const drawnA = await call(chatA, 'canvas_draw', { elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, label: 'A' }] });
      expect(drawnA.text).toContain('Shown to the human beside the chat.');
      expect(drawnB.text).toContain('Shown to the human beside the chat.');
      const boardA = boardId((await call(chatA, 'canvas_open', { open: false })).text);
      const boardB = boardId((await call(chatB, 'canvas_open', { open: false })).text);
      expect(boardA).not.toBe(boardB);
      expect(windowA.shows).toEqual([boardA]);
      expect(windowB.shows).toEqual([boardB]);
    } finally {
      windowA.close();
      windowB.close();
    }
  });

  it('WHITEBOARD_HOST_ID names the window explicitly and wins over the editor variable', async () => {
    const chat = await connect({ env: { WINDSURF_EXT_HOST_PID: '45824', WHITEBOARD_HOST_ID: 'my-window', WHITEBOARD_OPEN: '' } });
    const editorWindow = await panelHost({ folders: [workspace], hostId: '45824', focused: true });
    const named = await panelHost({ folders: [], hostId: 'my-window' });
    try {
      await call(chat, 'canvas_draw', { elements: [{ id: 'n', type: 'rectangle', x: 0, y: 0 }] });
      expect(named.shows).toEqual([boardId((await call(chat, 'canvas_open', { open: false })).text)]);
      expect(editorWindow.shows).toEqual([]);
    } finally {
      editorWindow.close();
      named.close();
    }
  });

  it("a window id no panel announces (stale after Reload Window) falls back to a window of the chat's folder, never another folder", async () => {
    const chat = await connect({ env: { WINDSURF_EXT_HOST_PID: '45824', WHITEBOARD_OPEN: '' } });
    const elsewhere = await panelHost({ folders: [join(root, 'elsewhere')], hostId: '11111', focused: true });
    try {
      const { text } = await call(chat, 'canvas_draw', { elements: [{ id: 'o', type: 'rectangle', x: 0, y: 0 }] });
      expect(text).toContain('No whiteboard panel is connected');
      expect(elsewhere.shows).toEqual([]);
      const sameFolder = await panelHost({ folders: [workspace], hostId: '64248', focused: true });
      try {
        const opened = await call(chat, 'canvas_open');
        expect(opened.text).toContain('Shown to the human beside the chat.');
        expect(sameFolder.shows).toEqual([boardId(opened.text)]);
      } finally {
        sameFolder.close();
      }
    } finally {
      elsewhere.close();
    }
  });

  it.skipIf(process.platform === 'win32')('outside an editor every new CLI session opens its own fresh board in the browser on its first drawing', async () => {
    // A stand-in for the platform opener (`open` / `xdg-open`) records what would be opened.
    const bin = join(root, 'bin');
    const opened = join(root, 'opened.log');
    mkdirSync(bin, { recursive: true });
    for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(opened)}\n`, { mode: 0o755 });
    const cliSession = () =>
      connect({ env: { PATH: `${bin}${delimiter}${env.PATH}`, WHITEBOARD_OPEN: '' }, unset: ['VSCODE_PID', 'VSCODE_IPC_HOOK_CLI', 'CURSOR_TRACE_ID', 'TERM_PROGRAM'] });
    const sessions = [await cliSession(), await cliSession()];
    const boards: string[] = [];
    for (const [i, session] of sessions.entries()) {
      const { text } = await call(session, 'canvas_draw', { elements: [{ id: `s${i}`, type: 'rectangle', x: 0, y: 0, label: `Session ${i}` }] });
      expect(text).toMatch(/opened with (xdg-)?open/);
      const own = await call(session, 'canvas_open', { open: false });
      expect(own.text).toContain(`[Session ${i}]`);
      expect(own.text).not.toContain(`[Session ${1 - i}]`);
      boards.push(boardId(own.text));
    }
    expect(boards[0]).not.toBe(boards[1]);
    // The opener runs detached; wait for both launches to land.
    const read = () => (existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n') : []);
    for (let i = 0; i < 50 && read().length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    const urls = read();
    expect(urls.map((u) => /\/c\/([a-z0-9-]+)\/[0-9a-f]{64}\/$/.exec(u)?.[1]).sort()).toEqual([...boards].sort());
  });

  it.skipIf(process.platform === 'win32')('when the browser opener fails (e.g. inside a sandbox) it says so and hands over the link instead of claiming it opened', async () => {
    const bin = join(root, 'failing-bin');
    mkdirSync(bin, { recursive: true });
    for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const session = await connect({ env: { PATH: `${bin}${delimiter}${env.PATH}`, WHITEBOARD_OPEN: '' }, unset: ['VSCODE_PID', 'VSCODE_IPC_HOOK_CLI', 'CURSOR_TRACE_ID', 'TERM_PROGRAM'] });
    const drawn = await call(session, 'canvas_draw', { elements: [{ id: 'x', type: 'rectangle', x: 0, y: 0, label: 'X' }] });
    expect(drawn.text).not.toContain('opened with');
    expect(drawn.text).toMatch(/could not open .*exited with code 1.*\/c\/[a-z0-9-]+\/[0-9a-f]{64}\//s);
    const started = Date.now();
    const shot = await call(session, 'canvas_screenshot');
    expect(shot.result.isError).toBe(true);
    expect(shot.text).toMatch(/\/c\/[a-z0-9-]+\/[0-9a-f]{64}\//);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('inside an editor without a panel host it opens no external browser and hands over the link for the in-app browser, nothing else', async () => {
    const client = await connect({ env: { WINDSURF_EXT_HOST_PID: '1', WHITEBOARD_OPEN: '' } });
    const { text } = await call(client, 'canvas_open');
    expect(text).not.toContain('opened with');
    expect(text).not.toMatch(/install/i);
    expect(text).toMatch(/No whiteboard panel is connected in this editor\. Open the board in your in-app browser or preview tool \(not an external browser\) with this full URL, path included, as its target, even if the tool asks for host and port only; without the path the board won't load and the human sees a blank "not found" page: http:\/\/127\.0\.0\.1:\d+\/c\/[a-z0-9-]+\/[0-9a-f]{64}\/$/m);
  });
});

describe('chat apps (their own window, not a terminal)', () => {
  it('get the same tools as any client, and no resources', async () => {
    const app = await connect({ app: true });
    const { tools } = await app.listTools();
    expect(tools.every((t) => t._meta === undefined)).toBe(true);
    expect((await app.listResources()).resources).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('never open the system browser: the agent gets the link for its in-app browser', async () => {
    const bin = join(root, 'app-bin');
    const opened = join(root, 'app-opened.log');
    mkdirSync(bin, { recursive: true });
    for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(opened)}\n`, { mode: 0o755 });
    const client = await connect({ app: true, env: { WHITEBOARD_CHAT_ID: 'app-chat', PATH: `${bin}${delimiter}${env.PATH}`, WHITEBOARD_OPEN: '' }, unset: ['VSCODE_PID', 'VSCODE_IPC_HOOK_CLI', 'CURSOR_TRACE_ID', 'TERM_PROGRAM'] });
    const { text } = await call(client, 'canvas_open', { title: 'In an app' });
    expect(text).toMatch(/Open the board in your in-app browser or preview tool \(not an external browser\) with this full URL, path included, as its target, even if the tool asks for host and port only; without the path the board won't load and the human sees a blank "not found" page: http:\/\/127\.0\.0\.1:\d+\/c\/[a-z0-9-]+\/[0-9a-f]{64}\/$/m);
    expect(text).not.toContain('No whiteboard panel');
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(opened)).toBe(false);
  });

  it('still prefer an editor panel of their window when one is connected', async () => {
    const client = await connect({ app: true, env: { WHITEBOARD_CHAT_ID: 'app-panel', WINDSURF_EXT_HOST_PID: '77777' } });
    const { port, token } = daemon();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/host?token=${token}`);
    const shows: string[] = [];
    ws.on('message', (m) => {
      const msg = JSON.parse(String(m)) as { reqId: string; canvasId: string };
      shows.push(msg.canvasId);
      ws.send(JSON.stringify({ t: 'shown', reqId: msg.reqId, ok: true }));
    });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ t: 'hello', folders: [], focused: false, hostId: '77777' }));
    await new Promise((r) => setTimeout(r, 100));
    try {
      const opened = await call(client, 'canvas_open', { title: 'Panel first' });
      expect(opened.text).toContain('Shown to the human beside the chat.');
      expect(opened.text).not.toMatch(/\/c\//);
      expect(shows).toEqual([boardId(opened.text)]);
    } finally {
      ws.close();
    }
  });
});

describe('daemon start when the agent app connects', () => {
  const homes: string[] = [];
  const eperm = fileURLToPath(new URL('../fixtures/serve-listen-eperm.mjs', import.meta.url));
  const until = async (check: () => boolean, timeoutMs = 8000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition not met in time');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const isolated = async (extra: Record<string, string> = {}) => {
    const dir = join(root, `connect-${homes.length}`);
    homes.push(dir);
    return { WHITEBOARD_HOME: dir, WHITEBOARD_PORT: String(await freePort()), ...extra };
  };
  const readLog = (dir: string) => (existsSync(join(dir, 'daemon.log')) ? readFileSync(join(dir, 'daemon.log'), 'utf8') : '');

  afterAll(() => {
    for (const dir of homes) {
      try {
        process.kill((JSON.parse(readFileSync(join(dir, 'daemon.json'), 'utf8')) as { pid: number }).pid, 'SIGTERM');
      } catch {
        // never started or already gone
      }
    }
  });

  it('starts the daemon right after the handshake, before any tool call, so board links work again', async () => {
    const e = await isolated();
    await connect({ env: e });
    await until(() => existsSync(join(e.WHITEBOARD_HOME, 'daemon.json')));
    const { port, pid } = JSON.parse(readFileSync(join(e.WHITEBOARD_HOME, 'daemon.json'), 'utf8')) as { port: number; pid: number };
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({ ok: true, app: 'whiteboard-mcp', pid });
  });

  it('never makes the handshake or the tool list wait for a daemon that is slow to start', async () => {
    const hang = join(root, 'hang.mjs');
    writeFileSync(hang, 'setTimeout(() => {}, 4000);\n');
    const started = Date.now();
    const client = await connect({ env: await isolated({ WHITEBOARD_ENTRY: hang }) });
    expect((await client.listTools()).tools).toHaveLength(14);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('when the daemon may not start (a sandbox), the server keeps working and the first tool call says why', async () => {
    const e = await isolated({ WHITEBOARD_ENTRY: eperm });
    const client = await connect({ env: e });
    await until(() => readLog(e.WHITEBOARD_HOME).includes('listen failed'));
    expect((await client.listTools()).tools).toHaveLength(14);
    const { text, result } = await call(client, 'canvas_open', { title: 'Sandboxed' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/not permitted here, probably a sandbox/);
  });
});

describe('Send to agent (handoff to the session inbox)', () => {
  const until = async (check: () => boolean, timeoutMs = 8000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition not met in time');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  /** Stands in for Claude Code's session inbox: records each message written to it. */
  async function fakeInbox() {
    const { createServer: createUnixServer } = await import('node:net');
    const path = join(root, `inbox-${Math.random().toString(36).slice(2, 8)}.sock`);
    const messages: Array<{ auth: unknown; message: { content: string } }> = [];
    const server = createUnixServer((conn) => {
      let data = '';
      conn.on('data', (c) => (data += c.toString()));
      conn.on('end', () => {
        const [auth, message] = data.trim().split('\n').map((l) => JSON.parse(l));
        messages.push({ auth, message: message.message });
      });
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    return { path, messages, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  async function viewerOf(board: string) {
    const { port, token } = daemon();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?canvas=${board}&token=${token}`);
    const answers: Array<{ t: string; reqId?: string; ok?: boolean; result?: string }> = [];
    ws.on('message', (m) => answers.push(JSON.parse(String(m))));
    await new Promise((r) => ws.once('open', r));
    const handoff = async (msg: Record<string, unknown>) => {
      const reqId = Math.random().toString(36).slice(2);
      ws.send(JSON.stringify({ t: 'handoff', reqId, ids: [], ...msg }));
      await until(() => answers.some((a) => a.t === 'handoff' && a.reqId === reqId), 8000);
      return answers.find((a) => a.t === 'handoff' && a.reqId === reqId)!;
    };
    return { handoff, close: () => ws.close() };
  }

  it('wakes the session on the board through its inbox, describing the region', async () => {
    const inbox = await fakeInbox();
    const client = await connect({ env: { CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: 'tok-1', WHITEBOARD_CHAT_ID: 'handoff-1' } });
    const board = boardId((await call(client, 'canvas_open', { title: 'Handoff target', open: false })).text);
    await call(client, 'canvas_draw', { elements: [{ id: 'cache', type: 'rectangle', x: 100, y: 100, width: 160, height: 80, label: 'Cache' }] });
    const v = await viewerOf(board);
    // The session's link may still be connecting right after the handshake.
    let answer = await v.handoff({ region: { x: 50, y: 50, width: 300, height: 200 }, text: 'split this in two' });
    for (let i = 0; answer.result !== 'agent' && i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      inbox.messages.length = 0;
      answer = await v.handoff({ region: { x: 50, y: 50, width: 300, height: 200 }, text: 'split this in two' });
    }
    expect(answer).toMatchObject({ ok: true, result: 'agent' });
    await until(() => inbox.messages.length > 0);
    const [got] = inbox.messages;
    expect(got!.auth).toEqual({ type: 'auth', token: 'tok-1' });
    expect(got!.message.content).toContain(`the board "Handoff target" [${board}]`);
    expect(got!.message.content).toContain('Instruction: "split this in two"');
    expect(got!.message.content).toContain('Region (50,50) 300×200, 1 element touching it:');
    expect(got!.message.content).toContain('"cache" [Cache]');
    v.close();
    await inbox.close();
  });

  it('keeps the handoff as a note when the session has the inbox turned off or unreachable', async () => {
    for (const [chat, extra] of [
      ['handoff-off', { WHITEBOARD_HANDOFF: 'off', CLAUDE_CODE_MESSAGING_SOCKET: join(root, 'unused.sock'), CLAUDE_CODE_MESSAGING_TOKEN: 't' }],
      ['handoff-dead', { CLAUDE_CODE_MESSAGING_SOCKET: join(root, 'nobody-listens.sock'), CLAUDE_CODE_MESSAGING_TOKEN: 't' }],
    ] as const) {
      const client = await connect({ env: { WHITEBOARD_CHAT_ID: chat, ...extra } });
      const board = boardId((await call(client, 'canvas_open', { title: `Board ${chat}`, open: false })).text);
      await new Promise((r) => setTimeout(r, 300));
      const v = await viewerOf(board);
      expect(await v.handoff({ point: { x: 1, y: 2 }, text: 'hello' })).toMatchObject({ ok: true, result: 'note' });
      const read = await call(client, 'canvas_read');
      expect(read.text).toContain('Sent to agent · point (1,2): hello');
      v.close();
    }
  });
});

describe('region on canvas_read', () => {
  it('describes the elements touching the region, narrowed by ids, and says when it is empty', async () => {
    const client = await connect({ env: { WHITEBOARD_CHAT_ID: 'region-read' } });
    await call(client, 'canvas_open', { title: 'Regions', open: false });
    await call(client, 'canvas_draw', {
      elements: [
        { id: 'left', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, label: 'Left' },
        { id: 'right', type: 'rectangle', x: 400, y: 0, width: 100, height: 60, label: 'Right' },
      ],
    });
    const both = await call(client, 'canvas_read', { region: { x: 50, y: 10, width: 400, height: 20 } });
    expect(both.text).toMatch(/"left" \[Left\]/);
    expect(both.text).toMatch(/"right" \[Right\]/);
    const one = await call(client, 'canvas_read', { region: { x: -10, y: -10, width: 50, height: 50 } });
    expect(one.text).toMatch(/"left"/);
    expect(one.text).not.toMatch(/"right"/);
    const narrowed = await call(client, 'canvas_read', { region: { x: 50, y: 10, width: 400, height: 20 }, ids: ['right'] });
    expect(narrowed.text).not.toMatch(/"left"/);
    expect(narrowed.text).toMatch(/"right"/);
    expect((await call(client, 'canvas_read', { region: { x: 1000, y: 1000, width: 30, height: 30 } })).text).toContain('Region (1000,1000) 30×30 is empty.');
    const bad = await call(client, 'canvas_read', { region: { x: 0, y: 0, width: -1, height: 5 } });
    expect(bad.result.isError).toBe(true);
    expect(bad.text).toMatch(/positive/);
  });
});

describe('board preferences for the agent', () => {
  async function restJson(method: string, path: string, body?: unknown): Promise<any> {
    const { port, token } = daemon();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  }

  it('applies drawing preferences, tells the agent the rest, and asks before adding', async () => {
    const client = await connect({ env: { WHITEBOARD_CHAT_ID: 'prefs-1' } });
    const board = boardId((await call(client, 'canvas_open', { title: 'Prefs board', open: false })).text);

    // The agent must ask the human first.
    const unscoped = await call(client, 'canvas_preferences', { action: 'add', setting: 'font', value: 'normal' });
    expect(unscoped.result.isError).toBe(true);
    expect(unscoped.text).toMatch(/Ask the human whether this preference is for all boards or just this one/);

    const font = await call(client, 'canvas_preferences', { action: 'add', setting: 'font', value: 'normal', scope: 'all' });
    expect(font.text).toContain('Added [normal-font] for every board.');
    expect(font.text).toMatch(/\[normal-font\] ON {2}\(default on\) drawing font=normal: normal font/);
    await call(client, 'canvas_preferences', { action: 'add', setting: 'textAlign', value: 'left', scope: 'board' });
    await call(client, 'canvas_preferences', { action: 'add', setting: 'verticalAlign', value: 'top', scope: 'board' });
    const steps = await call(client, 'canvas_preferences', { action: 'add', text: 'Number every step', scope: 'board' });
    expect(steps.text).toMatch(/\[number-every-step\] ON {2}\(set on this board\)/);

    // Drawing preferences hold without the agent asking for them; its own values still win.
    await call(client, 'canvas_draw', { elements: [{ id: 'box', type: 'rectangle', x: 0, y: 0, width: 300, height: 120, label: 'Steps:\n  1. one' }, { id: 'hand', type: 'text', text: 'sketch', fontFamily: 'hand', x: 0, y: 300 }] });
    const snap = (await (await fetch(`http://127.0.0.1:${daemon().port}/api/canvases/${board}`, { headers: { Authorization: `Bearer ${daemon().token}` } })).json()) as { elements: any[] };
    const label = snap.elements.find((e) => e.containerId === 'box');
    expect([label.fontFamily, label.textAlign, label.verticalAlign, label.x, label.y]).toEqual([6, 'left', 'top', 5, 5]);
    expect(snap.elements.find((e) => e.id === 'hand').fontFamily).toBe(5);

    // canvas_open always shows them, with the reminder to ask about new ones.
    const reopened = await call(client, 'canvas_open', { open: false });
    expect(reopened.text).toContain('Board preferences (the human set these; canvas_preferences lists and changes them):');
    expect(reopened.text).toContain('- Number every step [number-every-step]');
    expect(reopened.text).toContain('ask whether it is for all boards or just this one');

    // Turned off for this board only, then by default.
    expect((await call(client, 'canvas_preferences', { action: 'set', id: 'number-every-step', active: false, scope: 'board' })).text).toContain('[number-every-step] is off for this board.');
    expect((await call(client, 'canvas_preferences', { action: 'set', id: 'normal-font', active: false, scope: 'all' })).text).toMatch(/\[normal-font\] off \(default off\)/);
    expect((await call(client, 'canvas_preferences', { action: 'set', id: 'number-every-step', scope: 'board' })).text).toContain('follows its default on this board again');
    const removed = (await call(client, 'canvas_preferences', { action: 'remove', id: 'number-every-step' })).text;
    expect(removed).toContain('Removed [number-every-step] from every board.');
    expect(removed).not.toContain('- [number-every-step]');
    for (const id of ['normal-font', 'left-aligned-text-and-shape', 'shape-labels-at-the-top']) await call(client, 'canvas_preferences', { action: 'remove', id });
  });

  it('tells a chat once when the human changes the preferences from the board', async () => {
    const client = await connect({ env: { WHITEBOARD_CHAT_ID: 'prefs-2' } });
    const board = boardId((await call(client, 'canvas_open', { title: 'Prefs notice', open: false })).text);
    await call(client, 'canvas_draw', { elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0 }] });
    // The human adds one in the viewer, for this board only.
    await restJson('POST', '/api/preferences', { text: 'Answer questions in chat', everywhere: false, board });
    const next = await call(client, 'canvas_draw', { elements: [{ id: 'b', type: 'rectangle', x: 300, y: 0 }] });
    expect(next.text).toContain('- Answer questions in chat [answer-questions-in-chat]');
    const after = await call(client, 'canvas_draw', { elements: [{ id: 'c', type: 'rectangle', x: 600, y: 0 }] });
    expect(after.text).not.toContain('Board preferences');
    await restJson('POST', `/api/canvases/${board}/preferences`, { id: 'answer-questions-in-chat', active: false });
    expect((await call(client, 'canvas_read')).text).toContain('Board preferences: none are on for this board now.');
    await restJson('DELETE', '/api/preferences/answer-questions-in-chat');
  });
});

describe('comment threads', () => {
  it('lists, reads and answers what the human asked, opens parked items, and exports them as markdown', async () => {
    const client = await connect({ env: { WHITEBOARD_CHAT_ID: 'threads-chat' } });
    const open = await call(client, 'canvas_open', { title: 'Step 3 threads' });
    const board = /\[([a-z0-9-]+)\]/.exec(open.text)![1]!;
    await call(client, 'canvas_draw', { elements: [{ id: 'mk', type: 'rectangle', x: 0, y: 0, label: 'meta-learning' }] });
    expect((await call(client, 'canvas_threads')).text).toMatch(/No threads on \[/);

    await rest(`/api/canvases/${board}/threads`, { text: 'how big is a batch, compared to an episode?', ids: ['mk'], actor: 'human' });
    const draw = await call(client, 'canvas_draw', { elements: [{ id: 'x', type: 'ellipse', x: 400, y: 0 }] });
    expect(draw.text).toContain("⚑ The human wrote in 1 thread you haven't read (t1): canvas_threads.");
    expect((await call(client, 'canvas_read')).text).toContain('1 comment thread waiting for you (t1): canvas_threads.');

    const list = await call(client, 'canvas_threads', { action: 'list' });
    expect(list.text).toMatch(/- t1 open · 1 new · "how big is a batch, compared to an episode\?"/);
    const read = await call(client, 'canvas_threads', { action: 'read', thread: 't1' });
    expect(read.text).toMatch(/Thread t1 .* open · 1 message\.\nPinned to 1 element:\n.*meta-learning[\s\S]*human: how big/);
    const after = await call(client, 'canvas_draw', { elements: [{ id: 'x', x: 420 }] });
    expect(after.text).not.toContain('thread');

    const reply = await call(client, 'canvas_threads', { action: 'reply', thread: 't1', text: '32 episodes per batch.' });
    expect(reply.text).toBe('Replied in t1 "how big is a batch, compared to an episode?": now answered. The human sees it on the board.');
    const parked = await call(client, 'canvas_threads', { action: 'open', text: 'P6: why the paths skirt the basin edge; resolve with a run at lr/2.', title: 'P6 basin edge', tags: ['P6', 'due: step 3'], ids: ['mk'] });
    expect(parked.text).toMatch(/^Opened t2 "P6 basin edge" \(working\)/);
    expect((await call(client, 'canvas_threads', { action: 'status', board, thread: `${board}/t2`, status: 'resolved' })).text).toContain('now resolved');
    const all = await call(client, 'canvas_threads', { all: true });
    expect(all.text).toMatch(/- t1 answered[\s\S]*- t2 resolved/);
    expect((await call(client, 'canvas_threads')).text).not.toContain('t2');

    const bad = await call(client, 'canvas_threads', { action: 'reply', thread: 't1' });
    expect(bad.result.isError).toBe(true);
    expect(bad.text).toBe('reply needs text.');
    expect((await call(client, 'canvas_threads', { action: 'read', thread: 't9' })).text).toMatch(/not found|no thread/);

    const md = await call(client, 'canvas_export', { path: 'out/threads.md' });
    expect(md.text).toMatch(/Wrote .*threads\.md \(2 threads\)/);
    const text = readFileSync(join(workspace, 'out', 'threads.md'), 'utf8');
    expect(text).toContain(`## ${board}/t2: P6 basin edge`);
    const ex = await call(client, 'canvas_export', { path: 'out/with-threads.excalidraw' });
    expect(ex.text).toContain('2 threads');
    expect(JSON.parse(readFileSync(join(workspace, 'out', 'with-threads.excalidraw'), 'utf8')).threads).toHaveLength(2);
  });
});
