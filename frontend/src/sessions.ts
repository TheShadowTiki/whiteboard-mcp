/** How the session picker names agent sessions. No DOM: unit-tested on its own. */
import type { AgentSession, AgentTargets } from '../../src/shared/protocol';

const lastPart = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

/** Its Claude Code name, else its folder, else its process. */
export function sessionName(s: AgentSession): string {
  return s.name ?? (s.folder ? lastPart(s.folder) : s.pid !== undefined ? `session ${s.pid}` : 'agent');
}

/** Names for a list, told apart by process when two are the same (one session open twice, two unnamed in a folder). */
export function sessionNames(list: readonly AgentSession[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const s of list) counts.set(sessionName(s), (counts.get(sessionName(s)) ?? 0) + 1);
  return new Map(list.map((s) => {
    const name = sessionName(s);
    return [s.key, (counts.get(name) ?? 0) > 1 && s.pid !== undefined ? `${name} (pid ${s.pid})` : name];
  }));
}

export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** The line under a session's name: folder, when it last drew, when it started. */
export function sessionDetail(s: AgentSession, now: number): string {
  const parts: string[] = [];
  if (s.folder && s.name) parts.push(lastPart(s.folder));
  if (s.usedAt) parts.push(`used ${ago(s.usedAt, now)}`);
  if (s.startedAt) parts.push(`started ${ago(s.startedAt, now)}`);
  return parts.join(' · ');
}

/** Where a handoff from this viewer goes now: the pinned session, else auto's pick, else nowhere (a note). */
export function currentTarget(t: AgentTargets): { session?: AgentSession; pinned: boolean } {
  const key = t.pinned ?? t.auto;
  return { session: key ? t.sessions.find((s) => s.key === key) : undefined, pinned: !!t.pinned };
}
