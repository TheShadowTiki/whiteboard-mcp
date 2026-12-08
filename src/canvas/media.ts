import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { SNIFF_BYTES, mediaDetails, sniffMedia, type ByteReader } from '../shared/media.js';
import type { MediaEntry } from '../shared/protocol.js';
import { ValidationError } from './store.js';

/**
 * The media registry (`<state>/media.json`): which files boards may play, by media id. Files stay where they
 * are (a video can be far larger than a board may hold); a board's element links `media:<id>` and the daemon
 * streams the file from here. Every open checks the file again: still the same real path inside its workspace
 * (a symlink swapped in later can't redirect it) and still a video or GIF by its bytes.
 */

interface Stored extends MediaEntry {
  workspace: string;
  registeredAt: number;
}

/** An open registered file, ready to stream; the caller closes `fd`. */
export interface OpenMedia {
  entry: MediaEntry;
  fd: number;
  size: number;
  mtimeMs: number;
}

const DEFAULT_MAX_ENTRIES = 1000;

function inside(folder: string, target: string): boolean {
  const rel = relative(folder, target);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function fdReader(fd: number, size: number): ByteReader {
  return {
    size,
    read(position, length) {
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - position)));
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, position + got);
        if (n === 0) break;
        got += n;
      }
      return buf.subarray(0, got);
    },
  };
}

export class MediaStore {
  private entries: Map<string, Stored> | undefined;
  private readonly maxEntries: number;

  constructor(
    private readonly file: string,
    opts: { maxEntries?: number } = {},
  ) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  /** Checks the file and adds it (or refreshes it: same real path, same id). Throws ValidationError with the reason. */
  register(path: unknown, workspace: unknown): MediaEntry {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new ValidationError('path must be an absolute path');
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw new ValidationError('workspace must be an absolute path');
    let real: string;
    let root: string;
    try {
      real = realpathSync(path);
      root = realpathSync(workspace);
    } catch {
      throw new ValidationError(`no such file: ${path}`);
    }
    if (!inside(root, real)) throw new ValidationError(`${path} is outside the workspace ${workspace}; boards only play files inside it`);
    let fd: number;
    try {
      fd = openSync(real, 'r');
    } catch (err) {
      throw new ValidationError(`cannot read ${path}: ${(err as Error).message}`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new ValidationError(`${path} is not a file`);
      const details = mediaDetails(fdReader(fd, st.size));
      if (!details) throw new ValidationError(`${path} is not an MP4, WebM or GIF file`);
      const { ext, ...info } = details;
      const id = `${createHash('sha1').update(real).digest('hex').slice(0, 16)}.${ext}`;
      const entry: MediaEntry = { id, path: real, bytes: st.size, ...info };
      const all = this.load();
      all.delete(id);
      all.set(id, { ...entry, workspace: root, registeredAt: Date.now() });
      // Oldest first (Map order), so the cap drops the registrations used longest ago.
      for (const old of all.keys()) {
        if (all.size <= this.maxEntries) break;
        all.delete(old);
      }
      this.save();
      return entry;
    } finally {
      closeSync(fd);
    }
  }

  /** The registered file, opened, if it still passes the checks; undefined otherwise (and a vanished file is forgotten). */
  open(id: string): OpenMedia | undefined {
    const stored = this.load().get(id);
    if (!stored) return undefined;
    let fd: number | undefined;
    try {
      // The path was stored resolved: if resolving it now gives anything else, a link was swapped in.
      if (realpathSync(stored.path) !== stored.path || !inside(realpathSync(stored.workspace), stored.path)) return undefined;
      fd = openSync(stored.path, 'r');
      const st = fstatSync(fd);
      const head = fdReader(fd, st.size).read(0, SNIFF_BYTES);
      if (!st.isFile() || sniffMedia(head)?.mimeType !== stored.mimeType) throw new Error('changed');
      const { workspace: _w, registeredAt: _r, ...entry } = stored;
      const out: OpenMedia = { entry: { ...entry, bytes: st.size }, fd, size: st.size, mtimeMs: st.mtimeMs };
      fd = undefined;
      return out;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.load().delete(id);
        this.save();
      }
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  get size(): number {
    return this.load().size;
  }

  private load(): Map<string, Stored> {
    if (this.entries) return this.entries;
    this.entries = new Map();
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { entries?: Stored[] };
      for (const e of raw.entries ?? []) if (e && typeof e.id === 'string' && typeof e.path === 'string' && typeof e.workspace === 'string') this.entries.set(e.id, e);
    } catch {
      // Missing or unreadable: start empty; boards then show their videos as unavailable until re-added.
    }
    return this.entries;
  }

  private save(): void {
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ entries: [...this.load().values()] }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/**
 * The byte range a `Range` header asks for, for a file of `size` bytes: `{ start, end }` (inclusive), 'whole' to
 * send everything (no header, several ranges, or a unit other than bytes: all may be answered with the whole
 * file), or 'unsatisfiable' (416).
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'whole' | 'unsatisfiable' {
  if (!header) return 'whole';
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/.exec(header.trim());
  if (!m) return 'whole';
  const [first, last] = [m[1]!, m[2]!];
  if (!first && !last) return 'whole';
  if (!first) {
    const n = Number(last);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return 'unsatisfiable';
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  return end < start ? 'whole' : { start, end };
}
