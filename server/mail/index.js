import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { HttpError } from '../lib/errors.js';
import { defaultLogger } from '../lib/logger.js';

// Mail transport (architecture §5.4, roadmap M4-T11). One interface for the
// rest of the server: `send({ to, subject, text })`.
//
//   none        no mail; `available` is false and send() throws `mail_unavailable`
//   smtp        any SMTP server through nodemailer (decision Q14)
//   dev-outbox  each message becomes a file under DEV_OUTBOX_DIR (development
//               only; startup refuses it in production, see config.js)
//
// Logging: only the transport, an outcome and error codes. Never the recipient,
// the subject, the body (which carries verification links), or SMTP_URL.

export const MAIL_UNAVAILABLE_MESSAGE = "This server can't send email. Ask an administrator to verify your address.";

export class MailUnavailableError extends HttpError {
  constructor() {
    super(503, 'mail_unavailable', MAIL_UNAVAILABLE_MESSAGE);
  }
}

export class MailSendError extends HttpError {
  constructor() {
    super(503, 'mail_failed', "We couldn't send the email right now. Try again in a few minutes.");
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * nodemailer options for SMTP_URL. `smtps://` is TLS from the start. For
 * `smtp://` in production, STARTTLS is required unless the server is on this
 * machine (a local relay or a test sink), so credentials and links never cross
 * the network in clear text.
 */
export function smtpOptions(smtpUrl, { production }) {
  const u = new URL(smtpUrl);
  const loopback = LOOPBACK.has(u.hostname);
  return {
    url: smtpUrl,
    requireTLS: production && u.protocol === 'smtp:' && !loopback,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    logger: false,
    debug: false,
  };
}

/** Error details that are safe to log: codes only (messages can quote addresses). */
function errorCodes(err) {
  return {
    code: typeof err?.code === 'string' ? err.code : undefined,
    responseCode: Number.isInteger(err?.responseCode) ? err.responseCode : undefined,
  };
}

export function createMailer({ config, logger = defaultLogger, createTransport = nodemailer.createTransport }) {
  const kind = config.mailTransport || 'none';

  if (kind === 'smtp') {
    const transporter = createTransport(smtpOptions(config.smtpUrl, { production: config.production }));
    return {
      kind,
      available: true,
      async send({ to, subject, text }) {
        try {
          await transporter.sendMail({ from: config.mailFrom, to, subject, text });
          logger.info?.('mail.sent', 'Mail sent', { transport: kind });
        } catch (err) {
          logger.warn?.('mail.send_failed', 'Mail could not be sent', { transport: kind, ...errorCodes(err) });
          throw new MailSendError();
        }
      },
      close: () => transporter.close?.(),
    };
  }

  if (kind === 'dev-outbox') {
    const dir = config.devOutboxDir || '.dev-outbox';
    return {
      kind,
      available: true,
      async send({ to, subject, text }) {
        const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.eml`;
        const file = path.join(dir, name);
        const message = [`From: ${config.mailFrom}`, `To: ${to}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`, '', text, ''].join('\r\n');
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(file, message, { mode: 0o600 });
        } catch (err) {
          logger.warn?.('mail.send_failed', 'Mail could not be written to the dev outbox', { transport: kind, ...errorCodes(err) });
          throw new MailSendError();
        }
        logger.info?.('mail.sent', 'Mail written to the dev outbox', { transport: kind, file: name });
      },
      close() {},
    };
  }

  return {
    kind: 'none',
    available: false,
    async send() {
      throw new MailUnavailableError();
    },
    close() {},
  };
}
