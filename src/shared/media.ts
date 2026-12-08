/**
 * Media files for canvas_video: recognise MP4, WebM and GIF from the file's own bytes (never the extension) and
 * read what's cheap to read: pixel size, duration, frame count (GIF). Works through a random-access reader, so a
 * large video is never loaded whole; MP4 boxes and WebM elements are skipped by their sizes.
 */

export type MediaExt = 'mp4' | 'webm' | 'gif';

export interface MediaFormat {
  ext: MediaExt;
  mimeType: 'video/mp4' | 'video/webm' | 'image/gif';
}

export interface MediaDetails extends MediaFormat {
  width?: number;
  height?: number;
  durationMs?: number;
  /** GIF only. */
  frames?: number;
}

/** Bytes `sniffMedia` needs from the start of the file. */
export const SNIFF_BYTES = 64;

/** Random access to a file's bytes; `read` may return fewer bytes than asked at the end of the file. */
export interface ByteReader {
  size: number;
  read(position: number, length: number): Buffer;
}

export const bufferReader = (buf: Buffer): ByteReader => ({ size: buf.length, read: (pos, len) => buf.subarray(pos, Math.min(buf.length, pos + len)) });

const ascii = (buf: Buffer, start: number, end: number): string => buf.subarray(start, end).toString('latin1');

/** The format from the first bytes of a file, or undefined if it isn't an MP4, WebM or GIF. */
export function sniffMedia(head: Buffer): MediaFormat | undefined {
  if (head.length >= 12 && ascii(head, 4, 8) === 'ftyp') return { ext: 'mp4', mimeType: 'video/mp4' };
  if (head.length >= 6 && /^GIF8[79]a$/.test(ascii(head, 0, 6))) return { ext: 'gif', mimeType: 'image/gif' };
  // EBML header with DocType "webm" (Matroska proper isn't playable in browsers).
  if (head.length >= 8 && head.readUInt32BE(0) === 0x1a45dfa3 && head.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))) return { ext: 'webm', mimeType: 'video/webm' };
  return undefined;
}

/** Format and whatever size/duration could be read; undefined if the bytes aren't a supported format. */
export function mediaDetails(reader: ByteReader): MediaDetails | undefined {
  const format = sniffMedia(reader.read(0, SNIFF_BYTES));
  if (!format) return undefined;
  let extra: Omit<MediaDetails, keyof MediaFormat> = {};
  try {
    extra = format.ext === 'mp4' ? mp4(reader) : format.ext === 'webm' ? webm(reader) : gif(reader);
  } catch {
    // A truncated or odd file still plays in the browser more often than not; it just has no details.
  }
  const ok = (n: number | undefined) => (n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined);
  const out: MediaDetails = { ...format };
  const [width, height] = [ok(extra.width), ok(extra.height)];
  if (width && height) Object.assign(out, { width, height });
  if (ok(extra.durationMs)) out.durationMs = Math.round(extra.durationMs!);
  if (ok(extra.frames)) out.frames = extra.frames;
  return out;
}

// --- MP4 (ISO BMFF): moov/mvhd for the duration, the first trak/tkhd with a size for the picture. ---

const MAX_BOXES = 10_000;

function* boxes(reader: ByteReader, start: number, end: number, budget: { left: number }): Generator<{ type: string; body: number; end: number }> {
  let pos = start;
  while (pos + 8 <= end && budget.left-- > 0) {
    const head = reader.read(pos, 16);
    if (head.length < 8) return;
    let size = head.readUInt32BE(0);
    const type = ascii(head, 4, 8);
    let body = pos + 8;
    if (size === 1) {
      if (head.length < 16) return;
      size = Number(head.readBigUInt64BE(8));
      body = pos + 16;
    } else if (size === 0) size = end - pos;
    if (size < body - pos || pos + size > end) return;
    yield { type, body, end: pos + size };
    pos += size;
  }
}

function mp4(reader: ByteReader): Omit<MediaDetails, keyof MediaFormat> {
  const budget = { left: MAX_BOXES };
  const out: Omit<MediaDetails, keyof MediaFormat> = {};
  for (const top of boxes(reader, 0, reader.size, budget)) {
    if (top.type !== 'moov') continue;
    for (const box of boxes(reader, top.body, top.end, budget)) {
      if (box.type === 'mvhd') {
        const b = reader.read(box.body, 32);
        const [scale, duration] = b[0] === 1 ? [b.readUInt32BE(20), Number(b.readBigUInt64BE(24))] : [b.readUInt32BE(12), b.readUInt32BE(16)];
        if (scale) out.durationMs = (duration / scale) * 1000;
      } else if (box.type === 'trak' && out.width === undefined) {
        for (const t of boxes(reader, box.body, box.end, budget)) {
          if (t.type !== 'tkhd') continue;
          const b = reader.read(t.body, 96);
          const at = b[0] === 1 ? 88 : 76;
          const [w, h] = [b.readUInt32BE(at) / 65536, b.readUInt32BE(at + 4) / 65536];
          if (w > 0 && h > 0) Object.assign(out, { width: Math.round(w), height: Math.round(h) });
        }
      }
    }
    return out;
  }
  return out;
}

// --- WebM (EBML): Segment/Info for the duration, Segment/Tracks/TrackEntry/Video for the picture. ---

/** WebM keeps Info and Tracks before the first Cluster; this much of the file always holds them in practice. */
const WEBM_HEAD_BYTES = 1 << 20;
const EBML = { segment: 0x18538067, info: 0x1549a966, scale: 0x2ad7b1, duration: 0x4489, tracks: 0x1654ae6b, entry: 0xae, video: 0xe0, width: 0xb0, height: 0xba, cluster: 0x1f43b675 };

/** A variable-length integer at `pos`: its value (marker bit kept for ids, dropped for sizes) and length. */
function vint(buf: Buffer, pos: number, keepMarker: boolean): { value: number; len: number; unknown: boolean } | undefined {
  const first = buf[pos];
  if (first === undefined || first === 0) return undefined;
  const len = Math.clz32(first) - 23;
  if (pos + len > buf.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> len);
  let allOnes = value === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i]!;
    allOnes &&= buf[pos + i] === 0xff;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

function webm(reader: ByteReader): Omit<MediaDetails, keyof MediaFormat> {
  const buf = reader.read(0, WEBM_HEAD_BYTES);
  const out: Omit<MediaDetails, keyof MediaFormat> = {};
  let scale = 1_000_000;
  let duration: number | undefined;
  const uint = (pos: number, len: number) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + buf[pos + i]!;
    return v;
  };
  // Containers to descend into; everything else is skipped by its size.
  const into = new Set([EBML.segment, EBML.info, EBML.tracks, EBML.entry, EBML.video]);
  const walk = (start: number, end: number, depth: number): boolean => {
    let pos = start;
    while (pos < end) {
      const id = vint(buf, pos, true);
      const size = id && vint(buf, pos + id.len, false);
      if (!id || !size) return false;
      const body = pos + id.len + size.len;
      const stop = size.unknown ? end : Math.min(end, body + size.value);
      if (id.value === EBML.cluster) return true;
      if (into.has(id.value) && depth < 6) {
        if (walk(body, stop, depth + 1)) return true;
      } else if (id.value === EBML.scale) scale = uint(body, size.value);
      else if (id.value === EBML.duration) duration = size.value === 8 ? buf.readDoubleBE(body) : buf.readFloatBE(body);
      else if (id.value === EBML.width && out.width === undefined) out.width = uint(body, size.value);
      else if (id.value === EBML.height && out.height === undefined) out.height = uint(body, size.value);
      if (size.unknown) return false;
      pos = body + size.value;
    }
    return false;
  };
  walk(0, buf.length, 0);
  if (duration !== undefined) out.durationMs = (duration * scale) / 1e6;
  return out;
}

// --- GIF: logical screen size, frames and their delays (browsers show a delay of 10 ms or less as 100 ms). ---

/** GIFs larger than this report their size only. */
const GIF_WALK_BYTES = 64 << 20;

function gif(reader: ByteReader): Omit<MediaDetails, keyof MediaFormat> {
  const head = reader.read(0, 13);
  const out: Omit<MediaDetails, keyof MediaFormat> = { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
  if (reader.size > GIF_WALK_BYTES) return out;
  const buf = reader.read(0, reader.size);
  const table = (packed: number) => (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  const skipBlocks = (at: number) => {
    let p = at;
    while (p < buf.length && buf[p] !== 0) p += buf[p]! + 1;
    return p + 1;
  };
  let pos = 13 + table(buf[10]!);
  let frames = 0;
  let total = 0;
  let delay = 0;
  while (pos < buf.length) {
    const tag = buf[pos];
    if (tag === 0x3b) break;
    if (tag === 0x21) {
      if (buf[pos + 1] === 0xf9 && pos + 6 < buf.length) delay = buf.readUInt16LE(pos + 4) * 10;
      pos = skipBlocks(pos + 2);
    } else if (tag === 0x2c) {
      if (pos + 10 > buf.length) break;
      frames++;
      total += delay <= 10 ? 100 : delay;
      delay = 0;
      pos = skipBlocks(pos + 10 + table(buf[pos + 9]!) + 1);
    } else break;
  }
  if (frames) out.frames = frames;
  if (frames > 1) out.durationMs = total;
  return out;
}
