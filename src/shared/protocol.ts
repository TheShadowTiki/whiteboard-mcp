/**
 * Wire contract shared by the canvas daemon, its Node client (used by the MCP
 * layer and CLI) and the browser frontend. Keep this file dependency-free: the
 * frontend bundles it too.
 */

import type { BoardThread, NewThread, Thread, ThreadPost } from './threads.js';

export type Actor = 'agent' | 'human';

/** A complete Excalidraw element as stored by Excalidraw itself (JSON). */
export interface ExElement {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  updated: number;
  [key: string]: unknown;
}

export interface BinaryFile {
  id: string;
  mimeType: string;
  dataURL: string;
  created: number;
}

export interface CanvasNote {
  id: string;
  text: string;
  at: number;
  rev: number;
}

/** Who a board belongs to: the workspace folder ("space") and the chat that created it. */
export interface CanvasMeta {
  title?: string;
  workspace?: string;
  chat?: string;
}

export interface CanvasSummary {
  id: string;
  title: string;
  elementCount: number;
  updatedAt: number;
  viewers: number;
  workspace?: string;
  chat?: string;
}

export interface CanvasSearchHit extends CanvasSummary {
  /** A line of the board's text that matches the search query. */
  snippet?: string;
}

export interface CanvasSnapshot {
  id: string;
  title: string;
  rev: number;
  /** Live elements only (tombstones are omitted from snapshots). */
  elements: ExElement[];
  files: Record<string, BinaryFile>;
  notes: CanvasNote[];
  viewers: number;
}

/** A frozen copy of a board kept in the user's library, so any later chat can find and load it. */
export interface SavedSummary {
  id: string;
  name: string;
  savedAt: number;
  elementCount: number;
  /** The board it was saved from. */
  source: string;
  workspace?: string;
  /** A line of the board's text that matches the search query. */
  snippet?: string;
}

export interface SavedBoard extends Omit<SavedSummary, 'snippet'> {
  elements: ExElement[];
  files: Record<string, BinaryFile>;
  /** The board's comment threads when it was saved; loading the copy brings them back to a board that has none. */
  threads?: Thread[];
}

export interface ChangeRecord {
  rev: number;
  actor: Actor;
  id: string;
  kind: 'created' | 'updated' | 'deleted';
}

export interface ChangesResponse {
  rev: number;
  /** True when `since` predates the retained change log; `changes` is then empty and `elements` is the full live scene. */
  full: boolean;
  changes: ChangeRecord[];
  /** Current state (including tombstones) of every element referenced by `changes`. */
  elements: ExElement[];
  notes: CanvasNote[];
}

export interface ApplyResponse {
  rev: number;
  /** Ids whose incoming version won the merge and were stored. */
  applied: string[];
  /** Ids rejected because the stored version was newer. */
  stale: string[];
}

export type ViewerRequestType = 'screenshot' | 'mermaid' | 'focus';

/** An axis-aligned rectangle in scene coordinates. */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface ScreenshotPayload {
  ids?: string[];
  /** Crop to this part of the scene: the elements touching it, drawn at their place in it. */
  region?: Region;
  dark?: boolean;
  scale?: number;
}
export interface ScreenshotResult {
  mimeType: 'image/png';
  base64: string;
  width: number;
  height: number;
}

export interface MermaidPayload {
  definition: string;
  x?: number;
  y?: number;
  /** The board's drawing preferences, applied to the converted elements. */
  defaults?: { fontFamily?: string | number; roughness?: number; textAlign?: string; verticalAlign?: string };
}
/** The viewer converts, then applies the elements itself (sending them as an `elements` message with actor agent). */
export interface MermaidResult {
  ids: string[];
}

export interface FocusPayload {
  ids?: string[];
  /** Fit the whole scene when no ids are given. */
  zoom?: number;
  /** Briefly pulse a highlight around the target elements. */
  highlight?: boolean;
}
export interface FocusResult {
  ok: true;
}

/** The human's theme for every board: light, dark, or follow the editor's or system's ('system'). */
export type ThemeChoice = 'light' | 'dark' | 'system';
export const THEME_CHOICES: readonly ThemeChoice[] = ['light', 'dark', 'system'];

/** Viewer settings the daemon keeps for the user, so every viewer (any board, any browser) shares them. */
export interface ViewerPrefs {
  theme: ThemeChoice;
}

/**
 * What the human sends to the agent with "Send to agent": the selected elements, the right-clicked point,
 * the marked drag-box region (even an empty one) and an optional instruction.
 */
export interface Handoff {
  ids: string[];
  point?: Point;
  region?: Region;
  text?: string;
}

/**
 * Board preferences: one global list, each preference on for every board by default (`everywhere`) or only
 * where a board turns it on. `drawing` ones are applied by the server as defaults for new elements;
 * `instruction` ones are handed to the agent to follow.
 */
export type PreferenceKind = 'drawing' | 'instruction';
export type PreferenceSetting = 'font' | 'roughness' | 'textAlign' | 'verticalAlign';

export interface Preference {
  id: string;
  kind: PreferenceKind;
  /** What it says, as shown to the human and the agent. */
  text: string;
  /** Drawing preferences: the setting and its value. */
  setting?: PreferenceSetting;
  value?: string;
  /** On for every board unless a board turns it off. */
  everywhere: boolean;
  created: number;
}

export interface NewPreference {
  kind?: PreferenceKind;
  text?: string;
  setting?: PreferenceSetting;
  value?: string;
  /** For every board (default), or only the board it was added from. */
  everywhere?: boolean;
}

/** A preference as it stands on one board. */
export interface BoardPreference extends Preference {
  active: boolean;
  /** The board's own choice; absent when it follows `everywhere`. */
  override?: boolean;
}

/** `agent`: an agent session got it; `note`: no session could take it, so it was kept as a note on the board. */
export type HandoffResult = 'agent' | 'note';

/** An agent session the human can send to, as the viewer's session picker shows it. */
export interface AgentSession {
  /** The daemon's key for it, stable while its MCP server runs (reconnects keep it). */
  key: string;
  /** The Claude Code session's name (its /rename title, else its generated title), when known. */
  name?: string;
  /** Its working folder. */
  folder?: string;
  sessionId?: string;
  pid?: number;
  /** When its MCP server started, ms since the epoch. */
  startedAt?: number;
  /** Its last tool call on any board, ms since the epoch. */
  usedAt?: number;
  /** Whether it has used this board; a handoff can still go to one that hasn't. */
  onBoard: boolean;
}

/** Where this viewer's handoffs go: the pinned session, else `auto` (the board's most recent), else none. */
export interface AgentTargets {
  sessions: AgentSession[];
  /** The session auto would pick now. */
  auto?: string;
  /** This viewer's pinned session. */
  pinned?: string;
}

/** Messages sent by the daemon to a browser viewer over WebSocket. */
export type ServerMessage =
  | { t: 'snapshot'; canvas: CanvasSnapshot }
  /** Sent on connect and whenever another viewer changes them. */
  | { t: 'prefs'; prefs: ViewerPrefs }
  | { t: 'elements'; rev: number; actor: Actor; elements: ExElement[]; files?: BinaryFile[] }
  | { t: 'note'; note: CanvasNote }
  | { t: 'request'; reqId: string; type: ViewerRequestType; payload: unknown }
  | { t: 'viewers'; count: number }
  /** Answers this viewer's own `save`. */
  | { t: 'saved'; ok: true; saved: SavedSummary }
  | { t: 'saved'; ok: false; error: string }
  /** This board's preferences, on connect and whenever the list or the board's choices change. */
  | { t: 'preferences'; preferences: BoardPreference[] }
  /** Answers this viewer's own `addPreference`. */
  | { t: 'preferenceAdded'; reqId: string; ok: true; preference: Preference }
  | { t: 'preferenceAdded'; reqId: string; ok: false; error: string }
  /** Answers this viewer's own `handoff`. */
  | { t: 'handoff'; reqId: string; ok: true; result: HandoffResult; agent?: AgentSession }
  | { t: 'handoff'; reqId: string; ok: false; error: string }
  /**
   * The sessions this viewer can send to, on connect and whenever they change. `lost`: the pinned session
   * went away, so this viewer is back on auto.
   */
  | ({ t: 'agents'; lost?: AgentSession } & AgentTargets)
  /** Answers this viewer's own `nest`: the board to show inside this one. */
  | { t: 'nested'; reqId: string; ok: true; board: CanvasSummary }
  | { t: 'nested'; reqId: string; ok: false; error: string }
  /** Answers this viewer's own `boards`: every live board, newest first. */
  | { t: 'boards'; reqId: string; boards: CanvasSummary[] }
  /** The threads of this board and of the boards nested in it, on connect. */
  | { t: 'threads'; threads: BoardThread[] }
  /** A thread of this board or of a board nested in it was opened or changed (by anyone). */
  | { t: 'thread'; thread: BoardThread }
  | { t: 'threadRemoved'; board: string; id: string }
  /** Answers this viewer's own `threadOpen` or `threadPost`. */
  | { t: 'threadSent'; reqId: string; ok: true; thread: BoardThread }
  | { t: 'threadSent'; reqId: string; ok: false; error: string }
  /**
   * Where this viewer's message in a thread went: `agent` (a session got it now) or `waiting` (no session took it;
   * the thread stays unread for the agent until one reads it).
   */
  | { t: 'threadDelivery'; board: string; id: string; result: 'agent' | 'waiting'; agent?: AgentSession }
  | { t: 'error'; message: string };

/** Messages sent by a browser viewer to the daemon over WebSocket. */
export type ClientMessage =
  | { t: 'elements'; elements: ExElement[]; files?: BinaryFile[]; actor?: Actor }
  | { t: 'response'; reqId: string; ok: boolean; result?: unknown; error?: string }
  | { t: 'note'; text: string }
  /** Saves the board to the library; the name defaults to the board's title. */
  | { t: 'save'; name?: string }
  | { t: 'visible'; visible: boolean }
  /** Saves the user's viewer settings and passes them to every other viewer. */
  | { t: 'prefs'; prefs: ViewerPrefs }
    /** Turns a preference on or off for this board; null follows its default again. */
  | { t: 'preference'; id: string; active: boolean | null }
  /** Adds a preference, for every board or only this one. Answered with `preferenceAdded`. */
  | { t: 'addPreference'; reqId: string; preference: NewPreference }
  /** Pins this viewer's handoffs to one session (a key from `agents`), or back to auto with null. */
  | { t: 'target'; key: string | null }
  /** "Send to agent": goes to the agent session on this board, else becomes a note. Answered with `handoff`. */
  | ({ t: 'handoff'; reqId: string } & Handoff)
  /** A board to nest in this one: an existing `board` id, or a new board titled `title`. Answered with `nested`. */
  | { t: 'nest'; reqId: string; board?: string; title?: string }
  /** Lists live boards to pick one to nest. Answered with `boards`. */
  | { t: 'boards'; reqId: string }
  /** Opens a thread on this board. Answered with `threadSent`, then `threadDelivery`. */
  | ({ t: 'threadOpen'; reqId: string } & NewThread)
  /** A message, status, tags or read mark on a thread of this board, or of `board` (one nested in it). Answered with `threadSent`. */
  | ({ t: 'threadPost'; reqId: string; board?: string; id: string } & ThreadPost)
  | { t: 'threadRemove'; board?: string; id: string };

/** What an agent session says about itself, so the human can tell sessions apart in the picker. */
export interface AgentIdentity {
  name?: string;
  folder?: string;
  sessionId?: string;
  startedAt?: number;
}

/**
 * Agent sessions that can be woken (an MCP server whose agent app gives it a way to start a turn) connect
 * to `API.agentWs`. A viewer's handoff goes to the session that viewer pinned, else to the most recently
 * active session on that board.
 */
export type AgentMessage =
  /** `boards`: the boards this session's chats are on. */
  | ({ t: 'hello'; boards: string[]; pid?: number } & AgentIdentity)
  | { t: 'boards'; boards: string[] }
  /** Its name changed (renamed, or Claude Code generated a title). */
  | { t: 'name'; name: string }
  /** The session just used this board (a tool call). */
  | { t: 'active'; board: string }
  | { t: 'delivered'; reqId: string; ok: boolean; error?: string };

export type ServerAgentMessage =
  | ({ t: 'handoff'; reqId: string; canvasId: string; title: string; at: number } & Handoff)
  /** The human wrote in a thread (opened it or replied); the agent link reads the thread and tells the session. */
  | { t: 'thread'; reqId: string; canvasId: string; title: string; at: number; thread: string };
export type AgentHandoff = Extract<ServerAgentMessage, { t: 'handoff' }>;
export type AgentThreadNotice = Extract<ServerAgentMessage, { t: 'thread' }>;

/**
 * Panel hosts (IDE extensions that show boards beside the chat) connect to `API.hostWs`.
 * A show request goes to the host whose `hostId` equals the request's `host` hint (the chat's own
 * window), else to a host whose folders contain the board's workspace, never to a window of another folder.
 */
export type HostMessage =
  /** `hostId` identifies the editor window, e.g. its extension-host pid; agents in it pass the same id as `host`. */
  | { t: 'hello'; folders: string[]; focused: boolean; hostId?: string }
  | { t: 'state'; folders?: string[]; focused?: boolean }
  | { t: 'shown'; reqId: string; ok: boolean; error?: string };

export type ServerHostMessage = { t: 'show'; reqId: string; canvasId: string; title: string };

export interface ShowRequest {
  workspace?: string;
  /** The `hostId` of the window the agent runs in, when known. A daemon that just started waits a few seconds for that window's host to connect. */
  host?: string;
  /** The agent runs inside an editor without knowing its window: a daemon that just started still waits for a host of the workspace. */
  wait?: boolean;
}

export const API = {
  health: '/health',
  canvases: '/api/canvases',
  canvas: (id: string) => `/api/canvases/${encodeURIComponent(id)}`,
  elements: (id: string) => `/api/canvases/${encodeURIComponent(id)}/elements`,
  clear: (id: string) => `/api/canvases/${encodeURIComponent(id)}/clear`,
  changes: (id: string, since: number) => `/api/canvases/${encodeURIComponent(id)}/changes?since=${since}`,
  notes: (id: string) => `/api/canvases/${encodeURIComponent(id)}/notes`,
  request: (id: string) => `/api/canvases/${encodeURIComponent(id)}/request`,
  show: (id: string) => `/api/canvases/${encodeURIComponent(id)}/show`,
  /** Saves the canvas to the library: `{ name? }`. */
  save: (id: string) => `/api/canvases/${encodeURIComponent(id)}/save`,
  /** Replaces the canvas's scene with a saved board: `{ saved }`. */
  load: (id: string) => `/api/canvases/${encodeURIComponent(id)}/load`,
  /** Saved boards matching every word of `q` (all when empty), boards of `workspace` first. */
  saved: (q = '', workspace = '', limit?: number) => `/api/saved?${new URLSearchParams({ q, workspace, ...(limit ? { limit: String(limit) } : {}) })}`,
  savedBoard: (id: string) => `/api/saved/${encodeURIComponent(id)}`,
  /** Live boards of every folder matching every word of `q` (all non-empty when empty), boards of `workspace` first. */
  search: (q = '', workspace = '', limit?: number) => `/api/search?${new URLSearchParams({ q, workspace, ...(limit ? { limit: String(limit) } : {}) })}`,
  hostWs: '/ws/host',
  agentWs: '/ws/agent',
  /** A board's threads: GET (`tree=1` adds its nested boards'), POST a NewThread (with `actor`). */
  threads: (id: string, tree = false) => `/api/canvases/${encodeURIComponent(id)}/threads${tree ? '?tree=1' : ''}`,
  /** One thread: GET; POST a ThreadPost (with `actor`); DELETE. */
  thread: (id: string, thread: string) => `/api/canvases/${encodeURIComponent(id)}/threads/${encodeURIComponent(thread)}`,
  /** The global list: GET, POST a NewPreference. */
  preferences: '/api/preferences',
  /** One preference: PATCH `{ everywhere?, text? }`, DELETE. */
  preference: (id: string) => `/api/preferences/${encodeURIComponent(id)}`,
  /** Registers a video or GIF file to show on boards: POST a MediaRegistration, answered with a MediaEntry. */
  media: '/api/media',
  /** A board's preferences: GET; POST `{ id, active }` (null follows the default again). */
  boardPreferences: (id: string) => `/api/canvases/${encodeURIComponent(id)}/preferences`,
  /**
   * A board's viewer page. Self-contained (no query needed), and the page loads its assets, fonts and
   * socket (`ws`) relative to it, so it also works behind a proxy that mounts it under another path.
   */
  viewer: (id: string, token: string) => `/c/${encodeURIComponent(id)}/${encodeURIComponent(token)}/`,
  ws: '/ws',
} as const;

/**
 * Meta tags the daemon adds to the viewer page: its board (a proxy may mount the page at '/') and, for a
 * valid link, the daemon's own socket address to fall back to when the proxy in front of the page is gone.
 */
export const VIEWER_META = { canvas: 'whiteboard-canvas', direct: 'whiteboard-direct' } as const;

/** Splits `/c/<id>/<token>/<rest>` into its parts: `rest` is '' for the page, else a file or `ws`. */
export function parseViewerPath(pathname: string): { canvasId: string; token: string; rest: string } | undefined {
  const m = /^\/c\/([^/]+)\/([^/]+)\/(.*)$/.exec(pathname);
  if (!m) return undefined;
  try {
    return { canvasId: decodeURIComponent(m[1]!), token: decodeURIComponent(m[2]!), rest: m[3]! };
  } catch {
    return undefined;
  }
}

/** Canvas ids are URL- and filename-safe. */
export const CANVAS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Nested boards: an `embeddable` element whose link is `board:<id>` shows that board inside this one and
 * opens it when clicked. The link names the board only, never the token, so exported scenes stay safe to share.
 */
export const BOARD_LINK_PREFIX = 'board:';
export const boardLink = (id: string): string => `${BOARD_LINK_PREFIX}${id}`;
/** The board a `board:<id>` link points at, or undefined for any other link. */
export function parseBoardLink(link: unknown): string | undefined {
  if (typeof link !== 'string' || !link.startsWith(BOARD_LINK_PREFIX)) return undefined;
  const id = link.slice(BOARD_LINK_PREFIX.length);
  return CANVAS_ID_PATTERN.test(id) ? id : undefined;
}

/**
 * A child board's scene for the preview drawn inside its parent: `GET peek/<id>?rev=<n>` relative to the
 * parent's viewer page (so it works behind a proxy too). Elements and files are left out when `rev` is current.
 */
export const VIEWER_PEEK = 'peek/';
export interface BoardPeek {
  id: string;
  title: string;
  rev: number;
  /** False when no such board exists (yet). */
  exists: boolean;
  elements?: ExElement[];
  files?: Record<string, BinaryFile>;
}

/**
 * Video on boards: an `embeddable` element whose link is `media:<mediaId>` plays a registered file (MP4, WebM or
 * GIF) inside the board. Like `board:`, the link names the media only, never the token or the file's path. The
 * file stays where it is: the daemon keeps a registry from media id to path and streams it from
 * `media/<mediaId>` relative to the viewer page (HTTP Range, so the video can seek).
 */
export const MEDIA_LINK_PREFIX = 'media:';
export const MEDIA_ID_PATTERN = /^[a-f0-9]{16}\.(?:mp4|webm|gif)$/;
export const mediaLink = (id: string): string => `${MEDIA_LINK_PREFIX}${id}`;
/** The media id a `media:<id>` link points at, or undefined for any other link. */
export function parseMediaLink(link: unknown): string | undefined {
  if (typeof link !== 'string' || !link.startsWith(MEDIA_LINK_PREFIX)) return undefined;
  const id = link.slice(MEDIA_LINK_PREFIX.length);
  return MEDIA_ID_PATTERN.test(id) ? id : undefined;
}
export const VIEWER_MEDIA = 'media/';

/** Asks the daemon to serve a file: it must exist, be an MP4, WebM or GIF by its bytes, and lie inside `workspace`. */
export interface MediaRegistration {
  /** Absolute path. */
  path: string;
  /** Absolute folder the file must be inside. */
  workspace: string;
}

/** A registered media file as the daemon knows it. */
export interface MediaEntry {
  id: string;
  mimeType: string;
  /** Absolute path, symlinks resolved. */
  path: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  frames?: number;
}

/**
 * What a video element carries about its file in `customData.media`, so describing the board needs no lookup.
 * `file` is the path relative to the workspace it was added from (its name only when outside).
 */
export interface ElementMedia {
  file: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
}

/**
 * Excalidraw's own reconciliation rule: the higher version wins; on a version
 * tie the lower versionNonce wins, so every replica converges.
 */
export function incomingWins(incoming: Pick<ExElement, 'version' | 'versionNonce'>, stored: Pick<ExElement, 'version' | 'versionNonce'> | undefined): boolean {
  if (!stored) return true;
  if (incoming.version !== stored.version) return incoming.version > stored.version;
  return incoming.versionNonce < stored.versionNonce;
}
