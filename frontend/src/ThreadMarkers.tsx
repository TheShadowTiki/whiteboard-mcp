import { sceneCoordsToViewportCoords } from '@excalidraw/excalidraw';
import type { AppState, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useEffect, useMemo, useState } from 'react';
import type { ExElement } from '../../src/shared/protocol';
import { unreadBy, type BoardThread } from '../../src/shared/threads';
import { STATUS_LABEL, markerPoint, threadKey } from './threads';

interface Props {
  api: ExcalidrawImperativeAPI;
  /** This board's threads to mark (not nested boards', which have no place here). */
  threads: BoardThread[];
  selected?: string;
  onOpen(key: string): void;
}

/** A numbered marker at each thread's anchor, coloured by status, following the anchor as it moves and the view as it pans. */
export function ThreadMarkers({ api, threads, selected, onOpen }: Props) {
  const [view, setView] = useState<{ state: AppState; elements: readonly ExElement[] }>(() => ({ state: api.getAppState(), elements: api.getSceneElements() as unknown as ExElement[] }));

  useEffect(() => {
    let frame = 0;
    const off = api.onChange((elements, state) => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setView({ state, elements: elements as unknown as ExElement[] });
      });
    });
    return () => {
      off();
      cancelAnimationFrame(frame);
    };
  }, [api]);

  const byId = useMemo(() => new Map(view.elements.map((el) => [el.id, el])), [view.elements]);

  return (
    <>
      {threads.map((t) => {
        const p = markerPoint(t, byId);
        if (!p) return null;
        const { x, y } = sceneCoordsToViewportCoords({ sceneX: p.x, sceneY: p.y }, view.state);
        const key = threadKey(t);
        const unread = unreadBy(t, 'human') > 0;
        return (
          <button
            key={key}
            type="button"
            className={`xl-marker xl-marker--${t.status}${unread ? ' is-unread' : ''}${selected === key ? ' is-selected' : ''}`}
            style={{ left: x, top: y }}
            title={`${t.id} · ${STATUS_LABEL[t.status]}: ${t.title}`}
            aria-label={`Thread ${t.id.slice(1)}, ${STATUS_LABEL[t.status]}${unread ? ', unread reply' : ''}: ${t.title}`}
            data-testid="thread-marker"
            data-thread={t.id}
            onPointerDown={(e) => {
              // Excalidraw would start a selection box under it.
              e.stopPropagation();
            }}
            onClick={() => onOpen(key)}
          >
            {t.id.slice(1)}
          </button>
        );
      })}
    </>
  );
}
