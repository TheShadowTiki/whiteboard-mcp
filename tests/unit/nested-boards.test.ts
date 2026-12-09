import { afterEach, describe, expect, it } from 'vitest';
import { describeScene } from '../../src/shared/describe.js';
import { buildElements } from '../../src/shared/elements.js';
import { boardLink, parseBoardLink, type ExElement } from '../../src/shared/protocol.js';
import { boardAt, boardPageUrl, trail } from '../../frontend/src/boardNav.js';
import { pickBoard } from '../../frontend/src/NestForm.js';
import { uniqueBoardId } from '../../src/shared/ids.js';
import type { CanvasSummary } from '../../src/shared/protocol.js';

const opts = { now: 1000, random: () => 0.5 };

describe('board links', () => {
  it('round-trips a board id and rejects anything else', () => {
    expect(parseBoardLink(boardLink('child-1'))).toBe('child-1');
    expect(parseBoardLink('board:Bad Id')).toBeUndefined();
    expect(parseBoardLink('https://example.com')).toBeUndefined();
    expect(parseBoardLink(null)).toBeUndefined();
  });
});

describe('board elements', () => {
  it('creates an embeddable linking the nested board, sized by default', () => {
    const r = buildElements([{ id: 'kid', type: 'board', board: 'child-1', x: 10, y: 20 }], [], opts);
    expect(r.warnings).toEqual([]);
    expect(r.elements[0]).toMatchObject({ id: 'kid', type: 'embeddable', link: 'board:child-1', x: 10, y: 20, width: 480, height: 320 });
  });

  it('skips a board element without a valid board id', () => {
    const r = buildElements([{ id: 'kid', type: 'board', board: 'Not An Id' }], [], opts);
    expect(r.elements).toEqual([]);
    expect(r.warnings[0]).toMatch(/kid: board needs/);
  });

  it('moves, resizes and repoints an existing board element without a type complaint', () => {
    const scene = buildElements([{ id: 'kid', type: 'board', board: 'child-1' }], [], opts).elements;
    const r = buildElements([{ id: 'kid', type: 'board', board: 'child-2', x: 50, width: 600 }], scene, opts);
    expect(r.warnings).toEqual([]);
    expect(r.elements[0]).toMatchObject({ type: 'embeddable', link: 'board:child-2', x: 50, width: 600 });
  });

  it('refuses "board" on other elements', () => {
    const scene = buildElements([{ id: 'r', type: 'rectangle' }], [], opts).elements;
    const r = buildElements([{ id: 'r', board: 'child-1' }], scene, opts);
    expect(r.warnings[0]).toMatch(/only board elements take "board"/);
    expect(r.elements[0]?.link).toBeNull();
  });

  it('is described as a nested board', () => {
    const scene = buildElements([{ id: 'kid', type: 'board', board: 'child-1', x: 0, y: 0 }], [], opts).elements as ExElement[];
    expect(describeScene(scene)).toMatch(/board "kid" nested board \[child-1\] \(0,0\) 480×320/);
    expect(describeScene(scene)).not.toContain('link board:');
  });
});

describe('boardPageUrl', () => {
  const loc = (href: string) => {
    const u = new URL(href);
    return { href: u.href, pathname: u.pathname, search: u.search };
  };

  it('swaps the board in this page path, keeping host, token and query', () => {
    expect(boardPageUrl('child-1', loc('http://localhost:47429/c/parent/tok123/?theme=dark'))).toBe('http://localhost:47429/c/child-1/tok123/?theme=dark');
  });

  it('falls back to the direct page when a proxy mounted the page at its root', () => {
    expect(boardPageUrl('child-1', loc('http://localhost:9000/'), 'http://127.0.0.1:47428/c/parent/tok/')).toBe('http://127.0.0.1:47428/c/child-1/tok/');
    expect(boardPageUrl('child-1', loc('http://localhost:9000/'))).toBeUndefined();
  });
});

describe('boardAt', () => {
  const card = (link: string, extra: object = {}) => ({ type: 'embeddable', x: 0, y: 0, width: 200, height: 100, link, ...extra });

  it('finds the nested board under a point, topmost first, skipping deleted cards and other embeds', () => {
    const els = [card(boardLink('under')), card(boardLink('over'), { x: 100 }), card('media:abc', { x: 150 }), card(boardLink('gone'), { x: 150, isDeleted: true })];
    expect(boardAt(els, 50, 50)).toBe('under');
    expect(boardAt(els, 150, 50)).toBe('over');
    expect(boardAt(els, 280, 50)).toBe('over');
    expect(boardAt(els, 320, 50)).toBeUndefined();
    expect(boardAt([{ type: 'rectangle', x: 0, y: 0, width: 10, height: 10, link: boardLink('x') }], 5, 5)).toBeUndefined();
  });

  it('follows the card rotation', () => {
    const turned = [card(boardLink('turned'), { angle: Math.PI / 2 })];
    // Centre (100, 50); turned a quarter, the box spans x 50..150, y -50..150.
    expect(boardAt(turned, 100, 140)).toBe('turned');
    expect(boardAt(turned, 10, 50)).toBeUndefined();
  });
});

describe('trail', () => {
  const store = new Map<string, string>();
  (globalThis as any).window ??= {};
  (globalThis as any).window.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  afterEach(() => store.clear());

  it('drops the steps from the current board on, as after going back up', () => {
    trail.write([
      { id: 'a', title: 'A', url: 'u/a' },
      { id: 'b', title: 'B', url: 'u/b' },
    ]);
    expect(trail.at('c').map((s) => s.id)).toEqual(['a', 'b']);
    expect(trail.at('b').map((s) => s.id)).toEqual(['a']);
    expect(trail.read().map((s) => s.id)).toEqual(['a']);
  });
});

describe('picking a board to nest', () => {
  const b = (id: string, title = id): CanvasSummary => ({ id, title, elementCount: 0, updatedAt: 0, viewers: 0 });
  const boards = [b('here', 'Here'), b('auth-1', 'Auth flow'), b('plain')];

  it('matches an id, else a title ignoring case, never the board itself', () => {
    expect(pickBoard(boards, 'auth-1', 'here')?.id).toBe('auth-1');
    expect(pickBoard(boards, '  auth FLOW ', 'here')?.id).toBe('auth-1');
    expect(pickBoard(boards, 'Here', 'here')).toBeUndefined();
    expect(pickBoard(boards, 'Something new', 'here')).toBeUndefined();
  });

  it('gives a new board a free id from its title', () => {
    expect(uniqueBoardId('Auth flow', () => false)).toBe('auth-flow');
    const taken = new Set(['auth-flow', 'auth-flow-2']);
    expect(uniqueBoardId('Auth flow', (id) => taken.has(id))).toBe('auth-flow-3');
    expect(uniqueBoardId('kid-9', () => false)).toBe('kid-9');
  });
});
