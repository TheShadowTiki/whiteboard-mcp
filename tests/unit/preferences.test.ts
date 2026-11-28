import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PreferenceStore } from '../../src/canvas/preferences.js';
import { describePreferences, drawDefaults, parseNewPreference, preferenceId, preferencesKey, resolvePreferences } from '../../src/shared/preferences.js';
import type { Preference } from '../../src/shared/protocol.js';

const pref = (over: Partial<Preference>): Preference => ({ id: 'p', kind: 'instruction', text: 'Do it', everywhere: true, created: 1, ...over });

describe('parseNewPreference', () => {
  it('infers the kind and describes drawing preferences', () => {
    expect(parseNewPreference({ setting: 'font', value: 'normal' })).toEqual({ kind: 'drawing', text: 'normal font', setting: 'font', value: 'normal', everywhere: true });
    expect(parseNewPreference({ setting: 'roughness', value: 0, everywhere: false })).toMatchObject({ value: '0', text: 'clean lines (no sketchiness)', everywhere: false });
    expect(parseNewPreference({ text: '  Number the steps ' })).toEqual({ kind: 'instruction', text: 'Number the steps', everywhere: true });
  });

  it.each([
    [{}, /needs text/],
    [{ kind: 'instruction', text: 'x', setting: 'font' }, /text only/],
    [{ setting: 'corners', value: 'square' }, /setting must be one of/],
    [{ setting: 'font', value: 'comic' }, /font must be one of hand, normal, code/],
    [{ text: 'x'.repeat(501) }, /exceeds/],
    [{ text: 'x', everywhere: 'yes' }, /everywhere/],
    [{ kind: 'style', text: 'x' }, /kind/],
  ])('rejects %j', (input, error) => {
    expect(() => parseNewPreference(input)).toThrow(error);
  });
});

describe('preferenceId', () => {
  it('slugs the text and stays unique', () => {
    expect(preferenceId('Answer questions in chat!', new Set())).toBe('answer-questions-in-chat');
    expect(preferenceId('normal font', new Set(['normal-font', 'normal-font-2']))).toBe('normal-font-3');
    expect(preferenceId('???', new Set())).toBe('pref');
    expect(preferenceId('Indent multi-line and bulleted text with leading spaces', new Set())).toBe('indent-multi-line-and-bulleted');
    expect(preferenceId('Supercalifragilisticexpialidociousandmore words', new Set())).toBe('supercalifragilisticexpialidocio');
  });
});

describe('resolving a board', () => {
  const list = [
    pref({ id: 'font-hand', kind: 'drawing', setting: 'font', value: 'hand', text: 'hand-drawn font', created: 1 }),
    pref({ id: 'font-normal', kind: 'drawing', setting: 'font', value: 'normal', text: 'normal font', created: 2 }),
    pref({ id: 'clean', kind: 'drawing', setting: 'roughness', value: '0', text: 'clean lines', everywhere: false, created: 3 }),
    pref({ id: 'steps', text: 'Number the steps', created: 4 }),
  ];

  it('applies the board’s own choices over the defaults', () => {
    const board = resolvePreferences(list, { clean: true, steps: false });
    expect(board.map((p) => [p.id, p.active, p.override])).toEqual([
      ['font-hand', true, undefined],
      ['font-normal', true, undefined],
      ['clean', true, true],
      ['steps', false, false],
    ]);
  });

  it('turns active drawing preferences into defaults, the newest winning a setting', () => {
    expect(drawDefaults(resolvePreferences(list, { clean: true }))).toEqual({ fontFamily: 'normal', roughness: 0 });
    expect(drawDefaults(resolvePreferences(list, { 'font-normal': false }))).toEqual({ fontFamily: 'hand' });
  });

  it('tells the agent what is on, and changes its fingerprint when that changes', () => {
    const text = describePreferences(resolvePreferences(list, {}));
    expect(text).toContain('Drawing defaults, applied for you unless you set the field: hand-drawn font; normal font.');
    expect(text).toContain('- Number the steps [steps]');
    expect(text).not.toContain('clean lines');
    expect(describePreferences(resolvePreferences(list, { 'font-hand': false, 'font-normal': false, steps: false }))).toBe('');
    expect(preferencesKey(resolvePreferences(list, {}))).not.toBe(preferencesKey(resolvePreferences(list, { clean: true })));
  });
});

describe('PreferenceStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wb-prefs-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds, updates and removes, keeping ids unique and skipping duplicates', () => {
    let t = 100;
    const s = new PreferenceStore(join(dir, 'preferences.json'), () => t++);
    const a = s.add({ text: 'Number the steps' });
    const b = s.add({ text: 'Number the steps' });
    expect(b).toEqual(a);
    const c = s.add({ setting: 'font', value: 'normal', everywhere: false });
    expect(s.list().map((p) => p.id)).toEqual(['number-the-steps', 'normal-font']);
    expect(c.created).toBeGreaterThan(a.created);
    expect(s.update('normal-font', { everywhere: true }).everywhere).toBe(true);
    expect(() => s.update('nope', { everywhere: true })).toThrow(/no preference/);
    expect(() => s.update('normal-font', { text: '' })).toThrow(/text must be/);
    expect(s.remove('number-the-steps')).toBe(true);
    expect(s.remove('number-the-steps')).toBe(false);
    expect(s.list().map((p) => p.id)).toEqual(['normal-font']);
  });

  it('sees changes another daemon wrote to the shared file, and drops malformed entries', async () => {
    const file = join(dir, 'preferences.json');
    const mine = new PreferenceStore(file);
    const theirs = new PreferenceStore(file);
    mine.add({ text: 'One' });
    await new Promise((r) => setTimeout(r, 20));
    theirs.add({ text: 'Two' });
    expect(mine.list().map((p) => p.text)).toEqual(['One', 'Two']);
    writeFileSync(file, JSON.stringify({ preferences: [{ id: 'ok', kind: 'instruction', text: 'Fine', everywhere: true }, { id: 'bad', kind: 'drawing', setting: 'font', value: 'comic', text: 'x', everywhere: true }, 7] }));
    expect(mine.list().map((p) => p.id)).toEqual(['ok']);
    writeFileSync(file, 'not json');
    expect(mine.list()).toEqual([]);
  });
});
