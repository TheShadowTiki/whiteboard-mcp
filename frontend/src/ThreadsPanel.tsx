import { useEffect, useRef, useState } from 'react';
import { MAX_THREAD_TEXT, unreadBy, type BoardThread, type ThreadPost } from '../../src/shared/threads';
import { STATUS_LABEL, threadKey, visibleThreads, type ThreadFilter } from './threads';

interface Props {
  threads: BoardThread[];
  /** This board's id: its threads come first, nested boards' are labelled with their board. */
  here: string;
  selected?: string;
  onSelect(key: string | undefined): void;
  onClose(): void;
  post(t: BoardThread, post: ThreadPost): Promise<unknown>;
  remove(t: BoardThread): void;
  /** Brings the thread's anchor into view (this board), or opens the nested board it is on. */
  show(t: BoardThread): void;
}

const time = (at: number) => {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const isSend = (e: React.KeyboardEvent) => e.key === 'Enter' && (e.metaKey || e.ctrlKey);

/** The threads beside the board: a list to scan at a glance, and one thread at a time to read and answer. */
export function ThreadsPanel({ threads, here, selected, onSelect, onClose, post, remove, show }: Props) {
  const [filter, setFilter] = useState<ThreadFilter>('active');
  const open = selected ? threads.find((t) => threadKey(t) === selected) : undefined;
  const list = visibleThreads(threads, here, filter);
  const resolved = threads.filter((t) => t.status === 'resolved').length;

  const root = useRef<HTMLElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  // Escape steps back (thread → list → closed) from inside the panel or from the page, not from another field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const target = e.target as Element | null;
      const inside = !!target && !!root.current?.contains(target);
      const field = !!target?.closest?.('input, textarea, select, [contenteditable="true"]');
      if (!inside && field) return;
      if (openRef.current) onSelect(undefined);
      else onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onSelect, onClose]);

  return (
    // Excalidraw's shortcuts stay out of the panel's fields.
    <aside ref={root} className="xl-threads" data-testid="threads-panel" aria-label="Threads" onKeyDown={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
      <div className="xl-threads-head">
        {open ? (
          <button type="button" className="xl-threads-back" onClick={() => onSelect(undefined)} aria-label="Back to all threads">
            ← Threads
          </button>
        ) : (
          <strong>Threads</strong>
        )}
        {!open && (
          <div className="xl-threads-filter" role="group" aria-label="Show">
            <button type="button" aria-pressed={filter === 'active'} onClick={() => setFilter('active')}>
              Active
            </button>
            <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              All{resolved ? ` (+${resolved} resolved)` : ''}
            </button>
          </div>
        )}
        <button type="button" className="xl-prefs-x" onClick={onClose} aria-label="Close threads">
          ×
        </button>
      </div>
      {open ? (
        <ThreadView key={selected} thread={open} here={here} post={post} remove={remove} show={show} onGone={() => onSelect(undefined)} />
      ) : list.length ? (
        <ul className="xl-threads-list">
          {list.map((t) => {
            const unread = unreadBy(t, 'human');
            const last = t.messages[t.messages.length - 1]!;
            return (
              <li key={threadKey(t)}>
                <button type="button" className={`xl-thread-row${unread ? ' is-unread' : ''}`} onClick={() => onSelect(threadKey(t))} data-testid="thread-row" data-thread={t.id}>
                  <span className={`xl-chip xl-chip--${t.status}`}>{STATUS_LABEL[t.status]}</span>
                  <span className="xl-thread-title">
                    <span className="xl-thread-id">{t.id.slice(1)}</span> {t.title}
                    {unread > 0 && <span className="xl-unread" aria-label={`${unread} unread`} />}
                  </span>
                  <span className="xl-thread-meta">
                    {t.board !== here && <span className="xl-thread-board">on {t.boardTitle || t.board} · </span>}
                    {t.tags.length > 0 && <span>{t.tags.join(', ')} · </span>}
                    {last.author === 'agent' ? 'Agent' : 'You'}: {last.text.slice(0, 90)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="xl-prefs-empty">
          {threads.length ? 'No active threads. ' : 'No threads yet. '}
          Right-click a shape (or a marked region) and pick Comment… to ask about it; the agent answers in the thread.
        </p>
      )}
    </aside>
  );
}

function ThreadView({ thread, here, post, remove, show, onGone }: { thread: BoardThread; here: string; post: Props['post']; remove: Props['remove']; show: Props['show']; onGone(): void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const unread = unreadBy(thread, 'human');

  // Reading it marks it read.
  useEffect(() => {
    if (unread > 0) void post(thread, { seen: true }).catch(() => undefined);
  }, [thread, unread, post]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [thread.messages.length]);
  useEffect(() => {
    field.current?.focus();
  }, []);

  const act = async (change: ThreadPost) => {
    setBusy(true);
    setError('');
    try {
      await post(thread, change);
      if (change.text) setText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const send = () => {
    const t = text.trim();
    if (t && !busy) void act({ text: t });
  };

  return (
    <div className="xl-thread" data-testid="thread-view" data-thread={thread.id}>
      <div className="xl-thread-top">
        <span className={`xl-chip xl-chip--${thread.status}`}>{STATUS_LABEL[thread.status]}</span>
        <strong className="xl-thread-heading">
          <span className="xl-thread-id">{thread.id.slice(1)}</span> {thread.title}
        </strong>
      </div>
      <div className="xl-thread-meta">
        {thread.board !== here && <>on {thread.boardTitle || thread.board} · </>}
        {thread.tags.length > 0 && <>{thread.tags.join(', ')} · </>}
        <button type="button" className="xl-prefs-link" onClick={() => show(thread)}>
          {thread.board === here ? 'Show on board' : 'Open its board'}
        </button>
      </div>
      <div className="xl-thread-messages">
        {thread.messages.map((m, i) => (
          <div key={i} className={`xl-msg xl-msg--${m.author}`} data-testid="thread-message">
            <div className="xl-msg-who">
              {m.author === 'agent' ? 'Agent' : 'You'} <span>{time(m.at)}</span>
            </div>
            <div className="xl-msg-text">{m.text}</div>
            {m.file && <div className="xl-msg-file">📎 {m.file}</div>}
          </div>
        ))}
        <div ref={end} />
      </div>
      <form
        className="xl-thread-reply"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          ref={field}
          value={text}
          rows={3}
          maxLength={MAX_THREAD_TEXT}
          placeholder={thread.status === 'resolved' ? 'Reply to reopen it…' : 'Reply… (Ctrl+Enter sends)'}
          aria-label="Reply"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (isSend(e)) {
              e.preventDefault();
              send();
            }
          }}
        />
        {error && <div className="xl-prefs-error">{error}</div>}
        <div className="xl-thread-actions">
          {thread.status === 'resolved' ? (
            <button type="button" className="xl-btn" disabled={busy} onClick={() => void act({ status: 'open' })}>
              Reopen
            </button>
          ) : (
            <button type="button" className="xl-btn" disabled={busy} onClick={() => void act({ status: 'resolved' })} data-testid="thread-resolve">
              Resolve
            </button>
          )}
          <button
            type="button"
            className="xl-btn xl-thread-delete"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Delete thread ${thread.id.slice(1)} "${thread.title}" and its messages?`)) return;
              remove(thread);
              onGone();
            }}
          >
            Delete
          </button>
          <button type="submit" className="xl-send" disabled={busy || !text.trim()}>
            Send
          </button>
        </div>
      </form>
    </div>
  );
}
