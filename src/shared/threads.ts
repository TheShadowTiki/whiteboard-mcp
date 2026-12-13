/**
 * Comment threads on a board: a conversation pinned to a spot (elements, a region or a point), with a status the
 * human sees at a glance. The rules live here (validation, who may set what, unread counts), dependency-free like
 * protocol.ts, so the daemon, the MCP server and the viewer all apply the same ones.
 */
import { parsePoint, parseRegion, HandoffInputError } from './handoff.js';
import type { Actor, Point, Region } from './protocol.js';

/**
 * `open`: waiting for the agent. `working`: the agent (or a subagent it started) is on it. `answered`: the agent
 * replied and waits for the human. `resolved`: settled; hidden from the default list.
 */
export type ThreadStatus = 'open' | 'working' | 'answered' | 'resolved';
export const THREAD_STATUSES: readonly ThreadStatus[] = ['open', 'working', 'answered', 'resolved'];

/** Where a thread is pinned: elements (it follows them), and the point or region it was started from. */
export interface ThreadAnchor {
  ids: string[];
  point?: Point;
  region?: Region;
}

export interface ThreadMessage {
  author: Actor;
  text: string;
  at: number;
  /** A file the message points at (a figure, a report), as given; never read by the daemon. */
  file?: string;
}

export interface Thread {
  /** `t<n>`, unique on its board and never reused. */
  id: string;
  title: string;
  status: ThreadStatus;
  tags: string[];
  anchor: ThreadAnchor;
  messages: ThreadMessage[];
  created: number;
  updated: number;
  /** How many messages each side has read. */
  seen: { human: number; agent: number };
}

/** A thread with the board it is on, as lists spanning a board and its nested boards give it. */
export interface BoardThread extends Thread {
  board: string;
  boardTitle: string;
}

/** Opening a thread: its first message, where it is pinned, and optionally a title, tags and status. */
export interface NewThread {
  text: string;
  title?: string;
  tags?: string[];
  status?: ThreadStatus;
  file?: string;
  ids?: string[];
  point?: Point;
  region?: Region;
}

/** A change to a thread: a message, a new status, new tags, or marking it read. Any combination. */
export interface ThreadPost {
  text?: string;
  file?: string;
  status?: ThreadStatus;
  tags?: string[];
  /** Marks every message read for the author. */
  seen?: boolean;
}

export const MAX_THREAD_TEXT = 4000;
export const MAX_THREAD_TITLE = 120;
export const MAX_THREAD_TAGS = 8;
export const MAX_THREAD_TAG = 40;
export const MAX_THREAD_FILE = 1024;
export const MAX_THREAD_IDS = 50;
export const MAX_THREADS = 200;
export const MAX_THREAD_MESSAGES = 200;
/** All thread text on one board: keeps a board file small enough to load and send at once. */
export const MAX_BOARD_THREAD_CHARS = 1_000_000;
export const THREAD_ID_PATTERN = /^t[1-9][0-9]{0,5}$/;

export class ThreadInputError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function boundedText(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new ThreadInputError(`${field} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new ThreadInputError(`${field} exceeds ${max} characters`);
  return s || undefined;
}

export function parseStatus(v: unknown): ThreadStatus | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !THREAD_STATUSES.includes(v as ThreadStatus)) throw new ThreadInputError(`status must be one of ${THREAD_STATUSES.join(', ')}`);
  return v as ThreadStatus;
}

export function parseTags(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_THREAD_TAGS) throw new ThreadInputError(`tags must be an array of at most ${MAX_THREAD_TAGS} strings`);
  const tags = v.map((t) => {
    if (typeof t !== 'string' || !t.trim() || t.trim().length > MAX_THREAD_TAG) throw new ThreadInputError(`each tag must be a non-empty string of at most ${MAX_THREAD_TAG} characters`);
    return t.trim();
  });
  return [...new Set(tags)];
}

function parseIds(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_THREAD_IDS || !v.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256)) {
    throw new ThreadInputError(`ids must be an array of at most ${MAX_THREAD_IDS} element ids`);
  }
  return [...new Set(v as string[])];
}

/** Point and region with the handoff's rules, reported as thread input errors. */
function place<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof HandoffInputError) throw new ThreadInputError(err.message);
    throw err;
  }
}

export function parseNewThread(msg: unknown): NewThread {
  if (!isObject(msg)) throw new ThreadInputError('thread must be an object');
  const text = boundedText(msg.text, 'text', MAX_THREAD_TEXT);
  if (!text) throw new ThreadInputError('a thread starts with a message: text must be a non-empty string');
  const title = boundedText(msg.title, 'title', MAX_THREAD_TITLE);
  const file = boundedText(msg.file, 'file', MAX_THREAD_FILE);
  const tags = parseTags(msg.tags);
  const status = parseStatus(msg.status);
  const ids = parseIds(msg.ids);
  const point = place(() => parsePoint(msg.point));
  const region = place(() => parseRegion(msg.region));
  return { text, ids, ...(title ? { title } : {}), ...(file ? { file } : {}), ...(tags ? { tags } : {}), ...(status ? { status } : {}), ...(point ? { point } : {}), ...(region ? { region } : {}) };
}

export function parseThreadPost(msg: unknown): ThreadPost {
  if (!isObject(msg)) throw new ThreadInputError('post must be an object');
  const text = boundedText(msg.text, 'text', MAX_THREAD_TEXT);
  const file = boundedText(msg.file, 'file', MAX_THREAD_FILE);
  if (file && !text) throw new ThreadInputError('file needs text to go with it');
  const status = parseStatus(msg.status);
  const tags = parseTags(msg.tags);
  if (msg.seen !== undefined && typeof msg.seen !== 'boolean') throw new ThreadInputError('seen must be a boolean');
  const post: ThreadPost = { ...(text ? { text } : {}), ...(file ? { file } : {}), ...(status ? { status } : {}), ...(tags ? { tags } : {}), ...(msg.seen === true ? { seen: true } : {}) };
  if (!post.text && !post.status && !post.tags && !post.seen) throw new ThreadInputError('nothing to change: pass text, status, tags or seen');
  return post;
}

/** A title from the first message when none is given: its first line, shortened. */
export function titleFrom(text: string): string {
  const line = text.split('\n').find((l) => l.trim())?.trim() ?? '';
  return line.length <= 60 ? line : `${line.slice(0, 59).replace(/\s+\S*$/, '')}…`;
}

const chars = (t: Thread): number => t.title.length + t.messages.reduce((n, m) => n + m.text.length + (m.file?.length ?? 0), 0);

export function threadChars(threads: readonly Thread[]): number {
  return threads.reduce((n, t) => n + chars(t), 0);
}

/**
 * The status after a message: a human writing reopens the thread for the agent (unless they set a status
 * themselves); an agent replying leaves it answered unless it says it is still working.
 */
function statusAfter(author: Actor, thread: Thread, post: ThreadPost): ThreadStatus {
  if (post.status) return post.status;
  if (!post.text) return thread.status;
  return author === 'human' ? 'open' : 'answered';
}

/** Opens a thread on a board's list (mutating it); `next` is the board's next thread number. */
export function openThread(threads: Thread[], input: NewThread, author: Actor, now: number, next: number): Thread {
  if (threads.length >= MAX_THREADS) throw new ThreadInputError(`a board holds at most ${MAX_THREADS} threads; resolve and remove old ones first`);
  const thread: Thread = {
    id: `t${next}`,
    title: input.title ?? titleFrom(input.text),
    status: input.status ?? (author === 'human' ? 'open' : 'working'),
    tags: input.tags ?? [],
    anchor: { ids: input.ids ?? [], ...(input.point ? { point: input.point } : {}), ...(input.region ? { region: input.region } : {}) },
    messages: [{ author, text: input.text, at: now, ...(input.file ? { file: input.file } : {}) }],
    created: now,
    updated: now,
    seen: { human: author === 'human' ? 1 : 0, agent: author === 'agent' ? 1 : 0 },
  };
  if (threadChars(threads) + chars(thread) > MAX_BOARD_THREAD_CHARS) throw new ThreadInputError(`the board's threads exceed ${MAX_BOARD_THREAD_CHARS} characters`);
  threads.push(thread);
  return thread;
}

/** Applies a post to a thread (mutating it). Returns whether anything changed. */
export function postToThread(threads: readonly Thread[], thread: Thread, post: ThreadPost, author: Actor, now: number): boolean {
  let changed = false;
  if (post.text) {
    if (thread.messages.length >= MAX_THREAD_MESSAGES) throw new ThreadInputError(`a thread holds at most ${MAX_THREAD_MESSAGES} messages; open a new thread to go on`);
    const added = post.text.length + (post.file?.length ?? 0);
    if (threadChars(threads) + added > MAX_BOARD_THREAD_CHARS) throw new ThreadInputError(`the board's threads exceed ${MAX_BOARD_THREAD_CHARS} characters`);
  }
  const status = statusAfter(author, thread, post);
  if (post.text) {
    thread.messages.push({ author, text: post.text, at: now, ...(post.file ? { file: post.file } : {}) });
    changed = true;
  }
  if (status !== thread.status) {
    thread.status = status;
    changed = true;
  }
  if (post.tags && post.tags.join('\0') !== thread.tags.join('\0')) {
    thread.tags = post.tags;
    changed = true;
  }
  // Writing in a thread means having read it.
  if (post.seen || post.text) {
    if (thread.seen[author] !== thread.messages.length) changed = true;
    thread.seen[author] = thread.messages.length;
  }
  if (changed) thread.updated = now;
  return changed;
}

/** Messages from the other side that `reader` hasn't read. */
export function unreadBy(thread: Thread, reader: Actor): number {
  let n = 0;
  for (let i = thread.seen[reader]; i < thread.messages.length; i++) if (thread.messages[i]!.author !== reader) n++;
  return n;
}

/** Threads as read from disk: anything malformed is dropped, so a bad entry never loses the board. */
export function parseStoredThreads(v: unknown): Thread[] {
  if (!Array.isArray(v)) return [];
  const out: Thread[] = [];
  for (const t of v) {
    if (!isObject(t) || typeof t.id !== 'string' || !THREAD_ID_PATTERN.test(t.id) || typeof t.title !== 'string' || !Array.isArray(t.messages)) continue;
    const messages = (t.messages as unknown[]).filter(
      (m): m is ThreadMessage => isObject(m) && (m.author === 'human' || m.author === 'agent') && typeof m.text === 'string' && typeof m.at === 'number',
    );
    if (!messages.length) continue;
    const status = THREAD_STATUSES.includes(t.status as ThreadStatus) ? (t.status as ThreadStatus) : 'open';
    const anchor = isObject(t.anchor) ? t.anchor : {};
    const seen = isObject(t.seen) ? t.seen : {};
    const count = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? Math.min(n, messages.length) : 0);
    let point: Point | undefined;
    let region: Region | undefined;
    try {
      point = parsePoint(anchor.point);
      region = parseRegion(anchor.region);
    } catch {
      // A bad place only loses the place; the elements still anchor it.
    }
    out.push({
      id: t.id,
      title: t.title,
      status,
      tags: Array.isArray(t.tags) ? t.tags.filter((x): x is string => typeof x === 'string') : [],
      anchor: { ids: Array.isArray(anchor.ids) ? anchor.ids.filter((x): x is string => typeof x === 'string') : [], ...(point ? { point } : {}), ...(region ? { region } : {}) },
      messages,
      created: typeof t.created === 'number' ? t.created : messages[0]!.at,
      updated: typeof t.updated === 'number' ? t.updated : messages[messages.length - 1]!.at,
      seen: { human: count(seen.human), agent: count(seen.agent) },
    });
  }
  return out;
}

/** The next free thread number after the ones on the board (numbers are never reused). */
export function nextThreadNumber(threads: readonly Thread[], floor = 1): number {
  let n = floor;
  for (const t of threads) n = Math.max(n, Number(t.id.slice(1)) + 1);
  return n;
}
