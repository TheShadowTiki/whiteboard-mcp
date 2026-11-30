import type { AgentTargets } from '../../src/shared/protocol';
import { sessionDetail, sessionNames } from './sessions';

interface Props {
  targets: AgentTargets;
  /** A session's key, or null for auto. Returns false when offline. */
  onPick(key: string | null): boolean;
  onClose(): void;
}

/**
 * Which agent session "Send to agent" goes to from this tab: auto (the session that used this board last)
 * or one picked here, even a session that hasn't opened this board yet.
 */
export function AgentPicker({ targets, onPick, onClose }: Props) {
  const now = Date.now();
  const names = sessionNames(targets.sessions);
  const onBoard = targets.sessions.filter((s) => s.onBoard);
  const others = targets.sessions.filter((s) => !s.onBoard);
  const autoName = targets.auto ? names.get(targets.auto) : undefined;
  const pick = (key: string | null) => {
    if (onPick(key)) onClose();
  };

  const row = (key: string) => {
    const s = targets.sessions.find((x) => x.key === key)!;
    const detail = sessionDetail(s, now);
    return (
      <li key={key} className={targets.pinned === key ? 'is-on' : undefined}>
        <label title={s.sessionId ? `Claude Code session ${s.sessionId}` : undefined}>
          <input type="radio" name="xl-agent" checked={targets.pinned === key} onChange={() => pick(key)} />
          <span>
            <span className="xl-agents-name">{names.get(key)}</span>
            {detail && <span className="xl-agents-detail">{detail}</span>}
          </span>
        </label>
      </li>
    );
  };

  return (
    <div
      className="xl-prefs xl-agents"
      data-testid="agent-picker"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="xl-prefs-head">
        <strong>Send to agent goes to</strong>
        <button type="button" className="xl-prefs-x" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <ul className="xl-prefs-list">
        <li className={targets.pinned ? undefined : 'is-on'}>
          <label>
            <input type="radio" name="xl-agent" checked={!targets.pinned} onChange={() => pick(null)} />
            <span>
              <span className="xl-agents-name">Auto</span>
              <span className="xl-agents-detail">
                {autoName ? `The session that used this board last: now ${autoName}` : 'No session has used this board yet: what you send is kept as a note'}
              </span>
            </span>
          </label>
        </li>
        {onBoard.map((s) => row(s.key))}
      </ul>
      {others.length > 0 && (
        <>
          <div className="xl-agents-section">Haven't opened this board</div>
          <ul className="xl-prefs-list">{others.map((s) => row(s.key))}</ul>
        </>
      )}
      {targets.sessions.length === 0 && <p className="xl-prefs-empty">No agent sessions are connected. Use the whiteboard from a Claude Code session and it shows up here.</p>}
      <p className="xl-agents-foot">Only this tab. A pinned session that closes goes back to auto.</p>
    </div>
  );
}
