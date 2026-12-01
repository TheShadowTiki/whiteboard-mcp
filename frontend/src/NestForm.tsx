import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasSummary } from '../../src/shared/protocol';

export const NEST_ICON = 'M3 3h18v18H3zM12 8v8M8 12h8';

export type NestChoice = { board: string } | { title: string };

interface Props {
  /** This board: never offered, it cannot contain itself. */
  here: string;
  initialTitle: string;
  loadBoards(): Promise<CanvasSummary[]>;
  /** Resolves when the card is on the board; the form stays open on failure so the text isn't lost. */
  onNest(choice: NestChoice): Promise<void>;
  onClose(): void;
}

const titleOf = (b: CanvasSummary) => (b.title && b.title !== b.id ? b.title : b.id);

/** The existing board `text` names (id, else title, newest first), if any. */
export function pickBoard(boards: readonly CanvasSummary[], text: string, here: string): CanvasSummary | undefined {
  const wanted = text.trim();
  const lower = wanted.toLowerCase();
  const others = boards.filter((b) => b.id !== here);
  return others.find((b) => b.id === wanted) ?? others.find((b) => titleOf(b).toLowerCase() === lower);
}

/** Puts a nested board on this one: a new board named here, or an existing one picked from the list. */
export function NestForm({ here, initialTitle, loadBoards, onNest, onClose }: Props) {
  const [text, setText] = useState(initialTitle);
  const [boards, setBoards] = useState<CanvasSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let current = true;
    loadBoards()
      .then((list) => current && setBoards(list))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [loadBoards]);

  useEffect(() => {
    field.current?.select();
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [onClose]);

  const existing = useMemo(() => pickBoard(boards, text, here), [boards, text, here]);
  const options = useMemo(() => boards.filter((b) => b.id !== here), [boards, here]);

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onNest(existing ? { board: existing.id } : { title: trimmed });
    } catch {
      setBusy(false);
    }
  };

  return (
    <form
      ref={root}
      className="xl-note xl-save"
      data-testid="nest-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <input
        ref={field}
        value={text}
        maxLength={200}
        list="xl-nest-boards"
        placeholder="New board title, or pick a board…"
        aria-label="Nested board"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      />
      <datalist id="xl-nest-boards">
        {options.map((b) => (
          <option key={b.id} value={titleOf(b)}>
            {`${b.elementCount} elements · ${b.id}`}
          </option>
        ))}
      </datalist>
      <div className="xl-note-row">
        <span className="xl-hint" data-testid="nest-hint">
          {!text.trim() ? 'A board inside this one' : existing ? `Links "${titleOf(existing)}" (${existing.elementCount} elements)` : 'Creates a new board'}
        </span>
        <button type="submit" className="xl-send" disabled={!text.trim() || busy}>
          {busy ? 'Adding…' : 'Add'}
        </button>
      </div>
    </form>
  );
}
