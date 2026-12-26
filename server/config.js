import { existsSync } from 'node:fs';
import { LOG_LEVELS } from './lib/logger.js';
import { DEFAULT_MAX_FILE_STATE_BYTES, DEFAULT_MAX_FILE_TEXT_CHARS } from '../src/shared/limits.js';

export const MAIL_TRANSPORTS = ['none', 'smtp', 'dev-outbox'];

// Loads .env (if present) and validates configuration once at startup.
// Throws with a clear message instead of starting with unsafe defaults.

export function loadConfig(env = process.env, { loadDotEnv = true } = {}) {
  if (loadDotEnv && existsSync('.env') && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile('.env');
  }
  const production = env.NODE_ENV === 'production';
  const errors = [];

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) errors.push('PORT must be a valid port number.');

  const mongoUri = env.MONGODB_URI || (production ? '' : 'mongodb://127.0.0.1:27017/syncspace?replicaSet=rs0');
  if (!mongoUri) errors.push('MONGODB_URI is required in production.');
  if (mongoUri && !/^mongodb(\+srv)?:\/\//.test(mongoUri)) errors.push('MONGODB_URI must start with mongodb:// or mongodb+srv://');

  const appOrigin = (env.APP_ORIGIN || (production ? '' : `http://localhost:${port}`)).replace(/\/$/, '');
  if (!appOrigin) errors.push('APP_ORIGIN is required in production (e.g. https://syncspace.example.com).');
  let allowedOrigins = [];
  try {
    if (appOrigin) {
      const u = new URL(appOrigin);
      allowedOrigins = [u.origin];
      // In development, accept 127.0.0.1 and localhost interchangeably.
      if (!production && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
        allowedOrigins.push(`${u.protocol}//localhost:${u.port || port}`, `${u.protocol}//127.0.0.1:${u.port || port}`);
      }
    }
  } catch {
    errors.push('APP_ORIGIN must be a valid URL.');
  }

  const sessionTtlDays = Number(env.SESSION_TTL_DAYS || 7);
  if (!(sessionTtlDays > 0 && sessionTtlDays <= 90)) errors.push('SESSION_TTL_DAYS must be between 1 and 90.');

  const cookieSecure = env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : production;
  if (production && !cookieSecure) errors.push('COOKIE_SECURE must not be false in production.');

  // Open self-registration is a development convenience: on by default in
  // development, off by default in production unless explicitly enabled.
  const registrationSetting = env.ALLOW_REGISTRATION;
  if (registrationSetting !== undefined && registrationSetting !== 'true' && registrationSetting !== 'false') {
    errors.push('ALLOW_REGISTRATION must be "true" or "false".');
  }
  const allowRegistration = registrationSetting === undefined ? !production : registrationSetting === 'true';

  const proxySetting = env.TRUST_PROXY;
  if (proxySetting !== undefined && proxySetting !== 'true' && proxySetting !== 'false') {
    errors.push('TRUST_PROXY must be "true" or "false".');
  }
  const trustProxy = proxySetting === 'true';

  const metricsToken = env.METRICS_TOKEN || '';
  if (metricsToken && metricsToken.length < 16) errors.push('METRICS_TOKEN must be at least 16 characters (or unset to disable /api/metrics).');

  const logLevel = env.LOG_LEVEL || 'info';
  if (!LOG_LEVELS.includes(logLevel)) errors.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}.`);

  // Document size limits (D2-5). The state limit must stay well below MongoDB's
  // 16 MiB document size: compaction writes the whole state as one document.
  const maxFileTextChars = Number(env.MAX_FILE_TEXT_CHARS || DEFAULT_MAX_FILE_TEXT_CHARS);
  if (!(Number.isInteger(maxFileTextChars) && maxFileTextChars > 0)) errors.push('MAX_FILE_TEXT_CHARS must be a positive integer.');
  const maxFileStateBytes = Number(env.MAX_FILE_STATE_BYTES || DEFAULT_MAX_FILE_STATE_BYTES);
  if (!(Number.isInteger(maxFileStateBytes) && maxFileStateBytes > 0 && maxFileStateBytes <= 12 * 1024 * 1024)) {
    errors.push('MAX_FILE_STATE_BYTES must be a positive integer of at most 12582912 (12 MiB).');
  }

  // Mail transport (architecture §5.4, M4-T11). `none` (default): the server
  // sends no mail; addresses are verified by an operator (scripts/verify-email.js).
  // `smtp`: any SMTP server, through nodemailer (Q14). `dev-outbox`: messages are
  // written to files for local testing, and refused in production.
  const mailTransport = env.MAIL_TRANSPORT || 'none';
  if (!MAIL_TRANSPORTS.includes(mailTransport)) errors.push(`MAIL_TRANSPORT must be one of: ${MAIL_TRANSPORTS.join(', ')}.`);
  if (production && mailTransport === 'dev-outbox') {
    errors.push('MAIL_TRANSPORT=dev-outbox is for development only and is refused in production. Use smtp or none.');
  }
  const smtpUrl = env.SMTP_URL || '';
  if (mailTransport === 'smtp') {
    // Never echo the URL in errors: it can contain the SMTP password.
    let parsed = null;
    try {
      parsed = new URL(smtpUrl);
    } catch {
      /* reported below */
    }
    if (!parsed || (parsed.protocol !== 'smtp:' && parsed.protocol !== 'smtps:') || !parsed.hostname) {
      errors.push('SMTP_URL is required for MAIL_TRANSPORT=smtp and must look like smtp://user:pass@host:587 or smtps://user:pass@host:465.');
    }
  }
  const mailFrom = env.MAIL_FROM || (mailTransport === 'dev-outbox' ? 'SyncSpace <no-reply@localhost>' : '');
  if (mailTransport === 'smtp' && !mailFrom) errors.push('MAIL_FROM is required for MAIL_TRANSPORT=smtp (e.g. "SyncSpace <no-reply@example.com>").');
  if (mailFrom && (mailFrom.length > 200 || /[\r\n]/.test(mailFrom) || !/@/.test(mailFrom))) errors.push('MAIL_FROM must be one email address, optionally with a display name.');

  // Workspace search (M5, architecture §4). `off` stops index writes and the API
  // answers { status: 'unavailable' }; nothing else changes.
  const searchIndexSetting = env.SEARCH_INDEX || 'on';
  if (!['on', 'off'].includes(searchIndexSetting)) errors.push('SEARCH_INDEX must be on or off.');

  if (errors.length) {
    const err = new Error(`Invalid configuration:\n - ${errors.join('\n - ')}`);
    err.code = 'CONFIG_INVALID';
    throw err;
  }

  return {
    production,
    port,
    host: env.HOST || (production ? '0.0.0.0' : 'localhost'),
    mongoUri,
    appOrigin,
    allowedOrigins: [...new Set(allowedOrigins)],
    sessionTtlMs: sessionTtlDays * 24 * 60 * 60 * 1000,
    cookieSecure,
    cookieName: cookieSecure ? '__Host-ss_session' : 'ss_session',
    allowRegistration,
    logLevel,
    trustProxy,
    metricsToken,
    maxFileTextChars,
    maxFileStateBytes,
    // Where scripts/backup.js writes dumps and large orphan reports go (§2.5, §9.6).
    backupDir: env.BACKUP_DIR || 'backups',
    mailTransport,
    smtpUrl,
    mailFrom,
    devOutboxDir: env.DEV_OUTBOX_DIR || '.dev-outbox',
    searchIndex: searchIndexSetting === 'on',
    searchVerifyIntervalMs: 30 * 60 * 1000,
  };
}
