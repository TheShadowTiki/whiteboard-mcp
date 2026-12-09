import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { removeTempDir } from '../helpers/cleanup.js';
import type { CanvasClient } from '../../src/canvas/client.js';
import { startDaemon, type Daemon } from '../../src/canvas/daemon.js';
import { AgentLink } from '../../src/mcp/agentLink.js';
import type { AgentTargets, ServerMessage } from '../../src/shared/protocol.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'wb-link-'));
  const d: Daemon = await startDaemon({ port: 0, dir: join(root, 'state'), frontendDir: join(root, 'frontend'), hostGraceMs: 0 });
  cleanups.push(() => removeTempDir(root), () => d.close());
  const client = { baseUrl: `http://127.0.0.1:${d.port}`, token: d.token, health: async () => ({}) } as unknown as CanvasClient;
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws?canvas=b1&token=${d.token}`);
  cleanups.push(() => ws.terminate());
  let latest: AgentTargets = { sessions: [] };
  ws.on('message', (m) => {
    const msg = JSON.parse(String(m)) as ServerMessage;
    if (msg.t === 'agents') latest = msg;
  });
  await new Promise((r) => ws.once('open', r));
  return { d, client, targets: () => latest };
}

describe('agent link: the session as the board\'s picker shows it', () => {
  it('says who it is, follows renames, and leaves while the session is gone', async () => {
    const { client, targets } = await setup();
    let name: string | undefined = 'First name';
    let alive = true;
    const link = new AgentLink({
      inbox: { socket: '/unused', token: 't' },
      connect: async () => client,
      identity: { sessionId: 'sid-1', folder: '/work/repo' },
      name: () => name,
      alive: () => alive,
      tickMs: 20,
      minRetryMs: 20,
    });
    cleanups.push(() => link.stop());
    link.start();
    await until(() => targets().sessions.length === 1);
    expect(targets().sessions[0]).toMatchObject({ name: 'First name', sessionId: 'sid-1', folder: '/work/repo', pid: process.pid, onBoard: false });

    link.used('chat', 'b1');
    await until(() => targets().auto !== undefined);
    name = 'Renamed';
    await until(() => targets().sessions[0]?.name === 'Renamed');

    alive = false;
    await until(() => targets().sessions.length === 0);
    alive = true;
    await until(() => targets().sessions.length === 1);
  });
});

describe('agent link: comment threads', () => {
  it('tells the session what the human wrote in a thread and confirms delivery', async () => {
    const { d } = await setup();
    const { CanvasClient } = await import('../../src/canvas/client.js');
    const real = Object.assign(Object.create(CanvasClient.prototype), { endpoint: { baseUrl: `http://127.0.0.1:${d.port}`, token: d.token, version: '0' }, opts: {} }) as CanvasClient;
    const delivered: string[] = [];
    const link = new AgentLink({
      inbox: { socket: '/unused', token: 't' },
      connect: async () => real,
      deliver: async (_inbox, text) => void delivered.push(text),
      identity: {},
      name: () => undefined,
      alive: () => true,
      minRetryMs: 20,
    });
    cleanups.push(() => link.stop());
    link.start();
    await until(() => d.stats().agents === 1);
    link.used('chat', 'b1');

    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws?canvas=b1&token=${d.token}`);
    cleanups.push(() => ws.terminate());
    const got: ServerMessage[] = [];
    ws.on('message', (m) => got.push(JSON.parse(String(m)) as ServerMessage));
    await new Promise((r) => ws.once('open', r));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ t: 'threadOpen', reqId: 'r', text: 'why skirt the basin edge?' }));
    await until(() => got.some((m) => m.t === 'threadDelivery'));
    expect(got.find((m) => m.t === 'threadDelivery')).toMatchObject({ result: 'agent' });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/^Whiteboard: the human opened thread t1 "why skirt the basin edge\?" on the board \[b1\]/);
  });
});
