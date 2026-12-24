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
