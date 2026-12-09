import { parseBoardLink, parseViewerPath } from '../../src/shared/protocol';

const TRAIL_KEY = 'whiteboard-mcp:trail';
const MAX_TRAIL = 20;

export interface TrailStep {
  id: string;
  title: string;
  url: string;
}

/**
 * The viewer page of another board on the same daemon: the board id swapped in this page's own path, else in the
 * daemon's direct page (a proxy mounted this page at its root). Undefined when neither path names a board.
 */
export function boardPageUrl(id: string, loc: Pick<Location, 'pathname' | 'href' | 'search'> = window.location, directPage?: string): string | undefined {
  const swap = (href: string): string | undefined => {
    const u = new URL(href);
    const v = parseViewerPath(u.pathname);
    if (!v) return undefined;
    u.pathname = `/c/${encodeURIComponent(id)}/${encodeURIComponent(v.token)}/`;
    u.hash = '';
    return u.href;
  };
  if (parseViewerPath(loc.pathname)) return swap(loc.href);
  return directPage ? swap(directPage) : undefined;
}

/** Boards visited on the way down, in this tab, so a nested board can offer the way back up. */
export const trail = {
  read(): TrailStep[] {
    try {
      const list = JSON.parse(window.sessionStorage.getItem(TRAIL_KEY) ?? '[]') as unknown;
      return Array.isArray(list) ? (list as TrailStep[]).filter((s) => s && typeof s.id === 'string' && typeof s.url === 'string') : [];
    } catch {
      return [];
    }
  },
  write(list: TrailStep[]): void {
    try {
      window.sessionStorage.setItem(TRAIL_KEY, JSON.stringify(list.slice(-MAX_TRAIL)));
    } catch {
      // storage unavailable: no way back up, the browser's Back still works
    }
  },
  /** The trail as seen from board `here`: anything from `here` on is dropped (we came back up, e.g. with Back). */
  at(here: string): TrailStep[] {
    const list = trail.read();
    const i = list.findIndex((s) => s.id === here);
    const kept = i === -1 ? list : list.slice(0, i);
    if (kept.length !== list.length) trail.write(kept);
    return kept;
  },
};

interface Placed {
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number;
  link?: string | null;
  isDeleted?: boolean;
}

/** The nested board drawn at scene point (x, y), topmost first (later elements are drawn on top), rotation included. */
export function boardAt(elements: readonly Placed[], x: number, y: number): string | undefined {
  for (let i = elements.length - 1; i >= 0; i--) {
    const el = elements[i]!;
    if (el.isDeleted || el.type !== 'embeddable') continue;
    const id = parseBoardLink(el.link);
    if (!id) continue;
    // Undo the element's rotation about its centre, then test the upright box.
    const cx = el.x + el.width / 2;
    const cy = el.y + el.height / 2;
    const a = -(el.angle ?? 0);
    const dx = x - cx;
    const dy = y - cy;
    const rx = dx * Math.cos(a) - dy * Math.sin(a);
    const ry = dx * Math.sin(a) + dy * Math.cos(a);
    if (Math.abs(rx) <= Math.abs(el.width) / 2 && Math.abs(ry) <= Math.abs(el.height) / 2) return id;
  }
  return undefined;
}
