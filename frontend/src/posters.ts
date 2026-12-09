import { parseMediaLink } from '../../src/shared/protocol';

interface El {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  link?: string | null;
  frameId?: string | null;
  customData?: { posterOf?: unknown } | null;
  [key: string]: unknown;
}

/**
 * A video's poster (canvas_image's `poster`) is a locked picture over the video, for exports and screenshots.
 * Locked, it can't be grouped with the video or dragged along, so when the human moves, resizes or deletes the
 * video, the poster is fitted to it again (or deleted with it) here. Returns the posters to change, already
 * bumped; empty when every poster fits.
 */
export function posterFixes<T extends El>(scene: readonly T[], now = Date.now(), random = Math.random): T[] {
  const videos = new Map<string, T>();
  for (const el of scene) if (el.type === 'embeddable' && parseMediaLink(el.link)) videos.set(el.id, el);
  if (!videos.size) return [];
  const out: T[] = [];
  for (const poster of scene) {
    const of = poster.customData?.posterOf;
    if (poster.isDeleted || poster.type !== 'image' || typeof of !== 'string') continue;
    const video = videos.get(of);
    // A video not here at all may still be on its way; only a deleted one takes its poster with it.
    if (!video) continue;
    const want = video.isDeleted
      ? { isDeleted: true }
      : { x: video.x, y: video.y, width: video.width, height: video.height, angle: video.angle ?? 0, frameId: video.frameId ?? null };
    if (Object.entries(want).every(([k, v]) => (poster as Record<string, unknown>)[k] === v)) continue;
    out.push({ ...poster, ...want, version: poster.version + 1, versionNonce: Math.floor(random() * 2 ** 31), updated: now });
  }
  return out;
}
