import { CaptureUpdateAction, Excalidraw, Footer, MainMenu, WelcomeScreen, useDevice, viewportCoordsToSceneCoords } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, UIOptions } from '@excalidraw/excalidraw/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildElements } from '../../src/shared/elements';
import { drawDefaults } from '../../src/shared/preferences';
import { parseBoardLink, parseMediaLink, type AgentTargets, type BoardPreference, type ThemeChoice } from '../../src/shared/protocol';
import { readConfig, storage, type ThemePreference } from './config';
import type { LinkStatus } from './connection';
import { createFollower } from './follow';
import { Icon } from './Icon';
import { startLive, type Live } from './live';
import { boardAt, boardPageUrl, trail, type TrailStep } from './boardNav';
import { BoardCard } from './nested';
import { MediaCard } from './media';
import { posterFixes } from './posters';
import { NEST_ICON, NestForm, type NestChoice } from './NestForm';
import { leaveDeadProxy } from './proxy';
import { SAVE_ICON, SaveForm } from './SaveForm';
import { SendToAgent } from './SendToAgent';
import { sessionNames } from './sessions';
import { StatusPill } from './StatusPill';
import type { BoardThread, ThreadPost } from '../../src/shared/threads';
import { ThreadMarkers } from './ThreadMarkers';
import { ThreadsPanel } from './ThreadsPanel';
import { anchorArea, applyThread, threadKey, unreadCount } from './threads';

const FOLLOW_KEY = 'whiteboard-mcp:follow';
/** A thread to open once the board it is on has loaded (set when the panel opens a nested board's thread). */
const OPEN_THREAD_KEY = 'whiteboard-mcp:open-thread';

const SAVE_SHORTCUT = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';
const SAVED_TOAST_MS = 4000;
/** How far (px) a middle press may move and still be a click, not a pan. */
const MIDDLE_CLICK_SLOP = 5;
const FONT_IDS: Record<string, number> = { hand: 5, normal: 6, code: 8 };

/**
 * What the human's own drawing tools start with: the board's active drawing preferences, else Excalidraw's
 * defaults. Shape label alignment has no tool default in Excalidraw; it applies to the agent's drawing.
 */
function toolDefaults(prefs: BoardPreference[]) {
  const d = drawDefaults(prefs);
  const font = typeof d.fontFamily === 'number' ? d.fontFamily : FONT_IDS[String(d.fontFamily)];
  return { currentItemFontFamily: font ?? 5, currentItemRoughness: d.roughness ?? 1, currentItemTextAlign: d.textAlign ?? 'left' };
}

const isSaveKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's';
const isNestKey = (e: KeyboardEvent) => e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyB';
const isThemeKey = (e: KeyboardEvent) => e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyD';
const UI_OPTIONS: Partial<UIOptions> = {
  canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: true, saveAsImage: true },
};

function useTheme(pref: ThemePreference): 'light' | 'dark' {
  const query = '(prefers-color-scheme: dark)';
  const [systemDark, setSystemDark] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    if (pref !== 'auto' || !window.matchMedia) return;
    const mq = window.matchMedia(query);
    const onChange = () => setSystemDark(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [pref]);
  return pref === 'auto' ? (systemDark ? 'dark' : 'light') : pref;
}

export function App() {
  const config = useMemo(() => readConfig(), []);
  const editorTheme = useTheme(config.theme);
  // The user's pick, kept by the daemon for every viewer; 'system' follows the editor's or system's theme.
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>('system');
  const theme = themeChoice === 'system' ? editorTheme : themeChoice;
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [status, setStatus] = useState<LinkStatus>('connecting');
  const [viewers, setViewers] = useState(0);
  const [follow, setFollow] = useState(() => storage.get(FOLLOW_KEY) !== '0');
  const [title, setTitle] = useState('');
  const [preferences, setPreferences] = useState<BoardPreference[]>([]);
  const [targets, setTargets] = useState<AgentTargets>({ sessions: [] });
  const namesRef = useRef(new Map<string, string>());
  namesRef.current = useMemo(() => sessionNames(targets.sessions), [targets]);
  const appliedTools = useRef('');
  const [saving, setSaving] = useState(false);
  const [threads, setThreads] = useState<BoardThread[]>([]);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [selectedThread, setSelectedThread] = useState<string | undefined>();
  const closeSave = useCallback(() => setSaving(false), []);
  const live = useRef<Live | null>(null);
  const themeRef = useRef(theme);
  const followRef = useRef(follow);
  themeRef.current = theme;
  followRef.current = follow;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!api || !config.canvasId) return;
    window.__excalidrawAPI = api;
    const follower = createFollower(api, () => followRef.current);
    const session = startLive(api, config.wsUrls, {
      status: setStatus,
      viewers: setViewers,
      agentDrew: follower.push,
      title: (t) => setTitle(t === config.canvasId ? '' : t),
      prefs: (p) => setThemeChoice(p.theme),
      preferences: (list) => {
        setPreferences(list);
        // Only when they change, so a tool the human picked by hand isn't reset on every update.
        const tools = toolDefaults(list);
        const key = JSON.stringify(tools);
        if (key !== appliedTools.current) {
          appliedTools.current = key;
          api.updateScene({ appState: tools as never });
        }
      },
      agents: (next, lost) => {
        setTargets(next);
        if (lost) api.setToast({ message: `${namesRef.current.get(lost.key) ?? lost.name ?? 'The picked session'} closed; Send to agent is back on auto`, closable: true });
      },
      dark: () => themeRef.current === 'dark',
      fellBack: () => void leaveDeadProxy(config.directPage),
      threads: (list) => {
        setThreads(list);
        // Opened from a parent board's panel: show that thread here.
        const wanted = sessionStorage.getItem(OPEN_THREAD_KEY);
        if (wanted && list.some((t) => threadKey(t) === wanted)) {
          sessionStorage.removeItem(OPEN_THREAD_KEY);
          setSelectedThread(wanted);
          setThreadsOpen(true);
        }
      },
      thread: (change) => setThreads((list) => applyThread(list, change)),
      threadDelivery: (_board, id, result, agent) => {
        const to = agent ? (namesRef.current.get(agent.key) ?? agent.name) : undefined;
        api.setToast({
          message: result === 'agent' ? `Thread ${id.slice(1)} sent to ${to ?? 'the agent'}` : `No agent session took thread ${id.slice(1)} yet; it waits in the thread until one reads it`,
          duration: 4000,
        });
      },
    });
    live.current = session;
    return () => {
      live.current = null;
      session.stop();
      follower.dispose();
      if (window.__excalidrawAPI === api) delete window.__excalidrawAPI;
    };
  }, [api, config]);

  // Excalidraw's own ⌘/Ctrl+S needs a file opened from disk; here it saves to the library instead.
  useEffect(() => {
    if (!config.canvasId) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isSaveKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setSaving(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [config]);

  const save = async (name: string) => {
    try {
      if (!live.current) throw new Error('offline');
      const saved = await live.current.save(name);
      api?.setToast({ message: `Saved "${saved.name}". Any chat can find it with canvas_search.`, duration: SAVED_TOAST_MS });
      setSaving(false);
    } catch (err) {
      api?.setToast({ message: `Not saved: ${err instanceof Error ? err.message : String(err)}`, closable: true });
      throw err;
    }
  };

  const pickTheme = useCallback((choice: ThemeChoice) => {
    setThemeChoice(choice);
    live.current?.setPrefs({ theme: choice });
  }, []);

  // Excalidraw's own theme shortcut would flip only its local state; here it's a pick like the menu's.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isThemeKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      pickTheme(themeRef.current === 'dark' ? 'light' : 'dark');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pickTheme]);

  // Nested boards: opening one leaves a step behind so the child can offer the way back up.
  const [up] = useState<TrailStep | undefined>(() => (config.canvasId ? trail.at(config.canvasId).at(-1) : undefined));
  const titleRef = useRef(title);
  titleRef.current = title;
  const openBoard = useCallback(
    (id: string, newTab = false) => {
      const url = boardPageUrl(id, window.location, config.directPage);
      if (!url) return void api?.setToast({ message: `Can't open board "${id}" from this view; ask your agent to open it.`, closable: true });
      const before = trail.read();
      if (config.canvasId) trail.write([...trail.at(config.canvasId), { id: config.canvasId, title: titleRef.current || config.canvasId, url: window.location.href }]);
      if (!newTab) return window.location.assign(url);
      // The new tab starts with a copy of this tab's sessionStorage, so it gets the way back up; this tab keeps its own trail.
      const tab = window.open(url, '_blank');
      trail.write(before);
      if (tab) tab.opener = null;
      else api?.setToast({ message: 'The browser blocked the new tab.', closable: true });
    },
    [api, config],
  );
  // Middle click on a nested board opens it in a new tab. Excalidraw pans on a middle drag, so only a press and release
  // that barely moved counts. Capture phase: an inactive card lets pointer events through to the canvas, an active one doesn't.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !api) return;
    let down: { x: number; y: number } | undefined;
    const onDown = (e: PointerEvent) => {
      down = e.button === 1 ? { x: e.clientX, y: e.clientY } : undefined;
    };
    const onUp = (e: PointerEvent) => {
      const start = down;
      down = undefined;
      if (e.button !== 1 || !start || Math.hypot(e.clientX - start.x, e.clientY - start.y) > MIDDLE_CLICK_SLOP) return;
      const p = viewportCoordsToSceneCoords({ clientX: e.clientX, clientY: e.clientY }, api.getAppState());
      const id = boardAt(api.getSceneElements(), p.x, p.y);
      if (!id) return;
      e.preventDefault();
      openBoard(id, true);
    };
    // Linux pastes the selection and Windows starts autoscroll on a middle click; not over a board card.
    const onAux = (e: MouseEvent) => {
      if (e.button === 1 && (e.target as Element | null)?.closest?.('[data-testid="nested-board"]')) e.preventDefault();
    };
    root.addEventListener('pointerdown', onDown, true);
    root.addEventListener('pointerup', onUp, true);
    root.addEventListener('auxclick', onAux, true);
    return () => {
      root.removeEventListener('pointerdown', onDown, true);
      root.removeEventListener('pointerup', onUp, true);
      root.removeEventListener('auxclick', onAux, true);
    };
  }, [api, openBoard]);
  // Nesting a board by hand: the form, then a card placed beside the selected shape or in the middle of the view.
  const [nesting, setNesting] = useState<string | undefined>();
  const closeNest = useCallback(() => setNesting(undefined), []);
  const startNest = useCallback(() => {
    if (!api) return;
    const st = api.getAppState();
    const scene = api.getSceneElements();
    const picked = scene.filter((el) => st.selectedElementIds[el.id]);
    const shape = picked.length === 1 ? picked[0]! : undefined;
    // The selected shape's words make a good title for the board that explains it.
    const label = !shape ? undefined : shape.type === 'text' ? shape : scene.find((el) => el.type === 'text' && el.containerId === shape.id);
    // originalText: Excalidraw breaks a wrapped label's `text` into lines.
    setNesting(label?.type === 'text' ? (label.originalText || label.text).replace(/\s+/g, ' ').trim() : '');
  }, [api]);
  const loadBoards = useCallback(() => live.current?.boards() ?? Promise.reject(new Error('offline')), []);
  const nest = async (choice: NestChoice) => {
    try {
      if (!api || !live.current) throw new Error('offline');
      const board = await live.current.nest(choice);
      const st = api.getAppState();
      const scene = api.getSceneElements();
      const picked = scene.filter((el) => st.selectedElementIds[el.id]);
      const beside = picked.length === 1 && !(picked[0]!.type === 'text' && picked[0]!.containerId) ? picked[0]! : undefined;
      const [w, h] = [480, 320];
      const x = beside ? beside.x + beside.width + 60 : st.width / 2 / st.zoom.value - st.scrollX - w / 2;
      const y = beside ? beside.y : st.height / 2 / st.zoom.value - st.scrollY - h / 2;
      const built = buildElements([{ type: 'board', board: board.id, x: Math.round(x), y: Math.round(y), width: w, height: h }], scene as never);
      const card = built.elements[0];
      if (!card) throw new Error(built.warnings[0] ?? 'could not add the board');
      api.updateScene({
        elements: [...api.getSceneElementsIncludingDeleted(), card as never],
        appState: { selectedElementIds: { [card.id]: true } } as never,
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      api.setToast({ message: `Added "${board.title === board.id ? board.id : board.title}". Click it, then Open board.`, duration: SAVED_TOAST_MS });
      setNesting(undefined);
    } catch (err) {
      api?.setToast({ message: `Not added: ${err instanceof Error ? err.message : String(err)}`, closable: true });
      throw err;
    }
  };
  useEffect(() => {
    if (!config.canvasId) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isNestKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      startNest();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [config, startNest]);

  // Video posters follow their video when the human moves, resizes or deletes it (frontend/src/posters.ts).
  useEffect(() => {
    if (!api) return;
    return api.onChange((elements) => {
      const fixes = posterFixes(elements as never);
      if (!fixes.length) return;
      const byId = new Map<string, unknown>(fixes.map((el) => [(el as { id: string }).id, el]));
      api.updateScene({
        elements: api.getSceneElementsIncludingDeleted().map((el) => (byId.get(el.id) ?? el) as typeof el),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    });
  }, [api]);

  // Comment threads: opening one from the right-click menu, answering in the panel, and finding its spot.
  const openThread = useCallback(async (h: { ids: string[]; point?: { x: number; y: number }; region?: { x: number; y: number; width: number; height: number }; text: string }) => {
    if (!live.current) throw new Error('offline');
    const t = await live.current.openThread(h);
    setThreads((list) => applyThread(list, { thread: t }));
    setSelectedThread(threadKey(t));
    setThreadsOpen(true);
  }, []);
  const postThread = useCallback(async (t: BoardThread, change: ThreadPost) => {
    if (!live.current) throw new Error('offline');
    const next = await live.current.postThread(t.board, t.id, change);
    setThreads((list) => applyThread(list, { thread: next }));
  }, []);
  const removeThread = useCallback((t: BoardThread) => {
    if (!live.current?.removeThread(t.board, t.id)) return void api?.setToast({ message: 'Offline: not deleted', closable: true });
    setThreads((list) => applyThread(list, { removed: t }));
  }, [api]);
  const showThread = useCallback(
    (t: BoardThread) => {
      if (!api) return;
      if (t.board !== config.canvasId) {
        sessionStorage.setItem(OPEN_THREAD_KEY, threadKey(t));
        return openBoard(t.board);
      }
      const byId = new Map(api.getSceneElements().map((el) => [el.id, el as never]));
      const area = anchorArea(t, byId);
      if (!area) return;
      const st = api.getAppState();
      const zoom = Math.min(1, st.zoom.value);
      api.updateScene({ appState: { zoom: { value: zoom as never }, scrollX: st.width / 2 / zoom - (area.x + area.width / 2), scrollY: st.height / 2 / zoom - (area.y + area.height / 2) } as never });
    },
    [api, config, openBoard],
  );
  const pickThread = useCallback(
    (key: string | undefined) => {
      setSelectedThread(key);
      const t = key ? threads.find((x) => threadKey(x) === key) : undefined;
      if (t && t.board === config.canvasId) showThread(t);
    },
    [threads, config, showThread],
  );
  const ownThreads = useMemo(() => threads.filter((t) => t.board === config.canvasId && (t.status !== 'resolved' || threadKey(t) === selectedThread)), [threads, config, selectedThread]);
  const closeThreads = useCallback(() => setThreadsOpen(false), []);
  const unreadThreads = unreadCount(threads);
  const activeThreads = threads.filter((t) => t.status !== 'resolved').length;

  const goUp = useCallback(() => {
    if (!up) return;
    trail.write(trail.read().filter((s) => s !== up && s.id !== up.id));
    window.location.assign(up.url);
  }, [up]);

  const toggleFollow = () => {
    setFollow((on) => {
      storage.set(FOLLOW_KEY, on ? '0' : '1');
      return !on;
    });
  };

  const pill = config.canvasId ? (
    <StatusPill
      status={status}
      viewers={viewers}
      follow={follow}
      onToggleFollow={toggleFollow}
      onNote={(text) => live.current?.sendNote(text) ?? false}
      preferences={preferences}
      onSetPreference={(id, active) => {
        if (!live.current?.setPreference(id, active)) return false;
        // Flip it now; the daemon's update follows and confirms it.
        setPreferences((list) => list.map((p) => (p.id !== id ? p : active === null ? (({ override: _o, ...rest }) => ({ ...rest, active: p.everywhere }))(p) : { ...p, active, override: active })));
        return true;
      }}
      onAddPreference={(p) => live.current?.addPreference(p) ?? Promise.reject(new Error('offline'))}
      targets={targets}
      threads={{ active: activeThreads, unread: unreadThreads, open: threadsOpen, onToggle: () => setThreadsOpen((o) => !o) }}
      onPickAgent={(key) => {
        if (!live.current?.setTarget(key)) return false;
        // Show it now; the daemon's answer confirms it (or shows auto, if that session just left).
        setTargets((t) => (key === null ? (({ pinned: _p, ...rest }) => rest)(t) : { ...t, pinned: key }));
        return true;
      }}
    />
  ) : (
    <div className="xl-pill xl-pill--error" role="status">
      No canvas in this link — open it from your agent.
    </div>
  );

  return (
    <div className="xl-root" ref={rootRef}>
      <Excalidraw
        excalidrawAPI={setApi}
        theme={theme}
        name={config.canvasId || 'canvas'}
        UIOptions={UI_OPTIONS}
        aiEnabled={false}
        validateEmbeddable={(link) => (parseBoardLink(link) || parseMediaLink(link) ? true : undefined)}
        renderEmbeddable={(el, appState) => {
          const active = appState.activeEmbeddable?.element.id === el.id && appState.activeEmbeddable.state === 'active';
          const media = parseMediaLink(el.link);
          if (media) return <MediaCard id={media} active={active} title={(el.customData as { media?: { file?: string } } | undefined)?.media?.file} />;
          const id = parseBoardLink(el.link);
          if (!id) return null;
          return <BoardCard id={id} theme={theme} active={active} onOpen={() => openBoard(id)} />;
        }}
        onLinkOpen={(el, event) => {
          // A video's link isn't a page; the video itself is the content.
          if (parseMediaLink(el.link)) return event.preventDefault();
          const id = parseBoardLink(el.link);
          if (!id) return;
          event.preventDefault();
          openBoard(id);
        }}
      >
        <MainMenu>
          {config.canvasId && (
            <MainMenu.Item icon={<Icon d={SAVE_ICON} size={16} />} shortcut={SAVE_SHORTCUT} onSelect={() => setSaving(true)} data-testid="save-to-library">
              Save to library
            </MainMenu.Item>
          )}
          {config.canvasId && (
            <MainMenu.Item icon={<Icon d={NEST_ICON} size={16} />} shortcut="Alt+Shift+B" onSelect={startNest} data-testid="nest-board">
              Add nested board
            </MainMenu.Item>
          )}
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme allowSystemTheme theme={themeChoice} onSelect={pickTheme} />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
        <WelcomeScreen>
          <WelcomeScreen.Center>
            <WelcomeScreen.Center.Heading>Your agent will draw here — you can draw too.</WelcomeScreen.Center.Heading>
          </WelcomeScreen.Center>
        </WelcomeScreen>
        <Chrome>
          {up && (
            <button type="button" className="xl-pill xl-up" onClick={goUp} title={`Back to "${up.title}"`} data-testid="board-up">
              ↑ {up.title}
            </button>
          )}
          {pill}
          {saving && <SaveForm initialName={title} onSave={save} onClose={closeSave} />}
          {nesting !== undefined && <NestForm here={config.canvasId} initialTitle={nesting} loadBoards={loadBoards} onNest={nest} onClose={closeNest} />}
        </Chrome>
      </Excalidraw>
      {api && config.canvasId && <ThreadMarkers api={api} threads={ownThreads} selected={threadsOpen ? selectedThread : undefined} onOpen={(key) => {
        setThreadsOpen(true);
        setSelectedThread(key);
      }} />}
      {api && config.canvasId && threadsOpen && (
        <ThreadsPanel
          threads={threads}
          here={config.canvasId}
          selected={selectedThread}
          onSelect={pickThread}
          onClose={closeThreads}
          post={postThread}
          remove={removeThread}
          show={showThread}
        />
      )}
      {api && config.canvasId && <SendToAgent api={api} send={(h) => live.current?.handoff(h) ?? Promise.reject(new Error('offline'))} nameOf={(key) => namesRef.current.get(key)} comment={openThread} />}
    </div>
  );
}

/** Desktop: inside Excalidraw's footer, between zoom and help. Mobile: its own slot clear of the toolbars. */
function Chrome({ children }: { children: React.ReactNode }) {
  const device = useDevice();
  if (device.editor.isMobile) return <div className="xl-chrome xl-chrome--mobile">{children}</div>;
  return (
    <Footer>
      <div className="xl-chrome xl-chrome--footer">{children}</div>
    </Footer>
  );
}
