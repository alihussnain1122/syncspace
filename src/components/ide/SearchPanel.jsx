'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../lib/api';
import { ErrorBanner, Spinner } from '../ui/primitives';
import { IconFile } from '../ui/icons';
import { pathOf } from './FileExplorer';

export const SEARCH_DEBOUNCE_MS = 250;
const MAX_QUERY_CHARS = 200;

/**
 * Workspace search (M5-T7). Searches saved file contents through
 * GET /api/workspaces/:id/search. Results are listed per file; choosing a match
 * opens the file through the normal tab flow and asks the editor to show that
 * line (onOpenMatch). Paths are taken from the current file tree, so a file that
 * was renamed or moved shows its new path, and one that was deleted disappears.
 *
 * Results are a snapshot of saved text (no polling): Enter in the box runs the
 * search again.
 *
 * Keyboard: type to search; Enter searches again; ArrowDown moves from the box
 * into the results; ArrowUp/ArrowDown/Home/End move between results; Enter
 * opens; Escape goes back to the box (and, from the box, clears it).
 */
export default function SearchPanel({ workspaceId, nodesById, focusRequest, onOpenMatch, onAuthError }) {
  const [query, setQuery] = useState('');
  const [state, setState] = useState({ status: 'idle' }); // idle | loading | ok | unavailable | error
  const [retry, setRetry] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    if (focusRequest) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [focusRequest]);

  const q = query.trim();
  const tooLong = q.length > MAX_QUERY_CHARS;
  useEffect(() => {
    if (!q || tooLong) return undefined;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      setState((s) => ({ ...s, status: 'loading' }));
      try {
        const data = await api(`/api/workspaces/${workspaceId}/search?q=${encodeURIComponent(q)}`, { signal: ctrl.signal });
        if (data.status === 'unavailable') setState({ status: 'unavailable' });
        else setState({ status: 'ok', query: data.query, results: data.results, truncated: data.truncated });
      } catch (err) {
        if (err?.name === 'AbortError') return;
        if (err instanceof ApiError && onAuthError?.(err)) return;
        setState({ status: 'error', error: err.message || 'Search failed. Please try again.' });
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, tooLong, workspaceId, retry, onAuthError]);

  // Results whose file is gone from the tree are dropped; paths are current.
  const results =
    state.status === 'ok' || (state.status === 'loading' && state.results)
      ? state.results
          .map((r) => {
            const node = nodesById.get(r.fileId);
            return node && node.type === 'file' ? { ...r, path: pathOf(node, nodesById) } : null;
          })
          .filter(Boolean)
      : [];
  const matchCount = results.reduce((n, r) => n + r.matches.length, 0);

  function focusables() {
    return [...(listRef.current?.querySelectorAll('[data-search-item]') ?? [])];
  }
  function moveFocus(from, delta) {
    const items = focusables();
    if (!items.length) return;
    const i = items.indexOf(from);
    const next = delta === 'home' ? 0 : delta === 'end' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, i + delta));
    items[next].focus();
  }
  function onListKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (e.key === 'ArrowUp' && focusables()[0] === e.target) inputRef.current?.focus();
      else moveFocus(e.target, e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      moveFocus(e.target, e.key === 'Home' ? 'home' : 'end');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      inputRef.current?.focus();
    }
  }
  function onInputKeyDown(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusables()[0]?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (q && !tooLong) setRetry((r) => r + 1);
    } else if (e.key === 'Escape' && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
    }
  }

  const showState = q ? state.status : 'idle';
  return (
    <div className="flex h-full flex-col" data-testid="search-panel">
      <div className="border-b border-border p-2">
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!e.target.value.trim()) setState({ status: 'idle' });
          }}
          onKeyDown={onInputKeyDown}
          maxLength={MAX_QUERY_CHARS * 2}
          placeholder="Search in files"
          aria-label="Search in files"
          aria-describedby="search-status"
          aria-invalid={tooLong || undefined}
          spellCheck={false}
          autoComplete="off"
          className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm outline-none placeholder:text-subtle focus:border-accent"
        />
        <p id="search-status" className="mt-1.5 min-h-4 text-xs text-muted" role="status" aria-live="polite">
          {tooLong
            ? `Searches are limited to ${MAX_QUERY_CHARS} characters.`
            : showState === 'idle'
              ? 'Searches saved text in this workspace’s files.'
              : showState === 'loading'
                ? 'Searching…'
                : showState === 'ok'
                  ? results.length
                    ? `${matchCount} result${matchCount === 1 ? '' : 's'} in ${results.length} file${results.length === 1 ? '' : 's'}${state.truncated ? ' (more not shown; refine the search)' : ''}`
                    : `No results for “${state.query}”.`
                  : ''}
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" ref={listRef} onKeyDown={onListKeyDown}>
        {showState === 'loading' && !results.length && (
          <div className="flex items-center gap-2 px-3 py-3 text-sm text-muted">
            <Spinner /> Searching…
          </div>
        )}
        {showState === 'unavailable' && <p className="px-3 py-3 text-sm text-muted">Search is turned off on this server.</p>}
        {showState === 'error' && (
          <div className="p-2">
            <ErrorBanner onRetry={() => setRetry((r) => r + 1)}>{state.error}</ErrorBanner>
          </div>
        )}
        {!tooLong && q && results.length > 0 && (
          <ul aria-label="Search results" className="py-1" data-testid="search-results">
            {results.map((r) => (
              <li key={r.fileId}>
                <button
                  type="button"
                  data-search-item
                  data-testid="search-file"
                  onClick={() => onOpenMatch({ fileId: r.fileId, ...r.matches[0] })}
                  className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-sm hover:bg-hover focus:bg-hover focus:outline-none"
                  title={r.path}
                >
                  <IconFile className="shrink-0 text-muted" />
                  <span className="truncate font-medium">{r.path.split('/').pop()}</span>
                  <span className="truncate text-xs text-subtle">{r.path.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : ''}</span>
                  <span className="ml-auto shrink-0 rounded bg-elevated px-1.5 text-xs text-muted" aria-label={`${r.matches.length} matches`}>
                    {r.matches.length}
                  </span>
                </button>
                <ul>
                  {r.matches.map((m) => (
                    <li key={`${m.line}:${m.column}`}>
                      <button
                        type="button"
                        data-search-item
                        data-testid="search-match"
                        onClick={() => onOpenMatch({ fileId: r.fileId, ...m })}
                        aria-label={`${r.path}, line ${m.line}: ${m.preview}`}
                        className="flex w-full gap-2 py-0.5 pl-7 pr-2 text-left font-mono text-xs hover:bg-hover focus:bg-hover focus:outline-none"
                      >
                        <span className="w-8 shrink-0 text-right text-subtle">{m.line}</span>
                        <span className="truncate whitespace-pre text-muted">
                          {m.preview.slice(0, m.previewOffset)}
                          <mark className="rounded-sm bg-accent/30 text-fg">{m.preview.slice(m.previewOffset, m.previewOffset + m.previewLength)}</mark>
                          {m.preview.slice(m.previewOffset + m.previewLength)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
