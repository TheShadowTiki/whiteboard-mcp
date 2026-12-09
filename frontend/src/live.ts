import { CaptureUpdateAction, FONT_FAMILY, restoreElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { BinaryFileData, BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { Actor, AgentSession, AgentTargets, BinaryFile, BoardPreference, CanvasSnapshot, CanvasSummary, ClientMessage, ExElement, Handoff, HandoffResult, NewPreference, Preference, SavedSummary, ServerMessage, ViewerPrefs, ViewerRequestType } from '../../src/shared/protocol';
import type { BoardThread, NewThread, ThreadPost } from '../../src/shared/threads';
import { connect, type LinkStatus } from './connection';
import { pulseHighlight } from './highlight';
import { handleRequest, type RequestContext } from './requests';
import { adoptRestored, createThrottle, diffFiles, diffLocal, isSendable, markKnown, mergeRemote, reconcileSnapshot, type Known } from './sync';

export interface LiveEvents {
  status(status: LinkStatus): void;
  viewers(count: number): void;
  /** Ids of live elements the agent just drew or changed (remote, or converted mermaid). */
  agentDrew(ids: string[]): void;
  /** The board's title from the latest snapshot (its id when untitled). */
  title(title: string): void;
  /** The user's viewer settings, on connect and when another viewer changes them. */
  prefs(prefs: ViewerPrefs): void;
  /** This board's preferences, on connect and after every change. */
  preferences(list: BoardPreference[]): void;
  /** The sessions this tab can send to; `lost`: its pinned session went away, so it's back on auto. */
  agents(targets: AgentTargets, lost?: AgentSession): void;
  dark(): boolean;
  /** Synced through the daemon's own address because the page's failed; local edits have left the page. */
  fellBack(): void;
  /** Threads of this board and its nested boards: the whole list on connect, then one change at a time. */
  threads(list: BoardThread[]): void;
  thread(change: { thread: BoardThread } | { removed: { board: string; id: string } }): void;
  /** Where the human's message in a thread went: a session (named), or waiting for one. */
  threadDelivery(board: string, id: string, result: 'agent' | 'waiting', agent?: AgentSession): void;
}

export interface Live {
  sendNote(text: string): boolean;
  /** Saves the board, including edits not sent yet, to the library. */
  save(name: string): Promise<SavedSummary>;
  /** Saves the user's viewer settings for every viewer; false when offline. */
  setPrefs(prefs: ViewerPrefs): boolean;
  /** Turns a preference on or off for this board (null: follow its default); false when offline. */
  setPreference(id: string, active: boolean | null): boolean;
  /** Adds a preference, for every board or only this one. */
  addPreference(preference: NewPreference): Promise<Preference>;
  /** "Send to agent": edits not sent yet go first, so the agent sees them. Resolves with where it went. */
  handoff(h: Handoff): Promise<HandoffOutcome>;
  /** Pins this tab's handoffs to a session, or back to auto (null); false when offline. */
  setTarget(key: string | null): boolean;
  /** A board to nest in this one: an existing `board` id, or a new board titled `title`. */
  nest(req: { board: string } | { title: string }): Promise<CanvasSummary>;
  /** Every live board, newest first, to pick one to nest. */
  boards(): Promise<CanvasSummary[]>;
  /** Opens a thread on this board; edits not sent yet go first, so the agent sees what it is pinned to. */
  openThread(input: NewThread): Promise<BoardThread>;
  /** A message, status or read mark on a thread of this board or a nested one. */
  postThread(board: string, id: string, post: ThreadPost): Promise<BoardThread>;
  removeThread(board: string, id: string): boolean;
  stop(): void;
}

type El = ExcalidrawElement;

export interface HandoffOutcome {
  result: HandoffResult;
  /** The session that got it. */
  agent?: AgentSession;
}

const SEND_INTERVAL_MS = 100;
const FONT_TIMEOUT_MS = 3000;
const SAVE_TIMEOUT_MS = 10_000;
/** Longer than the daemon's wait for an agent session, after which it answers with a note. */
const HANDOFF_TIMEOUT_MS = 10_000;
const FAMILY_NAMES = new Map<number, string>(Object.entries(FONT_FAMILY).map(([name, id]) => [id, name]));

const asEls = (elements: readonly ExElement[]) => elements as unknown as El[];
const toWire = (f: BinaryFileData): BinaryFile => ({ id: f.id, mimeType: f.mimeType, dataURL: f.dataURL, created: f.created });
const sendable = (el: El) => isSendable(el as unknown as Parameters<typeof isSendable>[0]);

/** Loads the font subsets incoming text needs, so restoreElements measures labels with real metrics. */
async function loadFonts(elements: readonly ExElement[]): Promise<void> {
  const chars = new Map<string, Set<string>>();
  for (const el of elements) {
    const name = FAMILY_NAMES.get(el.fontFamily as number);
    if (el.type !== 'text' || el.isDeleted || typeof el.text !== 'string' || !name) continue;
    const set = chars.get(name) ?? new Set();
    for (const ch of el.text) set.add(ch);
    chars.set(name, set);
  }
  const loads = [...chars].map(([name, set]) => {
    const font = `20px "${name}"`;
    const text = [...set].join('');
    return document.fonts.check(font, text) ? undefined : document.fonts.load(font, text).catch(() => undefined);
  });
  if (!loads.some(Boolean)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(loads), new Promise((r) => (timer = setTimeout(r, FONT_TIMEOUT_MS)))]);
  clearTimeout(timer);
}

/** Wires an Excalidraw instance to the daemon: snapshot/elements sync, local change upload and viewer requests. */
export function startLive(api: ExcalidrawImperativeAPI, wsUrls: string[], ev: LiveEvents): Live {
  const known: Known = new Map();
  const sentFiles = new Set<string>();
  let synced = false;
  let firstSnapshot = true;
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();
  let cancelHighlight: (() => void) | undefined;
  let pendingSave: { resolve(saved: SavedSummary): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> } | undefined;

  const pendingHandoffs = new Map<string, { resolve(outcome: HandoffOutcome): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const settleHandoff = (reqId: string, outcome: HandoffOutcome | { error: string }) => {
    const p = pendingHandoffs.get(reqId);
    if (!p) return;
    pendingHandoffs.delete(reqId);
    clearTimeout(p.timer);
    if ('result' in outcome) p.resolve(outcome);
    else p.reject(new Error(outcome.error));
  };
  const failHandoffs = (error: string) => {
    for (const reqId of [...pendingHandoffs.keys()]) settleHandoff(reqId, { error });
  };
  const pendingAdds = new Map<string, { resolve(p: Preference): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const settleAdd = (reqId: string, outcome: { preference: Preference } | { error: string }) => {
    const p = pendingAdds.get(reqId);
    if (!p) return;
    pendingAdds.delete(reqId);
    clearTimeout(p.timer);
    if ('preference' in outcome) p.resolve(outcome.preference);
    else p.reject(new Error(outcome.error));
  };
  const failAdds = (error: string) => {
    for (const reqId of [...pendingAdds.keys()]) settleAdd(reqId, { error });
  };

  // Request/answer pairs for nesting boards, by reqId.
  const pendingAsks = new Map<string, { resolve(value: unknown): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const settleAsk = (reqId: string, outcome: { value: unknown } | { error: string }) => {
    const p = pendingAsks.get(reqId);
    if (!p) return;
    pendingAsks.delete(reqId);
    clearTimeout(p.timer);
    if ('value' in outcome) p.resolve(outcome.value);
    else p.reject(new Error(outcome.error));
  };
  const failAsks = (error: string) => {
    for (const reqId of [...pendingAsks.keys()]) settleAsk(reqId, { error });
  };
  const ask = <T,>(msg: (reqId: string) => ClientMessage): Promise<T> => {
    if (!conn.isOpen()) return Promise.reject(new Error('offline'));
    const reqId = `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<T>((resolve, reject) => {
      pendingAsks.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer: setTimeout(() => settleAsk(reqId, { error: 'timed out' }), SAVE_TIMEOUT_MS) });
      if (!conn.send(msg(reqId))) settleAsk(reqId, { error: 'offline' });
    });
  };

  const settleSave = (outcome: { saved: SavedSummary } | { error: string }) => {
    const p = pendingSave;
    if (!p) return;
    pendingSave = undefined;
    clearTimeout(p.timer);
    if ('saved' in outcome) p.resolve(outcome.saved);
    else p.reject(new Error(outcome.error));
  };

  const scene = () => api.getSceneElementsIncludingDeleted();

  const flush = () => {
    if (!synced || !conn.isOpen()) return;
    const elements = diffLocal(scene(), known, sendable);
    const files = diffFiles(api.getFiles(), sentFiles);
    if (!elements.length && !files.length) return;
    const wire = elements as unknown as ExElement[];
    if (!conn.send({ t: 'elements', elements: wire, ...(files.length ? { files: files.map(toWire) } : {}) })) return;
    markKnown(elements, known);
    for (const f of files) sentFiles.add(f.id);
  };
  const throttle = createThrottle(flush, SEND_INTERVAL_MS);

  const commit = (merged: El[], replaced: ReadonlySet<string>) => {
    const restored = restoreElements(merged, null, { refreshDimensions: true, repairBindings: true });
    api.updateScene({ elements: adoptRestored(merged, restored, replaced), captureUpdate: CaptureUpdateAction.NEVER });
  };

  const addFiles = (files: readonly BinaryFile[]) => {
    for (const f of files) sentFiles.add(f.id);
    if (files.length) api.addFiles(files as unknown as BinaryFileData[]);
  };

  const applySnapshot = async (canvas: CanvasSnapshot) => {
    await loadFonts(canvas.elements);
    const { elements, replaced } = reconcileSnapshot(scene(), asEls(canvas.elements), known);
    sentFiles.clear();
    addFiles(Object.values(canvas.files));
    if (replaced.size) commit(elements, replaced);
    ev.viewers(canvas.viewers);
    ev.title(canvas.title);
    synced = true;
    sendVisible();
    throttle.flush();
    if (firstSnapshot && canvas.elements.length) api.scrollToContent(undefined, { fitToContent: true, maxZoom: 1 });
    firstSnapshot = false;
    if (conn.address() !== wsUrls[0]) void conn.drained().then(() => !stopped && ev.fellBack());
  };

  const applyRemote = async (incoming: ExElement[], files: BinaryFile[] | undefined, actor: Actor) => {
    await loadFonts(incoming);
    if (files) addFiles(files);
    const { elements, replaced } = mergeRemote(scene(), asEls(incoming), known);
    if (!replaced.size) return;
    commit(elements, replaced);
    if (actor !== 'agent') return;
    const drawn = incoming.filter((el) => !el.isDeleted && replaced.has(el.id)).map((el) => el.id);
    if (drawn.length) ev.agentDrew(drawn);
  };

  const ctx: RequestContext = {
    api,
    dark: ev.dark,
    appendAsAgent(elements, files: BinaryFiles) {
      if (!synced || !conn.isOpen()) throw new Error('viewer is not connected to the canvas daemon');
      const fresh = Object.values(files).filter((f) => !sentFiles.has(f.id));
      if (fresh.length) api.addFiles(fresh);
      const ids = new Set(elements.map((el) => el.id));
      commit([...scene(), ...elements], ids);
      const added = scene().filter((el) => ids.has(el.id));
      conn.send({ t: 'elements', actor: 'agent', elements: added as unknown as ExElement[], ...(fresh.length ? { files: fresh.map(toWire) } : {}) });
      markKnown(added, known);
      for (const f of fresh) sentFiles.add(f.id);
      ev.agentDrew(added.filter((el) => !el.isDeleted).map((el) => el.id));
    },
    highlight(elements) {
      cancelHighlight?.();
      cancelHighlight = pulseHighlight(api, elements);
    },
  };

  const respond = async (reqId: string, type: ViewerRequestType, payload: unknown) => {
    try {
      conn.send({ t: 'response', reqId, ok: true, result: await handleRequest(ctx, type, payload) });
    } catch (err) {
      conn.send({ t: 'response', reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  // Messages are applied strictly in arrival order, even when a step awaits fonts or a lazy chunk.
  const enqueue = (task: () => Promise<void>) => {
    queue = queue
      .then(() => (stopped ? undefined : task()))
      .catch((err: unknown) => console.error('[whiteboard-mcp]', err));
  };

  const onMessage = (msg: ServerMessage) => {
    switch (msg.t) {
      case 'snapshot':
        synced = false;
        return enqueue(() => applySnapshot(msg.canvas));
      case 'elements':
        return enqueue(() => applyRemote(msg.elements, msg.files, msg.actor));
      case 'request':
        return enqueue(() => respond(msg.reqId, msg.type, msg.payload));
      case 'viewers':
        return ev.viewers(msg.count);
      case 'prefs':
        return ev.prefs(msg.prefs);
      case 'saved':
        return settleSave(msg.ok ? { saved: msg.saved } : { error: msg.error });
      case 'handoff':
        return settleHandoff(msg.reqId, msg.ok ? { result: msg.result, ...(msg.agent ? { agent: msg.agent } : {}) } : { error: msg.error });
      case 'agents': {
        const { t: _t, lost, ...targets } = msg;
        return ev.agents(targets, lost);
      }
      case 'preferences':
        return ev.preferences(msg.preferences);
      case 'nested':
        return settleAsk(msg.reqId, msg.ok ? { value: msg.board } : { error: msg.error });
      case 'boards':
        return settleAsk(msg.reqId, { value: msg.boards });
      case 'threadSent':
        return settleAsk(msg.reqId, msg.ok ? { value: msg.thread } : { error: msg.error });
      case 'threads':
        return ev.threads(msg.threads);
      case 'thread':
        return ev.thread({ thread: msg.thread });
      case 'threadRemoved':
        return ev.thread({ removed: { board: msg.board, id: msg.id } });
      case 'threadDelivery':
        return ev.threadDelivery(msg.board, msg.id, msg.result, msg.agent);
      case 'preferenceAdded':
        return settleAdd(msg.reqId, msg.ok ? { preference: msg.preference } : { error: msg.error });
      case 'error':
        return console.warn('[whiteboard-mcp] daemon:', msg.message);
    }
  };

  const conn = connect(wsUrls, onMessage, (status) => {
    if (status !== 'live') {
      synced = false;
      settleSave({ error: 'connection lost' });
      failHandoffs('connection lost');
      failAdds('connection lost');
      failAsks('connection lost');
    }
    ev.status(status);
  });

  const sendVisible = () => conn.send({ t: 'visible', visible: document.visibilityState === 'visible' });
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') throttle.flush();
    else conn.retryNow();
    sendVisible();
  };
  const onPageHide = () => throttle.flush();
  const onOnline = () => conn.retryNow();
  const offChange = api.onChange(() => throttle.schedule());
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('online', onOnline);

  return {
    sendNote: (text) => conn.send({ t: 'note', text }),
    setPrefs: (prefs) => conn.send({ t: 'prefs', prefs }),
    save(name) {
      if (pendingSave) return Promise.reject(new Error('already saving'));
      if (!synced || !conn.isOpen()) return Promise.reject(new Error('offline'));
      // Edits not sent yet go first; the socket keeps the order, so the daemon saves them too.
      throttle.flush();
      return new Promise((resolve, reject) => {
        pendingSave = { resolve, reject, timer: setTimeout(() => settleSave({ error: 'timed out' }), SAVE_TIMEOUT_MS) };
        if (!conn.send({ t: 'save', name })) settleSave({ error: 'offline' });
      });
    },
    setPreference: (id, active) => conn.send({ t: 'preference', id, active }),
    setTarget: (key) => conn.send({ t: 'target', key }),
    addPreference(preference) {
      if (!conn.isOpen()) return Promise.reject(new Error('offline'));
      const reqId = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        pendingAdds.set(reqId, { resolve, reject, timer: setTimeout(() => settleAdd(reqId, { error: 'timed out' }), SAVE_TIMEOUT_MS) });
        if (!conn.send({ t: 'addPreference', reqId, preference })) settleAdd(reqId, { error: 'offline' });
      });
    },
    handoff(h) {
      if (!synced || !conn.isOpen()) return Promise.reject(new Error('offline'));
      // Strokes not sent yet go first; the socket keeps the order, so the agent reads them.
      throttle.flush();
      const reqId = `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        pendingHandoffs.set(reqId, { resolve, reject, timer: setTimeout(() => settleHandoff(reqId, { error: 'timed out' }), HANDOFF_TIMEOUT_MS) });
        if (!conn.send({ t: 'handoff', reqId, ...h })) settleHandoff(reqId, { error: 'offline' });
      });
    },
    nest: (req) => ask<CanvasSummary>((reqId) => ({ t: 'nest', reqId, ...req })),
    boards: () => ask<CanvasSummary[]>((reqId) => ({ t: 'boards', reqId })),
    openThread(input) {
      throttle.flush();
      return ask<BoardThread>((reqId) => ({ t: 'threadOpen', reqId, ...input }));
    },
    postThread: (board, id, post) => ask<BoardThread>((reqId) => ({ t: 'threadPost', reqId, board, id, ...post })),
    removeThread: (board, id) => conn.send({ t: 'threadRemove', board, id }),
    stop() {
      throttle.flush();
      throttle.cancel();
      settleSave({ error: 'viewer closed' });
      failHandoffs('viewer closed');
      failAdds('viewer closed');
      failAsks('viewer closed');
      stopped = true;
      offChange();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', onOnline);
      cancelHighlight?.();
      conn.close();
    },
  };
}
