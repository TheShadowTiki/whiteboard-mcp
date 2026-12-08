import { closeSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MediaStore, parseRange } from '../../src/canvas/media.js';
import { ValidationError } from '../../src/canvas/store.js';
import { bufferReader, mediaDetails, sniffMedia } from '../../src/shared/media.js';
import { MEDIA_ID_PATTERN, mediaLink, parseBoardLink, parseMediaLink } from '../../src/shared/protocol.js';
import { gif, mp4, png, webm } from '../helpers/media.js';

const details = (buf: Buffer) => mediaDetails(bufferReader(buf));

describe('sniffMedia', () => {
  it('recognises MP4, WebM and GIF by their bytes', () => {
    expect(sniffMedia(mp4())).toEqual({ ext: 'mp4', mimeType: 'video/mp4' });
    expect(sniffMedia(webm())).toEqual({ ext: 'webm', mimeType: 'video/webm' });
    expect(sniffMedia(gif())).toEqual({ ext: 'gif', mimeType: 'image/gif' });
  });

  it('refuses anything else, Matroska that is not WebM included', () => {
    expect(sniffMedia(png(10, 10))).toBeUndefined();
    expect(sniffMedia(webm({ docType: 'matroska' }))).toBeUndefined();
    expect(sniffMedia(Buffer.from('not a video at all, just some text'))).toBeUndefined();
    expect(sniffMedia(Buffer.alloc(0))).toBeUndefined();
  });
});

describe('mediaDetails', () => {
  it('reads an MP4 picture size and duration, with moov first or last, version 0 or 1 headers', () => {
    expect(details(mp4())).toEqual({ ext: 'mp4', mimeType: 'video/mp4', width: 1050, height: 630, durationMs: 4100 });
    expect(details(mp4({ moovLast: true, mdatBytes: 100_000 }))).toMatchObject({ width: 1050, height: 630, durationMs: 4100 });
    expect(details(mp4({ v1: true, timescale: 90000, duration: 90000 * 12, width: 1920, height: 1080 }))).toMatchObject({ width: 1920, height: 1080, durationMs: 12000 });
  });

  it('reads only the boxes it needs from a reader', () => {
    const buf = mp4({ moovLast: true, mdatBytes: 5_000_000 });
    let read = 0;
    const reader = bufferReader(buf);
    expect(mediaDetails({ size: reader.size, read: (pos, len) => ((read += Math.min(len, buf.length - pos)), reader.read(pos, len)) })).toMatchObject({ width: 1050 });
    expect(read).toBeLessThan(2000);
  });

  it('reads a WebM picture size and duration (float or double)', () => {
    expect(details(webm())).toEqual({ ext: 'webm', mimeType: 'video/webm', width: 640, height: 360, durationMs: 2500 });
    expect(details(webm({ width: 300, height: 200, durationMs: 1234.5, float32: true }))).toMatchObject({ width: 300, height: 200, durationMs: 1235 });
  });

  it('counts GIF frames and adds up their delays the way browsers play them', () => {
    expect(details(gif({ width: 40, height: 30, delays: [5, 5, 5] }))).toEqual({ ext: 'gif', mimeType: 'image/gif', width: 40, height: 30, frames: 3, durationMs: 150 });
    // A delay of 0 or 1 centisecond plays at 100 ms.
    expect(details(gif({ delays: [0, 1, 20] }))).toMatchObject({ frames: 3, durationMs: 400 });
    expect(details(gif({ delays: [0] }))).toEqual({ ext: 'gif', mimeType: 'image/gif', width: 40, height: 30, frames: 1 });
  });

  it('keeps the format when the rest is truncated or garbage', () => {
    expect(details(mp4().subarray(0, 40))).toEqual({ ext: 'mp4', mimeType: 'video/mp4' });
    expect(details(Buffer.concat([webm().subarray(0, 40), Buffer.alloc(8, 0xff)]))).toMatchObject({ ext: 'webm' });
    expect(details(gif().subarray(0, 20))).toMatchObject({ ext: 'gif', width: 40, height: 30 });
    expect(details(png(4, 4))).toBeUndefined();
  });
});

describe('media links', () => {
  it('carry the media id only, and are told apart from board links', () => {
    const id = '0123456789abcdef.mp4';
    expect(MEDIA_ID_PATTERN.test(id)).toBe(true);
    expect(mediaLink(id)).toBe('media:0123456789abcdef.mp4');
    expect(parseMediaLink(mediaLink(id))).toBe(id);
    expect(parseBoardLink(mediaLink(id))).toBeUndefined();
    for (const bad of ['media:../etc/passwd', 'media:0123456789abcdef.exe', 'media:0123456789ABCDEF.mp4', 'board:x', 'https://example.com/v.mp4', null, 3]) expect(parseMediaLink(bad)).toBeUndefined();
  });
});

describe('parseRange', () => {
  it('answers single byte ranges, open-ended and suffix ones', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
  });

  it('sends the whole file for no, several or odd ranges; 416 past the end', () => {
    expect(parseRange(undefined, 1000)).toBe('whole');
    expect(parseRange('bytes=0-1,5-6', 1000)).toBe('whole');
    expect(parseRange('items=0-1', 1000)).toBe('whole');
    expect(parseRange('bytes=9-3', 1000)).toBe('whole');
    expect(parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
  });
});

describe('MediaStore', () => {
  let root: string;
  let ws: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wb-media-'));
    ws = join(root, 'ws');
    mkdirSync(join(ws, 'figs'), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const put = (rel: string, data: Buffer) => {
    const p = join(ws, rel);
    writeFileSync(p, data);
    return p;
  };

  it('registers a file inside the workspace under a stable id and persists it', () => {
    const path = put('figs/run.mp4', mp4());
    const store = new MediaStore(join(root, 'media.json'));
    const entry = store.register(path, ws);
    expect(entry).toMatchObject({ mimeType: 'video/mp4', width: 1050, height: 630, durationMs: 4100, bytes: mp4().length });
    expect(entry.id).toMatch(/^[a-f0-9]{16}\.mp4$/);
    expect(store.register(path, ws).id).toBe(entry.id);
    const again = new MediaStore(join(root, 'media.json'));
    const open = again.open(entry.id)!;
    expect(open.entry.id).toBe(entry.id);
    expect(open.size).toBe(entry.bytes);
  });

  it('refuses files outside the workspace, missing files, folders and non-media', () => {
    const store = new MediaStore(join(root, 'media.json'));
    writeFileSync(join(root, 'outside.mp4'), mp4());
    const fails = (path: unknown, re: RegExp, workspace: unknown = ws) => {
      expect(() => store.register(path, workspace)).toThrow(ValidationError);
      expect(() => store.register(path, workspace)).toThrow(re);
    };
    fails(join(root, 'outside.mp4'), /outside the workspace/);
    fails(join(ws, '..', 'outside.mp4'), /outside the workspace/);
    fails(join(ws, 'nope.mp4'), /no such file/);
    fails(join(ws, 'figs'), /not a file/);
    fails(put('figs/fake.mp4', png(10, 10)), /not an MP4, WebM or GIF/);
    fails('figs/run.mp4', /absolute/);
    fails(put('figs/ok.mp4', mp4()), /absolute/, 'ws');
    // A link inside the workspace to a file outside it is judged by where it points.
    symlinkSync(join(root, 'outside.mp4'), join(ws, 'figs', 'link.mp4'));
    fails(join(ws, 'figs', 'link.mp4'), /outside the workspace/);
    expect(store.size).toBe(0);
  });

  it('stops serving a file that was swapped for a link, changed format, or vanished', () => {
    const store = new MediaStore(join(root, 'media.json'));
    const path = put('figs/a.mp4', mp4());
    const id = store.register(path, ws).id;
    const check = () => {
      const f = store.open(id);
      if (f) {
        // Close what we opened, like the daemon does.
        closeSync(f.fd);
      }
      return !!f;
    };
    expect(check()).toBe(true);
    put('figs/a.mp4', png(10, 10));
    expect(check()).toBe(false);
    unlinkSync(path);
    writeFileSync(join(root, 'secret.mp4'), mp4());
    symlinkSync(join(root, 'secret.mp4'), path);
    expect(check()).toBe(false);
    unlinkSync(path);
    expect(check()).toBe(false);
    expect(store.size).toBe(0);
    expect(store.open('0000000000000000.mp4')).toBeUndefined();
  });

  it('keeps at most maxEntries, dropping the least recently registered', () => {
    const store = new MediaStore(join(root, 'media.json'), { maxEntries: 2 });
    const [a, b, c] = ['a', 'b', 'c'].map((n) => store.register(put(`figs/${n}.gif`, gif()), ws).id);
    expect(store.size).toBe(2);
    expect(store.open(a!)).toBeUndefined();
    for (const id of [b!, c!]) {
      const f = store.open(id)!;
      expect(f.entry.mimeType).toBe('image/gif');
      closeSync(f.fd);
    }
  });
});
