import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { CanvasClient, CanvasError } from '../canvas/client.js';
import { describeChanges, describeScene } from '../shared/describe.js';
import { ELEMENT_SPEC_FIELDS, buildElements, buildImage, buildVideo, deleteElements, posterId, type ElementSpec } from '../shared/elements.js';
import { HandoffInputError, idsInRegion, parseRegion, resolveIds } from '../shared/handoff.js';
import { PREFERENCE_SETTING_NAMES, describePreferences, drawDefaults, preferencesKey } from '../shared/preferences.js';
import { fitSize, imageInfo } from '../shared/image.js';
import { SNIFF_BYTES, bufferReader, mediaDetails, sniffMedia } from '../shared/media.js';
import { mediaText } from '../shared/describe.js';
import { parseBoardLink, type BoardPreference, type ElementMedia, type CanvasSummary, type ChangesResponse, type ExElement, type MermaidResult, type Region, type SavedSummary, type ScreenshotResult } from '../shared/protocol.js';
import { editorWindow, type EditorWindow } from './editor.js';
import { closestBoards, findBoard, whereFrom } from './find.js';
import { GUIDE } from './guide.js';
import { THREAD_STATUSES, unreadBy, type BoardThread, type NewThread } from '../shared/threads.js';
import { formatThread, sortThreads, threadLine, threadsMarkdown, threadsWaiting } from './threadText.js';
import { uniqueBoardId } from '../shared/ids.js';
import { openViewer } from './open.js';
import { stripNulls, validate, type Schema } from './schema.js';
import type { CanvasRef, Session } from './session.js';

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export interface ToolResult {
  content: Content[];
  isError?: boolean;
}
type Args = Record<string, unknown>;

export interface Tool {
  name: string;
  description: string;
  inputSchema: Schema & { type: 'object' };
  run(args: Args, ctx: ChatContext): Promise<ToolResult | string>;
  /** canvas_read/canvas_guide don't get the "human changed things" footer. */
  quiet?: boolean;
}

export class ToolError extends Error {}

const debug = (msg: string): void => {
  if (process.env.WHITEBOARD_DEBUG === '1') process.stderr.write(`[whiteboard-mcp] ${msg}\n`);
};

/** Shared by the MCP server and CLI `call`: lazy daemon connection plus the session. */
export class ToolContext {
  private client?: Promise<CanvasClient>;
  /** Boards already created this process, with their current titles. */
  readonly titles = new Map<string, string>();
  /** The client is a chat app with its own window (not a terminal): boards go in its in-app browser. */
  app = false;
  /** Set when the agent app can be woken from the board ("Send to agent"); told which board each chat uses. */
  link?: { used(chat: string, board: string): void };
  /** What each chat was last told about each board's preferences (chat + board → fingerprint). */
  readonly preferencesShown = new Map<string, string>();

  private window?: Promise<EditorWindow>;

  constructor(readonly session: Session, private readonly connectOpts: Parameters<typeof CanvasClient.connect>[0] = {}) {}

  /** The editor window the agent runs in, looked up once (it may take a walk up the process tree). */
  editor(): Promise<EditorWindow> {
    return (this.window ??= editorWindow());
  }

  connect(): Promise<CanvasClient> {
    this.client ??= CanvasClient.connect({ autoStart: true, ...this.connectOpts }).catch((err: unknown) => {
      this.client = undefined;
      throw err;
    });
    return this.client;
  }

  get connected(): boolean {
    return this.client !== undefined;
  }

  /** Tool calls carry their chat, so one process can serve several chats. */
  async forChat(meta?: unknown): Promise<ChatContext> {
    await this.session.ready();
    return new ChatContext(this, await this.session.resolveChat(meta));
  }
}

/** Opening the board in the app's own browser keeps it beside the chat; an external browser takes the human away. */
const IN_APP_BROWSER = 'your in-app browser or preview tool (not an external browser)';

const SHOWN_BESIDE = 'Shown to the human beside the chat.';
const SHOW_WAIT_MS = 8000;
export class ChatContext {
  /** The board this tool call worked on, if any. */
  touched?: string;

  constructor(private readonly base: ToolContext, readonly chat: string) {}

  /**
   * The board's preferences for the agent: always with `force` (canvas_open), else only when this chat
   * hasn't been told them yet or they changed since; '' when there is nothing new to say.
   */
  async preferencesNote(board: string, force = false): Promise<string> {
    const prefs = await boardPreferences(await this.connect(), board);
    const key = `${this.chat}\0${board}`;
    const was = this.base.preferencesShown.get(key);
    const now = preferencesKey(prefs);
    if (!force && was === now) return '';
    this.base.preferencesShown.set(key, now);
    return describePreferences(prefs) || (was ? 'Board preferences: none are on for this board now.' : '');
  }

  get session(): Session {
    return this.base.session;
  }

  get connected(): boolean {
    return this.base.connected;
  }

  connect(): Promise<CanvasClient> {
    return this.base.connect();
  }

  /** The board this chat is on (its own unless it opened another), created on first use. */
  async canvas(ref = this.session.board(this.chat)): Promise<{ client: CanvasClient; ref: CanvasRef }> {
    const client = await this.connect();
    const own = ref.id === this.session.ownBoard(this.chat).id;
    if (!this.base.titles.has(ref.id) || ref.title) {
      const summary = await client.ensureCanvas(ref.id, { ...(ref.title ? { title: ref.title } : {}), ...(own ? { workspace: this.session.workspace, chat: this.chat } : {}) });
      this.base.titles.set(ref.id, summary.title === ref.id ? '' : summary.title);
    }
    this.base.link?.used(this.chat, ref.id);
    this.touched = ref.id;
    return { client, ref: { id: ref.id, title: this.base.titles.get(ref.id) ?? '' } };
  }

  /**
   * Puts the board in front of the human when nobody is watching it: an IDE panel host first; in an
   * editor without one, or a chat app, the agent opens it in the app's in-app browser; else a browser.
   */
  async reveal(client: CanvasClient, ref: CanvasRef, viewers: number): Promise<string> {
    return viewers > 0 ? '' : (await this.show(client, ref)).note;
  }

  /** The IDE panel host of this chat's window, else of its folder, shows the board. */
  private async panel(client: CanvasClient, ref: CanvasRef): Promise<boolean> {
    const { host, ide } = await this.base.editor();
    return client.show(ref.id, this.session.workspace, host, ide).catch(() => false);
  }

  private async show(client: CanvasClient, ref: CanvasRef): Promise<{ launched: boolean; note: string }> {
    if (await this.panel(client, ref)) return { launched: true, note: SHOWN_BESIDE };
    const url = client.viewerUrl(ref.id);
    const mode = process.env.WHITEBOARD_OPEN?.trim();
    if (mode === 'none') return { launched: false, note: `Nobody is watching the board; the human can open ${url}.` };
    const explicit = !!mode && mode !== 'auto';
    // In an editor without a panel, or a chat app, the agent shows it in the app's own browser.
    if (!explicit && (this.base.app || (await this.base.editor()).ide)) {
      const where = this.base.app ? '' : 'No whiteboard panel is connected in this editor. ';
      return { launched: false, note: `${where}Open the board in ${IN_APP_BROWSER} with this full URL, path included, as its target, even if the tool asks for host and port only; without the path the board won't load and the human sees a blank "not found" page: ${url}` };
    }
    const { opened, note } = await openViewer(url);
    return opened ? { launched: true, note: `${note}.` } : { launched: false, note: `${note}, so the human can't see the board yet; ask them to open ${url}.` };
  }

  /** Shows the board and waits until a viewer is connected; false if none arrives. */
  async revealAndWait(client: CanvasClient, ref: CanvasRef): Promise<{ ok: boolean; note: string }> {
    const { launched, note } = await this.show(client, ref);
    if (!launched) return { ok: false, note };
    const deadline = Date.now() + SHOW_WAIT_MS;
    while (Date.now() < deadline) {
      if ((await client.snapshot(ref.id)).viewers > 0) return { ok: true, note };
      await new Promise((r) => setTimeout(r, 200));
    }
    return { ok: false, note };
  }
}

const str = (description: string): Schema => ({ type: 'string', description });
const num = (description: string): Schema => ({ type: 'number', description });
const bool = (description: string): Schema => ({ type: 'boolean', description });
const ids = (description = 'Element ids'): Schema => ({ type: 'array', items: { type: 'string' }, description });
const obj = (properties: Record<string, Schema>, required?: string[]): Schema & { type: 'object' } => ({ type: 'object', properties, ...(required ? { required } : {}) });
const N: Schema = { type: 'number' };
/** A part of the scene, e.g. what the human sent with "Send to agent". */
const REGION: Schema = { type: 'object', description: 'Scene area {x,y,width,height}', properties: { x: N, y: N, width: N, height: N }, required: ['x', 'y', 'width', 'height'] };

function regionArg(value: unknown): Region | undefined {
  try {
    return parseRegion(value);
  } catch (err) {
    if (err instanceof HandoffInputError) throw new ToolError(err.message);
    throw err;
  }
}

const regionName = (g: Region) => `Region (${Math.round(g.x)},${Math.round(g.y)}) ${Math.round(g.width)}×${Math.round(g.height)}`;

const SHAPE_TYPES = ['rectangle', 'ellipse', 'diamond', 'text', 'arrow', 'line', 'frame', 'freedraw', 'board'];
const FIELD_SCHEMA: Record<keyof ElementSpec, Omit<Schema, 'description'>> = {
  id: { type: 'string' },
  type: { type: 'string', enum: SHAPE_TYPES },
  x: { type: 'number' },
  y: { type: 'number' },
  width: { type: 'number' },
  height: { type: 'number' },
  label: { type: 'string' },
  text: { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  points: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
  strokeColor: { type: 'string' },
  backgroundColor: { type: 'string' },
  fillStyle: { type: 'string' },
  strokeStyle: { type: 'string' },
  strokeWidth: { type: 'number' },
  roughness: { type: 'number' },
  opacity: { type: 'number' },
  fontSize: { type: 'number' },
  fontFamily: { type: 'string' },
  textAlign: { type: 'string' },
  verticalAlign: { type: 'string' },
  rounded: { type: 'boolean' },
  startArrowhead: { type: 'string' },
  endArrowhead: { type: 'string' },
  frame: { type: 'string' },
  groupIds: { type: 'array', items: { type: 'string' } },
  locked: { type: 'boolean' },
  link: { type: 'string' },
  board: { type: 'string' },
};

const trimDesc = (s: string, max = 110): string => (s.length <= max ? s : `${s.slice(0, max - 1).replace(/\s+\S*$/, '')}…`);

export const ELEMENT_SCHEMA: Schema = {
  type: 'object',
  properties: Object.fromEntries(
    (Object.keys(FIELD_SCHEMA) as Array<keyof ElementSpec>).map((k) => {
      const desc = ELEMENT_SPEC_FIELDS[k];
      return [k, { ...FIELD_SCHEMA[k], ...(desc && !FIELD_SCHEMA[k].enum ? { description: trimDesc(desc) } : {}) } as Schema];
    }),
  ),
};

const MAX_ELEMENTS = 200;
/** Largest image file canvas_image sends; a board holds 25 MB of files in all (src/canvas/store.ts). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Default on-board width cap for large pictures (they keep their aspect ratio). */
const MAX_IMAGE_WIDTH = 1200;
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** Reads an image file for canvas_image; refuses anything whose bytes aren't a known image format. */
export function readImage(path: string): { buf: Buffer; info: NonNullable<ReturnType<typeof imageInfo>> } {
  let buf: Buffer;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new ToolError(`${path} is not a file.`);
    if (st.size > MAX_IMAGE_BYTES) throw new ToolError(`${path} is ${(st.size / 1048576).toFixed(1)} MB; images are limited to ${MAX_IMAGE_BYTES / 1048576} MB. Downscale or compress it first.`);
    buf = readFileSync(path);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`Cannot read ${path}: ${(err as Error).message}`);
  }
  const info = imageInfo(buf);
  if (!info) throw new ToolError(`${path} is not a PNG, JPEG, GIF, WebP or SVG image.`);
  return { buf, info };
}

/**
 * Whether canvas_image should play this file rather than show a still: MP4 and WebM always, a GIF when it has
 * several frames (Excalidraw draws images once, so an animated GIF never moves as a picture) or is too big to embed.
 */
export function playable(path: string): boolean {
  let head: Buffer;
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    size = st.size;
    const fd = openSync(path, 'r');
    try {
      head = Buffer.alloc(SNIFF_BYTES);
      head = head.subarray(0, readSync(fd, head, 0, SNIFF_BYTES, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const format = sniffMedia(head);
  if (format?.ext !== 'gif') return !!format;
  return size > MAX_IMAGE_BYTES || (mediaDetails(bufferReader(readFileSync(path)))?.frames ?? 1) > 1;
}

const DEFAULT_VIDEO = { width: 640, height: 360 };

/** canvas_image for a video or animated GIF: the daemon registers the file, the board gets a video element. */
async function placeVideo(args: Args, ctx: ChatContext, path: string): Promise<string> {
  const { client, ref } = await ctx.canvas();
  let entry;
  try {
    entry = await client.registerMedia(path, ctx.session.workspace);
  } catch (err) {
    if (err instanceof CanvasError && err.status === 400) throw new ToolError(`${err.message}.`);
    throw err;
  }
  const poster = typeof args.poster === 'string' && args.poster ? readImage(resolve(ctx.session.workspace, args.poster)) : undefined;
  const posterFile = poster && { id: createHash('sha1').update(poster.buf).digest('hex'), mimeType: poster.info.mimeType, dataURL: `data:${poster.info.mimeType};base64,${poster.buf.toString('base64')}`, created: Date.now() };
  const own = entry.width && entry.height ? { mimeType: entry.mimeType, width: entry.width, height: entry.height } : { mimeType: entry.mimeType, ...DEFAULT_VIDEO };
  const size = fitSize(own, positive(args.width), undefined, MAX_IMAGE_WIDTH);
  const info: ElementMedia = { file: relative(realpathSync(ctx.session.workspace), entry.path) || entry.path, mimeType: entry.mimeType, bytes: entry.bytes };
  if (entry.width && entry.height) Object.assign(info, { width: entry.width, height: entry.height });
  if (entry.durationMs) info.durationMs = entry.durationMs;
  const snap = await client.snapshot(ref.id);
  const built = buildVideo(
    { id: args.id as string | undefined, x: args.x as number | undefined, y: args.y as number | undefined, ...size, media: entry.id, info, ...(posterFile ? { poster: posterFile.id } : {}) },
    snap.elements,
  );
  if (!built.ids.length) throw new ToolError(built.warnings.join('\n') || 'Nothing was placed.');
  const res = await client.apply(ref.id, built.elements, { actor: 'agent', ...(posterFile && !snap.files[posterFile.id] ? { files: [posterFile] } : {}) });
  const id = built.ids[0]!;
  const merged = new Map(snap.elements.map((el) => [el.id, el]));
  for (const el of built.elements) merged.set(el.id, el);
  const verb = snap.elements.some((el) => el.id === id && !el.isDeleted) ? 'Updated' : 'Created';
  const hasPoster = !!merged.get(posterId(id)) && !merged.get(posterId(id))!.isDeleted;
  return text(
    res.stale.length > 0 ? `Not applied (the human edited ${id} at the same moment, retry).` : `${verb}: video ${id}, ${mediaText(info)}, shown ${size.width}×${size.height}. It plays in the board (looped, muted); a click gives the human pause and seek.`,
    !hasPoster && 'Exports and screenshots show a placeholder for it; pass poster (a picture of a frame) to show that instead.',
    built.warnings.length > 0 && `Warnings:\n${built.warnings.map((w) => `- ${w}`).join('\n')}`,
    describeScene([...merged.values()], { ids: [id] }),
    await ctx.reveal(client, ref, snap.viewers),
  );
}

function text(...lines: Array<string | undefined | false>): string {
  return lines.filter((l): l is string => typeof l === 'string' && l.length > 0).join('\n');
}

const boardName = (ref: CanvasRef): string => (ref.title ? `"${ref.title}"` : 'this chat\'s board (untitled; name it with canvas_open {title})');

function withLabels(elements: ExElement[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const el of elements) {
    if (el.type === 'text' && typeof el.containerId === 'string' && typeof el.text === 'string') labels.set(el.containerId, el.text);
  }
  return labels;
}

const round = (n: unknown): number | undefined => (typeof n === 'number' ? Math.round(n) : undefined);

function trimmedJson(elements: ExElement[], only?: string[]): string {
  const labels = withLabels(elements);
  const want = only?.length ? new Set(only) : undefined;
  const out = elements
    .filter((el) => !(el.type === 'text' && typeof el.containerId === 'string') && (!want || want.has(el.id)))
    .map((el) => {
      const binding = (b: unknown): string | undefined => (b && typeof b === 'object' && 'elementId' in b ? String((b as { elementId: unknown }).elementId) : undefined);
      return Object.fromEntries(
        Object.entries({
          id: el.id,
          type: el.type,
          x: round(el.x),
          y: round(el.y),
          width: round(el.width),
          height: round(el.height),
          text: el.type === 'text' ? el.text : undefined,
          label: labels.get(el.id),
          strokeColor: el.strokeColor,
          backgroundColor: el.backgroundColor === 'transparent' ? undefined : el.backgroundColor,
          from: binding(el.startBinding),
          to: binding(el.endBinding),
          frame: el.frameId ?? undefined,
        }).filter(([, v]) => v !== undefined && v !== null),
      );
    });
  return JSON.stringify(out);
}

/** Element ids a change refers to, with bound label text folded into its container. */
function humanTouched(ch: ChangesResponse): Set<string> {
  const byId = new Map(ch.elements.map((el) => [el.id, el]));
  const touched = new Set<string>();
  for (const c of ch.changes) {
    if (c.actor !== 'human') continue;
    const container = byId.get(c.id)?.containerId;
    touched.add(typeof container === 'string' ? container : c.id);
  }
  return touched;
}

function unreadNotes(ch: ChangesResponse, since: number): ChangesResponse['notes'] {
  return ch.notes.filter((n) => n.rev > since);
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export async function humanActivityLine(ctx: ChatContext): Promise<string | undefined> {
  if (!ctx.connected) return undefined;
  const { client, ref } = await ctx.canvas();
  const since = ctx.session.lastReadRev(ctx.chat, ref.id);
  const ch = await client.changes(ref.id, since);
  if (ch.full && since > 0) return '⚑ The canvas changed a lot since your last canvas_read; call canvas_read to catch up.';
  const changed = humanTouched(ch).size;
  const notes = unreadNotes(ch, since).length;
  const unread = (await client.threads(ref.id, true).catch(() => [] as BoardThread[])).filter((t) => t.status !== 'resolved' && unreadBy(t, 'agent') > 0);
  const threads = unread.length > 0 && `⚑ The human wrote in ${plural(unread.length, 'thread')} you haven't read (${unread.slice(0, 6).map((t) => (t.board === ref.id ? t.id : `${t.board}/${t.id}`)).join(', ')}): canvas_threads.`;
  if (!changed && !notes) return threads || undefined;
  const parts = [changed && `changed ${plural(changed, 'element')}`, notes && `left ${plural(notes, 'note')}`].filter(Boolean);
  return text(`⚑ The human ${parts.join(' and ')} since your last canvas_read.`, threads);
}

function allowedExportRoots(workspace: string): string[] {
  const roots = [workspace, tmpdir(), process.env.WHITEBOARD_EXPORT_DIR].filter((r): r is string => !!r).map((r) => resolve(r));
  const real = roots.flatMap((r) => {
    try {
      return [realpathSync(r)];
    } catch {
      return [];
    }
  });
  return [...new Set([...roots, ...real])];
}

const inside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

export function resolveExportPath(path: string, workspace: string, ext: string): string {
  let target = resolve(workspace, path);
  if (!extname(target)) target += ext;
  const roots = allowedExportRoots(workspace);
  const refuse = (): never => {
    throw new ToolError(`Refusing to write ${target}: exports must stay inside the workspace (${workspace}), the temp dir, or WHITEBOARD_EXPORT_DIR.`);
  };
  if (!roots.some((r) => inside(r, target))) refuse();
  mkdirSync(dirname(target), { recursive: true });
  const real = resolve(realpathSync(dirname(target)), target.slice(dirname(target).length + 1));
  if (!roots.some((r) => inside(r, real))) refuse();
  return target;
}

async function viewerRequest<T>(ctx: ChatContext, type: 'screenshot' | 'mermaid' | 'focus', payload: unknown, timeoutMs?: number): Promise<{ result: T; ref: CanvasRef; client: CanvasClient }> {
  const { client, ref } = await ctx.canvas();
  const attempt = async () => ({ result: await client.request<T>(ref.id, type, payload, timeoutMs), ref, client });
  try {
    return await attempt();
  } catch (err) {
    if (err instanceof CanvasError && err.code === 'timeout') throw new ToolError(`The viewer did not answer the ${type} request in time. Is the whiteboard still open?`);
    if (!(err instanceof CanvasError && err.code === 'no_viewer')) throw err;
  }
  // Nobody is looking at the board: show it, then retry once.
  const { ok, note } = await ctx.revealAndWait(client, ref);
  if (!ok) throw new ToolError(`${type} needs the board on screen. ${note}`);
  return attempt();
}

/** A saved board by exact id or name (this workspace's first), or the only search hit. */
async function findSaved(client: CanvasClient, wanted: string, workspace: string): Promise<SavedSummary> {
  const hits = await client.searchSaved(wanted, workspace, 50);
  const lower = wanted.toLowerCase();
  const match = hits.find((s) => s.id === wanted) ?? hits.find((s) => s.name.toLowerCase() === lower) ?? (hits.length === 1 ? hits[0] : undefined);
  if (match) return match;
  if (!hits.length) throw new ToolError(`No saved board matches "${wanted}". canvas_search lists them.`);
  throw new ToolError(`"${wanted}" matches several saved boards; pass one id: ${hits.slice(0, 10).map((s) => `"${s.name}" [${s.id}]`).join('; ')}.`);
}

const savedLine = (s: SavedSummary, workspace: string): string =>
  `- "${s.name}" [${s.id}] ${s.elementCount} el, saved ${new Date(s.savedAt).toLocaleDateString('en-CA')}, ${whereFrom(s.workspace, workspace)}${s.snippet ? `: "${s.snippet}"` : ''}`;

/** A live board for canvas_open {board}: this workspace first, then any folder; otherwise the closest boards to pick from. */
async function findLiveBoard(client: CanvasClient, all: CanvasSummary[], wanted: string, workspace: string): Promise<CanvasSummary> {
  const lookup = findBoard(all, wanted, workspace);
  if ('found' in lookup) return lookup.found;
  if ('several' in lookup) throw new ToolError(`Several boards in other folders are called "${wanted}"; pass one id: ${lookup.several.map((b) => `[${b.id}] ${whereFrom(b.workspace, workspace)}`).join('; ')}.`);
  const closest = closestBoards(all, await client.searchSaved('', workspace, 50), wanted, workspace).map((s) =>
    s.kind === 'board' ? `"${s.board.title}" [${s.board.id}] ${whereFrom(s.board.workspace, workspace)}` : `saved copy "${s.saved.name}" (load with saved:"${s.saved.id}")`,
  );
  throw new ToolError(`No board called "${wanted}" in any folder.${closest.length ? ` Closest, open one by id: ${closest.join('; ')}.` : ''}`);
}

/** The board's preferences; none when the daemon is older and has no preferences yet. */
async function boardPreferences(client: CanvasClient, board: string): Promise<BoardPreference[]> {
  try {
    return await client.boardPreferences(board);
  } catch (err) {
    if (err instanceof CanvasError && err.status === 404) return [];
    throw err;
  }
}

/**
 * Points each board element's `board` at a live board: an id, else a title (this workspace first), else a new
 * board named after it (or the element's label), created now so its preview shows at once.
 */
async function resolveBoards(client: CanvasClient, specs: ElementSpec[], parent: CanvasRef, workspace: string, scene: ExElement[]): Promise<{ specs: ElementSpec[]; made: CanvasSummary[] }> {
  const existing = new Map(scene.map((el) => [el.id, el]));
  const wants = specs.map((spec) => {
    const isBoard = spec.type === 'board' || (spec.id !== undefined && existing.get(spec.id)?.type === 'embeddable');
    if (!isBoard) return undefined;
    if (spec.board !== undefined) return spec.board.trim();
    // A new board element without "board" gets a new board named by its label.
    return spec.type === 'board' && !existing.has(spec.id ?? '') ? (spec.label?.trim() ?? '') : undefined;
  });
  if (wants.every((w) => w === undefined)) return { specs, made: [] };
  const all = await client.list();
  const made: CanvasSummary[] = [];
  const out: ElementSpec[] = [];
  // One at a time: two elements naming the same new board must share it.
  for (const [i, spec] of specs.entries()) {
    const wanted = wants[i];
    if (wanted === undefined) {
      out.push(spec);
      continue;
    }
    const name = spec.id ?? `element ${i}`;
    if (!wanted) throw new ToolError(`${name}: a board element needs "board" (a board id or title) or a label to name a new board.`);
    const hit = findBoard(all, wanted, workspace);
    if ('several' in hit) throw new ToolError(`Several boards are titled "${wanted}": ${hit.several.map((b) => b.id).join(', ')}. Pass one id as "board".`);
    let id = 'found' in hit ? hit.found.id : undefined;
    if (!id) {
      id = uniqueBoardId(wanted, (taken) => all.some((b) => b.id === taken));
      const summary = await client.ensureCanvas(id, { title: spec.label?.trim() || wanted, workspace });
      made.push(summary);
      all.push(summary);
    }
    if (id === parent.id) throw new ToolError(`${name}: a board cannot contain itself.`);
    out.push({ ...spec, board: id });
  }
  return { specs: out, made };
}

/** "Nested boards" line for the board elements among `elements`, with their titles. */
async function nestedBoards(client: CanvasClient, elements: ExElement[]): Promise<string> {
  const ids = [...new Set(elements.map((el) => (el.type === 'embeddable' && !el.isDeleted ? parseBoardLink(el.link) : undefined)).filter((id): id is string => !!id))];
  if (!ids.length) return '';
  const byId = new Map((await client.list()).map((b) => [b.id, b]));
  const names = ids.map((id) => {
    const b = byId.get(id);
    return b ? `${b.title === b.id ? '(untitled)' : `"${b.title}"`} [${id}, ${plural(b.elementCount, 'element')}]` : `[${id}, not created yet]`;
  });
  return `Nested boards (canvas_open {board:"<id>"} to draw inside one): ${names.join('; ')}`;
}

async function drawOnce(client: CanvasClient, ref: CanvasRef, specs: ElementSpec[]) {
  const [snap, prefs] = await Promise.all([client.snapshot(ref.id), boardPreferences(client, ref.id)]);
  const built = buildElements(specs, snap.elements, { defaults: drawDefaults(prefs) });
  const res = await client.apply(ref.id, built.elements, { actor: 'agent' });
  return { snap, built, res };
}

const ASK_SCOPE = 'When the human states a new preference for how boards should look or how you should work on them, ask whether it is for all boards or just this one, then canvas_preferences add.';

function preferenceLines(prefs: BoardPreference[]): string {
  if (!prefs.length) return 'No preferences yet.';
  return prefs
    .map((p) => {
      const where = p.override === undefined ? (p.everywhere ? 'default on' : 'default off') : 'set on this board';
      return `- [${p.id}] ${p.active ? 'ON ' : 'off'} (${where}) ${p.kind === 'drawing' ? `drawing ${p.setting}=${p.value}: ` : ''}${p.text}`;
    })
    .join('\n');
}

export const TOOLS: Tool[] = [
  {
    name: 'canvas_open',
    description: "Show this chat's own whiteboard to the human beside the chat. Name it with title. To reuse another chat's drawing (any folder), pass board.",
    inputSchema: obj({
      title: str("Name this chat's board after the topic, e.g. \"How MCP works\""),
      board: str("Open another chat's board by id or title (this folder first, then any); \"own\" returns to this chat's"),
      saved: str("Load a copy of a saved board (id or name, see canvas_search) into this chat's board"),
      fresh: bool('Clear the board first (needed to load saved over a non-empty board)'),
      open: bool('Show it to the human if nobody is watching (default true)'),
    }),
    async run(args, ctx) {
      const client = await ctx.connect();
      const workspace = ctx.session.workspace;
      const own = ctx.session.ownBoard(ctx.chat);
      const all = await client.list();
      const boards = all.filter((b) => b.workspace === workspace || b.id === own.id);
      const wanted = (args.board as string | undefined)?.trim();
      const savedWanted = (args.saved as string | undefined)?.trim();
      if (wanted && savedWanted) throw new ToolError('Pass board or saved, not both.');
      let target: CanvasRef = ctx.session.board(ctx.chat);
      let elsewhere: string | undefined;
      if (wanted?.toLowerCase() === 'own') target = { id: own.id, title: '' };
      else if (wanted) {
        const match = await findLiveBoard(client, all, wanted, workspace);
        if (match.workspace !== workspace) elsewhere = whereFrom(match.workspace, workspace);
        target = { id: match.id, title: '' };
      }
      const loaded = savedWanted ? await findSaved(client, savedWanted, workspace) : undefined;
      if (loaded) {
        target = own;
        await ctx.canvas(own);
        const count = (await client.snapshot(own.id)).elements.length;
        if (count && !args.fresh) throw new ToolError(`This chat's board has ${plural(count, 'element')}; loading "${loaded.name}" replaces them. Pass fresh:true to replace them (canvas_save keeps a copy first).`);
      }
      const title = args.title !== undefined ? String(args.title).trim() : loaded?.name;
      const { ref } = await ctx.canvas(title !== undefined ? { ...target, title } : target);
      ctx.session.setBoard(ctx.chat, ref);
      if (loaded) await client.loadSaved(ref.id, loaded.id);
      else if (args.fresh) await client.clear(ref.id);
      const snap = await client.snapshot(ref.id);
      const shown = args.open === false ? '' : await ctx.reveal(client, ref, snap.viewers);
      const others = boards.filter((b) => b.id !== ref.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10);
      const mine = ref.id === own.id;
      const summary = text(
        `${mine ? "This chat's board" : `Board from another chat${elsewhere ? ` (${elsewhere})` : ''}`}: ${boardName(ref)} [${ref.id}]. ${snap.viewers ? 'The human is watching it.' : shown}`,
        loaded && `Loaded a copy of saved board "${loaded.name}" [${loaded.id}]; the saved copy stays unchanged.`,
        snap.elements.length ? describeScene(snap.elements, { maxElements: 12 }) : 'The board is empty.',
        await nestedBoards(client, snap.elements),
        others.length > 0 && `Other boards in this workspace (open one with board): ${others.map((b) => `${b.title === b.id ? '(untitled)' : b.title} [${b.id}, ${b.elementCount} el]`).join('; ')}`,
        !mine && 'Drawing now changes that board; canvas_open {board:"own"} switches back to this chat\'s board.',
        await ctx.preferencesNote(ref.id, true),
        ASK_SCOPE,
      );
      return summary;
    },
  },
  {
    name: 'canvas_read',
    description: 'Read the board: scene description (or JSON), then what the human changed and noted since your last read.',
    inputSchema: obj({
      ids: ids('Only describe these elements'),
      region: REGION,
      format: { type: 'string', enum: ['summary', 'json'], description: 'summary (default) or json' },
    }),
    quiet: true,
    async run(args, ctx) {
      const region = regionArg(args.region);
      const { client, ref } = await ctx.canvas();
      let only = args.ids as string[] | undefined;
      const snap = await client.snapshot(ref.id);
      const since = ctx.session.lastReadRev(ctx.chat, ref.id);
      const ch = await client.changes(ref.id, since);
      if (region) {
        // Elements touching the region; with ids too, only those of them.
        const inside = idsInRegion(snap.elements, region);
        const want = only?.length ? new Set(resolveIds(snap.elements, only)) : undefined;
        only = want ? inside.filter((id) => want.has(id)) : inside;
      }
      const scene =
        region && !only?.length
          ? `${regionName(region)} is empty.`
          : args.format === 'json'
            ? trimmedJson(snap.elements, only)
            : describeScene(snap.elements, only?.length ? { ids: only } : {});
      // A full (log-truncated) answer on the first read is just the scene above, not news.
      const human = ch.full ? (since > 0 ? 'too many to list; the scene above is current.' : '') : describeChanges(ch.changes, [...snap.elements, ...ch.elements], { actor: 'human' });
      const notes = unreadNotes(ch, since);
      ctx.session.setLastReadRev(ctx.chat, ref.id, ch.rev);
      return text(
        `Board ${boardName(ref)} rev ${ch.rev}, ${plural(snap.viewers, 'viewer')}.`,
        scene,
        await nestedBoards(client, snap.elements),
        human ? `Human changes since your last read:\n${human}` : 'No human changes since your last read.',
        notes.length > 0 && `Notes from the human:\n${notes.map((n) => `- ${n.text}`).join('\n')}`,
        threadsWaiting(await client.threads(ref.id, true).catch(() => [] as BoardThread[])),
      );
    },
  },
  {
    name: 'canvas_threads',
    description: 'Comment threads pinned to board spots: list (default: needing you), read, reply in the thread (not only chat), open one per parked question, status.',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'read', 'reply', 'open', 'status'], description: 'Default list' },
      thread: str('e.g. t3'),
      board: str("Default this chat's"),
      text: str('reply/open'),
      status: { type: 'string', enum: [...THREAD_STATUSES], description: 'reply: default answered; working = still on it' },
      title: str('open'),
      ids: ids('open: pin to these elements'),
      tags: { type: 'array', items: { type: 'string' }, description: 'e.g. P6' },
      all: bool('list: resolved too'),
    }),
    quiet: true,
    async run(args, ctx) {
      const client = await ctx.connect();
      const action = (args.action as string | undefined) ?? 'list';
      let board = (args.board as string | undefined)?.trim();
      let thread = (args.thread as string | undefined)?.trim();
      // "board/t3", as lists of nested boards name them.
      if (thread?.includes('/')) [board, thread] = [thread.slice(0, thread.lastIndexOf('/')), thread.slice(thread.lastIndexOf('/') + 1)];
      const here = board || (await ctx.canvas()).ref.id;
      const pick = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
      const need = () => {
        if (!thread) throw new ToolError(`${action} needs thread (see canvas_threads list).`);
        return thread;
      };
      if (action === 'list') {
        const all = sortThreads(await client.threads(here, true));
        const shown = args.all ? all : all.filter((t) => t.status !== 'resolved');
        const hidden = all.length - shown.length;
        if (!shown.length) return `No ${hidden ? 'unresolved ' : ''}threads on [${here}]${hidden ? ` (${hidden} resolved; all:true lists them)` : ''}. Open one with canvas_threads {action:"open", text, ids}.`;
        return text(`Threads on [${here}] and its nested boards, those needing you first${hidden ? ` (${hidden} resolved hidden)` : ''}:`, ...shown.map((t) => threadLine(t, here)));
      }
      if (action === 'read') {
        const t = await client.postThread(here, need(), { seen: true });
        return formatThread(t, (await client.snapshot(t.board)).elements);
      }
      if (action === 'reply' || action === 'status') {
        if (action === 'reply' && !args.text) throw new ToolError('reply needs text.');
        if (action === 'status' && !args.status && !args.tags) throw new ToolError('status needs status or tags.');
        const t = await client.postThread(here, need(), pick(['text', 'status', 'tags']));
        return `${action === 'reply' ? 'Replied in' : 'Updated'} ${t.id} "${t.title}": now ${t.status}. The human sees it on the board.`;
      }
      if (action === 'open') {
        if (!args.text) throw new ToolError('open needs text: the question, and what would resolve it and how.');
        const t = await client.openThread(here, pick(['text', 'title', 'tags', 'status', 'ids']) as unknown as NewThread);
        return `Opened ${t.id} "${t.title}" (${t.status}) on [${here}]. Reply in it with canvas_threads {action:"reply", thread:"${t.id}"} as it progresses.`;
      }
      throw new ToolError('action must be list, read, reply, open or status.');
    },
  },
  {
    name: 'canvas_draw',
    description: 'Create or update elements. Re-using an id updates only the given fields. Arrows bind with from/to element ids.',
    inputSchema: obj({ elements: { type: 'array', items: ELEMENT_SCHEMA, maxItems: MAX_ELEMENTS, description: 'Element specs' } }, ['elements']),
    async run(args, ctx) {
      const specs = args.elements as ElementSpec[];
      if (!specs.length) throw new ToolError('elements is empty: pass at least one element spec.');
      const { client, ref } = await ctx.canvas();
      const boards = await resolveBoards(client, specs, ref, ctx.session.workspace, (await client.snapshot(ref.id)).elements);
      let { snap, built, res } = await drawOnce(client, ref, boards.specs);
      if (res.stale.length) ({ snap, built, res } = await drawOnce(client, ref, boards.specs));
      const before = new Set(snap.elements.map((el) => el.id));
      const created = built.ids.filter((id) => !before.has(id));
      const updated = built.ids.filter((id) => before.has(id));
      const merged = new Map(snap.elements.map((el) => [el.id, el]));
      for (const el of built.elements) {
        if (el.isDeleted) merged.delete(el.id);
        else merged.set(el.id, el);
      }
      return text(
        created.length > 0 && `Created: ${created.join(', ')}`,
        updated.length > 0 && `Updated: ${updated.join(', ')}`,
        res.stale.length > 0 && `Not applied (the human edited them at the same moment, retry): ${res.stale.join(', ')}`,
        built.warnings.length > 0 && `Warnings:\n${built.warnings.map((w) => `- ${w}`).join('\n')}`,
        built.ids.length > 0 && describeScene([...merged.values()], { ids: built.ids }),
        boards.made.length > 0 && `New nested boards: ${boards.made.map((b) => `"${b.title}" [${b.id}]`).join(', ')}. canvas_open {board:"<id>"} draws inside one.`,
        await ctx.reveal(client, ref, snap.viewers),
      );
    },
  },
  {
    name: 'canvas_image',
    description: 'Put a picture (PNG, JPEG, GIF, WebP, SVG) or video (MP4, WebM; animated GIFs play too) on the board. Same id swaps it; move, resize or frame it with canvas_draw.',
    inputSchema: obj(
      {
        path: str('Image file (relative to the workspace)'),
        id: str('Readable id'),
        x: num('Left edge in px'),
        y: num('Top edge in px'),
        width: num(`Width in px; height keeps the aspect (default: own size, max ${MAX_IMAGE_WIDTH})`),
        poster: str('Video: picture shown in exports and screenshots'),
      },
      ['path'],
    ),
    async run(args, ctx) {
      await ctx.session.ready();
      const path = resolve(ctx.session.workspace, args.path as string);
      let still: string | undefined;
      if (playable(path)) {
        try {
          return await placeVideo(args, ctx, path);
        } catch (err) {
          // An animated GIF the board can't play (outside the workspace) still shows, as a picture.
          if (!(err instanceof ToolError) || !/\.gif$/i.test(path) || statSync(path).size > MAX_IMAGE_BYTES) throw err;
          still = `Shown still, not playing: ${err.message}`;
        }
      }
      const { buf, info } = readImage(path);
      const fileId = createHash('sha1').update(buf).digest('hex');
      const { client, ref } = await ctx.canvas();
      const snap = await client.snapshot(ref.id);
      const size = fitSize(info, positive(args.width), undefined, MAX_IMAGE_WIDTH);
      const built = buildImage(
        { id: args.id as string | undefined, x: args.x as number | undefined, y: args.y as number | undefined, fileId, ...size },
        snap.elements,
      );
      if (!built.ids.length) throw new ToolError(built.warnings.join('\n') || 'Nothing was placed.');
      const file = { id: fileId, mimeType: info.mimeType, dataURL: `data:${info.mimeType};base64,${buf.toString('base64')}`, created: Date.now() };
      const res = await client.apply(ref.id, built.elements, { actor: 'agent', ...(snap.files[fileId] ? {} : { files: [file] }) });
      const id = built.ids[0]!;
      const merged = new Map(snap.elements.map((el) => [el.id, el]));
      for (const el of built.elements) merged.set(el.id, el);
      const verb = snap.elements.some((el) => el.id === id && !el.isDeleted) ? 'Updated' : 'Created';
      return text(
        res.stale.length > 0 ? `Not applied (the human edited ${id} at the same moment, retry).` : `${verb}: ${id} (${info.width}×${info.height}px ${info.mimeType.slice(6)} from ${path}, shown ${size.width}×${size.height}).`,
        still,
        built.warnings.length > 0 && `Warnings:\n${built.warnings.map((w) => `- ${w}`).join('\n')}`,
        describeScene([...merged.values()], { ids: [id] }),
        await ctx.reveal(client, ref, snap.viewers),
      );
    },
  },
  {
    name: 'canvas_delete',
    description: 'Delete elements by id (arrows bound to them are detached), or everything with all:true.',
    inputSchema: obj({ ids: ids(), all: bool('Clear the whole board') }),
    async run(args, ctx) {
      const list = (args.ids as string[] | undefined) ?? [];
      if (!args.all && !list.length) throw new ToolError('Pass ids (element ids to delete) or all:true.');
      const { client, ref } = await ctx.canvas();
      if (args.all) {
        await client.clear(ref.id);
        return `Cleared ${boardName(ref)}.`;
      }
      const snap = await client.snapshot(ref.id);
      const del = deleteElements(list, snap.elements);
      if (del.elements.length) await client.apply(ref.id, del.elements, { actor: 'agent' });
      return text(del.ids.length ? `Deleted: ${del.ids.join(', ')}` : 'Nothing deleted.', del.warnings.length > 0 && `Warnings:\n${del.warnings.map((w) => `- ${w}`).join('\n')}`);
    },
  },
  {
    name: 'canvas_focus',
    description: "Scroll/zoom the human's view to elements (whole scene if no ids); highlight pulses them. Use it to point while explaining.",
    inputSchema: obj({ ids: ids(), highlight: bool('Pulse a highlight around them'), zoom: num('Zoom level, e.g. 1') }),
    async run(args, ctx) {
      await viewerRequest(ctx, 'focus', { ids: args.ids, highlight: args.highlight, zoom: args.zoom });
      const target = (args.ids as string[] | undefined)?.join(', ') || 'the whole scene';
      return `Focused on ${target}${args.highlight ? ' (highlighted)' : ''}.`;
    },
  },
  {
    name: 'canvas_screenshot',
    description: 'PNG of the board as the human sees it, to check your layout.',
    inputSchema: obj({ ids: ids('Only these elements'), region: REGION, dark: bool('Dark theme') }),
    async run(args, ctx) {
      const region = regionArg(args.region);
      const { result, ref } = await viewerRequest<ScreenshotResult>(ctx, 'screenshot', { ids: args.ids, region, dark: args.dark });
      const what = region ? ` (${regionName(region).toLowerCase()})` : '';
      return { content: [{ type: 'image', data: result.base64, mimeType: 'image/png' }, { type: 'text', text: `Screenshot of ${boardName(ref)}${what}, ${result.width}×${result.height}px.` }] };
    },
  },
  {
    name: 'canvas_mermaid',
    description: 'Convert a Mermaid definition (flowchart, sequence, class…) into editable elements on the board.',
    inputSchema: obj({ definition: str('Mermaid source'), x: num('Left edge'), y: num('Top edge') }, ['definition']),
    async run(args, ctx) {
      const board = (await ctx.canvas()).ref.id;
      const defaults = drawDefaults(await boardPreferences(await ctx.connect(), board));
      const { result, ref, client } = await viewerRequest<MermaidResult>(ctx, 'mermaid', { definition: args.definition, x: args.x, y: args.y, defaults }, 30_000);
      const snap = await client.snapshot(ref.id);
      return text(`Created ${plural(result.ids.length, 'element')} from mermaid.`, result.ids.length > 0 && describeScene(snap.elements, { ids: result.ids }));
    },
  },
  {
    name: 'canvas_export',
    description: 'Save the board to a file: .excalidraw JSON (default), PNG, or threads as markdown (.md). Relative paths resolve against the workspace.',
    inputSchema: obj({ path: str('File path inside the workspace or temp dir'), format: { type: 'string', enum: ['excalidraw', 'png', 'threads'], description: 'Default from extension, else excalidraw' } }, ['path']),
    async run(args, ctx) {
      await ctx.session.ready();
      const path = args.path as string;
      const ext = extname(path).toLowerCase();
      const format = (args.format as string | undefined) ?? (ext === '.png' ? 'png' : ext === '.md' ? 'threads' : 'excalidraw');
      const target = resolveExportPath(path, ctx.session.workspace, format === 'png' ? '.png' : format === 'threads' ? '.md' : '.excalidraw');
      if (format === 'png') {
        const { result } = await viewerRequest<ScreenshotResult>(ctx, 'screenshot', {});
        writeFileSync(target, Buffer.from(result.base64, 'base64'));
        return `Wrote ${target} (${result.width}×${result.height}px PNG).`;
      }
      const { client, ref } = await ctx.canvas();
      const [snap, threads] = await Promise.all([client.snapshot(ref.id), client.threads(ref.id, true)]);
      if (format === 'threads') {
        writeFileSync(target, threadsMarkdown(snap.title, threads));
        return `Wrote ${target} (${plural(threads.length, 'thread')}).`;
      }
      // Excalidraw ignores keys it doesn't know, so the discussion travels with the scene.
      const own = threads.filter((t) => t.board === ref.id);
      const doc = { type: 'excalidraw', version: 2, source: 'whiteboard-mcp', elements: snap.elements, appState: { viewBackgroundColor: '#ffffff' }, files: snap.files, ...(own.length ? { threads: own } : {}) };
      writeFileSync(target, `${JSON.stringify(doc, null, 2)}\n`);
      return `Wrote ${target} (${plural(snap.elements.length, 'element')}${own.length ? `, ${plural(own.length, 'thread')}` : ''}).`;
    },
  },
  {
    name: 'canvas_save',
    description: "Save a frozen copy of this board to the user's library so any later chat can find it with canvas_search. The same name again overwrites it.",
    inputSchema: obj({ name: str('Name to save under (default: the board title)') }),
    async run(args, ctx) {
      const { client, ref } = await ctx.canvas();
      const name = (args.name as string | undefined)?.trim() || ref.title;
      if (!name) throw new ToolError('This board has no title yet: pass name.');
      if (!(await client.snapshot(ref.id)).elements.length) throw new ToolError('The board is empty; draw something before saving it.');
      const saved = await client.save(ref.id, name);
      return `Saved ${plural(saved.elementCount, 'element')} as "${saved.name}" [${saved.id}]. Later chats find it with canvas_search and load a copy with canvas_open {saved:"${saved.id}"}.`;
    },
  },
  {
    name: 'canvas_search',
    description: "Find boards of every folder (this one first) by name or text: other chats' live boards and saved copies. Open with canvas_open {board} or {saved}.",
    inputSchema: obj({ query: str('Words that must all match; omit to list the latest') }),
    quiet: true,
    async run(args, ctx) {
      const client = await ctx.connect();
      const workspace = ctx.session.workspace;
      const query = ((args.query as string | undefined) ?? '').trim();
      const [live, saved] = await Promise.all([client.searchBoards(query, workspace), client.searchSaved(query, workspace)]);
      if (!live.length && !saved.length) return query ? `No boards or saved copies match "${query}".` : 'No boards yet.';
      const matching = query ? ` matching "${query}"` : '';
      return text(
        live.length > 0 && `${plural(live.length, 'live board')}${matching}, this workspace first (canvas_open {board:"<id>"} opens one):`,
        ...live.map((b) => `- "${b.title === b.id ? '(untitled)' : b.title}" [${b.id}] ${b.elementCount} el, changed ${new Date(b.updatedAt).toLocaleDateString('en-CA')}, ${whereFrom(b.workspace, workspace)}${b.snippet ? `: "${b.snippet}"` : ''}`),
        saved.length > 0 && `${plural(saved.length, 'saved board')}${matching} (canvas_open {saved:"<id>"} loads a copy into this chat's board):`,
        ...saved.map((s) => savedLine(s, workspace)),
      );
    },
  },
  {
    name: 'canvas_preferences',
    description: "The human's board preferences: list, add (ask first: all boards or this one?), set on/off, remove. Drawing ones apply by themselves; follow the rest.",
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'add', 'set', 'remove'], description: 'Default list' },
      text: str('add: the preference'),
      setting: { type: 'string', enum: PREFERENCE_SETTING_NAMES, description: 'add: a drawing default' },
      value: str('add: its value'),
      scope: { type: 'string', enum: ['all', 'board'], description: 'add/set: all boards or this one' },
      id: str('set/remove'),
      active: bool('set: on/off; omit to follow the default'),
    }),
    async run(args, ctx) {
      const { client, ref } = await ctx.canvas();
      const action = (args.action as string | undefined) ?? 'list';
      const scope = args.scope as 'all' | 'board' | undefined;
      const id = args.id as string | undefined;
      let done = '';
      if (action === 'add') {
        if (!scope) throw new ToolError('Ask the human whether this preference is for all boards or just this one, then pass scope "all" or "board".');
        const added = await client.addPreference({
          ...(args.text !== undefined ? { text: args.text as string } : {}),
          ...(args.setting !== undefined ? { setting: args.setting as never, value: args.value as string } : {}),
          everywhere: scope === 'all',
          board: ref.id,
        });
        done = `Added [${added.id}] ${scope === 'all' ? 'for every board' : 'for this board only'}.`;
      } else if (action === 'set') {
        if (!id) throw new ToolError('set needs id (see canvas_preferences list).');
        if (scope === 'all') {
          if (typeof args.active !== 'boolean') throw new ToolError('set with scope "all" needs active true or false.');
          await client.updatePreference(id, { everywhere: args.active });
          done = `[${id}] is now ${args.active ? 'on' : 'off'} by default; boards that chose otherwise keep their choice.`;
        } else {
          const active = typeof args.active === 'boolean' ? args.active : null;
          await client.setBoardPreference(ref.id, id, active);
          done = active === null ? `[${id}] follows its default on this board again.` : `[${id}] is ${active ? 'on' : 'off'} for this board.`;
        }
      } else if (action === 'remove') {
        if (!id) throw new ToolError('remove needs id (see canvas_preferences list).');
        await client.removePreference(id);
        done = `Removed [${id}] from every board.`;
      } else if (action !== 'list') throw new ToolError('action must be list, add, set or remove.');
      const prefs = await boardPreferences(client, ref.id);
      // The agent sees the whole list here; don't repeat it on its next tool call.
      await ctx.preferencesNote(ref.id, true);
      return text(done, `Preferences on ${boardName(ref)} [${ref.id}]:`, preferenceLines(prefs));
    },
  },
  {
    name: 'canvas_guide',
    description: 'How to explain well on this canvas: layout, sizes, colours, the live explain loop. Read once before your first drawing.',
    inputSchema: obj({}),
    quiet: true,
    async run() {
      return GUIDE;
    },
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function getTool(name: string): Tool | undefined {
  return BY_NAME.get(name);
}

export function toolList(): Array<Pick<Tool, 'name' | 'description' | 'inputSchema'>> {
  return TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

function errorText(err: unknown): string {
  if (err instanceof ToolError) return err.message;
  if (err instanceof CanvasError) return `Canvas error (${err.code}): ${err.message}`;
  const msg = err instanceof Error ? err.message : String(err);
  return err instanceof TypeError && /fetch failed/i.test(msg) ? `Canvas daemon unreachable (${msg}). Run \`whiteboard-mcp status\` to check it.` : `Failed: ${msg}`;
}

/** Validates and runs a tool; every failure becomes an `isError` result. */
export async function callTool(tool: Tool, rawArgs: unknown, base: ToolContext, meta?: unknown): Promise<ToolResult> {
  const args = stripNulls(rawArgs ?? {});
  const invalid = validate(tool.inputSchema, args);
  if (invalid) return { content: [{ type: 'text', text: `Invalid arguments: ${invalid}.` }], isError: true };
  let result: ToolResult;
  const ctx = await base.forChat(meta);
  try {
    const out = await tool.run(args as Args, ctx);
    result = typeof out === 'string' ? { content: [{ type: 'text', text: out }] } : out;
  } catch (err) {
    debug(`${tool.name} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    result = { content: [{ type: 'text', text: errorText(err) }], isError: true };
  }
  if (ctx.touched && tool.name !== 'canvas_preferences') {
    try {
      const note = await ctx.preferencesNote(ctx.touched);
      if (note) result.content.push({ type: 'text', text: note });
    } catch (err) {
      debug(`preferences failed: ${String(err)}`);
    }
  }
  if (!tool.quiet) {
    try {
      const line = await humanActivityLine(ctx);
      if (line) result.content.push({ type: 'text', text: line });
    } catch (err) {
      debug(`piggyback failed: ${String(err)}`);
    }
  }
  return result;
}
