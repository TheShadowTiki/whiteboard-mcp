import { exportToSvg } from '@excalidraw/excalidraw';
import { useEffect, useRef, useState } from 'react';
import { VIEWER_PEEK, type BoardPeek } from '../../src/shared/protocol';

/** How often a nested board's preview checks for changes (only `rev` travels when nothing changed). */
const PEEK_MS = 2500;
const PEEK_TIMEOUT_MS = 8000;

/** The preview a nested board shows inside its parent: the child's scene, kept current, and a way in. */
export function BoardCard({ id, theme, active, onOpen }: { id: string; theme: 'light' | 'dark'; active: boolean; onOpen: () => void }) {
  const [peek, setPeek] = useState<BoardPeek | undefined>();
  const [failed, setFailed] = useState(false);
  const scene = useRef<Pick<BoardPeek, 'elements' | 'files'>>({});
  const [sceneRev, setSceneRev] = useState(-2);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ctrl: AbortController | undefined;
    let rev: number | undefined;
    const tick = async () => {
      if (document.visibilityState === 'visible') {
        ctrl = new AbortController();
        const giveUp = setTimeout(() => ctrl?.abort(), PEEK_TIMEOUT_MS);
        try {
          const url = new URL(`${VIEWER_PEEK}${encodeURIComponent(id)}${rev === undefined ? '' : `?rev=${rev}`}`, window.location.href);
          const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
          if (!res.ok) throw new Error(String(res.status));
          const next = (await res.json()) as BoardPeek;
          if (stopped) return;
          setFailed(false);
          setPeek(next);
          if (next.elements) {
            scene.current = { elements: next.elements, files: next.files ?? {} };
            setSceneRev(next.rev);
          }
          rev = next.rev;
        } catch {
          if (!stopped) setFailed(true);
        } finally {
          clearTimeout(giveUp);
        }
      }
      if (!stopped) timer = setTimeout(tick, PEEK_MS);
    };
    void tick();
    return () => {
      stopped = true;
      ctrl?.abort();
      clearTimeout(timer);
    };
  }, [id]);

  useEffect(() => {
    const host = body.current;
    const elements = scene.current.elements ?? [];
    if (!host) return;
    if (!elements.length) return void host.replaceChildren();
    let current = true;
    exportToSvg({
      elements: elements as never,
      files: (scene.current.files ?? {}) as never,
      appState: { exportBackground: false, exportWithDarkMode: theme === 'dark' } as never,
      exportPadding: 16,
      // The page has the fonts already; inlining them would subset fonts in workers for nothing.
      skipInliningFonts: true,
    })
      .then((svg: SVGSVGElement) => {
        if (!current) return;
        svg.removeAttribute('width');
        svg.removeAttribute('height');
        svg.classList.add('xl-board-card__svg');
        host.replaceChildren(svg);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [sceneRev, theme]);

  // Shapes, not their labels: the count the agent's canvas_read would give.
  const count = (scene.current.elements ?? []).filter((el) => !(el as { containerId?: string | null }).containerId).length;
  const title = peek?.title && peek.title !== id ? peek.title : id;
  return (
    <div className={`xl-board-card${active ? ' xl-board-card--active' : ''}`} data-testid="nested-board" data-board={id}>
      <div className="xl-board-card__head">
        <span className="xl-board-card__icon" aria-hidden>
          ▦
        </span>
        <span className="xl-board-card__title">{title}</span>
        <span className="xl-board-card__meta">{failed ? 'offline' : peek && !peek.exists ? 'not created yet' : `${count} element${count === 1 ? '' : 's'}`}</span>
      </div>
      <div className="xl-board-card__body" ref={body} />
      {!count && <div className="xl-board-card__empty">{peek && !peek.exists ? 'This board does not exist yet' : 'Empty board'}</div>}
      {active ? (
        <button type="button" className="xl-board-card__open" onClick={onOpen} data-testid="open-nested-board">
          Open board ↗
        </button>
      ) : (
        <div className="xl-board-card__hint">Click to open · middle-click for a new tab</div>
      )}
    </div>
  );
}
