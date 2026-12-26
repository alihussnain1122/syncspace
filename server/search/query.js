// Workspace search (M5-T6, architecture §4).
//
// Access is checked by the caller (membership with `files.read` in an active
// workspace). Isolation does not rely on that alone: index entries are filtered
// by the workspace, and every hit is joined to the ACTIVE nodes of that same
// workspace read at query time, so trashed, deleting, purged, moved-away or
// foreign files can never appear, whatever the index contains. Paths come from
// `files`, never from the index, so renames and moves are always current.
import { badRequest, HttpError } from '../lib/errors.js';

export const MAX_QUERY_CHARS = 200;
export const MAX_FILE_RESULTS = 100;
export const MAX_MATCHES_PER_FILE = 20;
export const QUERY_TIME_LIMIT_MS = 2000;
const PREVIEW_CHARS = 160;
const PREVIEW_BEFORE = 50;

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalises the raw `q` parameter: one string, trimmed, 1 to 200 characters, no
 * control characters (a search matches within a line).
 */
export function normalizeQuery(raw) {
  if (raw === undefined) throw badRequest('Enter something to search for.');
  if (typeof raw !== 'string') throw badRequest('The search must be a single text value.');
  if (raw.length > MAX_QUERY_CHARS * 4) throw badRequest(`Searches are limited to ${MAX_QUERY_CHARS} characters.`);
  const q = raw.trim();
  if (!q) throw badRequest('Enter something to search for.');
  if (q.length > MAX_QUERY_CHARS) throw badRequest(`Searches are limited to ${MAX_QUERY_CHARS} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(q)) throw badRequest('Searches cannot contain line breaks or control characters.');
  return q;
}

function preview(line, index, length) {
  let start = 0;
  if (line.length > PREVIEW_CHARS) start = Math.max(0, Math.min(index - PREVIEW_BEFORE, line.length - PREVIEW_CHARS));
  let text = line.slice(start, start + PREVIEW_CHARS);
  let offset = index - start;
  // Leading indentation carries no information in a result list.
  const trimmed = text.replace(/^\s+/, '');
  const cut = Math.min(text.length - trimmed.length, offset);
  text = text.slice(cut).replace(/\s+$/, '');
  offset -= cut;
  return { preview: text, previewOffset: offset, previewLength: Math.min(length, text.length - offset) };
}

/** Line/column matches (1-based, UTF-16 columns as Monaco uses). */
export function findMatches(text, q, max = MAX_MATCHES_PER_FILE) {
  const re = new RegExp(escapeRegex(q), 'giu');
  const matches = [];
  let more = false;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line))) {
      if (matches.length === max) {
        more = true;
        break;
      }
      matches.push({ line: i + 1, column: m.index + 1, length: m[0].length, ...preview(line, m.index, m[0].length) });
    }
    if (more) break;
  }
  return { matches, more };
}

function pathsFor(nodes) {
  const byId = new Map(nodes.map((n) => [n._id.toHexString(), n]));
  const memo = new Map();
  const pathOf = (id, depth = 0) => {
    if (memo.has(id)) return memo.get(id);
    const n = byId.get(id);
    // A missing ancestor means the node is not reachable in the active tree.
    if (!n || depth > 256) return null;
    const parent = n.parentId ? pathOf(n.parentId.toHexString(), depth + 1) : '';
    const p = parent === null ? null : parent ? `${parent}/${n.name}` : n.name;
    memo.set(id, p);
    return p;
  };
  return pathOf;
}

/**
 * Runs a search in one workspace the caller may read.
 * @returns {Promise<{ status: 'ok', query: string, results: object[], truncated: boolean }>}
 */
export async function searchWorkspace(db, workspaceId, q) {
  let entries;
  try {
    entries = await db.searchIndex
      .find({ workspaceId, text: { $regex: escapeRegex(q), $options: 'i' } }, { projection: { _id: 1, text: 1 } })
      .maxTimeMS(QUERY_TIME_LIMIT_MS)
      .limit(MAX_FILE_RESULTS + 1)
      .toArray();
  } catch (err) {
    if (err?.code === 50 || err?.codeName === 'MaxTimeMSExpired') {
      throw new HttpError(503, 'search_timeout', 'The search took too long. Try a longer or more specific search.');
    }
    throw err;
  }
  let truncated = entries.length > MAX_FILE_RESULTS;
  entries = entries.slice(0, MAX_FILE_RESULTS);
  if (!entries.length) return { status: 'ok', query: q, results: [], truncated: false };

  const nodes = await db.files.find({ workspaceId, state: 'active' }, { projection: { _id: 1, name: 1, parentId: 1, type: 1 } }).toArray();
  const active = new Set(nodes.filter((n) => n.type === 'file').map((n) => n._id.toHexString()));
  const pathOf = pathsFor(nodes);
  const results = [];
  for (const e of entries) {
    const id = e._id.toHexString();
    if (!active.has(id)) continue;
    const path = pathOf(id);
    if (!path) continue;
    const { matches, more } = findMatches(e.text, q);
    if (!matches.length) continue;
    if (more) truncated = true;
    results.push({ fileId: id, path, matches });
  }
  results.sort((a, b) => a.path.localeCompare(b.path));
  return { status: 'ok', query: q, results, truncated };
}
