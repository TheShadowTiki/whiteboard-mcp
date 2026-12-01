import { createHash } from 'node:crypto';

export const sha6 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 6);

export function slug(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'canvas';
}

/** A free board id for `wanted` (used as is when it already is a valid id), with -2, -3… when taken. */
export function uniqueBoardId(wanted: string, taken: (id: string) => boolean): string {
  const base = /^[a-z0-9][a-z0-9-]{0,63}$/.test(wanted) ? wanted : slug(wanted);
  let id = base;
  for (let n = 2; taken(id); n++) id = `${base.slice(0, 60)}-${n}`;
  return id;
}
