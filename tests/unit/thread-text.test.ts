import { describe, expect, it } from 'vitest';
import { describeAnchor, formatThread, formatThreadNotice, sortThreads, threadLine, threadsMarkdown, threadsWaiting } from '../../src/mcp/threadText.js';
import type { BoardPreference, ExElement } from '../../src/shared/protocol.js';
import type { BoardThread } from '../../src/shared/threads.js';

function raw(id: string, type: string, over: Record<string, unknown> = {}): ExElement {
  return { id, type, x: 0, y: 0, width: 100, height: 50, version: 1, versionNonce: 1, isDeleted: false, updated: 1, ...over };
}
const scene = [raw('mk', 'rectangle'), raw('mk-label', 'text', { containerId: 'mk', text: 'meta-learning' })];

function thread(over: Partial<BoardThread> = {}): BoardThread {
  return {
    id: 't1',
    board: 'step-3',
    boardTitle: 'Step 3',
    title: 'batch vs episode',
    status: 'open',
    tags: [],
    anchor: { ids: ['mk'] },
    messages: [{ author: 'human', text: 'how big is a batch, compared to an episode?', at: 1000 }],
    created: 1000,
    updated: 1000,
    seen: { human: 1, agent: 0 },
    ...over,
  };
}

describe('describeAnchor', () => {
  it('describes the pinned elements, falls back to the place when they are gone', () => {
    expect(describeAnchor(thread(), scene).join('\n')).toMatch(/Pinned to 1 element:\n {2}.*meta-learning/);
    expect(describeAnchor(thread({ anchor: { ids: ['gone'], point: { x: 10.4, y: 20.6 } } }), scene)).toEqual(['Pinned to point (10,21); its 1 element was deleted.']);
    expect(describeAnchor(thread({ anchor: { ids: [] } }), scene)).toEqual(['Pinned to the board as a whole.']);
    expect(describeAnchor(thread({ anchor: { ids: [], region: { x: -5, y: -5, width: 20, height: 20 } } }), scene)[0]).toMatch(/^Pinned to 1 element \(region/);
  });
});

describe('formatThreadNotice', () => {
  it('a new thread: where, what, how to answer in the thread', () => {
    const text = formatThreadNotice(thread(), scene, [thread(), thread({ id: 't4', status: 'open' }), thread({ id: 't5', status: 'answered', seen: { human: 1, agent: 1 } })]);
    expect(text).toMatch(/^Whiteboard: the human opened thread t1 "batch vs episode" on the board "Step 3" \[step-3\]\./);
    expect(text).toContain('meta-learning');
    expect(text).toContain('Message:\n  human: "how big is a batch, compared to an episode?"');
    expect(text).toContain('canvas_threads {"action":"reply","board":"step-3","thread":"t1","text":"…"}');
    expect(text).toContain('Also waiting for you: t4 (canvas_threads list).');
  });

  it('a reply: a little earlier context, the new messages in full, and active instruction preferences', () => {
    const t = thread({
      tags: ['P6'],
      messages: [
        { author: 'human', text: 'q1', at: 1 },
        { author: 'agent', text: 'a1 '.repeat(200), at: 2 },
        { author: 'human', text: 'follow-up', at: 3, file: 'figs/fig.c.png' },
      ],
      seen: { human: 3, agent: 2 },
    });
    const prefs = [{ id: 'p', kind: 'instruction', text: 'Use plain words', active: true } as BoardPreference];
    const text = formatThreadNotice(t, scene, [], prefs);
    expect(text).toContain('wrote in thread t1');
    expect(text).toContain('(P6)');
    expect(text).toMatch(/Earlier \(2 of 2\):\n {2}human: "q1"\n {2}agent: "(a1 )+.*…"/);
    expect(text).toContain('New:\n  human: "follow-up" [file: figs/fig.c.png]');
    expect(text).toContain('- Use plain words');
  });
});

describe('lists', () => {
  it('needing the agent first, then by status', () => {
    const order = sortThreads([
      thread({ id: 't1', status: 'answered', seen: { human: 1, agent: 1 }, updated: 9 }),
      thread({ id: 't2', status: 'working', seen: { human: 1, agent: 1 } }),
      thread({ id: 't3', status: 'answered', seen: { human: 1, agent: 0 } }),
      thread({ id: 't4', status: 'open', seen: { human: 1, agent: 1 } }),
    ]).map((t) => t.id);
    expect(order).toEqual(['t3', 't4', 't2', 't1']);
  });

  it('one line per thread, naming the board when it is a nested one', () => {
    expect(threadLine(thread({ tags: ['P6'] }), 'step-3', 1000 + 5 * 60_000)).toBe('- t1 open · 1 new · "batch vs episode" · P6 · human 5m ago: "how big is a batch, compared to an episode?"');
    expect(threadLine(thread(), 'map')).toMatch(/^- step-3\/t1 open/);
  });

  it('counts threads waiting for the agent, ignoring resolved and answered-and-read ones', () => {
    expect(threadsWaiting([thread({ status: 'resolved' }), thread({ status: 'answered', seen: { human: 1, agent: 1 } })])).toBeUndefined();
    expect(threadsWaiting([thread(), thread({ id: 't2', status: 'working', seen: { human: 1, agent: 1 } })])).toBe('1 comment thread waiting for you (t1): canvas_threads.');
  });

  it('read and markdown keep every message', () => {
    const t = thread({ messages: [...thread().messages, { author: 'agent', text: 'line one\nline two', at: 2000, file: 'r.md' }] });
    expect(formatThread(t, scene)).toMatch(/Thread t1 "batch vs episode" on "Step 3" \[step-3\]: open · 2 messages\.[\s\S]*human: how big[\s\S]*agent: line one\nline two \[file: r\.md\]/);
    const md = threadsMarkdown('Step 3', [t]);
    expect(md).toContain('# Threads: Step 3');
    expect(md).toContain('## step-3/t1: batch vs episode');
    expect(md).toContain('> line one\n> line two');
    expect(md).toContain('[r.md](r.md)');
    expect(threadsMarkdown('Empty', [])).toContain('No threads.');
  });
});
