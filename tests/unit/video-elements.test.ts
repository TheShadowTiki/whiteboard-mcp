import { describe, expect, it } from 'vitest';
import { describeScene, mediaText } from '../../src/shared/describe.js';
import { buildElements, buildImage, buildVideo, deleteElements, type VideoSpec } from '../../src/shared/elements.js';
import type { ElementMedia, ExElement } from '../../src/shared/protocol.js';

type El = ExElement & Record<string, any>;
const MEDIA = 'aaaaaaaaaaaaaaaa.mp4';
const info: ElementMedia = { file: 'figures/run.mp4', mimeType: 'video/mp4', bytes: 2_400_000, width: 1050, height: 630, durationMs: 4100 };
const spec = (over: Partial<VideoSpec> = {}): VideoSpec => ({ id: 'vid', x: 10, y: 20, width: 525, height: 315, media: MEDIA, info, ...over });

/** Applies a build result to a scene, like the store does. */
function apply(scene: El[], built: { elements: ExElement[] }): El[] {
  const byId = new Map(scene.map((e) => [e.id, e]));
  for (const e of built.elements) byId.set(e.id, e as El);
  return [...byId.values()];
}

describe('buildVideo', () => {
  it('makes an embeddable that links the media id and carries what canvas_read says about the file', () => {
    const built = buildVideo(spec(), []);
    expect(built.ids).toEqual(['vid']);
    expect(built.elements).toHaveLength(1);
    expect(built.elements[0]).toMatchObject({ id: 'vid', type: 'embeddable', x: 10, y: 20, width: 525, height: 315, link: `media:${MEDIA}`, customData: { media: info } });
  });

  it('puts a locked poster on top of the video, exactly over it', () => {
    const built = buildVideo(spec({ poster: 'f1' }), []);
    expect(built.elements.map((e) => e.id)).toEqual(['vid', 'vid.poster']);
    expect(built.elements[1]).toMatchObject({ type: 'image', fileId: 'f1', locked: true, x: 10, y: 20, width: 525, height: 315, customData: { posterOf: 'vid' } });
  });

  it('swaps the file of an existing video in place and keeps its poster over it', () => {
    let scene = apply([], buildVideo(spec({ poster: 'f1' }), []));
    const other = 'bbbbbbbbbbbbbbbb.webm';
    const built = buildVideo(spec({ x: undefined, y: undefined, width: 400, height: 300, media: other, poster: 'f2' }), scene);
    scene = apply(scene, built);
    const vid = scene.find((e) => e.id === 'vid')!;
    expect(vid).toMatchObject({ link: `media:${other}`, x: 10, y: 20, width: 400, height: 300, version: 2 });
    expect(scene.find((e) => e.id === 'vid.poster')).toMatchObject({ fileId: 'f2', width: 400, height: 300 });
  });

  it('will not turn another element into a video, and checks ids', () => {
    const scene = apply([], buildElements([{ id: 'box', type: 'rectangle', x: 0, y: 0 }], []));
    expect(buildVideo(spec({ id: 'box' }), scene).warnings[0]).toMatch(/box: is a rectangle, not a video/);
    const withBoard = apply(scene, buildElements([{ id: 'kid', type: 'board', board: 'child' }], scene));
    expect(buildVideo(spec({ id: 'kid' }), withBoard).warnings[0]).toMatch(/nested board, not a video/);
    expect(buildVideo(spec({ id: 'bad id' }), []).ids).toEqual([]);
    expect(buildVideo(spec({ media: '../x' }), []).warnings[0]).toMatch(/invalid media id/);
    // canvas_image's still-picture path won't take a video's id either.
    const v = apply([], buildVideo(spec(), []));
    expect(buildImage({ id: 'vid', width: 10, height: 10, fileId: 'f' }, v).warnings[0]).toMatch(/not an image/);
  });

  it('moves and resizes its poster when canvas_draw moves the video, and deletes it with the video', () => {
    let scene = apply([], buildVideo(spec({ poster: 'f1' }), []));
    scene = apply(scene, buildElements([{ id: 'vid', x: 300, width: 600 }], scene));
    expect(scene.find((e) => e.id === 'vid.poster')).toMatchObject({ x: 300, y: 20, width: 600 });
    // "board" belongs to nested boards; a video keeps its link.
    const odd = buildElements([{ id: 'vid', board: 'child' }], scene);
    expect(odd.warnings[0]).toMatch(/only board elements take "board"/);
    expect(apply(scene, odd).find((e) => e.id === 'vid')!.link).toBe(`media:${MEDIA}`);
    const del = deleteElements(['vid'], scene);
    expect(del.ids).toEqual(['vid']);
    expect(del.elements.map((e) => [e.id, e.isDeleted])).toEqual([
      ['vid', true],
      ['vid.poster', true],
    ]);
  });
});

describe('describing videos', () => {
  it('names the file and what is known about it', () => {
    expect(mediaText(info)).toBe('figures/run.mp4 (mp4 1050×630, 4.1 s, 2.3 MB)');
    expect(mediaText({ file: 'a.gif', mimeType: 'image/gif', bytes: 3000 })).toBe('a.gif (gif, 3 KB)');
    const scene = apply([], buildVideo(spec({ poster: 'f1' }), []));
    const text = describeScene(scene);
    expect(text).toContain('video "vid" figures/run.mp4 (mp4 1050×630, 4.1 s, 2.3 MB) (10,20) 525×315');
    expect(text).not.toContain('media:');
    expect(text).toContain('image "vid.poster" poster of video "vid"');
  });
});
