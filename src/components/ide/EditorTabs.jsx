'use client';

import { useEffect, useRef } from 'react';
import { useRoomState } from '../../lib/collab/hooks';
import { cx } from '../ui/primitives';
import { IconClose } from '../ui/icons';

function TabIndicator({ session }) {
  const state = useRoomState(session);
  if (!state) return null;
  if (state.fatal) return <span className="h-1.5 w-1.5 rounded-full bg-danger" title={state.fatal.label} />;
  if (state.unsaved) return <span className="h-1.5 w-1.5 rounded-full bg-warn" title="Unsaved changes" />;
  return null;
}

export default function EditorTabs({ tabs, activeId, getSession, onSelect, onClose }) {
  const refs = useRef(new Map());
  const stripRef = useRef(null);

  // Keep the whole active tab (label and close button) visible when the strip
  // is wider than the screen: on switching tabs, and when the strip narrows
  // (window resize, device rotation, sidebar opening).
  useEffect(() => {
    const reveal = () =>
      refs.current.get(activeId)?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    reveal();
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [activeId, tabs.length]);

  function onKeyDown(e, index) {
    let next = null;
    if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else if (e.key === 'Delete') {
      e.preventDefault();
      onClose(tabs[index].id);
      return;
    }
    if (next !== null) {
      e.preventDefault();
      onSelect(tabs[next].id);
      refs.current.get(tabs[next].id)?.focus();
    }
  }

  if (!tabs.length) return <div className="h-9 shrink-0 border-b border-border bg-panel" />;

  return (
    <div ref={stripRef} className="scroll-thin flex h-9 shrink-0 overflow-x-auto overflow-y-hidden border-b border-border bg-panel" role="tablist" aria-label="Open files">
      {tabs.map((t, i) => {
        const active = t.id === activeId;
        return (
          <div
            key={t.id}
            className={cx(
              'group relative flex h-full shrink-0 items-center border-r border-border text-[13px]',
              active ? 'bg-[#16171b] text-fg' : 'text-muted hover:bg-hover hover:text-fg',
            )}
          >
            {active && <span className="absolute inset-x-0 top-0 h-[2px] bg-accent" aria-hidden="true" />}
            <button
              ref={(el) => (el ? refs.current.set(t.id, el) : refs.current.delete(t.id))}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              title={t.path}
              onClick={() => onSelect(t.id)}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(t.id);
                }
              }}
              onKeyDown={(e) => onKeyDown(e, i)}
              className="flex h-full max-w-[150px] items-center gap-2 pl-3 pr-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent sm:max-w-[220px]"
              data-testid={`tab-${t.name}`}
            >
              <span className="truncate">{t.name}</span>
              <TabIndicator session={getSession(t.id)} />
            </button>
            <button
              type="button"
              aria-label={`Close ${t.name}`}
              title="Close (Alt+W)"
              tabIndex={-1}
              onClick={() => onClose(t.id)}
              className={cx(
                'mr-1.5 flex h-5 w-5 items-center justify-center rounded text-subtle hover:bg-hover hover:text-fg',
                active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
              )}
            >
              <IconClose />
            </button>
          </div>
        );
      })}
    </div>
  );
}
