import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '../helpers/cleanup.js';
import WebSocket from 'ws';
import { startDaemon, type Daemon, type DaemonOptions } from '../../src/canvas/daemon.js';
import type { ExElement, MediaEntry, ServerMessage } from '../../src/shared/protocol.js';
import { gif, mp4 } from '../helpers/media.js';

let root: string;
let frontendDir: string;
const daemons: Daemon[] = [];
const sockets: WebSocket[] = [];

function el(id: string, over: Partial<ExElement> = {}): ExElement {
  return { id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, isDeleted: false, updated: 1, ...over };
}

async function start(opts: Partial<DaemonOptions> = {}): Promise<Daemon> {
  // Hinted shows answer at once unless a test is about a fresh daemon's grace period for hosts.
  const d = await startDaemon({ port: 0, dir: join(root, 'state'), frontendDir, hostGraceMs: 0, ...opts });
  daemons.push(d);
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(10);
  }
}

function api(d: Daemon, path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = init.token === undefined ? d.token : init.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return fetch(`${d.url}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
  });
}

async function apiJson<T = any>(d: Daemon, path: string, init: Parameters<typeof api>[2] = {}): Promise<{ status: number; body: T }> {
  const res = await api(d, path, init);
  return { status: res.status, body: (await res.json()) as T };
}

/** Raw request so we control Host and an un-normalized path. */
function raw(d: Daemon, path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: d.port, path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

interface Viewer {
  ws: WebSocket;
  take<T extends ServerMessage['t']>(t: T, match?: (m: Extract<ServerMessage, { t: T }>) => boolean, timeoutMs?: number): Promise<Extract<ServerMessage, { t: T }>>;
  send(msg: unknown): void;
}

async function viewer(d: Daemon, canvas: string, opts: WebSocket.ClientOptions = {}): Promise<Viewer> {
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws?canvas=${canvas}&token=${d.token}`, opts);
  sockets.push(ws);
  const inbox: ServerMessage[] = [];
  const waiters = new Set<() => void>();
  ws.on('message', (data) => {
    inbox.push(JSON.parse(String(data)) as ServerMessage);
    for (const w of [...waiters]) w();
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    send: (msg) => ws.send(JSON.stringify(msg)),
    take: (t, match = () => true, timeoutMs = 2000) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const i = inbox.findIndex((m) => m.t === t && match(m as never));
          if (i < 0) return;
          waiters.delete(check);
          clearTimeout(timer);
          resolve(inbox.splice(i, 1)[0] as never);
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no ${t} message; inbox: ${JSON.stringify(inbox).slice(0, 500)}`));
        }, timeoutMs);
        waiters.add(check);
        check();
      }),
  };
}

function wsStatus(d: Daemon, query: string, opts: WebSocket.ClientOptions = {}): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws?${query}`, opts);
    sockets.push(ws);
    ws.once('open', () => resolve('open'));
    ws.once('error', (err) => resolve(err.message));
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'exl-daemon-'));
  frontendDir = join(root, 'frontend');
  mkdirSync(join(frontendDir, 'assets'), { recursive: true });
  mkdirSync(join(frontendDir, 'fonts'), { recursive: true });
  writeFileSync(join(frontendDir, 'index.html'), '<!doctype html><html><head><title>W</title></head><body><div id="root"></div></body></html>');
  writeFileSync(join(frontendDir, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(frontendDir, 'fonts', 'f.woff2'), 'woff');
  writeFileSync(join(root, 'secret.txt'), 'top secret');
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Promise.all(daemons.splice(0).map((d) => d.close()));
  removeTempDir(root);
});

describe('http security', () => {
  it('leaves /health open but requires the token on /api', async () => {
    const d = await start();
    const health = await apiJson(d, '/health', { token: null });
    expect(health).toEqual({ status: 200, body: { ok: true, app: 'whiteboard-mcp', version: expect.any(String), pid: process.pid } });
    expect((await api(d, '/api/canvases', { token: null })).status).toBe(401);
    expect((await api(d, '/api/canvases', { token: 'x'.repeat(64) })).status).toBe(401);
    expect((await api(d, '/api/canvases', { token: d.token.slice(1) })).status).toBe(401);
    expect((await api(d, '/api/canvases')).status).toBe(200);
    expect((await fetch(`${d.url}/api/canvases?token=${d.token}`)).status).toBe(200);
    expect((await fetch(`${d.url}/api/canvases?token=nope`)).status).toBe(401);
  });

  it('rejects foreign Host headers (DNS rebinding) and sends no CORS headers', async () => {
    const d = await start();
    expect((await raw(d, '/health', { Host: `evil.example:${d.port}` })).status).toBe(403);
    expect((await raw(d, `/api/canvases?token=${d.token}`, { Host: 'evil.example' })).status).toBe(403);
    // The hostname keeps other sites out; any port is fine (a tunnel may map another local port to us).
    for (const host of [`localhost.evil.example:${d.port}`, `127.0.0.1.evil.example:${d.port}`, `127.0.0.2:${d.port}`, `localhost:0`, `localhost:99999`, `localhost:${d.port}x`]) {
      expect((await raw(d, '/health', { Host: host })).status, host).toBe(403);
    }
    expect((await raw(d, '/health', { Host: `127.0.0.1:${d.port + 1}` })).status).toBe(200);
    expect((await raw(d, '/health', { Host: 'localhost' })).status).toBe(200);
    const ok = await raw(d, '/health', { Host: `localhost:${d.port}`, Origin: 'http://evil.example' });
    expect(ok.status).toBe(200);
    expect(Object.keys(ok.headers).filter((h) => h.startsWith('access-control'))).toEqual([]);
  });

  it('checks token, Host and Origin on WebSocket upgrades', async () => {
    const d = await start();
    expect(await wsStatus(d, `canvas=c1&token=${d.token}`, { origin: 'http://evil.example' })).toMatch(/403/);
    expect(await wsStatus(d, `canvas=c1&token=${d.token}`, { headers: { Host: `evil.example:${d.port}` } })).toMatch(/403/);
    expect(await wsStatus(d, `canvas=c1&token=${d.token}`, { headers: { Host: `127.0.0.1:${d.port + 7}` } })).toBe('open');
    expect(await wsStatus(d, 'canvas=c1&token=wrong')).toMatch(/401/);
    expect(await wsStatus(d, `canvas=Bad..Id&token=${d.token}`)).toMatch(/400/);
    expect(await wsStatus(d, `canvas=c1&token=${d.token}`, { origin: `http://localhost:${d.port}` })).toBe('open');
    expect(await wsStatus(d, `canvas=c1&token=${d.token}`)).toBe('open');
  });

  it('accepts viewers behind a loopback proxy on another port, still rejecting lookalike origins', async () => {
    const d = await start();
    const query = `canvas=c1&token=${d.token}`;
    for (const origin of [`http://127.0.0.1:${d.port + 1}`, `http://localhost:${d.port + 1}`, 'http://localhost']) {
      expect(await wsStatus(d, query, { origin })).toBe('open');
    }
    for (const origin of [`http://127.0.0.1.evil.example:${d.port}`, `http://localhost.evil.example`, `https://evil.example/http://127.0.0.1:${d.port}`, `http://user@127.0.0.1:${d.port}`, `http://127.0.0.1:${d.port}/x`, `https://127.0.0.1:${d.port}`, `ws://127.0.0.1:${d.port}`, 'null', 'http://127.0.0.2']) {
      expect(await wsStatus(d, query, { origin })).toMatch(/403/);
    }
    expect(await wsStatus(d, 'canvas=c1&token=wrong', { origin: `http://127.0.0.1:${d.port + 1}` })).toMatch(/401/);
  });
});

describe('rest api', () => {
  it('creates, lists, snapshots, records changes and deletes canvases', async () => {
    const d = await start();
    expect(await apiJson(d, '/api/canvases/demo', { method: 'PUT', body: { title: 'Demo' } })).toMatchObject({ status: 200, body: { id: 'demo', title: 'Demo', elementCount: 0 } });
    expect(await apiJson(d, '/api/canvases/demo/elements', { body: { elements: [el('a'), el('b')] } })).toEqual({ status: 200, body: { rev: 1, applied: ['a', 'b'], stale: [] } });
    expect((await apiJson(d, '/api/canvases/demo/elements', { body: { elements: [el('a')] } })).body).toEqual({ rev: 1, applied: [], stale: ['a'] });
    expect((await apiJson(d, '/api/canvases/demo/notes', { body: { text: 'hi' } })).body).toMatchObject({ text: 'hi', rev: 2 });
    expect((await apiJson(d, '/api/canvases/demo/changes?since=0')).body).toMatchObject({ rev: 2, full: false, changes: [{ id: 'a', kind: 'created', actor: 'agent' }, { id: 'b' }], notes: [{ text: 'hi' }] });
    expect((await apiJson(d, '/api/canvases')).body).toEqual([{ id: 'demo', title: 'Demo', elementCount: 2, updatedAt: expect.any(Number), viewers: 0 }]);
    expect((await apiJson(d, '/api/canvases/demo/clear', { body: {} })).body).toEqual({ rev: 3, applied: ['a', 'b'], stale: [] });
    expect((await apiJson(d, '/api/canvases/demo')).body).toMatchObject({ id: 'demo', rev: 3, elements: [], viewers: 0 });
    expect((await api(d, '/api/canvases/demo', { method: 'DELETE' })).status).toBe(200);
    expect((await api(d, '/api/canvases/demo')).status).toBe(404);
    expect((await api(d, '/api/canvases/demo', { method: 'DELETE' })).status).toBe(404);
  });

  it('serves a nested board preview relative to a viewer page, with the token, without creating boards', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/child', { method: 'PUT', body: { title: 'Child' } });
    await apiJson(d, '/api/canvases/child/elements', { body: { elements: [el('a')] } });
    const peek = await raw(d, `/c/parent/${d.token}/peek/child`, { host: `127.0.0.1:${d.port}` });
    expect(peek.status).toBe(200);
    expect(JSON.parse(peek.body)).toMatchObject({ id: 'child', title: 'Child', rev: 1, exists: true, elements: [{ id: 'a' }], files: {} });
    const same = JSON.parse((await raw(d, `/c/parent/${d.token}/peek/child?rev=1`, { host: `127.0.0.1:${d.port}` })).body);
    expect(same).toEqual({ id: 'child', title: 'Child', rev: 1, exists: true });
    expect(JSON.parse((await raw(d, `/c/parent/${d.token}/peek/nope`, { host: `127.0.0.1:${d.port}` })).body)).toMatchObject({ id: 'nope', exists: false });
    expect((await apiJson(d, '/api/canvases')).body.map((c: { id: string }) => c.id)).toEqual(['child']);
    expect((await raw(d, `/c/parent/wrong/peek/child`, { host: `127.0.0.1:${d.port}` })).status).toBe(401);
    expect((await raw(d, `/c/parent/${d.token}/peek/Bad%20Id`, { host: `127.0.0.1:${d.port}` })).status).toBe(400);
  });

  it('lets a viewer nest a new or existing board and list boards', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/parent', { method: 'PUT', body: { title: 'Parent', workspace: '/w' } });
    await apiJson(d, '/api/canvases/old', { method: 'PUT', body: { title: 'Old' } });
    const v = await viewer(d, 'parent');
    v.send({ t: 'nest', reqId: 'r1', title: 'Deep dive' });
    expect(await v.take('nested', (m) => m.reqId === 'r1')).toMatchObject({ ok: true, board: { id: 'deep-dive', title: 'Deep dive', workspace: '/w' } });
    v.send({ t: 'nest', reqId: 'r2', title: 'Deep dive' });
    expect(await v.take('nested', (m) => m.reqId === 'r2')).toMatchObject({ ok: true, board: { id: 'deep-dive-2' } });
    v.send({ t: 'nest', reqId: 'r3', board: 'old' });
    expect(await v.take('nested', (m) => m.reqId === 'r3')).toMatchObject({ ok: true, board: { id: 'old', title: 'Old' } });
    v.send({ t: 'nest', reqId: 'r4', board: 'parent' });
    expect(await v.take('nested', (m) => m.reqId === 'r4')).toMatchObject({ ok: false, error: 'a board cannot contain itself' });
    v.send({ t: 'nest', reqId: 'r5', board: 'missing' });
    expect(await v.take('nested', (m) => m.reqId === 'r5')).toMatchObject({ ok: false, error: 'no such board' });
    v.send({ t: 'nest', reqId: 'r6', title: '  ' });
    expect(await v.take('nested', (m) => m.reqId === 'r6')).toMatchObject({ ok: false });
    v.send({ t: 'boards', reqId: 'r7' });
    const list = await v.take('boards', (m) => m.reqId === 'r7');
    expect(list.boards.map((b) => b.id).sort()).toEqual(['deep-dive', 'deep-dive-2', 'old', 'parent']);
  });

  it('registers media inside a workspace and streams it to viewer pages with Range, ETag and the token', async () => {
    const d = await start();
    const ws = join(root, 'ws');
    mkdirSync(ws);
    const bytes = mp4({ mdatBytes: 50_000 });
    writeFileSync(join(ws, 'run.mp4'), bytes);
    const reg = await apiJson<MediaEntry>(d, '/api/media', { body: { path: join(ws, 'run.mp4'), workspace: ws } });
    expect(reg.status).toBe(200);
    expect(reg.body).toMatchObject({ mimeType: 'video/mp4', bytes: bytes.length, width: 1050, height: 630, durationMs: 4100 });
    const url = `${d.url}/c/any-board/${d.token}/media/${reg.body.id}`;

    const whole = await fetch(url);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);

    const part = await fetch(url, { headers: { Range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 100-199/${bytes.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200))).toBe(true);
    const tail = await fetch(url, { headers: { Range: 'bytes=-10' } });
    expect(Buffer.from(await tail.arrayBuffer()).equals(bytes.subarray(-10))).toBe(true);
    const past = await fetch(url, { headers: { Range: `bytes=${bytes.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe(`bytes */${bytes.length}`);

    const etag = whole.headers.get('etag')!;
    expect((await fetch(url, { headers: { 'If-None-Match': etag } })).status).toBe(304);
    // A changed file: the stale If-Range gets the whole new file.
    const changed = mp4({ mdatBytes: 60_000 });
    writeFileSync(join(ws, 'run.mp4'), changed);
    const fresh = await fetch(url, { headers: { Range: 'bytes=0-9', 'If-Range': etag } });
    expect(fresh.status).toBe(200);
    expect(Number(fresh.headers.get('content-length'))).toBe(changed.length);
    await fresh.arrayBuffer();
    const head = await fetch(url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(Number(head.headers.get('content-length'))).toBe(changed.length);

    expect((await fetch(`${d.url}/c/any-board/wrong/media/${reg.body.id}`)).status).toBe(401);
    expect((await fetch(`${d.url}/c/any-board/${d.token}/media/0000000000000000.mp4`)).status).toBe(404);
    expect((await fetch(`${d.url}/c/any-board/${d.token}/media/..%2F..%2Fsecret.txt`)).status).toBe(400);
    expect((await api(d, '/api/media', { body: { path: join(ws, 'run.mp4'), workspace: ws }, token: null })).status).toBe(401);
    expect((await api(d, '/api/media')).status).toBe(405);
  });

  it('refuses to register files outside the workspace or not video, and stops serving swapped files', async () => {
    const d = await start();
    const ws = join(root, 'ws');
    mkdirSync(ws);
    writeFileSync(join(root, 'outside.mp4'), mp4());
    writeFileSync(join(ws, 'notes.txt'), 'hello');
    const reg = (path: string) => apiJson(d, '/api/media', { body: { path, workspace: ws } });
    expect(await reg(join(root, 'outside.mp4'))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/outside the workspace/) } });
    expect(await reg(join(ws, 'notes.txt'))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not an MP4, WebM or GIF/) } });
    expect(await reg(join(ws, 'missing.gif'))).toMatchObject({ status: 400 });
    expect(await reg(join(root, 'secret.txt'))).toMatchObject({ status: 400 });

    writeFileSync(join(ws, 'anim.gif'), gif());
    const { body } = await reg(join(ws, 'anim.gif'));
    const url = `${d.url}/c/b/${d.token}/media/${(body as MediaEntry).id}`;
    expect((await fetch(url)).headers.get('content-type')).toBe('image/gif');
    unlinkSync(join(ws, 'anim.gif'));
    symlinkSync(join(root, 'secret.txt'), join(ws, 'anim.gif'));
    expect((await fetch(url)).status).toBe(404);
  });

  it('maps bad input to 400/404/405 with an error body', async () => {
    const d = await start();
    expect(await apiJson(d, '/api/canvases/c1/elements', { body: '{nope' })).toEqual({ status: 400, body: { error: 'invalid_json' } });
    expect((await apiJson(d, '/api/canvases/c1/elements', { body: { elements: [{ id: 'a' }] } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/elements', { body: { elements: [el('a')], actor: 'robot' } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/Bad_Id/elements', { body: { elements: [] } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/missing')).status).toBe(404);
    expect((await apiJson(d, '/api/canvases/missing/changes?since=0')).status).toBe(404);
    expect((await apiJson(d, '/api/canvases/missing/notes', { body: { text: 'x' } })).status).toBe(404);
    await api(d, '/api/canvases/c1', { method: 'PUT', body: {} });
    expect((await apiJson(d, '/api/canvases/c1/changes?since=abc')).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/notes', { body: { text: '  ' } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/elements')).status).toBe(405);
    expect((await apiJson(d, '/api/canvases', { method: 'POST', body: {} })).status).toBe(405);
    expect((await apiJson(d, '/api/canvases/c1/request', { body: { type: 'hack' } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/nope')).status).toBe(404);
  });

  it('does not create a canvas for a rejected apply', async () => {
    const d = await start();
    expect((await apiJson(d, '/api/canvases/ghost/elements', { body: { elements: [{ id: 'a' }] } })).status).toBe(400);
    expect((await api(d, '/api/canvases/ghost')).status).toBe(404);
    expect((await apiJson(d, '/api/canvases')).body).toEqual([]);
  });

  it('answers 413 for bodies over 30MB, with or without Content-Length', async () => {
    const d = await start();
    const big = 'x'.repeat(31 * 1024 * 1024);
    expect((await api(d, '/api/canvases/c1/elements', { body: big })).status).toBe(413);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: d.port, path: '/api/canvases/c1/elements', method: 'POST', headers: { Authorization: `Bearer ${d.token}`, 'Transfer-Encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('error', reject);
      const chunk = Buffer.alloc(1024 * 1024, 120);
      let sent = 0;
      const pump = () => {
        while (sent < 40 && req.write(chunk)) sent++;
        if (sent < 40) req.once('drain', () => (sent++, pump()));
        else req.end();
      };
      pump();
    }).catch(() => -1);
    expect(status).toBe(413);
    expect((await api(d, '/api/canvases/c1')).status).toBe(404);
  });
});

describe('saved boards', () => {
  const W = '/work/alpha';
  const label = (id: string, text: string) => el(id, { type: 'text', text });

  async function board(d: Daemon, id: string, meta: Record<string, string>, elements: ExElement[]) {
    await api(d, `/api/canvases/${id}`, { method: 'PUT', body: meta });
    await api(d, `/api/canvases/${id}/elements`, { body: { elements } });
  }

  it('saves a frozen copy, finds it, loads it into another board (broadcast to its viewers) and deletes it', async () => {
    const d = await start();
    await board(d, 'src', { title: 'Auth flow', workspace: W, chat: 'c1' }, [el('a', { version: 3 }), label('t', 'JWT issued by login')]);
    const { status, body: saved } = await apiJson(d, '/api/canvases/src/save', { body: {} });
    expect(status).toBe(200);
    expect(saved).toEqual({ id: expect.stringMatching(/^auth-flow-[0-9a-f]{6}$/), name: 'Auth flow', savedAt: expect.any(Number), elementCount: 2, source: 'src', workspace: W });
    await api(d, '/api/canvases/src/clear', { body: {} });
    expect((await apiJson(d, `/api/saved/${saved.id}`)).body.elements.map((e: ExElement) => e.id)).toEqual(['a', 't']);

    expect((await apiJson(d, `/api/saved?q=${encodeURIComponent('jwt LOGIN')}`)).body).toEqual([{ ...saved, snippet: 'JWT issued by login' }]);
    expect((await apiJson(d, '/api/saved?q=nothing')).body).toEqual([]);

    await board(d, 'dst', {}, [el('old'), el('a', { version: 50 })]);
    const v = await viewer(d, 'dst');
    await v.take('snapshot');
    const loaded = await apiJson(d, '/api/canvases/dst/load', { body: { saved: saved.id } });
    expect(loaded.status).toBe(200);
    expect(loaded.body.applied.sort()).toEqual(['a', 'old', 't']);
    const msg = await v.take('elements');
    expect(msg).toMatchObject({ actor: 'agent', rev: loaded.body.rev });
    expect(msg.elements.map((e) => [e.id, e.isDeleted]).sort()).toEqual([['a', false], ['old', true], ['t', false]]);
    expect((await apiJson(d, '/api/canvases/dst')).body.elements.map((e: ExElement) => e.id).sort()).toEqual(['a', 't']);
    expect((await apiJson(d, '/api/canvases/dst')).body.elements.find((e: ExElement) => e.id === 'a').version).toBe(51);

    expect((await api(d, `/api/saved/${saved.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await api(d, `/api/saved/${saved.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await api(d, `/api/saved/${saved.id}`)).status).toBe(404);
    expect((await apiJson(d, '/api/saved')).body).toEqual([]);
  });

  it('ranks the given workspace first and a new daemon finds earlier saves', async () => {
    const d = await start();
    await board(d, 'b1', { title: 'Cache', workspace: W }, [label('t', 'auth tokens')]);
    await board(d, 'b2', { title: 'Auth', workspace: '/work/beta' }, []);
    await api(d, '/api/canvases/b1/save', { body: {} });
    await api(d, '/api/canvases/b2/save', { body: { name: 'Auth overview' } });
    const names = async (dd: Daemon, query: string) => ((await apiJson(dd, `/api/saved?${query}`)).body as Array<{ name: string }>).map((s) => s.name);
    expect(await names(d, `q=auth&workspace=${encodeURIComponent(W)}`)).toEqual(['Cache', 'Auth overview']);
    expect(await names(d, 'q=auth')).toEqual(['Auth overview', 'Cache']);
    expect(await names(d, 'limit=1')).toHaveLength(1);
    await d.close();
    daemons.splice(daemons.indexOf(d), 1);
    expect(await names(await start(), 'q=tokens')).toEqual(['Cache']);
  });

  it('maps bad input to 400/401/404/405', async () => {
    const d = await start();
    expect((await api(d, '/api/saved', { token: null })).status).toBe(401);
    expect((await api(d, '/api/canvases/missing/save', { body: {} })).status).toBe(404);
    await board(d, 'c1', {}, [el('a')]);
    expect((await apiJson(d, '/api/canvases/c1/save', { body: { name: '  ' } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/save', { body: { name: 7 } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/load', { body: {} })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/c1/load', { body: { saved: 'nope' } })).status).toBe(404);
    expect((await apiJson(d, '/api/canvases/missing/load', { body: { saved: 'nope' } })).status).toBe(404);
    expect((await apiJson(d, '/api/canvases/c1/save')).status).toBe(405);
    expect((await apiJson(d, '/api/saved', { method: 'POST', body: {} })).status).toBe(405);
    expect((await apiJson(d, '/api/saved/x', { method: 'PUT', body: {} })).status).toBe(405);
    expect((await apiJson(d, '/api/saved/a/b')).status).toBe(404);
    for (const limit of ['0', '51', '1.5', 'x']) expect((await apiJson(d, `/api/saved?limit=${limit}`)).status).toBe(400);
  });

  it('searches live boards of every folder, this workspace first, and requires the token', async () => {
    const d = await start();
    await board(d, 'b1', { title: 'Cache', workspace: W }, [label('t', 'auth tokens')]);
    await board(d, 'b2', { title: 'Auth', workspace: '/work/beta' }, [el('a')]);
    await board(d, 'b3', { title: 'Auth empty', workspace: W }, []);
    const ids = async (query: string) => ((await apiJson(d, `/api/search?${query}`)).body as Array<{ id: string }>).map((s) => s.id);
    expect(await ids(`q=auth&workspace=${encodeURIComponent(W)}`)).toEqual(['b1', 'b2']);
    expect(await ids('q=auth')).toEqual(['b2', 'b1']);
    expect((await apiJson(d, '/api/search?q=tokens')).body).toEqual([expect.objectContaining({ id: 'b1', title: 'Cache', workspace: W, snippet: 'auth tokens' })]);
    expect(await ids('limit=1')).toHaveLength(1);
    expect((await api(d, '/api/search', { token: null })).status).toBe(401);
    expect((await apiJson(d, '/api/search', { method: 'POST', body: {} })).status).toBe(405);
    for (const limit of ['0', '51', 'x']) expect((await apiJson(d, `/api/search?limit=${limit}`)).status).toBe(400);
  });

  it('a viewer saves its board over the socket and gets the result back', async () => {
    const d = await start();
    await board(d, 'c1', { title: 'Sketch', workspace: W }, []);
    const v = await viewer(d, 'c1');
    await v.take('snapshot');
    v.send({ t: 'elements', elements: [label('t', 'drawn by the human')] });
    v.send({ t: 'save' });
    expect(await v.take('saved')).toMatchObject({ ok: true, saved: { name: 'Sketch', elementCount: 1, source: 'c1', workspace: W } });
    v.send({ t: 'save', name: 'Human sketch' });
    expect(await v.take('saved')).toMatchObject({ ok: true, saved: { name: 'Human sketch' } });
    v.send({ t: 'save', name: '' });
    expect(await v.take('saved')).toEqual({ t: 'saved', ok: false, error: 'name must be a non-empty string' });
    expect((await apiJson(d, '/api/saved?q=human')).body.map((s: { name: string }) => s.name)).toEqual(['Human sketch', 'Sketch']);
  });
});

describe('viewer prefs', () => {
  it('sends the saved prefs on connect, passes a change to viewers of every board and keeps it across restarts', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    expect(await a.take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'system' } });
    const b = await viewer(d, 'c2');
    await b.take('prefs');
    a.send({ t: 'prefs', prefs: { theme: 'dark' } });
    expect(await b.take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'dark' } });
    await expect(a.take('prefs', undefined, 200)).rejects.toThrow(/no prefs message/);
    expect(JSON.parse(readFileSync(join(root, 'state', 'prefs.json'), 'utf8'))).toEqual({ theme: 'dark' });
    a.send({ t: 'prefs', prefs: { theme: 'light' } });
    expect(await b.take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'light' } });

    await d.close();
    const again = await start();
    expect(await (await viewer(again, 'c3')).take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'light' } });
  });

  it('rejects invalid prefs without changing them, and starts from the defaults when the file is unreadable', async () => {
    mkdirSync(join(root, 'state'), { recursive: true });
    writeFileSync(join(root, 'state', 'prefs.json'), '{not json');
    const d = await start();
    const a = await viewer(d, 'c1');
    expect(await a.take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'system' } });
    for (const prefs of [{ theme: 'blue' }, { theme: 1 }, {}, null, 'dark']) {
      a.send({ t: 'prefs', prefs });
      expect((await a.take('error')).message).toBe('prefs.theme must be one of light, dark, system');
    }
    expect(await (await viewer(d, 'c2')).take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'system' } });
    writeFileSync(join(root, 'state', 'prefs.json'), JSON.stringify({ theme: 'purple' }));
    await d.close();
    expect(await (await viewer(await start(), 'c1')).take('prefs')).toEqual({ t: 'prefs', prefs: { theme: 'system' } });
  });
});

describe('static frontend', () => {
  it('serves the viewer shell and assets with the right headers', async () => {
    const d = await start();
    const page = await fetch(`${d.url}/c/anything/${d.token}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).toContain('id="root"');
    const js = await fetch(`${d.url}/assets/app.js`);
    expect(js.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect((await fetch(`${d.url}/fonts/f.woff2`)).headers.get('content-type')).toBe('font/woff2');
    expect((await fetch(`${d.url}/fonts/f.woff2`)).headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${d.url}/assets/missing.js`)).status).toBe(404);
    const types: Record<string, string> = { 'a.css': 'text/css', 'a.svg': 'image/svg+xml', 'a.png': 'image/png', 'a.json': 'application/json', 'a.wasm': 'application/wasm', 'a.ttf': 'font/ttf', 'a.html': 'text/html' };
    for (const name of Object.keys(types)) writeFileSync(join(frontendDir, 'assets', name), 'x');
    for (const [name, type] of Object.entries(types)) expect((await fetch(`${d.url}/assets/${name}`)).headers.get('content-type')?.startsWith(type), name).toBe(true);
    const head = await fetch(`${d.url}/assets/app.js`, { method: 'HEAD' });
    expect([head.status, await head.text()]).toEqual([200, '']);
    expect((await fetch(`${d.url}/assets/app.js`, { method: 'POST' })).status).toBe(405);
  });

  it('serves the viewer, its assets and its socket under a self-contained /c/<id>/<token>/ path', async () => {
    const d = await start();
    const base = `${d.url}/c/c1/${d.token}/`;
    const page = await fetch(base);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    // The board, and (a valid link) the daemon's own socket address for when a proxy in front of the page is gone.
    const html = `<!doctype html><html><head><meta name="whiteboard-canvas" content="c1"><meta name="whiteboard-direct" content="ws://127.0.0.1:${d.port}/c/c1/${d.token}/ws"><title>W</title></head><body><div id="root"></div></body></html>`;
    expect(await page.text()).toBe(html);
    expect(Number(page.headers.get('content-length'))).toBe(Buffer.byteLength(html));
    // Through a tunnel from another local port, our own address may be another daemon there: no fallback to it.
    const tunnelled = await raw(d, `/c/c1/${d.token}/`, { Host: `127.0.0.1:${d.port + 1}` });
    expect(tunnelled.status).toBe(200);
    expect(tunnelled.body).toContain('<meta name="whiteboard-canvas" content="c1">');
    expect(tunnelled.body).not.toContain('whiteboard-direct');
    // A wrong token gets the page (its socket is refused) but never a socket address built from that token.
    const forged = await fetch(`${d.url}/c/c1/${'f'.repeat(64)}/`);
    expect(forged.status).toBe(200);
    expect(await forged.text()).toBe('<!doctype html><html><head><meta name="whiteboard-canvas" content="c1"><title>W</title></head><body><div id="root"></div></body></html>');
    expect(await (await fetch(`${d.url}/c/c1/%22%3E%3Cscript%3E/`)).text()).not.toContain('<script>');
    expect((await fetch(`${base}?embed=1&theme=dark`)).status).toBe(200);
    const js = await fetch(`${base}assets/app.js`);
    expect([js.status, js.headers.get('cache-control'), await js.text()]).toEqual([200, 'public, max-age=31536000, immutable', 'console.log(1)']);
    expect((await fetch(`${base}fonts/f.woff2`)).headers.get('content-type')).toBe('font/woff2');
    expect((await fetch(`${base}assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${d.url}/c/Bad..Id/${d.token}/`)).status).toBe(404);
    const v = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${d.port}/c/c1/${d.token}/ws`, { origin: `http://127.0.0.1:${d.port + 1}` });
      sockets.push(ws);
      ws.once('message', (data) => resolve((JSON.parse(String(data)) as ServerMessage).t));
      ws.once('error', (err) => resolve(err.message));
    });
    expect(v).toBe('snapshot');
    expect(d.stats().viewers).toBe(1);
  });

  it('checks the token, canvas id and Origin of viewer-path sockets', async () => {
    const d = await start();
    const status = (path: string, opts: WebSocket.ClientOptions = {}) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${d.port}${path}`, opts);
        sockets.push(ws);
        ws.once('open', () => resolve('open'));
        ws.once('error', (err) => resolve(err.message));
      });
    expect(await status('/c/c1/wrong/ws')).toMatch(/401/);
    expect(await status(`/c/c1/${d.token}x/ws`)).toMatch(/401/);
    expect(await status(`/c/Bad..Id/${d.token}/ws`)).toMatch(/400/);
    expect(await status(`/c/c1/${d.token}/other`)).toMatch(/404/);
    expect(await status(`/c/c1/${d.token}/ws`, { origin: 'http://evil.example' })).toMatch(/403/);
    expect(await status(`/c/c1/${d.token}/ws`, { headers: { Host: `evil.example:${d.port}` } })).toMatch(/403/);
    expect(await status(`/c/c1/${d.token}/ws`)).toBe('open');
  });

  it('redirects old /c/<id>?token= links to the self-contained path, keeping the other parameters', async () => {
    const d = await start();
    const old = await fetch(`${d.url}/c/c1?token=${d.token}&embed=1&theme=dark`, { redirect: 'manual' });
    expect(old.status).toBe(302);
    expect(old.headers.get('location')).toBe(`c1/${d.token}/?embed=1&theme=dark`);
    const slash = await fetch(`${d.url}/c/c1/?token=${d.token}`, { redirect: 'manual' });
    expect([slash.status, slash.headers.get('location')]).toEqual([302, `${d.token}/`]);
    const followed = await fetch(`${d.url}/c/c1?token=${d.token}`);
    expect([followed.status, followed.url]).toEqual([200, `${d.url}/c/c1/${d.token}/`]);
    const bare = await fetch(`${d.url}/c/c1`);
    expect([bare.status, await bare.text()]).toEqual([401, 'This board link has no token. Open the board from your agent.']);
  });

  it('tells whoever opens the bare root (a preview given host and port only) to open the full board link, without leaking the token', async () => {
    const d = await start();
    const root = await fetch(`${d.url}/`);
    const body = await root.text();
    expect(root.status).toBe(404);
    expect(body).toBe(`This is the Whiteboard MCP server, not a board. Open the full board link the agent's tool gave, path included: http://127.0.0.1:${d.port}/c/<board>/<token>/`);
    expect(body).not.toContain(d.token);
  });

  it('blocks path traversal', async () => {
    const d = await start();
    for (const path of ['/../secret.txt', '/assets/..%2f..%2fsecret.txt', '/%2e%2e/secret.txt', '/assets/%2e%2e%2f%2e%2e%2fsecret.txt', '/..%5csecret.txt', '/assets/%00.js', `/c/c1/tok/..%2f..%2f..%2fsecret.txt`, `/c/c1/tok/assets/..%2f..%2f..%2fsecret.txt`, '/c/c1/tok/%2e%2e/%2e%2e/secret.txt']) {
      const res = await raw(d, path, { Host: `127.0.0.1:${d.port}` });
      expect(res.status, path).not.toBe(200);
      expect(res.body).not.toContain('top secret');
    }
  });

  it('answers 503 when the frontend is not built', async () => {
    const d = await start({ frontendDir: join(root, 'nowhere') });
    const res = await fetch(`${d.url}/c/x/${d.token}/`);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('frontend not built');
  });
});

describe('websocket hub', () => {
  it('sends a snapshot on connect and broadcasts viewer counts', async () => {
    const d = await start();
    await api(d, '/api/canvases/c1/elements', { body: { elements: [el('a'), el('gone', { isDeleted: true })] } });
    const a = await viewer(d, 'c1');
    const snap = await a.take('snapshot');
    expect(snap.canvas).toMatchObject({ id: 'c1', rev: 1, viewers: 1 });
    expect(snap.canvas.elements.map((e) => e.id)).toEqual(['a']);
    await a.take('viewers', (m) => m.count === 1);
    const b = await viewer(d, 'c1');
    await a.take('viewers', (m) => m.count === 2);
    expect((await b.take('snapshot')).canvas.viewers).toBe(2);
    b.ws.close();
    await a.take('viewers', (m) => m.count === 1);
    // connecting creates the canvas
    await viewer(d, 'fresh');
    expect((await api(d, '/api/canvases/fresh')).status).toBe(200);
  });

  it('relays viewer edits to the other viewers of the same canvas only', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const b = await viewer(d, 'c1');
    const other = await viewer(d, 'c2');
    a.send({ t: 'elements', elements: [el('x', { x: 5 })] });
    const got = await b.take('elements');
    expect(got).toEqual({ t: 'elements', rev: 1, actor: 'human', elements: [el('x', { x: 5 })] });
    // A REST edit reaches everyone; the sender's first `elements` message must be this one, not an echo of its own edit.
    await api(d, '/api/canvases/c1/elements', { body: { elements: [el('y')] } });
    expect(await a.take('elements')).toMatchObject({ rev: 2, actor: 'agent', elements: [{ id: 'y' }] });
    expect(await b.take('elements')).toMatchObject({ rev: 2, actor: 'agent' });
    await api(d, '/api/canvases/c2/elements', { body: { elements: [el('z')] } });
    expect(await other.take('elements')).toMatchObject({ rev: 1, elements: [{ id: 'z' }] });
    expect((await apiJson(d, '/api/canvases/c1/changes?since=0')).body.changes.map((c: { actor: string }) => c.actor)).toEqual(['human', 'agent']);
  });

  it('honours an explicit viewer actor (mermaid output is the agent\'s) and rejects unknown actors', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const b = await viewer(d, 'c1');
    a.send({ t: 'elements', elements: [el('m')], actor: 'agent' });
    expect(await b.take('elements')).toMatchObject({ actor: 'agent', elements: [{ id: 'm' }] });
    a.send({ t: 'elements', elements: [el('r')], actor: 'robot' });
    expect((await a.take('error')).message).toMatch(/actor/);
    expect((await apiJson(d, '/api/canvases/c1/changes?since=0')).body.changes).toEqual([{ rev: 1, actor: 'agent', id: 'm', kind: 'created' }]);
  });

  it('broadcasts only applied elements, files and clears; drops stale edits', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const file = { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA', created: 1 };
    await api(d, '/api/canvases/c1/elements', { body: { elements: [el('img', { type: 'image', fileId: 'f1', version: 3 }), el('b')], files: [file] } });
    expect(await a.take('elements')).toMatchObject({ rev: 1, files: [file], elements: [{ id: 'img' }, { id: 'b' }] });
    await api(d, '/api/canvases/c1/elements', { body: { elements: [el('img', { version: 2 }), el('b', { version: 2 })] } });
    expect((await a.take('elements')).elements.map((e) => e.id)).toEqual(['b']);
    await api(d, '/api/canvases/c1/clear', { body: {} });
    const cleared = await a.take('elements');
    expect(cleared.rev).toBe(3);
    expect(cleared.elements.every((e) => e.isDeleted)).toBe(true);
    expect(cleared.elements).toHaveLength(2);
  });

  it('handles notes, visibility and invalid messages without dropping the socket', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const b = await viewer(d, 'c1');
    a.ws.send('not json');
    expect((await a.take('error')).message).toMatch(/JSON/);
    a.send({ t: 'warp' });
    await a.take('error');
    a.send({ t: 'elements', elements: [{ id: 'bad' }] });
    await a.take('error');
    a.send({ t: 'note', text: '  look here ' });
    expect((await a.take('note')).note).toMatchObject({ text: 'look here', rev: 1 });
    expect((await b.take('note')).note.text).toBe('look here');
    expect((await apiJson(d, '/api/canvases/c1/changes?since=0')).body.notes).toHaveLength(1);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe('viewer request relay', () => {
  it('returns the viewer result and ignores responses from other sockets', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const intruder = await viewer(d, 'c1');
    a.send({ t: 'visible', visible: true });
    await sleep(20);
    const pending = apiJson(d, '/api/canvases/c1/request', { body: { type: 'screenshot', payload: { dark: true } } });
    const req = await a.take('request');
    expect(req).toMatchObject({ type: 'screenshot', payload: { dark: true } });
    intruder.send({ t: 'response', reqId: req.reqId, ok: true, result: 'forged' });
    await sleep(30);
    a.send({ t: 'response', reqId: req.reqId, ok: true, result: { base64: 'AA' } });
    expect(await pending).toEqual({ status: 200, body: { result: { base64: 'AA' } } });
    expect(d.stats().pending).toBe(0);
  });

  it('returns 502 with the viewer error message', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const pending = apiJson(d, '/api/canvases/c1/request', { body: { type: 'mermaid', payload: { definition: 'graph' } } });
    const req = await a.take('request');
    a.send({ t: 'response', reqId: req.reqId, ok: false, error: 'parse error' });
    expect(await pending).toEqual({ status: 502, body: { error: 'parse error' } });
  });

  it('answers 409 without a viewer and 504 on timeout', async () => {
    const d = await start();
    expect(await apiJson(d, '/api/canvases/c1/request', { body: { type: 'focus' } })).toEqual({ status: 409, body: { error: 'no_viewer' } });
    const a = await viewer(d, 'c1');
    const t0 = Date.now();
    expect(await apiJson(d, '/api/canvases/c1/request', { body: { type: 'focus', timeoutMs: 150 } })).toEqual({ status: 504, body: { error: 'timeout' } });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(d.stats().pending).toBe(0);
    await a.take('request');
  });

  it('answers 502 immediately when the target viewer disconnects', async () => {
    const d = await start();
    const a = await viewer(d, 'c1');
    const t0 = Date.now();
    const pending = apiJson(d, '/api/canvases/c1/request', { body: { type: 'screenshot', timeoutMs: 10_000 } });
    await a.take('request');
    a.ws.terminate();
    expect(await pending).toEqual({ status: 502, body: { error: 'viewer_disconnected' } });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(d.stats().pending).toBe(0);
  });

  it('targets a visible viewer first, then the most recently active one', async () => {
    const d = await start();
    const first = await viewer(d, 'c1');
    const second = await viewer(d, 'c1');
    const respond = (v: Viewer, name: string) => v.take('request').then((r) => v.send({ t: 'response', reqId: r.reqId, ok: true, result: name }));
    second.send({ t: 'visible', visible: false });
    await sleep(20);
    let answer = respond(second, 'second');
    expect((await apiJson(d, '/api/canvases/c1/request', { body: { type: 'focus' } })).body.result).toBe('second');
    await answer;

    first.send({ t: 'visible', visible: true });
    await sleep(20);
    second.send({ t: 'visible', visible: false });
    await sleep(20);
    answer = respond(first, 'first');
    expect((await apiJson(d, '/api/canvases/c1/request', { body: { type: 'focus' } })).body.result).toBe('first');
    await answer;
  });
});

describe('lifecycle', () => {
  it('terminates sockets that stop answering pings and keeps healthy ones', async () => {
    const d = await start({ heartbeatMs: 40 });
    const silent = await viewer(d, 'c1', { autoPong: false });
    const healthy = await viewer(d, 'c1');
    const closed = new Promise((r) => silent.ws.once('close', r));
    await closed;
    await sleep(150);
    expect(healthy.ws.readyState).toBe(WebSocket.OPEN);
    await until(() => d.stats().viewers === 1 && d.stats().sockets === 1);
  });

  it('calls onIdle only after idleExitMs without sockets or requests', async () => {
    let idle = 0;
    const d = await start({ idleExitMs: 150, onIdle: () => idle++ });
    const v = await viewer(d, 'c1');
    await sleep(400);
    expect(idle).toBe(0);
    v.ws.close();
    await until(() => d.stats().sockets === 0);
    const closedAt = Date.now();
    await until(() => idle === 1);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(100);
    await sleep(200);
    expect(idle).toBe(1);
  });

  it('by default never calls onIdle, however long it sits without viewers or requests', async () => {
    delete process.env.WHITEBOARD_IDLE_MS;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      let idle = 0;
      await start({ onIdle: () => idle++ });
      vi.advanceTimersByTime(30 * 24 * 60 * 60_000);
      expect(idle).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('close() resolves promptly with open sockets, keep-alive connections and pending requests', async () => {
    const d = await start();
    await viewer(d, 'c1');
    await api(d, '/health');
    const pending = apiJson(d, '/api/canvases/c1/request', { body: { type: 'focus', timeoutMs: 30_000 } }).catch(() => ({ status: -1 }));
    await until(() => d.stats().pending === 1);
    const t0 = Date.now();
    await d.close();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect([503, -1]).toContain((await pending).status);
    expect(d.stats()).toMatchObject({ pending: 0, sockets: 0 });
  });

  it('returns to zero viewers, pending requests and sockets after churn', async () => {
    const d = await start();
    const viewers = await Promise.all(Array.from({ length: 200 }, () => viewer(d, 'churn')));
    viewers.forEach((v, i) => {
      v.ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as ServerMessage;
        if (msg.t !== 'request') return;
        if (i % 3 === 0) v.ws.terminate();
        else v.send({ t: 'response', reqId: msg.reqId, ok: true, result: i });
      });
      v.send({ t: 'visible', visible: i % 2 === 0 });
    });
    expect(d.stats().sockets).toBe(200);
    const results = await Promise.all(
      Array.from({ length: 200 }, () => apiJson(d, '/api/canvases/churn/request', { body: { type: 'focus', timeoutMs: 5000 } })),
    );
    for (const r of results) expect([200, 409, 502]).toContain(r.status);
    expect(results.some((r) => r.status === 200)).toBe(true);
    for (const v of viewers) v.ws.close();
    await until(() => {
      const s = d.stats();
      return s.viewers === 0 && s.pending === 0 && s.sockets === 0;
    }, 5000);
  });
});

describe('panel hosts', () => {
  async function host(d: Daemon, hello?: { folders: string[]; focused: boolean; hostId?: string }, opts: WebSocket.ClientOptions = {}, token = d.token) {
    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws/host?token=${token}`, opts);
    sockets.push(ws);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const shows: Array<{ t: string; reqId: string; canvasId: string; title: string }> = [];
    ws.on('message', (m) => shows.push(JSON.parse(String(m))));
    if (hello) ws.send(JSON.stringify({ t: 'hello', ...hello }));
    await until(() => d.stats().hosts > 0);
    await sleep(30);
    return { ws, shows, reply: (reqId: string, ok = true, error?: string) => ws.send(JSON.stringify({ t: 'shown', reqId, ok, error })) };
  }
  const board = (d: Daemon, id: string, workspace: string) => apiJson(d, `/api/canvases/${id}`, { method: 'PUT', body: { title: 'How MCP works', workspace, chat: 'chat-1' } });

  const showTo = (d: Daemon, body: { workspace?: string; host?: string; wait?: boolean }) => apiJson(d, '/api/canvases/mcp/show', { body });

  it('stores board metadata and shows it in the window of its workspace', async () => {
    const d = await start();
    expect((await board(d, 'mcp', '/work/a')).body).toMatchObject({ title: 'How MCP works', workspace: '/work/a', chat: 'chat-1' });
    const a = await host(d, { folders: ['/work/a'], focused: false });
    const b = await host(d, { folders: ['/work/b'], focused: true });

    const first = showTo(d, { workspace: '/work/a/sub' });
    await until(() => a.shows.length === 1);
    expect(a.shows[0]).toMatchObject({ t: 'show', canvasId: 'mcp', title: 'How MCP works' });
    b.reply(a.shows[0]!.reqId); // a reply from the wrong host is ignored
    await sleep(30);
    expect(d.stats().pending).toBe(1);
    a.reply(a.shows[0]!.reqId);
    expect(await first).toEqual({ status: 200, body: { shown: true } });
    expect(b.shows).toEqual([]);
  });

  it('never shows a board in an unrelated window: no hint and no folder match answers 409', async () => {
    // The incident: the chat's own window had no host, so the only connected window (another folder) took over.
    const d = await start();
    await board(d, 'mcp', '/Users/me/Documents/ishara');
    const unrelated = await host(d, { folders: ['/Users/me/work/devin-switch'], focused: true, hostId: '45824' });
    expect(await showTo(d, { workspace: '/Users/me/Documents/ishara' })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(await showTo(d, { workspace: '/Users/me/Documents/ishara', host: '64248' })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(await showTo(d, {})).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(await showTo(d, { workspace: '/Users/me/work/devin-switch-sibling' })).toEqual({ status: 409, body: { error: 'no_host' } });
    await sleep(30);
    expect(unrelated.shows).toEqual([]);
    expect(d.stats().pending).toBe(0);
  });

  it('the host hint beats folder and focus, and tells two windows of one folder apart', async () => {
    const d = await start();
    await board(d, 'mcp', '/w');
    const a = await host(d, { folders: ['/w'], focused: true, hostId: '111' });
    const b = await host(d, { folders: ['/w'], focused: false, hostId: '222' });
    const c = await host(d, { folders: [], focused: false, hostId: '333' });
    const answer = async (target: typeof a, body: { workspace?: string; host?: string }) => {
      const before = [a, b, c].map((h) => h.shows.length);
      const pending = showTo(d, body);
      await until(() => target.shows.length > before[[a, b, c].indexOf(target)]!);
      target.reply(target.shows.at(-1)!.reqId);
      expect((await pending).status).toBe(200);
      return [a, b, c].map((h, i) => h.shows.length - before[i]!);
    };
    expect(await answer(b, { workspace: '/w', host: '222' })).toEqual([0, 1, 0]);
    expect(await answer(a, { workspace: '/w', host: '111' })).toEqual([1, 0, 0]);
    // The chat's window wins even when it shows another folder (or none).
    expect(await answer(c, { workspace: '/w', host: '333' })).toEqual([0, 0, 1]);
    expect(await answer(a, { workspace: '/w' })).toEqual([1, 0, 0]);
  });

  it('a hint no window announces (stale after Reload Window) falls back to the folder, never to another folder', async () => {
    const d = await start({ hostGraceMs: 0 });
    await board(d, 'mcp', '/w');
    const elsewhere = await host(d, { folders: ['/x'], focused: true, hostId: '333' });
    expect(await showTo(d, { workspace: '/w', host: '999' })).toEqual({ status: 409, body: { error: 'no_host' } });
    const other = await host(d, { folders: ['/w'], focused: true, hostId: '222' });
    const pending = showTo(d, { workspace: '/w', host: '999' });
    await until(() => other.shows.length === 1);
    other.reply(other.shows[0]!.reqId);
    expect((await pending).status).toBe(200);
    expect(elsewhere.shows).toEqual([]);
  });

  it('among windows of the folder without a hint: focused first, then the most recently active', async () => {
    const d = await start();
    await board(d, 'mcp', '/w');
    const a = await host(d, { folders: ['/w'], focused: false });
    const b = await host(d, { folders: ['/w'], focused: false });
    const first = showTo(d, { workspace: '/w' });
    await until(() => b.shows.length === 1);
    b.reply(b.shows[0]!.reqId);
    await first;
    a.ws.send(JSON.stringify({ t: 'state', focused: false })); // a becomes the most recently active
    await sleep(30);
    const second = showTo(d, { workspace: '/w' });
    await until(() => a.shows.length === 1);
    a.reply(a.shows[0]!.reqId);
    await second;
    b.ws.send(JSON.stringify({ t: 'state', focused: true }));
    a.ws.send(JSON.stringify({ t: 'state', folders: ['/w'] }));
    await sleep(30);
    const third = showTo(d, { workspace: '/w' });
    await until(() => b.shows.length === 2);
    b.reply(b.shows[1]!.reqId);
    await third;
    expect(a.shows).toHaveLength(1);
    a.ws.close();
    b.ws.close();
    await until(() => d.stats().hosts === 0 && d.stats().pending === 0);
  });

  it('rejects a malformed host hint or wait flag', async () => {
    const d = await start();
    await board(d, 'mcp', '/w');
    expect((await showTo(d, { workspace: '/w', host: 42 as unknown as string })).status).toBe(400);
    expect((await showTo(d, { workspace: '/w', wait: 'yes' as unknown as boolean })).status).toBe(400);
  });

  it('answers 409 without a host, 502 on failure or disconnect, 504 on timeout, 404 for unknown boards', async () => {
    const d = await start({ showTimeoutMs: 150 });
    await board(d, 'mcp', '/w');
    expect(await apiJson(d, '/api/canvases/mcp/show', { body: {} })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect((await apiJson(d, '/api/canvases/nope/show', { body: {} })).status).toBe(404);
    const h = await host(d, { folders: ['/w'], focused: true });
    const failing = apiJson(d, '/api/canvases/mcp/show', { body: { workspace: '/w' } });
    await until(() => h.shows.length === 1);
    h.reply(h.shows[0]!.reqId, false, 'panel failed');
    expect(await failing).toEqual({ status: 502, body: { error: 'panel failed' } });
    expect((await apiJson(d, '/api/canvases/mcp/show', { body: { workspace: '/w' } })).status).toBe(504);
    const dropped = apiJson(d, '/api/canvases/mcp/show', { body: { workspace: '/w' } });
    await until(() => h.shows.length === 3);
    h.ws.close();
    expect(await dropped).toEqual({ status: 502, body: { error: 'host_disconnected' } });
    await until(() => d.stats().hosts === 0 && d.stats().pending === 0);
  });

  it("a fresh daemon waits for the hinted window's host to connect, and shows the board only there", async () => {
    // The agent's first call started the daemon; windows find it by polling daemon.json every few seconds.
    const d = await start({ hostGraceMs: 3000 });
    await board(d, 'mcp', '/w');
    const pending = showTo(d, { workspace: '/w', host: '111' });
    await sleep(100);
    expect(d.stats().pending).toBe(1);
    const other = await host(d, { folders: ['/w'], focused: true, hostId: '222' });
    await sleep(50);
    expect(d.stats().pending).toBe(1);
    const own = await host(d, { folders: [], focused: false, hostId: '111' });
    await until(() => own.shows.length === 1);
    own.reply(own.shows[0]!.reqId);
    expect(await pending).toEqual({ status: 200, body: { shown: true } });
    expect(other.shows).toEqual([]);
    expect(d.stats().pending).toBe(0);
  });

  it('answers no_host once the grace period is over, and never waits for shows from outside an editor', async () => {
    const d = await start({ hostGraceMs: 400 });
    await board(d, 'mcp', '/w');
    let started = Date.now();
    expect(await showTo(d, { workspace: '/w' })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(Date.now() - started).toBeLessThan(200);
    expect(await showTo(d, { workspace: '/w', host: '111' })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    started = Date.now();
    expect(await showTo(d, { workspace: '/w', host: '111' })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(await showTo(d, { workspace: '/w', wait: true })).toEqual({ status: 409, body: { error: 'no_host' } });
    expect(Date.now() - started).toBeLessThan(200);
    expect(d.stats().pending).toBe(0);
  });

  it('a fresh daemon waits for a window of the folder when the agent is in an editor without knowing its window', async () => {
    const d = await start({ hostGraceMs: 3000 });
    await board(d, 'mcp', '/w');
    const pending = showTo(d, { workspace: '/w', wait: true });
    await sleep(100);
    expect(d.stats().pending).toBe(1);
    await host(d, { folders: ['/x'], focused: true, hostId: '333' });
    await sleep(50);
    expect(d.stats().pending).toBe(1);
    const own = await host(d, { folders: ['/w'], focused: false, hostId: '111' });
    await until(() => own.shows.length === 1);
    own.reply(own.shows[0]!.reqId);
    expect(await pending).toEqual({ status: 200, body: { shown: true } });
  });

  it("a hinted show whose window never connects falls back to the folder when the grace period ends", async () => {
    const d = await start({ hostGraceMs: 400 });
    await board(d, 'mcp', '/w');
    const pending = showTo(d, { workspace: '/w', host: '999' });
    const other = await host(d, { folders: ['/w'], focused: true, hostId: '222' });
    await sleep(100);
    expect(other.shows).toEqual([]);
    await until(() => other.shows.length === 1);
    other.reply(other.shows[0]!.reqId);
    expect(await pending).toEqual({ status: 200, body: { shown: true } });
  });

  it('drops a waiting show when its caller leaves or the daemon shuts down', async () => {
    const d = await start({ hostGraceMs: 5000 });
    await board(d, 'mcp', '/w');
    const abort = new AbortController();
    const gone = fetch(`${d.url}/api/canvases/mcp/show`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: '/w', host: '111' }),
      signal: abort.signal,
    }).catch(() => 'aborted');
    await until(() => d.stats().pending === 1);
    abort.abort();
    expect(await gone).toBe('aborted');
    await until(() => d.stats().pending === 0);
    const waiting = showTo(d, { workspace: '/w', host: '111' });
    await until(() => d.stats().pending === 1);
    await d.close();
    expect(await waiting).toEqual({ status: 503, body: { error: 'shutting_down' } });
  });

  it('requires the token and the daemon origin for hosts', async () => {
    const d = await start();
    await expect(host(d, undefined, {}, 'wrong')).rejects.toThrow(/401/);
    await expect(host(d, undefined, { origin: 'http://evil.test' })).rejects.toThrow(/403/);
  });

  it('a connected host does not keep an otherwise idle daemon alive', async () => {
    let idle = 0;
    const d = await start({ idleExitMs: 150, onIdle: () => idle++ });
    await host(d, { folders: ['/w'], focused: true });
    await until(() => idle === 1, 2000);
  });
});

describe('handoff (Send to agent)', () => {
  type AgentMsg = { t: string; reqId: string; canvasId: string; title: string; ids: string[]; point?: unknown; region?: unknown; text?: string; at: number };

  let nextPid = 1;
  async function agent(d: Daemon, boards: string[], token = d.token, hello: Record<string, unknown> = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws/agent?token=${token}`);
    sockets.push(ws);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const got: AgentMsg[] = [];
    ws.on('message', (m) => got.push(JSON.parse(String(m))));
    const before = d.stats().agents;
    ws.send(JSON.stringify({ t: 'hello', boards, pid: nextPid++, ...hello }));
    await until(() => d.stats().agents > before || d.stats().agents > 0);
    await sleep(30);
    return {
      ws,
      got,
      key: `p${nextPid - 1}`,
      send: (msg: unknown) => ws.send(JSON.stringify(msg)),
      deliver: (reqId: string, ok = true, error?: string) => ws.send(JSON.stringify({ t: 'delivered', reqId, ok, error })),
    };
  }

  it('sends the handoff to the agent on the board and answers agent once delivered', async () => {
    const d = await start();
    const a = await agent(d, ['h1']);
    const v = await viewer(d, 'h1');
    v.send({ t: 'handoff', reqId: 'r1', ids: ['x'], region: { x: 0, y: 0, width: 50, height: 40 }, text: 'tidy this' });
    await until(() => a.got.length === 1);
    expect(a.got[0]).toMatchObject({ t: 'handoff', canvasId: 'h1', ids: ['x'], region: { x: 0, y: 0, width: 50, height: 40 }, text: 'tidy this' });
    a.deliver(a.got[0]!.reqId);
    expect(await v.take('handoff')).toMatchObject({ t: 'handoff', reqId: 'r1', ok: true, result: 'agent', agent: { key: 'p1', onBoard: true } });
    expect(d.stats().pending).toBe(0);
  });

  it('keeps the handoff as a note when no agent is on the board', async () => {
    const d = await start();
    await agent(d, ['other']);
    const v = await viewer(d, 'h2');
    v.send({ t: 'handoff', reqId: 'r2', ids: ['a', 'b'], point: { x: 10.4, y: 20.6 }, text: 'what is this?' });
    expect(await v.take('handoff')).toEqual({ t: 'handoff', reqId: 'r2', ok: true, result: 'note' });
    const note = await v.take('note');
    expect(note.note.text).toBe('Sent to agent · point (10,21) · elements a, b: what is this?');
  });

  it('falls back to a note when the agent fails, times out or disconnects', async () => {
    const d = await start({ handoffTimeoutMs: 150 });
    const a = await agent(d, ['h3']);
    const v = await viewer(d, 'h3');

    v.send({ t: 'handoff', reqId: 'fail', ids: [] });
    await until(() => a.got.length === 1);
    a.deliver(a.got[0]!.reqId, false, 'inbox unavailable');
    expect(await v.take('handoff', (m) => m.reqId === 'fail')).toMatchObject({ ok: true, result: 'note' });

    v.send({ t: 'handoff', reqId: 'slow', ids: [] });
    expect(await v.take('handoff', (m) => m.reqId === 'slow')).toMatchObject({ ok: true, result: 'note' });

    v.send({ t: 'handoff', reqId: 'gone', ids: [] });
    await until(() => a.got.length === 3);
    a.ws.terminate();
    expect(await v.take('handoff', (m) => m.reqId === 'gone')).toMatchObject({ ok: true, result: 'note' });
    await until(() => d.stats().agents === 0 && d.stats().pending === 0);
  });

  it('tells viewers which sessions they can send to, with their names, board first', async () => {
    const d = await start();
    const v = await viewer(d, 's1');
    expect(await v.take('agents')).toEqual({ t: 'agents', sessions: [] });
    const other = await agent(d, ['elsewhere'], d.token, { name: 'Other work', folder: '/repo', sessionId: 'sid-2', startedAt: 1000 });
    const mine = await agent(d, ['s1'], d.token, { name: 'Board\nwork', sessionId: 'sid-1' });
    const list = await v.take('agents', (m) => m.sessions.length === 2);
    expect(list.auto).toBe(mine.key);
    expect(list.sessions.map((s) => [s.name, s.onBoard])).toEqual([['Board work', true], ['Other work', false]]);
    expect(list.sessions[1]).toMatchObject({ folder: '/repo', sessionId: 'sid-2', startedAt: 1000 });

    other.send({ t: 'name', name: 'Renamed' });
    expect((await v.take('agents', (m) => m.sessions.some((s) => s.name === 'Renamed'))).sessions).toHaveLength(2);
    other.send({ t: 'active', board: 's1' });
    const after = await v.take('agents', (m) => m.auto === other.key);
    expect(after.sessions[0]).toMatchObject({ key: other.key, onBoard: true });
    expect(after.sessions[0]!.usedAt).toBeGreaterThan(0);
  });

  it('sends to the session this viewer pinned, even one not on the board, and back to auto with null', async () => {
    const d = await start();
    const onBoard = await agent(d, ['s2']);
    const elsewhere = await agent(d, ['other']);
    const v = await viewer(d, 's2');
    const v2 = await viewer(d, 's2');
    v.send({ t: 'target', key: elsewhere.key });
    expect(await v.take('agents', (m) => m.pinned === elsewhere.key)).toMatchObject({ auto: onBoard.key });

    v.send({ t: 'handoff', reqId: 'pinned', ids: [] });
    await until(() => elsewhere.got.length === 1);
    expect(elsewhere.got[0]).toMatchObject({ canvasId: 's2' });
    elsewhere.deliver(elsewhere.got[0]!.reqId);
    expect(await v.take('handoff')).toMatchObject({ result: 'agent', agent: { key: elsewhere.key, onBoard: false } });

    // Another tab on the same board keeps auto.
    v2.send({ t: 'handoff', reqId: 'auto', ids: [] });
    await until(() => onBoard.got.length === 1);

    v.send({ t: 'target', key: null });
    expect((await v.take('agents', (m) => !m.pinned && m.auto === onBoard.key)).pinned).toBeUndefined();
    v.send({ t: 'target', key: 'p999' });
    expect((await v.take('agents', (m) => !m.pinned)).pinned).toBeUndefined();
  });

  it('puts a viewer back on auto, and says so, when its pinned session leaves', async () => {
    const d = await start();
    const pinned = await agent(d, ['s3'], d.token, { name: 'Leaving' });
    const stays = await agent(d, ['s3']);
    const v = await viewer(d, 's3');
    v.send({ t: 'target', key: pinned.key });
    await v.take('agents', (m) => m.pinned === pinned.key);
    pinned.ws.close();
    const msg = await v.take('agents', (m) => !!m.lost);
    expect(msg).toMatchObject({ lost: { key: pinned.key, name: 'Leaving' }, auto: stays.key });
    expect(msg.pinned).toBeUndefined();
    expect(msg.sessions.map((s) => s.key)).toEqual([stays.key]);
  });

  it('picks the agent that used the board most recently', async () => {
    const d = await start();
    const first = await agent(d, ['h4']);
    const second = await agent(d, ['h4']);
    first.send({ t: 'active', board: 'h4' });
    await sleep(30);
    const v = await viewer(d, 'h4');
    v.send({ t: 'handoff', reqId: 'r', ids: [] });
    await until(() => first.got.length === 1);
    expect(second.got).toHaveLength(0);
    first.deliver(first.got[0]!.reqId);
    await v.take('handoff');

    second.send({ t: 'active', board: 'h4' });
    await sleep(30);
    v.send({ t: 'handoff', reqId: 'r2', ids: [] });
    await until(() => second.got.length === 1);
    expect(first.got).toHaveLength(1);
  });

  it('follows the boards an agent reports, and active adds a board', async () => {
    const d = await start();
    const a = await agent(d, ['old']);
    a.send({ t: 'boards', boards: ['new'] });
    a.send({ t: 'active', board: 'third' });
    await sleep(30);
    const oldV = await viewer(d, 'old');
    oldV.send({ t: 'handoff', reqId: 'o', ids: [] });
    expect(await oldV.take('handoff')).toMatchObject({ result: 'note' });
    for (const board of ['new', 'third']) {
      const v = await viewer(d, board);
      v.send({ t: 'handoff', reqId: board, ids: [] });
      await until(() => a.got.some((m) => m.canvasId === board));
      a.deliver(a.got.find((m) => m.canvasId === board)!.reqId);
      expect(await v.take('handoff')).toMatchObject({ result: 'agent' });
    }
  });

  it('answers invalid handoffs with an error and never forwards them', async () => {
    const d = await start();
    const a = await agent(d, ['h5']);
    const v = await viewer(d, 'h5');
    v.send({ t: 'handoff', reqId: 'bad', ids: [], region: { x: 0, y: 0, width: 0, height: 1 } });
    expect(await v.take('handoff')).toEqual({ t: 'handoff', reqId: 'bad', ok: false, error: 'region width and height must be positive' });
    v.send({ t: 'handoff', ids: [] });
    expect((await v.take('error')).message).toMatch(/reqId/);
    await sleep(50);
    expect(a.got).toHaveLength(0);
  });

  it('ignores delivered answers from another agent', async () => {
    const d = await start({ handoffTimeoutMs: 200 });
    const a = await agent(d, ['h6']);
    const other = await agent(d, ['elsewhere']);
    const v = await viewer(d, 'h6');
    v.send({ t: 'handoff', reqId: 'r', ids: [] });
    await until(() => a.got.length === 1);
    other.deliver(a.got[0]!.reqId);
    expect(await v.take('handoff')).toMatchObject({ result: 'note' });
  });

  it('requires the token for the agent socket', async () => {
    const d = await start();
    await expect(agent(d, ['x'], 'wrong')).rejects.toThrow(/401/);
    expect((await raw(d, '/ws/agent', { host: `127.0.0.1:${d.port}` })).status).toBe(426);
  });

  it('keeps in-flight handoffs as notes on shutdown', async () => {
    const d = await start();
    const a = await agent(d, ['h7']);
    const v = await viewer(d, 'h7');
    v.send({ t: 'handoff', reqId: 'r', ids: [], text: 'keep me' });
    await until(() => a.got.length === 1);
    await d.close();
    daemons.splice(daemons.indexOf(d), 1);
    const d2 = await start();
    const snap = await apiJson(d2, '/api/canvases/h7');
    expect(snap.body.notes.map((n: { text: string }) => n.text)).toEqual(['Sent to agent: keep me']);
  });
});

describe('board preferences', () => {
  it('keeps one global list, each board choosing what is on, and tells its viewers', async () => {
    const d = await start();
    const v1 = await viewer(d, 'p1');
    const v2 = await viewer(d, 'p2');
    expect((await v1.take('preferences')).preferences).toEqual([]);
    await v2.take('preferences');

    const font = await apiJson(d, '/api/preferences', { body: { setting: 'font', value: 'normal' } });
    expect(font.body).toMatchObject({ id: 'normal-font', kind: 'drawing', everywhere: true });
    expect((await v1.take('preferences')).preferences).toMatchObject([{ id: 'normal-font', active: true }]);
    await v2.take('preferences');

    // Added from one board only: on there, off elsewhere.
    const steps = await apiJson(d, '/api/preferences', { body: { text: 'Number the steps', everywhere: false, board: 'p1' } });
    expect(steps.status).toBe(200);
    expect((await apiJson(d, '/api/canvases/p1/preferences')).body.map((p: any) => [p.id, p.active])).toEqual([['normal-font', true], ['number-the-steps', true]]);
    expect((await apiJson(d, '/api/canvases/p2/preferences')).body.map((p: any) => [p.id, p.active])).toEqual([['normal-font', true], ['number-the-steps', false]]);

    // A board turns one off, then follows the default again.
    const off = await apiJson(d, '/api/canvases/p2/preferences', { body: { id: 'normal-font', active: false } });
    expect(off.body[0]).toMatchObject({ active: false, override: false });
    expect((await v2.take('preferences', (m) => m.preferences[0]?.active === false)).preferences[0]!.override).toBe(false);
    const back = await apiJson(d, '/api/canvases/p2/preferences', { body: { id: 'normal-font', active: null } });
    expect(back.body[0]).toMatchObject({ active: true });
    expect(back.body[0].override).toBeUndefined();

    // Changing the default reaches every board.
    await apiJson(d, '/api/preferences/number-the-steps', { method: 'PATCH', body: { everywhere: true } });
    expect((await apiJson(d, '/api/canvases/p2/preferences')).body[1]).toMatchObject({ id: 'number-the-steps', active: true });
    expect((await apiJson(d, '/api/preferences/nope', { method: 'DELETE' })).status).toBe(404);
    expect((await apiJson(d, '/api/preferences/number-the-steps', { method: 'DELETE' })).status).toBe(200);
    expect((await apiJson(d, '/api/preferences')).body.map((p: any) => p.id)).toEqual(['normal-font']);
  });

  it('lets a viewer turn preferences on or off and add them, and rejects bad input', async () => {
    const d = await start();
    await apiJson(d, '/api/preferences', { body: { text: 'Answer questions in chat' } });
    const v = await viewer(d, 'pv');
    await v.take('preferences');
    v.send({ t: 'preference', id: 'answer-questions-in-chat', active: false });
    expect((await v.take('preferences')).preferences[0]).toMatchObject({ active: false, override: false });

    v.send({ t: 'addPreference', reqId: 'a1', preference: { setting: 'textAlign', value: 'left', everywhere: false } });
    expect(await v.take('preferenceAdded')).toMatchObject({ reqId: 'a1', ok: true, preference: { id: 'left-aligned-text-and-shape', everywhere: false } });
    expect((await v.take('preferences')).preferences[1]).toMatchObject({ active: true, override: true });

    v.send({ t: 'addPreference', reqId: 'a2', preference: { setting: 'corners', value: 'square' } });
    expect(await v.take('preferenceAdded')).toMatchObject({ reqId: 'a2', ok: false, error: expect.stringMatching(/setting must be one of/) });
    v.send({ t: 'preference', id: 'nope', active: true });
    expect((await v.take('error')).message).toMatch(/no preference/);
    expect((await apiJson(d, '/api/preferences', { body: { setting: 'font', value: 'comic' } })).status).toBe(400);
  });

  it('keeps a board’s choices across a restart', async () => {
    const d = await start();
    await apiJson(d, '/api/preferences', { body: { text: 'Keep me' } });
    await apiJson(d, '/api/canvases/pr/preferences', { body: { id: 'keep-me', active: false } });
    await d.close();
    daemons.splice(daemons.indexOf(d), 1);
    const d2 = await start();
    expect((await apiJson(d2, '/api/canvases/pr/preferences')).body[0]).toMatchObject({ id: 'keep-me', active: false, override: false });
  });
});

describe('comment threads', () => {
  const card = (id: string, board: string) => el(id, { type: 'embeddable', link: `board:${board}`, width: 300, height: 200 });

  async function agentOn(d: Daemon, boards: string[]) {
    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws/agent?token=${d.token}`);
    sockets.push(ws);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const got: Array<Record<string, unknown>> = [];
    ws.on('message', (m) => got.push(JSON.parse(String(m))));
    ws.send(JSON.stringify({ t: 'hello', boards, pid: 4242 }));
    await until(() => d.stats().agents > 0);
    await sleep(30);
    return { got, deliver: (reqId: unknown, ok = true) => ws.send(JSON.stringify({ t: 'delivered', reqId, ok })) };
  }

  it('require the token on every thread route', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/th', { method: 'PUT', body: {} });
    await apiJson(d, '/api/canvases/th/threads', { body: { text: 'q' } });
    for (const [method, path] of [
      ['GET', '/api/canvases/th/threads'],
      ['GET', '/api/canvases/th/threads?tree=1'],
      ['POST', '/api/canvases/th/threads'],
      ['GET', '/api/canvases/th/threads/t1'],
      ['POST', '/api/canvases/th/threads/t1'],
      ['DELETE', '/api/canvases/th/threads/t1'],
    ] as const) {
      expect((await api(d, path, { method, token: null, ...(method === 'POST' ? { body: { text: 'x' } } : {}) })).status, `${method} ${path}`).toBe(401);
    }
    expect((await apiJson(d, '/api/canvases/th/threads')).body).toHaveLength(1);
  });

  it('open, read, answer and delete over REST, with errors for bad ids and boards', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/th', { method: 'PUT', body: { title: 'Step 3' } });
    const opened = await apiJson(d, '/api/canvases/th/threads', { body: { text: 'P6: why skirt the basin edge?', tags: ['P6'], ids: ['fig'] } });
    expect(opened.body).toMatchObject({ id: 't1', board: 'th', boardTitle: 'Step 3', status: 'working', tags: ['P6'], messages: [{ author: 'agent' }] });
    const human = await apiJson(d, '/api/canvases/th/threads/t1', { body: { text: 'and is that bad?', actor: 'human' } });
    expect(human.body).toMatchObject({ status: 'open', seen: { human: 2, agent: 1 } });
    expect((await apiJson(d, '/api/canvases/th/threads/t1', { body: { text: 'No: …' } })).body).toMatchObject({ status: 'answered', seen: { agent: 3 } });
    expect((await apiJson(d, '/api/canvases/th/threads/t1')).body.messages).toHaveLength(3);

    expect((await apiJson(d, '/api/canvases/th/threads/t1', { body: {} })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/th/threads/nope')).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/th/threads/t9')).status).toBe(404);
    expect((await apiJson(d, '/api/canvases/none/threads')).status).toBe(404);
    expect((await apiJson(d, '/api/canvases/th/threads', { body: { text: '' } })).status).toBe(400);
    expect((await apiJson(d, '/api/canvases/th/threads', { method: 'PUT', body: {} })).status).toBe(405);

    expect((await apiJson(d, '/api/canvases/th/threads/t1', { method: 'DELETE' })).body).toEqual({ ok: true });
    expect((await apiJson(d, '/api/canvases/th/threads')).body).toEqual([]);
  });

  it('a viewer opens a thread; viewers of the board and of its parent see it; the tree lists nested threads', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/parent/elements', { body: { elements: [card('c', 'child')] } });
    await apiJson(d, '/api/canvases/child', { method: 'PUT', body: { title: 'Child' } });
    await apiJson(d, '/api/canvases/child/threads', { body: { text: 'older question', actor: 'human' } });

    const parent = await viewer(d, 'parent');
    expect((await parent.take('threads')).threads.map((t) => [t.board, t.id])).toEqual([['child', 't1']]);
    const child = await viewer(d, 'child');
    const other = await viewer(d, 'elsewhere');

    child.send({ t: 'threadOpen', reqId: 'r1', text: 'how big is a batch?', ids: ['a1'], point: { x: 5, y: 6 } });
    const sent = await child.take('threadSent');
    expect(sent).toMatchObject({ reqId: 'r1', ok: true, thread: { id: 't2', board: 'child', status: 'open', anchor: { ids: ['a1'], point: { x: 5, y: 6 } } } });
    expect((await parent.take('thread')).thread).toMatchObject({ id: 't2', board: 'child' });
    expect(await child.take('threadDelivery')).toEqual({ t: 'threadDelivery', board: 'child', id: 't2', result: 'waiting' });

    // The parent's viewer writes in the child's thread from its panel.
    parent.send({ t: 'threadPost', reqId: 'r2', board: 'child', id: 't2', status: 'resolved' });
    expect(await parent.take('threadSent')).toMatchObject({ ok: true, thread: { status: 'resolved' } });
    expect((await child.take('thread', (m) => m.thread.status === 'resolved')).thread.id).toBe('t2');

    child.send({ t: 'threadOpen', reqId: 'bad', text: '   ' });
    expect(await child.take('threadSent', (m) => m.reqId === 'bad')).toMatchObject({ ok: false, error: expect.stringMatching(/non-empty/) });
    child.send({ t: 'threadPost', reqId: 'bad2', id: 't77', text: 'x' });
    expect(await child.take('threadSent', (m) => m.reqId === 'bad2')).toMatchObject({ ok: false, error: expect.stringMatching(/no thread/) });

    child.send({ t: 'threadRemove', id: 't1' });
    expect(await parent.take('threadRemoved')).toEqual({ t: 'threadRemoved', board: 'child', id: 't1' });
    await expect(other.take('thread', () => true, 200)).rejects.toThrow();
    expect((await apiJson(d, '/api/canvases/parent/threads?tree=1')).body.map((t: { id: string }) => t.id)).toEqual(['t2']);
  });

  it('delivers what the human writes to the agent on the board, and its replies back to the viewer', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/dl', { method: 'PUT', body: {} });
    const a = await agentOn(d, ['dl']);
    const v = await viewer(d, 'dl');
    v.send({ t: 'threadOpen', reqId: 'r1', text: 'why does b learn faster?' });
    await until(() => a.got.length > 0);
    expect(a.got[0]).toMatchObject({ t: 'thread', canvasId: 'dl', thread: 't1' });
    a.deliver(a.got[0]!.reqId);
    expect(await v.take('threadDelivery')).toMatchObject({ board: 'dl', id: 't1', result: 'agent', agent: { key: 'p4242' } });

    // A status change alone wakes nobody.
    v.send({ t: 'threadPost', reqId: 'r2', id: 't1', tags: ['P2'] });
    await v.take('threadSent');
    await sleep(100);
    expect(a.got).toHaveLength(1);

    await apiJson(d, '/api/canvases/dl/threads/t1', { body: { text: 'Same rate; more episodes.' } });
    expect((await v.take('thread', (m) => m.thread.status === 'answered')).thread.messages.at(-1)).toMatchObject({ author: 'agent', text: 'Same rate; more episodes.' });
  });

  it('a thread message the agent does not take in time stays waiting', async () => {
    const d = await start({ handoffTimeoutMs: 100 });
    await apiJson(d, '/api/canvases/slow', { method: 'PUT', body: {} });
    await agentOn(d, ['slow']);
    const v = await viewer(d, 'slow');
    v.send({ t: 'threadOpen', reqId: 'r', text: 'anyone?' });
    expect(await v.take('threadDelivery')).toMatchObject({ result: 'waiting' });
    // Not turned into a note: the thread is the record.
    expect((await apiJson(d, '/api/canvases/slow')).body.notes).toEqual([]);
  });

  it('threads survive a restart and travel with saved copies to a board without threads', async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/sv/elements', { body: { elements: [el('a')] } });
    await apiJson(d, '/api/canvases/sv/threads', { body: { text: 'keep me', actor: 'human' } });
    const saved = (await apiJson(d, '/api/canvases/sv/save', { body: { name: 'With threads' } })).body;
    expect(saved).not.toHaveProperty('threads');
    await d.close();
    daemons.splice(daemons.indexOf(d), 1);

    const d2 = await start();
    expect((await apiJson(d2, '/api/canvases/sv/threads')).body.map((t: { title: string }) => t.title)).toEqual(['keep me']);
    await apiJson(d2, '/api/canvases/fresh', { method: 'PUT', body: {} });
    const v = await viewer(d2, 'fresh');
    await apiJson(d2, '/api/canvases/fresh/load', { body: { saved: saved.id } });
    expect((await v.take('thread')).thread).toMatchObject({ board: 'fresh', title: 'keep me' });
    expect((await apiJson(d2, '/api/canvases/fresh/threads', { body: { text: 'next' } })).body.id).toBe('t2');
  });
});

describe('comment threads and nesting', () => {
  it("a board card added while a parent is open brings the child's threads into the parent's list", async () => {
    const d = await start();
    await apiJson(d, '/api/canvases/kid', { method: 'PUT', body: {} });
    await apiJson(d, '/api/canvases/kid/threads', { body: { text: 'from before', actor: 'human' } });
    const parent = await viewer(d, 'mom');
    expect((await parent.take('threads')).threads).toEqual([]);
    await apiJson(d, '/api/canvases/mom/elements', { body: { elements: [el('card', { type: 'embeddable', link: 'board:kid' })] } });
    expect((await parent.take('threads')).threads.map((t) => [t.board, t.id])).toEqual([['kid', 't1']]);
  });
});
