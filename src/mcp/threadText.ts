/**
 * How comment threads read to the agent: the notice its session gets when the human writes in one, the lines of
 * canvas_threads and canvas_read, and the markdown a board's threads export to.
 */
import { describeScene } from '../shared/describe.js';
import { idsInRegion, resolveIds } from '../shared/handoff.js';
import type { BoardPreference, ExElement } from '../shared/protocol.js';
import { unreadBy, type BoardThread, type Thread, type ThreadMessage, type ThreadStatus } from '../shared/threads.js';

/** Earlier messages shown before the new ones in a notice. */
const EARLIER = 2;
const EARLIER_CHARS = 300;
const LAST_CHARS = 120;
const MAX_ANCHOR_LINES = 8;

const r = (n: number) => Math.round(n);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);
const who = (m: ThreadMessage) => (m.author === 'human' ? 'human' : 'agent');
const fileNote = (m: ThreadMessage) => (m.file ? ` [file: ${m.file}]` : '');
const boardName = (t: BoardThread) => (t.boardTitle && t.boardTitle !== t.board ? `"${t.boardTitle}" [${t.board}]` : `[${t.board}]`);

/** Where the thread is pinned, as lines describing the elements still there, else the place it was started. */
export function describeAnchor(thread: Thread, elements: ExElement[]): string[] {
  const { anchor } = thread;
  let ids = resolveIds(elements, anchor.ids);
  if (!ids.length && anchor.region) ids = idsInRegion(elements, anchor.region);
  const place = anchor.region
    ? `region (${r(anchor.region.x)},${r(anchor.region.y)}) ${r(anchor.region.width)}×${r(anchor.region.height)}`
    : anchor.point
      ? `point (${r(anchor.point.x)},${r(anchor.point.y)})`
      : '';
  if (!ids.length) {
    const gone = anchor.ids.length ? `its ${plural(anchor.ids.length, 'element')} ${anchor.ids.length === 1 ? 'was' : 'were'} deleted` : '';
    return [`Pinned to ${[place, gone].filter(Boolean).join('; ') || 'the board as a whole'}.`];
  }
  const lines = describeScene(elements, { ids, maxElements: MAX_ANCHOR_LINES }).split('\n').slice(1);
  return [`Pinned to ${plural(ids.length, 'element')}${place ? ` (${place})` : ''}:`, ...lines.map((l) => `  ${l}`)];
}

const replyCall = (t: BoardThread) => `canvas_threads {"action":"reply","board":"${t.board}","thread":"${t.id}","text":"…"}`;

/** What the agent session gets when the human opens a thread or writes in one. */
export function formatThreadNotice(thread: BoardThread, elements: ExElement[], others: readonly BoardThread[], prefs: readonly BoardPreference[] = []): string {
  const first = Math.min(thread.seen.agent, thread.messages.length - 1);
  // The agent's own replies mark the thread read, so what follows its read mark is the human's.
  const fresh = thread.messages.slice(first);
  const earlier = thread.messages.slice(Math.max(0, first - EARLIER), first);
  const opened = thread.messages.length === 1;
  const lines = [
    `Whiteboard: the human ${opened ? 'opened' : 'wrote in'} thread ${thread.id} "${thread.title}" on the board ${boardName(thread)}${thread.tags.length ? ` (${thread.tags.join(', ')})` : ''}.`,
    ...describeAnchor(thread, elements),
  ];
  if (earlier.length) {
    lines.push(`Earlier (${earlier.length} of ${first}):`, ...earlier.map((m) => `  ${who(m)}: ${JSON.stringify(clip(m.text, EARLIER_CHARS))}${fileNote(m)}`));
  }
  lines.push(opened ? 'Message:' : 'New:', ...fresh.map((m) => `  ${who(m)}: ${JSON.stringify(m.text)}${fileNote(m)}`));
  const rules = prefs.filter((p) => p.active && p.kind === 'instruction');
  if (rules.length) lines.push("The human's preferences for this board:", ...rules.map((p) => `- ${p.text}`));
  lines.push(
    `Answer in the thread (the human reads it there): ${replyCall(thread)}. If a subagent or a run will answer it, reply with status "working" and say how; it can reply in the thread itself with the same call.`,
  );
  const waiting = others.filter((t) => !(t.board === thread.board && t.id === thread.id) && t.status !== 'resolved' && (unreadBy(t, 'agent') > 0 || t.status === 'open'));
  if (waiting.length) lines.push(`Also waiting for you: ${waiting.map((t) => `${t.board === thread.board ? '' : `${t.board}/`}${t.id}`).join(', ')} (canvas_threads list).`);
  return lines.join('\n');
}

const STATUS_ORDER: Record<ThreadStatus, number> = { open: 0, working: 1, answered: 2, resolved: 3 };

/** Threads needing the agent first (unread, then open), then working, answered, resolved; newest change first within. */
export function sortThreads(threads: BoardThread[]): BoardThread[] {
  return [...threads].sort(
    (a, b) => Number(unreadBy(b, 'agent') > 0) - Number(unreadBy(a, 'agent') > 0) || STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updated - a.updated,
  );
}

const ago = (now: number, at: number): string => {
  const min = Math.round((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};

/** One line per thread: id (with its board when not `here`), status, unread count, title, tags, last message. */
export function threadLine(t: BoardThread, here: string, now = Date.now()): string {
  const unread = unreadBy(t, 'agent');
  const last = t.messages[t.messages.length - 1]!;
  const id = t.board === here ? t.id : `${t.board}/${t.id}`;
  return `- ${id} ${t.status}${unread ? ` · ${unread} new` : ''} · "${t.title}"${t.tags.length ? ` · ${t.tags.join(', ')}` : ''} · ${who(last)} ${ago(now, last.at)}: ${JSON.stringify(clip(last.text, LAST_CHARS))}`;
}

/** A count line for canvas_read and tool results: undefined when no thread needs the agent. */
export function threadsWaiting(threads: readonly BoardThread[]): string | undefined {
  const waiting = threads.filter((t) => t.status !== 'resolved' && (unreadBy(t, 'agent') > 0 || t.status === 'open'));
  if (!waiting.length) return undefined;
  return `${plural(waiting.length, 'comment thread')} waiting for you (${waiting.map((t) => t.id).slice(0, 8).join(', ')}${waiting.length > 8 ? ', …' : ''}): canvas_threads.`;
}

/** The whole thread for canvas_threads read. */
export function formatThread(t: BoardThread, elements: ExElement[]): string {
  return [
    `Thread ${t.id} "${t.title}" on ${boardName(t)}: ${t.status}${t.tags.length ? ` · ${t.tags.join(', ')}` : ''} · ${plural(t.messages.length, 'message')}.`,
    ...describeAnchor(t, elements),
    ...t.messages.map((m) => `[${new Date(m.at).toISOString().slice(0, 16).replace('T', ' ')}] ${who(m)}: ${m.text}${fileNote(m)}`),
  ].join('\n');
}

/** A board's threads as markdown, for a ledger or notes to link to. */
export function threadsMarkdown(boardTitle: string, threads: readonly BoardThread[]): string {
  const out = [`# Threads: ${boardTitle}`, ''];
  if (!threads.length) out.push('No threads.', '');
  for (const t of threads) {
    out.push(`## ${t.board}/${t.id}: ${t.title}`, '', `Status: ${t.status}${t.tags.length ? ` · Tags: ${t.tags.join(', ')}` : ''}`, '');
    for (const m of t.messages) {
      const body = m.text.split('\n').join('\n> ');
      out.push(`> **${who(m)}** (${new Date(m.at).toISOString().slice(0, 16).replace('T', ' ')})${m.file ? ` · [${m.file}](${m.file})` : ''}`, `> ${body}`, '');
    }
  }
  return out.join('\n');
}
