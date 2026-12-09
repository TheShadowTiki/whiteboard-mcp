import { describe, expect, it } from 'vitest';
import {
  MAX_BOARD_THREAD_CHARS,
  MAX_THREAD_MESSAGES,
  MAX_THREADS,
  ThreadInputError,
  nextThreadNumber,
  openThread,
  parseNewThread,
  parseStoredThreads,
  parseThreadPost,
  postToThread,
  titleFrom,
  unreadBy,
  type Thread,
} from '../../src/shared/threads.js';

const open = (threads: Thread[], text = 'why does b learn faster?', author: 'human' | 'agent' = 'human', next = nextThreadNumber(threads)) =>
  openThread(threads, parseNewThread({ text, ids: ['mk'] }), author, 1000, next);

describe('parseNewThread', () => {
  it('needs a first message and keeps valid fields', () => {
    expect(parseNewThread({ text: '  how big is a batch?  ', ids: ['a', 'a', 'b'], tags: ['P6', 'P6'], region: { x: 0, y: 0, width: 10, height: 10 } })).toEqual({
      text: 'how big is a batch?',
      ids: ['a', 'b'],
      tags: ['P6'],
      region: { x: 0, y: 0, width: 10, height: 10 },
    });
  });

  it.each([
    [{}, /non-empty/],
    [{ text: '   ' }, /non-empty/],
    [{ text: 'x'.repeat(4001) }, /exceeds/],
    [{ text: 'x', status: 'done' }, /status/],
    [{ text: 'x', tags: 'P6' }, /tags/],
    [{ text: 'x', tags: [''] }, /tag/],
    [{ text: 'x', ids: [1] }, /ids/],
    [{ text: 'x', region: { x: 0, y: 0, width: 0, height: 5 } }, /positive/],
    [{ text: 'x', title: 'x'.repeat(121) }, /title exceeds/],
  ])('rejects %j', (input, re) => {
    expect(() => parseNewThread(input)).toThrow(ThreadInputError);
    expect(() => parseNewThread(input)).toThrow(re);
  });
});

describe('parseThreadPost', () => {
  it('accepts any combination and refuses an empty change', () => {
    expect(parseThreadPost({ text: ' ok ', status: 'working' })).toEqual({ text: 'ok', status: 'working' });
    expect(parseThreadPost({ seen: true })).toEqual({ seen: true });
    expect(() => parseThreadPost({})).toThrow(/nothing to change/);
    expect(() => parseThreadPost({ text: '  ' })).toThrow(/nothing to change/);
    expect(() => parseThreadPost({ file: 'fig.png' })).toThrow(/file needs text/);
  });
});

describe('titleFrom', () => {
  it('takes the first non-empty line, shortened at a word', () => {
    expect(titleFrom('\n  how big is a batch?\nmore')).toBe('how big is a batch?');
    const long = titleFrom('this diagram is overall lacking and leaves out the outer loop entirely, see a prime');
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('opening and posting', () => {
  it('numbers threads t1, t2… and never reuses a number', () => {
    const threads: Thread[] = [];
    expect(open(threads).id).toBe('t1');
    expect(open(threads).id).toBe('t2');
    threads.splice(1, 1);
    // The board remembers its counter; nextThreadNumber is the floor from what is left.
    expect(nextThreadNumber(threads, 3)).toBe(3);
    expect(nextThreadNumber([{ id: 't9' } as Thread], 3)).toBe(10);
  });

  it('a human thread starts open and read by the human; an agent thread starts working', () => {
    const threads: Thread[] = [];
    const h = open(threads);
    expect(h).toMatchObject({ status: 'open', title: 'why does b learn faster?', seen: { human: 1, agent: 0 }, anchor: { ids: ['mk'] } });
    expect(unreadBy(h, 'agent')).toBe(1);
    const a = open(threads, 'P6: does the basin edge matter?', 'agent');
    expect(a).toMatchObject({ status: 'working', seen: { human: 0, agent: 1 } });
    expect(unreadBy(a, 'human')).toBe(1);
  });

  it('an agent reply answers the thread and reads it; a human reply reopens it', () => {
    const threads: Thread[] = [];
    const t = open(threads);
    expect(postToThread(threads, t, { text: 'Same learning rate; b sees more episodes.' }, 'agent', 2000)).toBe(true);
    expect(t).toMatchObject({ status: 'answered', updated: 2000, seen: { agent: 2, human: 1 } });
    expect(unreadBy(t, 'human')).toBe(1);
    postToThread(threads, t, { text: 'then why the gap at step 0?' }, 'human', 3000);
    expect(t.status).toBe('open');
    expect(unreadBy(t, 'agent')).toBe(1);
    postToThread(threads, t, { text: 'Checking with a run.', status: 'working' }, 'agent', 4000);
    expect(t.status).toBe('working');
  });

  it('status, tags and seen change without a message; nothing new is no change', () => {
    const threads: Thread[] = [];
    const t = open(threads);
    expect(postToThread(threads, t, { status: 'resolved' }, 'human', 2000)).toBe(true);
    expect(t.messages).toHaveLength(1);
    expect(postToThread(threads, t, { tags: ['P6'] }, 'agent', 2100)).toBe(true);
    expect(postToThread(threads, t, { tags: ['P6'] }, 'agent', 2200)).toBe(false);
    expect(postToThread(threads, t, { seen: true }, 'agent', 2300)).toBe(true);
    expect(postToThread(threads, t, { seen: true }, 'agent', 2400)).toBe(false);
    expect(t.updated).toBe(2300);
  });

  it('caps threads per board, messages per thread and text per board', () => {
    const threads: Thread[] = [];
    for (let i = 0; i < MAX_THREADS; i++) open(threads, `q${i}`);
    expect(() => open(threads)).toThrow(/at most/);

    const one: Thread[] = [];
    const t = open(one);
    for (let i = 1; i < MAX_THREAD_MESSAGES; i++) postToThread(one, t, { text: `m${i}` }, i % 2 ? 'agent' : 'human', 1000 + i);
    expect(() => postToThread(one, t, { text: 'one more' }, 'human', 9999)).toThrow(/at most/);
    // A status change still works on a full thread.
    expect(postToThread(one, t, { status: 'resolved' }, 'human', 9999)).toBe(true);

    const big: Thread[] = [];
    const chunk = 'x'.repeat(4000);
    expect(() => {
      for (let i = 0; i < MAX_BOARD_THREAD_CHARS / 4000 + 1; i++) {
        const last = big.at(-1);
        if (!last || last.messages.length >= 150) open(big, chunk);
        else postToThread(big, last, { text: chunk }, 'human', 1);
      }
    }).toThrow(/threads exceed/);
  });
});

describe('parseStoredThreads', () => {
  it('drops malformed entries and repairs the rest', () => {
    const good: Thread = {
      id: 't3',
      title: 'batch size',
      status: 'answered',
      tags: ['P6'],
      anchor: { ids: ['a'], point: { x: 1, y: 2 } },
      messages: [{ author: 'human', text: 'how big?', at: 1 }],
      created: 1,
      updated: 1,
      seen: { human: 1, agent: 1 },
    };
    const parsed = parseStoredThreads([
      good,
      { ...good, id: 'x' },
      { ...good, id: 't4', messages: [] },
      { ...good, id: 't5', status: 'weird', seen: { human: 99 }, anchor: { point: { x: 'no' } } },
      'junk',
    ]);
    expect(parsed.map((t) => t.id)).toEqual(['t3', 't5']);
    expect(parsed[0]).toEqual(good);
    expect(parsed[1]).toMatchObject({ status: 'open', seen: { human: 1, agent: 0 }, anchor: { ids: [] } });
    expect(parseStoredThreads(undefined)).toEqual([]);
  });
});
