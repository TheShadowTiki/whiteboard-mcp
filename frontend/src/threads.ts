/** Comment threads in the viewer, without the DOM: the list kept from the daemon's messages, markers, filters. Unit-tested on its own. */
import { elementBox } from '../../src/shared/handoff';
import type { ExElement, Point } from '../../src/shared/protocol';
import { unreadBy, type BoardThread, type ThreadStatus } from '../../src/shared/threads';

export const threadKey = (t: Pick<BoardThread, 'board' | 'id'>) => `${t.board}/${t.id}`;

/** The list after a daemon message: `threads` replaces it, `thread` adds or updates one, `threadRemoved` drops one. */
export function applyThread(list: readonly BoardThread[], change: { thread: BoardThread } | { removed: { board: string; id: string } }): BoardThread[] {
  if ('removed' in change) return list.filter((t) => threadKey(t) !== threadKey(change.removed));
  const key = threadKey(change.thread);
  const i = list.findIndex((t) => threadKey(t) === key);
  if (i < 0) return [...list, change.thread];
  // A late echo of an older state never overwrites a newer one.
  if (list[i]!.updated > change.thread.updated || list[i]!.messages.length > change.thread.messages.length) return list as BoardThread[];
  const next = [...list];
  next[i] = change.thread;
  return next;
}

export type ThreadFilter = 'active' | 'all';

const ORDER: Record<ThreadStatus, number> = { answered: 0, open: 1, working: 2, resolved: 3 };

/**
 * The panel's list: this board's threads before nested boards', then those waiting for the human (unread first,
 * then answered), then open and working, newest change first; resolved ones only with `all`.
 */
export function visibleThreads(list: readonly BoardThread[], here: string, filter: ThreadFilter): BoardThread[] {
  return list
    .filter((t) => filter === 'all' || t.status !== 'resolved')
    .sort(
      (a, b) =>
        Number(b.board === here) - Number(a.board === here) ||
        Number(unreadBy(b, 'human') > 0) - Number(unreadBy(a, 'human') > 0) ||
        ORDER[a.status] - ORDER[b.status] ||
        b.updated - a.updated,
    );
}

/** Threads with something the human hasn't read, not counting resolved ones. */
export function unreadCount(list: readonly BoardThread[]): number {
  return list.filter((t) => t.status !== 'resolved' && unreadBy(t, 'human') > 0).length;
}

/**
 * Where a thread's marker sits in scene coordinates: the top-right corner of its live anchor elements (so it follows
 * them), else of its region, else its point; undefined when it has no place (a thread on the whole board).
 */
export function markerPoint(thread: BoardThread, byId: ReadonlyMap<string, ExElement>): Point | undefined {
  const boxes = thread.anchor.ids.flatMap((id) => {
    const el = byId.get(id);
    return el && !el.isDeleted ? [elementBox(el)] : [];
  });
  if (boxes.length) return { x: Math.max(...boxes.map((b) => b[2])), y: Math.min(...boxes.map((b) => b[1])) };
  const g = thread.anchor.region;
  if (g) return { x: g.x + g.width, y: g.y };
  return thread.anchor.point;
}

/** The scene area to bring into view for a thread: its anchor elements' box, else its region, else around its point. */
export function anchorArea(thread: BoardThread, byId: ReadonlyMap<string, ExElement>): { x: number; y: number; width: number; height: number } | undefined {
  const boxes = thread.anchor.ids.flatMap((id) => {
    const el = byId.get(id);
    return el && !el.isDeleted ? [elementBox(el)] : [];
  });
  if (boxes.length) {
    const x = Math.min(...boxes.map((b) => b[0]));
    const y = Math.min(...boxes.map((b) => b[1]));
    return { x, y, width: Math.max(...boxes.map((b) => b[2])) - x, height: Math.max(...boxes.map((b) => b[3])) - y };
  }
  if (thread.anchor.region) return thread.anchor.region;
  const p = thread.anchor.point;
  return p ? { x: p.x - 150, y: p.y - 100, width: 300, height: 200 } : undefined;
}

export const STATUS_LABEL: Record<ThreadStatus, string> = { open: 'open', working: 'agent working', answered: 'answered', resolved: 'resolved' };
