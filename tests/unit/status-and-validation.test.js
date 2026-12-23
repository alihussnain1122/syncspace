import { describe, expect, it } from 'vitest';
import { deriveStatus } from '../../src/lib/collab/status.js';
import { validateEmail, validateNodeName, validatePassword, validateWorkspaceName } from '../../src/shared/names.js';
import { languageForFile } from '../../src/shared/languages.js';
import { colorForUser } from '../../src/shared/colors.js';
import { safeNextPath } from '../../src/lib/api.js';

const base = {
  online: true,
  connected: false,
  everConnected: false,
  synced: false,
  unsaved: false,
  persistError: false,
  serviceIssue: null,
  fatal: null,
};

describe('deriveStatus', () => {
  const kind = (patch) => deriveStatus({ ...base, ...patch }).kind;
  it('maps connection lifecycle to honest states', () => {
    expect(kind({})).toBe('connecting');
    expect(kind({ connected: true, everConnected: true })).toBe('syncing');
    expect(kind({ connected: true, everConnected: true, synced: true, unsaved: true })).toBe('saving');
    expect(kind({ connected: true, everConnected: true, synced: true })).toBe('saved');
    expect(kind({ everConnected: true })).toBe('reconnecting');
    expect(kind({ online: false, everConnected: true })).toBe('offline');
  });
  it('never reports saved while the server says persistence is failing', () => {
    expect(kind({ connected: true, everConnected: true, synced: true, persistError: true })).toBe('error');
  });
  it('reports fatal errors and service outages as errors', () => {
    expect(kind({ fatal: { label: 'No access', message: 'x' } })).toBe('error');
    expect(kind({ serviceIssue: 'The database is unavailable.' })).toBe('error');
  });
  it('mentions retained unsaved changes while offline', () => {
    expect(deriveStatus({ ...base, online: false, unsaved: true }).detail).toMatch(/unsaved changes/);
  });
});

describe('input validation', () => {
  it('rejects path traversal and separators in file names', () => {
    for (const bad of ['..', '.', '../etc/passwd', 'a/b', 'a\\b', 'con', 'NUL.txt', 'x\u0000y', '', '   ', 'trailing.', 'a'.repeat(121)]) {
      expect(validateNodeName(bad).ok, bad).toBe(false);
    }
  });
  it('accepts normal file names and trims whitespace', () => {
    expect(validateNodeName('  index.js ')).toEqual({ ok: true, value: 'index.js' });
    expect(validateNodeName('.env').ok).toBe(true);
    expect(validateNodeName('my file (1).md').ok).toBe(true);
  });
  it('validates emails, passwords and workspace names', () => {
    expect(validateEmail('A@Example.com')).toEqual({ ok: true, value: 'a@example.com' });
    expect(validateEmail('nope').ok).toBe(false);
    expect(validatePassword('short').ok).toBe(false);
    expect(validatePassword('long enough').ok).toBe(true);
    expect(validateWorkspaceName('  My   Project ')).toEqual({ ok: true, value: 'My Project' });
    expect(validateWorkspaceName({}).ok).toBe(false);
  });
  it('only allows same-site redirect targets after login', () => {
    expect(safeNextPath('/w/abc')).toBe('/w/abc');
    expect(safeNextPath('//evil.com')).toBe('/');
    expect(safeNextPath('https://evil.com')).toBe('/');
    expect(safeNextPath('/\\evil.com')).toBe('/');
  });
});

describe('language detection and colors', () => {
  it('detects languages from extensions', () => {
    expect(languageForFile('app.js')).toBe('javascript');
    expect(languageForFile('main.PY')).toBe('python');
    expect(languageForFile('Dockerfile')).toBe('dockerfile');
    expect(languageForFile('notes')).toBe('plaintext');
    expect(languageForFile('archive.unknown')).toBe('plaintext');
  });
  it('assigns a stable color per user id', () => {
    expect(colorForUser('abc')).toBe(colorForUser('abc'));
    expect(colorForUser('abc')).toMatch(/^#[0-9a-f]{6}$/);
  });
});
