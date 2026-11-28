import { useState } from 'react';
import { PREFERENCE_SETTINGS, PREFERENCE_SETTING_NAMES } from '../../src/shared/preferences';
import type { BoardPreference, NewPreference, Preference, PreferenceSetting } from '../../src/shared/protocol';

interface Props {
  preferences: BoardPreference[];
  /** null: follow the preference's default again. Returns false when offline. */
  onSet(id: string, active: boolean | null): boolean;
  onAdd(preference: NewPreference): Promise<Preference>;
  onClose(): void;
}

const SETTING_LABELS: Record<PreferenceSetting, string> = { font: 'Font', roughness: 'Lines', textAlign: 'Text alignment', verticalAlign: 'Label position' };

/** This board's preferences: a switch for each, and a form to add one (for every board or only this one). */
export function PreferencesPanel({ preferences, onSet, onAdd, onClose }: Props) {
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<'instruction' | 'drawing'>('instruction');
  const [text, setText] = useState('');
  const [setting, setSetting] = useState<PreferenceSetting>('font');
  const [value, setValue] = useState(PREFERENCE_SETTINGS.font.values[0]!);
  const [everywhere, setEverywhere] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const add = async () => {
    setBusy(true);
    setError('');
    try {
      await onAdd(kind === 'instruction' ? { kind, text: text.trim(), everywhere } : { kind, setting, value, everywhere });
      setText('');
      setAdding(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="xl-prefs" data-testid="preferences-panel" onKeyDown={(e) => {
      e.stopPropagation();
      if (e.key === 'Escape') onClose();
    }}>
      <div className="xl-prefs-head">
        <strong>Preferences for this board</strong>
        <button type="button" className="xl-prefs-x" aria-label="Close preferences" onClick={onClose}>
          ×
        </button>
      </div>
      {preferences.length === 0 && <p className="xl-prefs-empty">None yet. Add one below, or tell your agent.</p>}
      {(['on', 'off'] as const).map((group) => {
        const items = preferences.filter((p) => p.active === (group === 'on'));
        if (!items.length) return null;
        return (
          <section key={group} aria-label={group === 'on' ? 'On for this board' : 'Off for this board'}>
            <h4 className="xl-prefs-group">{group === 'on' ? 'On for this board' : 'Off for this board'}</h4>
            <ul className="xl-prefs-list">
              {items.map((p) => (
                <li key={p.id} className={p.active ? 'is-on' : ''}>
                  <label>
                    <input type="checkbox" role="switch" checked={p.active} aria-label={p.text} onChange={(e) => onSet(p.id, e.target.checked)} />
                    <span className="xl-prefs-text">
                      {p.kind === 'drawing' && <span className="xl-prefs-kind">{SETTING_LABELS[p.setting!]}: </span>}
                      {p.text}
                    </span>
                  </label>
                  <span className="xl-prefs-where">
                    {p.override === undefined ? (
                      p.everywhere ? 'all boards' : 'off by default'
                    ) : (
                      <>
                        this board ·{' '}
                        <button type="button" className="xl-prefs-link" onClick={() => onSet(p.id, null)} title={`Back to the default (${p.everywhere ? 'on' : 'off'})`}>
                          reset
                        </button>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {!adding ? (
        <button type="button" className="xl-prefs-add" onClick={() => setAdding(true)}>
          + Add a preference
        </button>
      ) : (
        <form
          className="xl-prefs-form"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <div className="xl-prefs-row">
            <label>
              <input type="radio" name="kind" checked={kind === 'instruction'} onChange={() => setKind('instruction')} /> For the agent
            </label>
            <label>
              <input type="radio" name="kind" checked={kind === 'drawing'} onChange={() => setKind('drawing')} /> Drawing default
            </label>
          </div>
          {kind === 'instruction' ? (
            <textarea value={text} maxLength={500} autoFocus placeholder="e.g. Number the steps of a procedure" aria-label="Preference" onChange={(e) => setText(e.target.value)} />
          ) : (
            <div className="xl-prefs-row">
              <select
                aria-label="Setting"
                value={setting}
                onChange={(e) => {
                  const next = e.target.value as PreferenceSetting;
                  setSetting(next);
                  setValue(PREFERENCE_SETTINGS[next].values[0]!);
                }}
              >
                {PREFERENCE_SETTING_NAMES.map((s) => (
                  <option key={s} value={s}>
                    {SETTING_LABELS[s]}
                  </option>
                ))}
              </select>
              <select aria-label="Value" value={value} onChange={(e) => setValue(e.target.value)}>
                {PREFERENCE_SETTINGS[setting].values.map((v) => (
                  <option key={v} value={v}>
                    {PREFERENCE_SETTINGS[setting].describe(v)}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="xl-prefs-row">
            <label>
              <input type="radio" name="scope" checked={everywhere} onChange={() => setEverywhere(true)} /> All boards
            </label>
            <label>
              <input type="radio" name="scope" checked={!everywhere} onChange={() => setEverywhere(false)} /> Only this board
            </label>
          </div>
          {error && <p className="xl-prefs-error">{error}</p>}
          <div className="xl-prefs-row xl-prefs-actions">
            <button type="button" className="xl-prefs-link" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button type="submit" className="xl-send" disabled={busy || (kind === 'instruction' && !text.trim())}>
              Add
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
