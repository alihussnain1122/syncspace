'use client';

import { forwardRef, useEffect, useId, useRef } from 'react';
import { initialsFor } from '../../shared/colors.js';

export function cx(...parts) {
  return parts.filter(Boolean).join(' ');
}

const BUTTON_VARIANTS = {
  primary: 'bg-accent-strong text-white hover:bg-accent disabled:bg-accent-strong/50',
  secondary: 'bg-elevated text-fg border border-border hover:bg-hover hover:border-border-strong',
  ghost: 'text-muted hover:text-fg hover:bg-hover',
  danger: 'bg-danger/90 text-white hover:bg-danger',
};

export const Button = forwardRef(function Button(
  { variant = 'secondary', size = 'md', className, loading, disabled, children, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors duration-100 disabled:cursor-not-allowed disabled:opacity-60',
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-9 px-3.5 text-sm',
        BUTTON_VARIANTS[variant],
        className,
      )}
      {...rest}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  );
});

export function IconButton({ label, className, children, ...rest }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        'inline-flex h-7 w-7 items-center justify-center rounded text-muted transition-colors duration-100 hover:bg-hover hover:text-fg disabled:opacity-40',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Spinner({ className }) {
  return (
    <svg className={cx('animate-spin text-current', className || 'h-4 w-4')} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export const TextField = forwardRef(function TextField({ label, error, hint, className, id, ...rest }, ref) {
  const autoId = useId();
  const inputId = id || autoId;
  const errId = `${inputId}-err`;
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      {label && (
        <label htmlFor={inputId} className="text-xs font-medium text-muted">
          {label}
        </label>
      )}
      <input
        ref={ref}
        id={inputId}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errId : undefined}
        className={cx(
          'h-9 rounded-md border bg-bg px-3 text-sm text-fg placeholder:text-subtle transition-colors duration-100 focus:outline-none focus:ring-2 focus:ring-accent/50',
          error ? 'border-danger/70' : 'border-border focus:border-accent/60',
        )}
        {...rest}
      />
      {error ? (
        <p id={errId} className="text-xs text-danger">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-subtle">{hint}</p>
      ) : null}
    </div>
  );
});

export function Avatar({ name, color, size = 24, ring, title }) {
  return (
    <span
      title={title ?? name}
      className={cx('inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-[#111]', ring && 'ring-2 ring-panel')}
      style={{ width: size, height: size, background: color, fontSize: Math.max(9, Math.round(size * 0.42)) }}
    >
      {initialsFor(name)}
    </span>
  );
}

export function Logo({ className, wordmarkClassName }) {
  return (
    <span className={cx('inline-flex items-center gap-2 font-semibold tracking-tight text-fg', className)}>
      <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="5" fill="#23252b" stroke="#3a3d45" />
        <path d="M8 8.5h6.5a2 2 0 0 1 0 4H9.5a2 2 0 0 0 0 4H16" stroke="#6ea8fe" strokeWidth="2" fill="none" strokeLinecap="round" />
      </svg>
      <span className={wordmarkClassName}>SyncSpace</span>
    </span>
  );
}

/**
 * Accessible modal dialog built on the native <dialog> element: focus is
 * trapped by the browser, Esc closes, focus returns to the opener.
 */
export function Dialog({ open, onClose, title, description, children, footer, initialFocusRef }) {
  const ref = useRef(null);
  const titleId = useId();
  const descId = useId();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal?.();
      if (!el.showModal) el.setAttribute('open', '');
      initialFocusRef?.current?.focus();
    } else if (!open && el.open) {
      el.close?.();
      if (!el.close) el.removeAttribute('open');
    }
  }, [open, initialFocusRef]);
  if (!open) return null;
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[min(440px,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-black/60"
    >
      <div className="p-5">
        <h2 id={titleId} className="text-base font-semibold">
          {title}
        </h2>
        {description && (
          <p id={descId} className="mt-1.5 text-sm text-muted">
            {description}
          </p>
        )}
        {children && <div className="mt-4">{children}</div>}
      </div>
      {footer && <div className="flex justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
    </dialog>
  );
}

export function ErrorBanner({ children, onRetry, className }) {
  return (
    <div role="alert" className={cx('flex items-start gap-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2.5 text-sm text-fg', className)}>
      <span className="mt-0.5 h-2 w-2 shrink-0 rounded-full bg-danger" aria-hidden="true" />
      <div className="flex-1">{children}</div>
      {onRetry && (
        <button type="button" onClick={onRetry} className="text-sm font-medium text-accent hover:underline">
          Retry
        </button>
      )}
    </div>
  );
}

export function FullPageMessage({ title, children, action }) {
  return (
    <main className="flex h-full items-center justify-center p-6">
      <div className="max-w-md text-center">
        <h1 className="text-lg font-semibold">{title}</h1>
        {children && <div className="mt-2 text-sm text-muted">{children}</div>}
        {action && <div className="mt-5 flex justify-center gap-2">{action}</div>}
      </div>
    </main>
  );
}

export function FullPageLoading({ label = 'Loading…' }) {
  return (
    <main className="flex h-full items-center justify-center text-muted" role="status" aria-live="polite">
      <Spinner className="mr-2 h-4 w-4" />
      <span className="text-sm">{label}</span>
    </main>
  );
}
