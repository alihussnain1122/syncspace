import { describe, expect, it } from 'vitest';
import { filePaths, fuzzyFilter, fuzzyScore } from '../../src/lib/ide/fuzzy.js';

// M5-T1: fuzzy matching for quick open (and the command palette).

const key = (e) => ({ text: e.path, nameStart: e.nameStart });
const names = (results) => results.map((r) => r.item.path);

/** A deterministic 2,000-node tree: 200 folders (nested up to 4 deep) and 1,800 files. */
function bigTree() {
  const nodes = [];
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const words = ['src', 'lib', 'components', 'utils', 'server', 'client', 'tests', 'docs', 'config', 'api', 'models', 'views'];
  for (let i = 0; i < 200; i++) {
    const parent = i < 12 ? null : nodes[rnd(Math.min(i, 120))].id;
    nodes.push({ id: `d${i}`, parentId: parent, name: `${words[i % words.length]}${i}`, type: 'folder' });
  }
  const exts = ['js', 'jsx', 'md', 'json', 'css', 'test.js'];
  for (let i = 0; i < 1800; i++) {
    nodes.push({ id: `f${i}`, parentId: rnd(5) === 0 ? null : `d${rnd(200)}`, name: `${words[rnd(words.length)]}File${i}.${exts[i % exts.length]}`, type: 'file' });
  }
  return nodes;
}

describe('fuzzy matching (M5-T1)', () => {
  it('matches characters in order, case-insensitively, ignoring spaces', () => {
    expect(fuzzyScore('apjs', 'src/app.js', 4)).not.toBeNull();
    expect(fuzzyScore('APP', 'src/app.js', 4)).not.toBeNull();
    expect(fuzzyScore('src app', 'src/app.js', 4)).not.toBeNull();
    expect(fuzzyScore('jsapp', 'src/app.js', 4)).toBeNull();
    expect(fuzzyScore('zzz', 'src/app.js', 4)).toBeNull();
    expect(fuzzyScore('', 'anything')).toEqual({ score: 0, positions: [] });
  });

  it('ranks file-name matches, consecutive runs and word starts above scattered path matches', () => {
    const entries = filePaths([
      { id: 'a', parentId: null, name: 'apps', type: 'folder' },
      { id: 'b', parentId: 'a', name: 'readme.md', type: 'file' },
      { id: 'c', parentId: null, name: 'app.js', type: 'file' },
      { id: 'd', parentId: null, name: 'a_p_p.txt', type: 'file' },
      { id: 'e', parentId: null, name: 'MainAppPanel.jsx', type: 'file' },
    ]);
    const ranked = names(fuzzyFilter(entries, 'app', key));
    expect(ranked[0]).toBe('app.js');
    expect(ranked.indexOf('app.js')).toBeLessThan(ranked.indexOf('apps/readme.md'));
    expect(ranked).toContain('MainAppPanel.jsx');
    // Positions point at the matched characters (for highlighting).
    const top = fuzzyFilter(entries, 'app', key)[0];
    expect(top.positions.map((p) => top.item.path[p]).join('')).toBe('app');
  });

  it('builds full paths for files only, through any depth, and keeps the input order on ties', () => {
    const entries = filePaths([
      { id: 'r', parentId: null, name: 'root', type: 'folder' },
      { id: 's', parentId: 'r', name: 'sub', type: 'folder' },
      { id: 'f', parentId: 's', name: 'x.js', type: 'file' },
      { id: 'g', parentId: null, name: 'y.js', type: 'file' },
    ]);
    expect(entries.map((e) => [e.path, e.path.slice(e.nameStart)])).toEqual([
      ['root/sub/x.js', 'x.js'],
      ['y.js', 'y.js'],
    ]);
    expect(names(fuzzyFilter(entries, '', key))).toEqual(['root/sub/x.js', 'y.js']);
  });

  it('caps the result list', () => {
    const entries = filePaths(bigTree());
    expect(fuzzyFilter(entries, 'f', key, 50)).toHaveLength(50);
  });

  it('benchmark: building paths and filtering 2,000 nodes takes under 50 ms (median of 15 runs)', () => {
    const nodes = bigTree();
    expect(nodes).toHaveLength(2000);
    const queries = ['srcfile', 'cmp test', 'u', 'apiFile12.js', 'docs/config', 'zzzz-no-match'];
    // Warm up the JIT first, as a real session would be.
    for (let i = 0; i < 3; i++) for (const q of queries) fuzzyFilter(filePaths(nodes), q, key);
    const times = [];
    for (let run = 0; run < 15; run++) {
      const q = queries[run % queries.length];
      const t0 = performance.now();
      const entries = filePaths(nodes);
      fuzzyFilter(entries, q, key);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[7];
    expect(median).toBeLessThan(50);
  });
});
