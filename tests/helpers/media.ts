/**
 * Byte-level builders for MP4, WebM and GIF files: enough structure for format sniffing, size and duration
 * parsing, and Range serving. They aren't decodable video (no codec data).
 */

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

function box(type: string, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  return Buffer.concat([u32(8 + payload.length), Buffer.from(type, 'latin1'), payload]);
}

function mvhd(timescale: number, duration: number, v1: boolean): Buffer {
  if (v1) {
    const b = Buffer.alloc(112);
    b[0] = 1;
    b.writeUInt32BE(timescale, 20);
    b.writeBigUInt64BE(BigInt(duration), 24);
    return box('mvhd', b);
  }
  const b = Buffer.alloc(100);
  b.writeUInt32BE(timescale, 12);
  b.writeUInt32BE(duration, 16);
  return box('mvhd', b);
}

function tkhd(width: number, height: number, v1: boolean): Buffer {
  const b = Buffer.alloc(v1 ? 96 : 84);
  if (v1) b[0] = 1;
  const at = v1 ? 88 : 76;
  b.writeUInt32BE(width * 65536, at);
  b.writeUInt32BE(height * 65536, at + 4);
  return box('tkhd', b);
}

/** An MP4: ftyp, moov (mvhd, an audio trak without size, a video trak), mdat; moov after mdat when `moovLast`. */
export function mp4(opts: { width?: number; height?: number; timescale?: number; duration?: number; moovLast?: boolean; v1?: boolean; mdatBytes?: number } = {}): Buffer {
  const { width = 1050, height = 630, timescale = 1000, duration = 4100, v1 = false } = opts;
  const ftyp = box('ftyp', Buffer.from('isom', 'latin1'), u32(512), Buffer.from('isomiso2avc1mp41', 'latin1'));
  const moov = box('moov', mvhd(timescale, duration, v1), box('trak', tkhd(0, 0, v1)), box('trak', tkhd(width, height, v1)));
  const mdat = box('mdat', Buffer.alloc(opts.mdatBytes ?? 256, 7));
  return Buffer.concat(opts.moovLast ? [ftyp, mdat, moov] : [ftyp, moov, mdat]);
}

function ebmlSize(n: number): Buffer {
  if (n < 0x7f) return Buffer.from([0x80 | n]);
  const b = Buffer.alloc(8);
  b[0] = 0x01;
  b.writeUIntBE(n, 2, 6);
  return b;
}

function ebml(id: number, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  const idBytes = Buffer.alloc(4);
  idBytes.writeUInt32BE(id);
  const len = id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1;
  return Buffer.concat([idBytes.subarray(4 - len), ebmlSize(payload.length), payload]);
}

const uint = (n: number, bytes: number) => {
  const b = Buffer.alloc(bytes);
  b.writeUIntBE(n, 0, bytes);
  return b;
};

/** A WebM: EBML header (DocType `docType`), Segment with Info (duration in ms at the default scale), Tracks, a Cluster. */
export function webm(opts: { width?: number; height?: number; durationMs?: number; docType?: string; float32?: boolean } = {}): Buffer {
  const { width = 640, height = 360, durationMs = 2500, docType = 'webm' } = opts;
  const dur = Buffer.alloc(opts.float32 ? 4 : 8);
  if (opts.float32) dur.writeFloatBE(durationMs);
  else dur.writeDoubleBE(durationMs);
  const header = ebml(0x1a45dfa3, ebml(0x4286, uint(1, 1)), ebml(0x4282, Buffer.from(docType, 'latin1')));
  const info = ebml(0x1549a966, ebml(0x2ad7b1, uint(1_000_000, 3)), ebml(0x4489, dur));
  const tracks = ebml(0x1654ae6b, ebml(0xae, ebml(0xd7, uint(1, 1)), ebml(0xe0, ebml(0xb0, uint(width, 2)), ebml(0xba, uint(height, 2)))));
  const cluster = ebml(0x1f43b675, Buffer.alloc(64, 3));
  return Buffer.concat([header, ebml(0x18538067, ebml(0x114d9b74, Buffer.alloc(12)), info, tracks, cluster)]);
}

/** A GIF with one frame per delay (in centiseconds), each frame's data split over two sub-blocks. */
export function gif(opts: { width?: number; height?: number; delays?: number[] } = {}): Buffer {
  const { width = 40, height = 30, delays = [5, 5, 5] } = opts;
  const head = Buffer.alloc(13);
  head.write('GIF89a', 0, 'latin1');
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  head[10] = 0x80; // global color table of 2 entries
  const parts = [head, Buffer.alloc(6), Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00])];
  for (const d of delays) {
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x00, d & 0xff, d >> 8, 0x00, 0x00]);
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    parts.push(gce, desc, Buffer.from([0x02, 0x03, 1, 2, 3, 0x02, 4, 5, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

/** A PNG signature and IHDR: a picture, not media. */
export function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
