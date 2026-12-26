'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { fuzzyFilter } from '../../lib/ide/fuzzy';
import { cx } from '../ui/primitives';

/**
 * Keyboard-first list picker shared by quick open, the command palette and the
 * move dialog (M5-T1 to T3). A native <dialog> (focus trapped by the browser,
 * Esc closes, focus returns to the opener) holding a combobox input and a
 * listbox: ↑/↓ (and PageUp/PageDown, Home/End with Ctrl) move, Enter picks.
 *
 * items: [{ id, text, nameStart?, label?, detail?, disabled? }] — `text` is what
 * the query is matched against; matched characters are highlighted.
 */
export default function Picker({ open, onClose, title, placeholder, items, onPick, emptyText = 'No matches', error, footer, limit = 50 }) {
  const ref = useRef(null);
  const inputRef = useRef(null);
  const listId = useId();
  const titleId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal?.();
      if (!el.showModal) el.setAttribute('open', '');
      inputRef.current?.focus();
    }
  }, [open]);

  const all = useMemo(() => fuzzyFilter(items, query, (it) => ({ text: it.text, nameStart: it.nameStart ?? 0 }), Infinity), [items, query]);
  const results = all.slice(0, limit);
  const matching = all.length;
  const current = Math.min(active, Math.max(results.length - 1, 0));

  useEffect(() => {
    document.getElementById(`${listId}-${current}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [current, listId]);

  if (!open) return null;

  async function pick(entry) {
    if (!entry || entry.item.disabled || busy) return;
    setBusy(true);
    try {
      await onPick(entry.item);
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(e) {
    const last = results.length - 1;
    const step = (d) => {
      e.preventDefault();
      setActive(Math.max(0, Math.min(last, current + d)));
    };
    if (e.key === 'ArrowDown') step(1);
    else if (e.key === 'ArrowUp') step(-1);
    else if (e.key === 'PageDown') step(10);
    else if (e.key === 'PageUp') step(-10);
    else if (e.key === 'Home' && e.ctrlKey) step(-last);
    else if (e.key === 'End' && e.ctrlKey) step(last);
    else if (e.key === 'Enter') {
      e.preventDefault();
      pick(results[current]);
    }
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className="mx-auto mb-auto mt-[12vh] w-[min(560px,calc(100vw-2rem))] overflow-hidden rounded-lg border border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-black/50"
      data-testid="picker"
    >
      <h2 id={titleId} className="sr-only">
        {title}
      </h2>
      <div className="border-b border-border p-2">
        <input
          ref={inputRef}
          role="combobox"
          aria-label={title}
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={results.length ? `${listId}-${current}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-9 w-full rounded-md border border-border bg-bg px-3 text-sm outline-none focus:border-accent"
        />
      </div>
      {error && (
        <p role="alert" className="border-b border-border px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}
      <ul id={listId} role="listbox" aria-label={title} className="scroll-thin max-h-[50vh] overflow-y-auto py-1">
        {results.map((entry, i) => {
          const { item, positions } = entry;
          return (
            <li
              key={item.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              aria-disabled={item.disabled || undefined}
              data-testid="picker-option"
              onMouseMove={() => i !== current && setActive(i)}
              onClick={() => pick(entry)}
              className={cx(
                'flex cursor-pointer items-baseline justify-between gap-3 px-3 py-1.5 text-sm',
                i === current && 'bg-hover',
                item.disabled && 'cursor-default opacity-50',
              )}
            >
              <span className="min-w-0 truncate">{item.label ?? <Highlighted text={item.text} positions={positions} />}</span>
              {item.detail && <span className="shrink-0 text-xs text-subtle">{item.detail}</span>}
            </li>
          );
        })}
        {!results.length && <li className="px-3 py-3 text-sm text-muted">{emptyText}</li>}
      </ul>
      {(matching > results.length || footer) && (
        <div className="border-t border-border px-3 py-1.5 text-xs text-subtle">
          {matching > results.length ? `Showing ${results.length} of ${matching}. Keep typing to narrow it down.` : footer}
        </div>
      )}
    </dialog>
  );
}

function Highlighted({ text, positions }) {
  if (!positions?.length) return text;
  const set = new Set(positions);
  const parts = [];
  let run = '';
  let runMatch = false;
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m !== runMatch && run) {
      parts.push([run, runMatch]);
      run = '';
    }
    runMatch = m;
    run += text[i];
  }
  if (run) parts.push([run, runMatch]);
  return parts.map(([t, m], i) =>
    m ? (
      <mark key={i} className="bg-transparent font-semibold text-accent">
        {t}
      </mark>
    ) : (
      <span key={i}>{t}</span>
    ),
  );
}
