import { describe, expect, it } from 'vitest';
import { ago, currentTarget, sessionDetail, sessionName, sessionNames } from '../../frontend/src/sessions.js';

const now = Date.UTC(2026, 10, 29, 12);

describe('session picker names', () => {
  it('uses the Claude Code name, else the folder, else the process', () => {
    expect(sessionName({ key: 'p1', onBoard: true, name: 'Routing', folder: '/a/repo' })).toBe('Routing');
    expect(sessionName({ key: 'p1', onBoard: true, folder: '/a/repo/' })).toBe('repo');
    expect(sessionName({ key: 'p1', onBoard: true, pid: 7 })).toBe('session 7');
  });

  it('tells two sessions with the same name apart by process', () => {
    const names = sessionNames([
      { key: 'p1', onBoard: true, name: 'Same', pid: 1 },
      { key: 'p2', onBoard: false, name: 'Same', pid: 2 },
      { key: 'p3', onBoard: false, name: 'Other', pid: 3 },
    ]);
    expect([...names.values()]).toEqual(['Same (pid 1)', 'Same (pid 2)', 'Other']);
  });

  it('describes when a session last drew and started', () => {
    expect(ago(now - 10_000, now)).toBe('just now');
    expect(ago(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(ago(now - 3 * 3600_000, now)).toBe('3 h ago');
    expect(sessionDetail({ key: 'p1', onBoard: true, name: 'N', folder: '/x/repo', usedAt: now - 120_000, startedAt: now - 7200_000 }, now)).toBe('repo · used 2 min ago · started 2 h ago');
    expect(sessionDetail({ key: 'p1', onBoard: true, folder: '/x/repo' }, now)).toBe('');
  });

  it('targets the pinned session, else auto, else none', () => {
    const sessions = [{ key: 'a', onBoard: true }, { key: 'b', onBoard: false }];
    expect(currentTarget({ sessions, auto: 'a', pinned: 'b' })).toEqual({ session: sessions[1], pinned: true });
    expect(currentTarget({ sessions, auto: 'a' })).toEqual({ session: sessions[0], pinned: false });
    expect(currentTarget({ sessions: [] })).toEqual({ session: undefined, pinned: false });
  });
});
