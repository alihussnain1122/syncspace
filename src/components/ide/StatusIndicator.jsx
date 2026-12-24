'use client';

import { cx, Spinner } from '../ui/primitives';

const DOT = {
  saved: 'bg-ok',
  saving: 'bg-warn',
  syncing: 'bg-accent',
  connecting: 'bg-accent',
  reconnecting: 'bg-warn',
  offline: 'bg-subtle',
  error: 'bg-danger',
  idle: 'bg-subtle',
};

const BUSY = new Set(['connecting', 'syncing', 'reconnecting', 'saving']);

/**
 * Compact connection/save indicator. Announces changes politely to screen readers.
 * With `compact`, only the dot is visible below the sm breakpoint; the label
 * stays available to screen readers and in the tooltip.
 */
export function StatusIndicator({ status, className, showDetail = false, compact = false }) {
  if (!status || !status.label) return null;
  return (
    <span
      className={cx('inline-flex items-center gap-1.5 text-xs', status.kind === 'error' ? 'text-danger' : 'text-muted', className)}
      title={status.detail}
      role="status"
      aria-live="polite"
      data-testid="status-indicator"
      data-status={status.kind}
    >
      {BUSY.has(status.kind) && status.kind !== 'saving' ? (
        <Spinner className="h-3 w-3" />
      ) : (
        <span className={cx('h-2 w-2 rounded-full', DOT[status.kind] || 'bg-subtle')} aria-hidden="true" />
      )}
      <span className={compact ? 'sr-only sm:not-sr-only' : undefined}>{status.label}</span>
      {showDetail && status.detail && <span className="hidden text-subtle lg:inline">— {status.detail}</span>}
    </span>
  );
}
