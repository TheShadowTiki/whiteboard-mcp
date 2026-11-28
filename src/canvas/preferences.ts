/**
 * The global list of board preferences (`<state>/preferences.json`). Read again whenever the file changes,
 * so daemons on several machines sharing a home directory see each other's changes.
 */
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { NewPreference, Preference } from '../shared/protocol.js';
import { MAX_PREFERENCE_TEXT, MAX_PREFERENCES, PREFERENCE_SETTINGS, PreferenceInputError, parseNewPreference, preferenceId } from '../shared/preferences.js';
import { NotFoundError, ValidationError } from './store.js';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A stored preference, or undefined when the entry is malformed (it is then dropped). */
function storedPreference(v: unknown): Preference | undefined {
  if (!isObject(v) || typeof v.id !== 'string' || !v.id || typeof v.text !== 'string' || typeof v.everywhere !== 'boolean') return undefined;
  const created = typeof v.created === 'number' && Number.isFinite(v.created) ? v.created : 0;
  if (v.kind === 'instruction') return { id: v.id, kind: 'instruction', text: v.text, everywhere: v.everywhere, created };
  if (v.kind !== 'drawing' || typeof v.setting !== 'string' || typeof v.value !== 'string') return undefined;
  const spec = PREFERENCE_SETTINGS[v.setting as keyof typeof PREFERENCE_SETTINGS];
  if (!spec?.values.includes(v.value)) return undefined;
  return { id: v.id, kind: 'drawing', text: v.text, setting: v.setting as Preference['setting'], value: v.value, everywhere: v.everywhere, created };
}

export class PreferenceStore {
  private cache: Preference[] = [];
  private stamp = '';

  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  list(): Preference[] {
    let stamp = '';
    try {
      const st = statSync(this.file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      // no file yet: no preferences
    }
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      this.cache = stamp ? this.read() : [];
    }
    return this.cache.map((p) => ({ ...p }));
  }

  get(id: string): Preference {
    const p = this.list().find((x) => x.id === id);
    if (!p) throw new NotFoundError(`no preference "${id}"`);
    return p;
  }

  add(input: NewPreference): Preference {
    let parsed;
    try {
      parsed = parseNewPreference(input);
    } catch (err) {
      if (err instanceof PreferenceInputError) throw new ValidationError(err.message);
      throw err;
    }
    const list = this.list();
    if (list.length >= MAX_PREFERENCES) throw new ValidationError(`at most ${MAX_PREFERENCES} preferences; remove one first`);
    const same = list.find((p) => p.kind === parsed.kind && p.text === parsed.text && p.setting === parsed.setting && p.value === parsed.value);
    if (same) return same;
    const pref: Preference = {
      id: preferenceId(parsed.text, new Set(list.map((p) => p.id))),
      kind: parsed.kind,
      text: parsed.text,
      ...(parsed.setting ? { setting: parsed.setting, value: parsed.value } : {}),
      everywhere: parsed.everywhere,
      created: Math.max(this.now(), ...list.map((p) => p.created + 1)),
    };
    this.write([...list, pref]);
    return pref;
  }

  update(id: string, patch: { everywhere?: unknown; text?: unknown }): Preference {
    const list = this.list();
    const p = list.find((x) => x.id === id);
    if (!p) throw new NotFoundError(`no preference "${id}"`);
    if (patch.everywhere !== undefined) {
      if (typeof patch.everywhere !== 'boolean') throw new ValidationError('everywhere must be a boolean');
      p.everywhere = patch.everywhere;
    }
    if (patch.text !== undefined) {
      const text = typeof patch.text === 'string' ? patch.text.trim() : '';
      if (!text || text.length > MAX_PREFERENCE_TEXT) throw new ValidationError(`text must be 1-${MAX_PREFERENCE_TEXT} characters`);
      p.text = text;
    }
    this.write(list);
    return { ...p };
  }

  remove(id: string): boolean {
    const list = this.list();
    const rest = list.filter((p) => p.id !== id);
    if (rest.length === list.length) return false;
    this.write(rest);
    return true;
  }

  private read(): Preference[] {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      const items = isObject(raw) && Array.isArray(raw.preferences) ? raw.preferences : [];
      const seen = new Set<string>();
      return items.map(storedPreference).filter((p): p is Preference => !!p && !seen.has(p.id) && !!seen.add(p.id));
    } catch {
      return [];
    }
  }

  private write(list: Preference[]): void {
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, preferences: list }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    const st = statSync(this.file);
    this.stamp = `${st.mtimeMs}:${st.size}`;
    this.cache = list.map((p) => ({ ...p }));
  }
}
