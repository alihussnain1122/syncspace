'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, safeNextPath } from '../lib/api';
import { Button, ErrorBanner, Logo, TextField } from './ui/primitives';

export default function AuthForm({ mode }) {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNextPath(params.get('next'));
  const isRegister = mode === 'register';
  const [values, setValues] = useState({ name: '', email: '', password: '' });
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  // null while loading. The server enforces this setting; the UI only reflects it.
  const [registrationEnabled, setRegistrationEnabled] = useState(null);

  useEffect(() => {
    let active = true;
    api('/api/auth/config')
      .then((c) => active && setRegistrationEnabled(c.registrationEnabled === true))
      // If the setting can't be read, show the form; the server still decides.
      .catch(() => active && setRegistrationEnabled(true));
    return () => {
      active = false;
    };
  }, []);
  const registrationClosed = registrationEnabled === false;

  const set = (k) => (e) => setValues((v) => ({ ...v, [k]: e.target.value }));

  async function onSubmit(e) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    setSubmitting(true);
    try {
      const body = isRegister ? values : { email: values.email, password: values.password };
      await api(isRegister ? '/api/auth/register' : '/api/auth/login', { method: 'POST', body });
      router.replace(next);
    } catch (err) {
      const field = err.details?.field;
      if (field) setFieldErrors({ [field]: err.message });
      else setError(err.message);
      setSubmitting(false);
    }
  }

  const otherHref = `${isRegister ? '/login' : '/register'}${next !== '/' ? `?next=${encodeURIComponent(next)}` : ''}`;

  return (
    <main className="flex h-full items-center justify-center overflow-auto p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex justify-center">
          <Logo className="text-lg" />
        </div>
        <div className="rounded-lg border border-border bg-panel p-6">
          <h1 className="text-base font-semibold">{isRegister ? 'Create your account' : 'Sign in'}</h1>
          <p className="mt-1 text-sm text-muted">
            {isRegister ? 'Local development account for SyncSpace.' : 'Welcome back. Sign in to open your workspaces.'}
          </p>
          {isRegister && registrationClosed ? (
            <p role="status" className="mt-5 rounded-md border border-border bg-bg/40 p-3 text-sm text-muted" data-testid="registration-disabled">
              Registration is disabled on this server. If you already have an account, sign in.
            </p>
          ) : (
          <form className="mt-5 flex flex-col gap-4" onSubmit={onSubmit} noValidate>
            {error && <ErrorBanner>{error}</ErrorBanner>}
            {isRegister && (
              <TextField
                label="Display name"
                name="name"
                autoComplete="name"
                required
                maxLength={60}
                value={values.name}
                onChange={set('name')}
                error={fieldErrors.name}
                hint="Shown to collaborators next to your cursor."
              />
            )}
            <TextField
              label="Email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={values.email}
              onChange={set('email')}
              error={fieldErrors.email}
            />
            <TextField
              label="Password"
              name="password"
              type="password"
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              required
              minLength={isRegister ? 8 : undefined}
              value={values.password}
              onChange={set('password')}
              error={fieldErrors.password}
              hint={isRegister ? 'At least 8 characters.' : undefined}
            />
            <Button type="submit" variant="primary" loading={submitting} className="mt-1 w-full">
              {isRegister ? 'Create account' : 'Sign in'}
            </Button>
          </form>
          )}
        </div>
        {(isRegister || registrationEnabled) && (
          <p className="mt-4 text-center text-sm text-muted">
            {isRegister ? 'Already have an account? ' : 'New to SyncSpace? '}
            <Link href={otherHref} className="font-medium text-accent hover:underline">
              {isRegister ? 'Sign in' : 'Create an account'}
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}
