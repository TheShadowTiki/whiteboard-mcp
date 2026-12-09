import { useEffect, useRef, useState } from 'react';
import { VIEWER_MEDIA } from '../../src/shared/protocol';

/**
 * A video (or animated GIF) on the board, streamed from `media/<id>` relative to the page, so it works behind a
 * preview proxy too. It plays looped and muted; Excalidraw passes pointer events to an embed only once it's
 * active (first click), so that's when the player's own controls (pause, seek, speed, fullscreen) appear.
 */
export function MediaCard({ id, active, title }: { id: string; active: boolean; title?: string }) {
  const [failed, setFailed] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const src = new URL(`${VIEWER_MEDIA}${encodeURIComponent(id)}`, window.location.href).href;
  const gif = id.endsWith('.gif');

  useEffect(() => setFailed(false), [id]);
  // Leaving the player (Escape, a click elsewhere) shouldn't stop it on the frame the human paused on, but a
  // video that was never touched keeps looping like a GIF.
  useEffect(() => {
    const v = video.current;
    if (v && !active && v.paused && v.currentTime === 0) void v.play().catch(() => undefined);
  }, [active]);

  if (failed) {
    return (
      <div className="xl-media xl-media--missing" data-testid="board-media" data-media={id} data-state="missing">
        <span>{title ?? 'Video'} is unavailable: the file moved, or this board came from another machine. Ask your agent to add it again.</span>
      </div>
    );
  }
  return (
    <div className={`xl-media${active ? ' xl-media--active' : ''}`} data-testid="board-media" data-media={id}>
      {gif ? (
        <img src={src} alt={title ?? ''} draggable={false} onError={() => setFailed(true)} />
      ) : (
        <video ref={video} src={src} controls={active} autoPlay loop muted playsInline preload="auto" onError={() => setFailed(true)} />
      )}
      {!active && !gif && <div className="xl-media__hint">Click for controls</div>}
    </div>
  );
}
