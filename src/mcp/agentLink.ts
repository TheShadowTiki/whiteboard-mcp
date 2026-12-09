/**
 * Lets the human wake this agent session from the board ("Send to agent"). Holds a socket to the daemon
 * (`API.agentWs`), tells it which boards this session's chats are on, and turns each handoff the daemon
 * forwards into a message in the session's inbox (inbox.ts). Only runs when the agent app offers an inbox.
 */
import { existsSync } from 'node:fs';
import WebSocket from 'ws';
import type { CanvasClient } from '../canvas/client.js';
import { API, type AgentHandoff, type AgentMessage } from '../shared/protocol.js';
import { parseHandoff } from '../shared/handoff.js';
import { formatHandoff } from './handoffMessage.js';
import { formatThreadNotice } from './threadText.js';
import { THREAD_ID_PATTERN } from '../shared/threads.js';
import { deliver as deliverToInbox, type Inbox } from './inbox.js';
import { sessionFromEnv, SessionNamer, type SessionIdentity } from './sessionName.js';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const debug = (msg: string): void => {
  if (process.env.WHITEBOARD_DEBUG === '1') process.stderr.write(`[whiteboard-mcp] ${msg}\n`);
};

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 5000;
const SNAPSHOT_TIMEOUT_MS = 3000;
/** How often the link re-reads the session's name and checks the session is still there. */
const TICK_MS = 15_000;

export interface AgentLinkOptions {
  inbox: Inbox;
  /** The daemon client; may start or find the daemon. */
  connect: () => Promise<CanvasClient>;
  /** Replaceable in tests. */
  deliver?: (inbox: Inbox, text: string) => Promise<void>;
  minRetryMs?: number;
  /** Who this session is, for the board's session picker. Default: from Claude Code's environment. */
  identity?: SessionIdentity;
  /** The session's current name. Default: read from its Claude Code transcript. */
  name?: () => string | undefined;
  /**
   * Whether the session can still take a handoff. Default: its inbox socket exists and the agent app that
   * started this server is still its parent. A server left behind by a closed session (or whose inbox is
   * gone) then drops off the board's picker instead of swallowing what the human sends.
   */
  alive?: () => boolean;
  tickMs?: number;
}

export class AgentLink {
  /** The board each chat of this process is on (the last one its tool calls touched). */
  private readonly boards = new Map<string, string>();
  private ws?: WebSocket;
  private retryTimer?: NodeJS.Timeout;
  private retryMs: number;
  private stopped = false;
  private started = false;
  private readonly identity: SessionIdentity;
  private readonly readName: () => string | undefined;
  private readonly alive: () => boolean;
  private readonly startedAt = Date.now();
  private name?: string;
  private tickTimer?: NodeJS.Timeout;

  constructor(private readonly opts: AgentLinkOptions) {
    this.retryMs = opts.minRetryMs ?? MIN_RETRY_MS;
    this.identity = opts.identity ?? sessionFromEnv();
    if (opts.name) this.readName = opts.name;
    else {
      const namer = new SessionNamer(this.identity.sessionId);
      this.readName = () => namer.name();
    }
    if (opts.alive) this.alive = opts.alive;
    else {
      const parent = process.ppid;
      this.alive = () => process.ppid === parent && existsSync(opts.inbox.socket);
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.tickTimer = setInterval(() => this.tick(), this.opts.tickMs ?? TICK_MS);
    this.tickTimer.unref();
    void this.open();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const ws = this.ws;
    this.ws = undefined;
    ws?.removeAllListeners();
    ws?.on('error', () => {});
    ws?.terminate();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** A tool call of `chat` touched `board`: the board is now that chat's, and this session the latest on it. */
  used(chat: string, board: string): void {
    const before = this.boards.get(chat);
    this.boards.set(chat, board);
    if (before !== board) this.send({ t: 'boards', boards: this.boardList() });
    this.send({ t: 'active', board });
  }

  /** Drops off the board while the session can't take a handoff; reports a new name. */
  private tick(): void {
    if (this.stopped) return;
    if (!this.alive()) {
      if (this.ws) {
        debug('agent link: session gone (inbox missing or agent app exited); leaving the board');
        this.ws.terminate();
      }
      return;
    }
    const name = this.currentName();
    if (name && name !== this.name) {
      this.name = name;
      this.send({ t: 'name', name });
    }
  }

  private currentName(): string | undefined {
    try {
      return this.readName();
    } catch {
      return undefined;
    }
  }

  private boardList(): string[] {
    return [...new Set(this.boards.values())];
  }

  private send(msg: AgentMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    if (!this.alive()) return this.retry();
    let client: CanvasClient;
    try {
      client = await this.opts.connect();
      // Finds a daemon that restarted (maybe on another port) before we dial it.
      await client.health();
    } catch (err) {
      debug(`agent link: no daemon yet: ${err instanceof Error ? err.message : String(err)}`);
      return this.retry();
    }
    if (this.stopped) return;
    const url = `${client.baseUrl.replace(/^http/, 'ws')}${API.agentWs}?token=${encodeURIComponent(client.token)}`;
    const ws = new WebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS });
    this.ws = ws;
    ws.on('open', () => {
      this.retryMs = this.opts.minRetryMs ?? MIN_RETRY_MS;
      this.name = this.currentName();
      const { sessionId, folder } = this.identity;
      this.send({
        t: 'hello',
        boards: this.boardList(),
        pid: process.pid,
        startedAt: this.startedAt,
        ...(sessionId ? { sessionId } : {}),
        ...(folder ? { folder } : {}),
        ...(this.name ? { name: this.name } : {}),
      });
      debug('agent link: connected');
    });
    ws.on('message', (data) => void this.onMessage(client, data.toString()));
    ws.on('error', (err) => debug(`agent link: ${err.message}`));
    ws.on('close', () => {
      if (this.ws === ws) this.ws = undefined;
      this.retry();
    });
  }

  private retry(): void {
    if (this.stopped || this.retryTimer) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.open();
    }, wait);
    this.retryTimer.unref();
  }

  private async onMessage(client: CanvasClient, raw: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObject(msg) || (msg.t !== 'handoff' && msg.t !== 'thread') || typeof msg.reqId !== 'string' || typeof msg.canvasId !== 'string') return;
    const reqId = msg.reqId;
    if (msg.t === 'thread') return this.onThread(client, reqId, msg.canvasId, msg.thread);
    try {
      const handoff: AgentHandoff = {
        t: 'handoff',
        reqId,
        canvasId: msg.canvasId,
        title: typeof msg.title === 'string' ? msg.title : '',
        at: typeof msg.at === 'number' ? msg.at : Date.now(),
        ...parseHandoff(msg),
      };
      const [snap, prefs] = await withTimeout(Promise.all([client.snapshot(handoff.canvasId), client.boardPreferences(handoff.canvasId).catch(() => [])]), SNAPSHOT_TIMEOUT_MS, 'reading the board');
      await (this.opts.deliver ?? deliverToInbox)(this.opts.inbox, formatHandoff(handoff, snap.elements, prefs));
      this.send({ t: 'delivered', reqId, ok: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      debug(`agent link: handoff not delivered: ${error}`);
      this.send({ t: 'delivered', reqId, ok: false, error });
    }
  }

  /** The human wrote in a thread: tells the session what, where, and how to answer in the thread. */
  private async onThread(client: CanvasClient, reqId: string, board: string, threadId: unknown): Promise<void> {
    try {
      if (typeof threadId !== 'string' || !THREAD_ID_PATTERN.test(threadId)) throw new Error('invalid thread id');
      const [thread, snap, others, prefs] = await withTimeout(
        Promise.all([client.thread(board, threadId), client.snapshot(board), client.threads(board), client.boardPreferences(board).catch(() => [])]),
        SNAPSHOT_TIMEOUT_MS,
        'reading the thread',
      );
      await (this.opts.deliver ?? deliverToInbox)(this.opts.inbox, formatThreadNotice(thread, snap.elements, others, prefs));
      this.send({ t: 'delivered', reqId, ok: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      debug(`agent link: thread message not delivered: ${error}`);
      this.send({ t: 'delivered', reqId, ok: false, error });
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out ${what}`)), ms)))]).finally(() => clearTimeout(timer));
}
