import { describe, expect, it } from 'vitest';
import { posterFixes } from '../../frontend/src/posters';

const video = (over: Record<string, unknown> = {}) => ({ id: 'v', type: 'embeddable', x: 0, y: 0, width: 400, height: 300, version: 3, versionNonce: 1, isDeleted: false, link: 'media:aaaaaaaaaaaaaaaa.mp4', ...over });
const poster = (over: Record<string, unknown> = {}) => ({ id: 'v.poster', type: 'image', x: 0, y: 0, width: 400, height: 300, angle: 0, frameId: null, version: 2, versionNonce: 9, isDeleted: false, locked: true, customData: { posterOf: 'v' }, ...over });

describe('posterFixes', () => {
  it('leaves fitting posters and boards without videos alone', () => {
    expect(posterFixes([video(), poster()])).toEqual([]);
    expect(posterFixes([poster()])).toEqual([]);
  });

  it('fits a poster to its moved or resized video, as a new version', () => {
    const [fix] = posterFixes([video({ x: 50, y: 60, width: 200, height: 150, angle: 0.5 }), poster()], 123, () => 0.5);
    expect(fix).toMatchObject({ id: 'v.poster', x: 50, y: 60, width: 200, height: 150, angle: 0.5, version: 3, versionNonce: 2 ** 30, updated: 123, locked: true });
  });

  it('deletes the poster of a deleted video, but not of one that has not arrived', () => {
    expect(posterFixes([video({ isDeleted: true }), poster()])).toMatchObject([{ id: 'v.poster', isDeleted: true }]);
    expect(posterFixes([video({ id: 'other' }), poster()])).toEqual([]);
    expect(posterFixes([video({ isDeleted: true }), poster({ isDeleted: true })])).toEqual([]);
  });

  it('ignores pictures that are not posters and videos that are nested boards', () => {
    expect(posterFixes([video({ x: 9 }), poster({ customData: null })])).toEqual([]);
    expect(posterFixes([video({ x: 9, link: 'board:child' }), poster()])).toEqual([]);
  });
});
