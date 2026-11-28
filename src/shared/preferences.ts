/**
 * Board preferences: validation, what is active on a board, and what that means for drawing and for the
 * agent. Dependency-free like protocol.ts: the daemon, the MCP server and the frontend all use it.
 */
import type { DrawDefaults } from './elements.js';
import type { BoardPreference, NewPreference, Preference, PreferenceKind, PreferenceSetting } from './protocol.js';

export const MAX_PREFERENCES = 100;
export const MAX_PREFERENCE_TEXT = 500;
const MAX_ID = 48;
/** Generated ids stop at about this length. */
const ID_LENGTH = 32;

/** The drawing settings a preference can fix, their values, and how each reads. */
export const PREFERENCE_SETTINGS: Record<PreferenceSetting, { values: readonly string[]; describe(value: string): string }> = {
  font: { values: ['hand', 'normal', 'code'], describe: (v) => `${v === 'hand' ? 'hand-drawn' : v === 'code' ? 'monospace' : 'normal'} font` },
  roughness: { values: ['0', '1', '2'], describe: (v) => (v === '0' ? 'clean lines (no sketchiness)' : v === '1' ? 'hand-drawn lines' : 'sketchy lines') },
  textAlign: { values: ['left', 'center', 'right'], describe: (v) => `${v === 'center' ? 'centred' : `${v}-aligned`} text and shape labels` },
  verticalAlign: { values: ['top', 'middle'], describe: (v) => `shape labels at the ${v === 'top' ? 'top' : 'middle'}` },
};
export const PREFERENCE_SETTING_NAMES = Object.keys(PREFERENCE_SETTINGS) as PreferenceSetting[];

export class PreferenceInputError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates a preference to add; drawing ones get a readable text when none is given. */
export function parseNewPreference(input: unknown): Required<Pick<NewPreference, 'kind' | 'text' | 'everywhere'>> & Pick<NewPreference, 'setting' | 'value'> {
  if (!isObject(input)) throw new PreferenceInputError('preference must be an object');
  const setting = input.setting;
  const kind: PreferenceKind = input.kind === undefined ? (setting === undefined ? 'instruction' : 'drawing') : (input.kind as PreferenceKind);
  if (kind !== 'drawing' && kind !== 'instruction') throw new PreferenceInputError('kind must be "drawing" or "instruction"');
  if (input.everywhere !== undefined && typeof input.everywhere !== 'boolean') throw new PreferenceInputError('everywhere must be a boolean');
  const everywhere = input.everywhere !== false;
  let text = typeof input.text === 'string' ? input.text.trim() : input.text === undefined ? '' : undefined;
  if (text === undefined) throw new PreferenceInputError('text must be a string');
  if (text.length > MAX_PREFERENCE_TEXT) throw new PreferenceInputError(`text exceeds ${MAX_PREFERENCE_TEXT} characters`);
  if (kind === 'instruction') {
    if (setting !== undefined || input.value !== undefined) throw new PreferenceInputError('instruction preferences take text only, no setting or value');
    if (!text) throw new PreferenceInputError('an instruction preference needs text');
    return { kind, text, everywhere };
  }
  if (typeof setting !== 'string' || !(setting in PREFERENCE_SETTINGS)) throw new PreferenceInputError(`setting must be one of ${PREFERENCE_SETTING_NAMES.join(', ')}`);
  const spec = PREFERENCE_SETTINGS[setting as PreferenceSetting];
  const value = typeof input.value === 'number' ? String(input.value) : input.value;
  if (typeof value !== 'string' || !spec.values.includes(value)) throw new PreferenceInputError(`${setting} must be one of ${spec.values.join(', ')}`);
  if (!text) text = spec.describe(value);
  return { kind, text, setting: setting as PreferenceSetting, value, everywhere };
}

/** A readable id from the text, unique among `taken`. */
export function preferenceId(text: string, taken: ReadonlySet<string>): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // Short enough to type in canvas_preferences set, cut at a word boundary.
  let base = slug;
  if (base.length > ID_LENGTH) {
    const cut = base.slice(0, ID_LENGTH);
    const dash = cut.lastIndexOf('-');
    base = dash >= ID_LENGTH / 2 ? cut.slice(0, dash) : cut;
  }
  base ||= 'pref';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Board overrides as stored: preference id → on/off; anything else is dropped. */
export function parseOverrides(v: unknown): Record<string, boolean> {
  if (!isObject(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([k, on]) => typeof on === 'boolean' && k.length > 0 && k.length <= MAX_ID)) as Record<string, boolean>;
}

/** The list as it stands on a board. */
export function resolvePreferences(list: readonly Preference[], overrides: Readonly<Record<string, boolean>>): BoardPreference[] {
  return list.map((p) => {
    const override = overrides[p.id];
    return { ...p, active: override ?? p.everywhere, ...(override === undefined ? {} : { override }) };
  });
}

/** Drawing defaults from the active drawing preferences; for the same setting, the newest wins. */
export function drawDefaults(prefs: readonly BoardPreference[]): DrawDefaults {
  const out: DrawDefaults = {};
  const active = prefs.filter((p) => p.active && p.kind === 'drawing' && p.setting && p.value !== undefined).sort((a, b) => a.created - b.created);
  for (const p of active) {
    if (p.setting === 'font') out.fontFamily = p.value as DrawDefaults['fontFamily'];
    else if (p.setting === 'roughness') out.roughness = Number(p.value);
    else if (p.setting === 'textAlign') out.textAlign = p.value as DrawDefaults['textAlign'];
    else if (p.setting === 'verticalAlign') out.verticalAlign = p.value as DrawDefaults['verticalAlign'];
  }
  return out;
}

/** What the agent is told about a board's active preferences; '' when none are on. */
export function describePreferences(prefs: readonly BoardPreference[]): string {
  const on = prefs.filter((p) => p.active);
  if (!on.length) return '';
  const drawing = on.filter((p) => p.kind === 'drawing');
  const instructions = on.filter((p) => p.kind === 'instruction');
  const lines = ['Board preferences (the human set these; canvas_preferences lists and changes them):'];
  if (drawing.length) lines.push(`- Drawing defaults, applied for you unless you set the field: ${drawing.map((p) => p.text).join('; ')}.`);
  for (const p of instructions) lines.push(`- ${p.text} [${p.id}]`);
  return lines.join('\n');
}

/** A fingerprint of what the agent is told, to tell it again after a change. */
export function preferencesKey(prefs: readonly BoardPreference[]): string {
  return prefs
    .filter((p) => p.active)
    .map((p) => `${p.id}=${p.text}=${p.value ?? ''}`)
    .join('|');
}
