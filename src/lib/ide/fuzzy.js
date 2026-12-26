// Fuzzy matching for quick open and the command palette (M5-T1, M5-T2).
//
// A query matches a candidate when its characters appear in order (case-insensitive).
// The score prefers, in this order: matches in the file name over the folder path,
// consecutive characters, characters at word starts (after / . - _ space or a
// lower→upper case change), and shorter candidates. Spaces in the query are
// ignored, so "src app" matches "src/app.js".
//
// Everything runs on the client's own tree: no request, no server data beyond what
// the tree already holds.

const SEPARATORS = new Set(['/', '\\', '.', '-', '_', ' ']);

function isWordStart(text, i) {
  if (i === 0) return true;
  const prev = text[i - 1];
  if (SEPARATORS.has(prev)) return true;
  const c = text[i];
  return prev === prev.toLowerCase() && c !== c.toLowerCase() && c === c.toUpperCase();
}

/**
 * Scores one candidate. Returns null when the query does not match, otherwise
 * { score, positions } with the matched character indexes (for highlighting).
 * `nameStart` is where the file name begins in `text` (0 for plain titles).
 */
export function fuzzyScore(query, text, nameStart = 0) {
  const q = query.replace(/\s+/g, '').toLowerCase();
  if (!q) return { score: 0, positions: [] };
  const lower = text.toLowerCase();
  // Quick reject: every query character must occur, in order.
  let probe = 0;
  for (let i = 0; i < lower.length && probe < q.length; i++) if (lower[i] === q[probe]) probe++;
  if (probe < q.length) return null;

  // Greedy from the right inside the name first: prefer a match that ends in the
  // file name, then walk left. Then a second, left-to-right pass; keep the better.
  const best = [bestPass(q, text, lower, nameStart, true), bestPass(q, text, lower, nameStart, false)].filter(Boolean);
  if (!best.length) return null;
  return best.reduce((a, b) => (b.score > a.score ? b : a));
}

function bestPass(q, text, lower, nameStart, preferName) {
  const positions = [];
  if (preferName) {
    // Right to left, so the tail of the query lands in the file name when it can.
    let qi = q.length - 1;
    for (let i = lower.length - 1; i >= 0 && qi >= 0; i--) {
      if (lower[i] === q[qi]) {
        positions.push(i);
        qi--;
      }
    }
    if (qi >= 0) return null;
    positions.reverse();
  } else {
    let qi = 0;
    for (let i = 0; i < lower.length && qi < q.length; i++) {
      if (lower[i] === q[qi]) {
        positions.push(i);
        qi++;
      }
    }
    if (qi < q.length) return null;
  }
  let score = 0;
  for (let k = 0; k < positions.length; k++) {
    const p = positions[k];
    score += 1;
    if (p >= nameStart) score += 2;
    if (isWordStart(text, p)) score += 3;
    if (k > 0 && positions[k - 1] === p - 1) score += 4;
  }
  if (positions[0] === nameStart) score += 3;
  score -= text.length * 0.01;
  return { score, positions };
}

/**
 * Ranks items by fuzzy score. `key(item)` returns { text, nameStart }.
 * Stable for equal scores (keeps the input order). Returns at most `limit` results.
 */
export function fuzzyFilter(items, query, key, limit = 50) {
  if (!query.trim()) return items.slice(0, limit === Infinity ? items.length : limit).map((item) => ({ item, score: 0, positions: [] }));
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const { text, nameStart = 0 } = key(items[i]);
    const m = fuzzyScore(query, text, nameStart);
    if (m) out.push({ item: items[i], score: m.score, positions: m.positions, i });
  }
  out.sort((a, b) => b.score - a.score || a.i - b.i);
  return out.slice(0, limit).map(({ item, score, positions }) => ({ item, score, positions }));
}

/**
 * Every file of the tree with its path, computed once per tree (parents are
 * looked up through a map, so this is linear in the number of nodes).
 */
export function filePaths(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const memo = new Map();
  const pathFor = (node, depth = 0) => {
    if (memo.has(node.id)) return memo.get(node.id);
    const parent = node.parentId ? byId.get(node.parentId) : null;
    const p = parent && depth < 200 ? `${pathFor(parent, depth + 1)}/${node.name}` : node.name;
    memo.set(node.id, p);
    return p;
  };
  return nodes
    .filter((n) => n.type === 'file')
    .map((n) => {
      const path = pathFor(n);
      return { node: n, path, nameStart: path.length - n.name.length };
    });
}
