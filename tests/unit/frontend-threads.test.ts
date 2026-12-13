import { describe, expect, it } from 'vitest';
import { anchorArea, applyThread, markerPoint, unreadCount, visibleThreads } from '../../frontend/src/threads.js';
import type { ExElement } from '../../src/shared/protocol.js';
import type { BoardThread } from '../../src/shared/threads.js';

function t(id: string, over: Partial<BoardThread> = {}): BoardThread {
  return {
    id,
    board: 'here',
    boardTitle: 'Here',
    title: id,
    status: 'open',
    tags: [],
    anchor: { ids: [] },
    messages: [{ author: 'human', text: 'q', at: 1 }],
    created: 1,
    updated: 1,
    seen: { human: 1, agent: 0 },
    ...over,
  };
}
const el = (id: string, over: Partial<ExElement> = {}): ExElement => ({ id, type: 'rectangle', x: 0, y: 0, width: 100, height: 50, version: 1, versionNonce: 1, isDeleted: false, updated: 1, ...over });

describe('applyThread', () => {
  it('adds, updates and removes by board and id; an older echo never wins', () => {
    let list = applyThread([], { thread: t('t1') });
    list = applyThread(list, { thread: t('t1', { board: 'child' }) });
    expect(list).toHaveLength(2);
    const newer = t('t1', { status: 'answered', updated: 5, messages: [...t('t1').messages, { author: 'agent', text: 'a', at: 5 }] });
    list = applyThread(list, { thread: newer });
    expect(list[0]!.status).toBe('answered');
    expect(applyThread(list, { thread: t('t1', { updated: 3 }) })[0]!.status).toBe('answered');
    expect(applyThread(list, { removed: { board: 'child', id: 't1' } }).map((x) => x.board)).toEqual(['here']);
  });
});

describe('visibleThreads', () => {
  it('this board first, then waiting for the human, hiding resolved unless all', () => {
    const answered = [{ author: 'human' as const, text: 'q', at: 1 }, { author: 'agent' as const, text: 'a', at: 2 }];
    const list = [
      t('t1', { board: 'child', status: 'answered', messages: answered, seen: { human: 1, agent: 2 } }),
      t('t2', { status: 'working', updated: 9 }),
      t('t3', { status: 'answered', messages: answered, seen: { human: 2, agent: 2 } }),
      t('t4', { status: 'answered', messages: answered, seen: { human: 1, agent: 2 } }),
      t('t5', { status: 'resolved' }),
    ];
    expect(visibleThreads(list, 'here', 'active').map((x) => x.id)).toEqual(['t4', 't3', 't2', 't1']);
    expect(visibleThreads(list, 'here', 'all').map((x) => x.id)).toContain('t5');
    expect(unreadCount(list)).toBe(2);
  });
});

describe('markers', () => {
  it('sit at the top-right of the live anchor elements, else the region, else the point', () => {
    const byId = new Map([
      ['a', el('a')],
      ['b', el('b', { x: 200, y: -20 })],
      ['gone', el('gone', { isDeleted: true })],
    ]);
    expect(markerPoint(t('t1', { anchor: { ids: ['a', 'b'] } }), byId)).toEqual({ x: 300, y: -20 });
    expect(markerPoint(t('t1', { anchor: { ids: ['gone'], region: { x: 10, y: 20, width: 30, height: 40 } } }), byId)).toEqual({ x: 40, y: 20 });
    expect(markerPoint(t('t1', { anchor: { ids: ['gone'], point: { x: 5, y: 6 } } }), byId)).toEqual({ x: 5, y: 6 });
    expect(markerPoint(t('t1'), byId)).toBeUndefined();
    expect(anchorArea(t('t1', { anchor: { ids: ['a', 'b'] } }), byId)).toEqual({ x: 0, y: -20, width: 300, height: 70 });
    expect(anchorArea(t('t1', { anchor: { ids: [], point: { x: 0, y: 0 } } }), byId)).toEqual({ x: -150, y: -100, width: 300, height: 200 });
  });
});
