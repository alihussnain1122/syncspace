import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../server/config.js';

// Registration defaults: open in development, closed in production unless an
// operator explicitly enables it. The server enforces the resulting flag (see
// tests/integration/api.test.js "registration policy").

const production = { NODE_ENV: 'production', MONGODB_URI: 'mongodb://db.internal:27017/syncspace', APP_ORIGIN: 'https://syncspace.example.com' };
const load = (env) => loadConfig(env, { loadDotEnv: false });

describe('registration configuration', () => {
  it('is enabled by default in development', () => {
    expect(load({ NODE_ENV: 'development' }).allowRegistration).toBe(true);
    expect(load({}).allowRegistration).toBe(true);
  });

  it('is disabled by default in production', () => {
    expect(load(production).allowRegistration).toBe(false);
  });

  it('can be enabled explicitly in production with ALLOW_REGISTRATION=true', () => {
    expect(load({ ...production, ALLOW_REGISTRATION: 'true' }).allowRegistration).toBe(true);
  });

  it('can be disabled explicitly in development', () => {
    expect(load({ NODE_ENV: 'development', ALLOW_REGISTRATION: 'false' }).allowRegistration).toBe(false);
  });

  it('rejects values other than "true" and "false" instead of guessing', () => {
    for (const value of ['1', 'yes', 'TRUE', '']) {
      expect(() => load({ ...production, ALLOW_REGISTRATION: value })).toThrow(/ALLOW_REGISTRATION must be "true" or "false"/);
    }
  });
});

describe('log level configuration', () => {
  it('defaults to info', () => {
    expect(load({}).logLevel).toBe('info');
    expect(load(production).logLevel).toBe('info');
  });

  it('accepts debug, info, warn and error', () => {
    for (const value of ['debug', 'info', 'warn', 'error']) expect(load({ LOG_LEVEL: value }).logLevel).toBe(value);
  });

  it('rejects unknown levels instead of guessing', () => {
    for (const value of ['verbose', 'INFO', 'trace']) {
      expect(() => load({ LOG_LEVEL: value })).toThrow(/LOG_LEVEL must be one of: debug, info, warn, error/);
    }
  });
});

describe('trust proxy configuration', () => {
  it('defaults to false and accepts only "true" or "false"', () => {
    expect(load({}).trustProxy).toBe(false);
    expect(load({ TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(load({ TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(() => load({ TRUST_PROXY: '1' })).toThrow(/TRUST_PROXY must be "true" or "false"/);
  });
});

describe('metrics token configuration', () => {
  it('is disabled by default and requires at least 16 characters when set', () => {
    expect(load({}).metricsToken).toBe('');
    expect(load({ METRICS_TOKEN: 'x'.repeat(16) }).metricsToken).toBe('x'.repeat(16));
    expect(() => load({ METRICS_TOKEN: 'short' })).toThrow(/METRICS_TOKEN must be at least 16 characters/);
  });
});

describe('document size limits (M2-T3)', () => {
  const load = (env) => loadConfig({ MONGODB_URI: 'mongodb://127.0.0.1:27017/x?replicaSet=rs0', ...env }, { loadDotEnv: false });
  it('defaults to 1,000,000 characters and 8 MiB', () => {
    const c = load({});
    expect(c.maxFileTextChars).toBe(1_000_000);
    expect(c.maxFileStateBytes).toBe(8 * 1024 * 1024);
  });
  it('accepts overrides and rejects invalid or unsafe values', () => {
    expect(load({ MAX_FILE_TEXT_CHARS: '5000', MAX_FILE_STATE_BYTES: '65536' })).toMatchObject({ maxFileTextChars: 5000, maxFileStateBytes: 65536 });
    expect(() => load({ MAX_FILE_TEXT_CHARS: '0' })).toThrow(/MAX_FILE_TEXT_CHARS/);
    expect(() => load({ MAX_FILE_TEXT_CHARS: '1.5' })).toThrow(/MAX_FILE_TEXT_CHARS/);
    expect(() => load({ MAX_FILE_STATE_BYTES: 'big' })).toThrow(/MAX_FILE_STATE_BYTES/);
    // Must leave room under MongoDB's 16 MiB document limit for the compacted state.
    expect(() => load({ MAX_FILE_STATE_BYTES: String(16 * 1024 * 1024) })).toThrow(/12 MiB/);
  });
});
