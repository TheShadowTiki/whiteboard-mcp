import { describe, expect, it } from 'vitest';
import { buildElements, type DrawDefaults, type ElementSpec } from '../../src/shared/elements.js';
import type { ExElement } from '../../src/shared/protocol.js';

function seeded(seed = 1): () => number {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
const build = (specs: ElementSpec[], scene: ExElement[] = [], defaults?: DrawDefaults) => buildElements(specs, scene, { now: 1, random: seeded(), ...(defaults ? { defaults } : {}) });
const labelOf = (els: ExElement[], id: string) => els.find((e) => e.containerId === id && !e.isDeleted)!;
const byId = (els: ExElement[], id: string) => els.find((e) => e.id === id)!;

describe('shape label alignment', () => {
  it('places a left/top label at the padding, keeping its indentation', () => {
    const { elements, warnings } = build([{ id: 'b', type: 'rectangle', x: 100, y: 50, width: 300, height: 200, label: 'Steps:\n  1. one\n    a. sub', textAlign: 'left', verticalAlign: 'top' }]);
    expect(warnings).toEqual([]);
    const l = labelOf(elements, 'b');
    expect([l.textAlign, l.verticalAlign, l.x, l.y]).toEqual(['left', 'top', 105, 55]);
    expect(l.text).toBe('Steps:\n  1. one\n    a. sub');
  });

  it('places a right label against the right padding, and keeps centring by default', () => {
    const { elements } = build([
      { id: 'r', type: 'rectangle', x: 0, y: 0, width: 200, height: 100, label: 'R', textAlign: 'right' },
      { id: 'c', type: 'rectangle', x: 0, y: 300, width: 200, height: 100, label: 'C' },
    ]);
    const r = labelOf(elements, 'r');
    expect(r.x + r.width).toBeCloseTo(195);
    expect(r.y + r.height / 2).toBeCloseTo(50);
    const c = labelOf(elements, 'c');
    expect([c.textAlign, c.verticalAlign]).toEqual(['center', 'middle']);
    expect(c.x + c.width / 2).toBeCloseTo(100);
  });

  it('insets left labels in ellipses and diamonds like Excalidraw does', () => {
    const { elements } = build([
      { id: 'e', type: 'ellipse', x: 0, y: 0, width: 200, height: 100, label: 'E', textAlign: 'left', verticalAlign: 'top' },
      { id: 'd', type: 'diamond', x: 0, y: 300, width: 200, height: 100, label: 'D', textAlign: 'left', verticalAlign: 'top' },
    ]);
    const e = labelOf(elements, 'e');
    expect(e.x).toBeCloseTo(5 + 100 * (1 - Math.SQRT1_2));
    expect(e.y).toBeCloseTo(5 + 50 * (1 - Math.SQRT1_2));
    const d = labelOf(elements, 'd');
    expect([d.x, d.y]).toEqual([55, 330]);
  });

  it('realigns an existing label, and follows its shape when it moves', () => {
    const first = build([{ id: 'b', type: 'rectangle', x: 0, y: 0, width: 300, height: 100, label: 'Hello' }]).elements;
    const aligned = build([{ id: 'b', textAlign: 'left', verticalAlign: 'top' }], first).elements;
    const l = labelOf(aligned, 'b');
    expect([l.textAlign, l.verticalAlign, l.x, l.y]).toEqual(['left', 'top', 5, 5]);
    const scene = first.map((e) => aligned.find((a) => a.id === e.id) ?? e);
    const moved = build([{ id: 'b', x: 200, y: 100 }], scene).elements;
    expect([labelOf(moved, 'b').x, labelOf(moved, 'b').y]).toEqual([205, 105]);
  });

  it('keeps arrow labels centred whatever the alignment', () => {
    const { elements } = build([
      { id: 'a', type: 'rectangle', x: 0, y: 0 },
      { id: 'z', type: 'rectangle', x: 500, y: 0 },
      { id: 'ar', type: 'arrow', from: 'a', to: 'z', label: 'calls', textAlign: 'left', verticalAlign: 'top' },
    ]);
    expect([labelOf(elements, 'ar').textAlign, labelOf(elements, 'ar').verticalAlign]).toEqual(['center', 'middle']);
  });

  it('warns about an unknown verticalAlign', () => {
    expect(build([{ id: 'b', type: 'rectangle', label: 'x', verticalAlign: 'bottom' as never }]).warnings.join()).toMatch(/verticalAlign/);
  });
});

describe('drawing defaults', () => {
  const defaults: DrawDefaults = { fontFamily: 'normal', roughness: 0, textAlign: 'left', verticalAlign: 'top' };

  it('fill what a new element leaves out', () => {
    const { elements } = build([{ id: 'b', type: 'rectangle', x: 0, y: 0, width: 200, height: 100, label: 'L' }, { id: 't', type: 'text', text: 'T' }], [], defaults);
    expect(byId(elements, 'b').roughness).toBe(0);
    const l = labelOf(elements, 'b');
    expect([l.fontFamily, l.textAlign, l.verticalAlign, l.x, l.y]).toEqual([6, 'left', 'top', 5, 5]);
    expect([byId(elements, 't').fontFamily, byId(elements, 't').roughness]).toEqual([6, 0]);
  });

  it('lose to the spec’s own values', () => {
    const { elements } = build([{ id: 'b', type: 'rectangle', label: 'L', fontFamily: 'hand', roughness: 2, textAlign: 'center', verticalAlign: 'middle' }], [], defaults);
    const l = labelOf(elements, 'b');
    expect([byId(elements, 'b').roughness, l.fontFamily, l.textAlign, l.verticalAlign]).toEqual([2, 5, 'center', 'middle']);
  });

  it('never restyle existing elements, but give a new label on one of them the defaults', () => {
    const old = build([{ id: 'b', type: 'rectangle', x: 0, y: 0, width: 200, height: 100 }]).elements;
    const { elements } = build([{ id: 'b', x: 10, label: 'new' }], old, defaults);
    expect(byId(elements, 'b').roughness).toBe(1);
    const l = labelOf(elements, 'b');
    expect([l.fontFamily, l.textAlign, l.verticalAlign]).toEqual([6, 'left', 'top']);
  });
});
