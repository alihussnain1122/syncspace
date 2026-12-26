import { describe, expect, it } from 'vitest';
import { escapeRegex, findMatches, MAX_MATCHES_PER_FILE, MAX_QUERY_CHARS, normalizeQuery } from '../../server/search/query.js';
import { textHash } from '../../server/search/indexer.js';

// M5-T6: query normalisation and match extraction (pure functions).

describe('normalizeQuery', () => {
  it('trims and accepts 1 to 200 characters', () => {
    expect(normalizeQuery('  foo bar  ')).toBe('foo bar');
    expect(normalizeQuery('x'.repeat(MAX_QUERY_CHARS))).toHaveLength(MAX_QUERY_CHARS);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   \t '],
    ['array', ['a', 'b']],
    ['object', { $ne: '' }],
    ['number', 5],
    ['too long', 'x'.repeat(MAX_QUERY_CHARS + 1)],
    ['huge', 'x'.repeat(100_000)],
    ['newline', 'a\nb'],
    ['NUL', 'a\u0000b'],
    ['DEL', 'a\u007fb'],
  ])('rejects %s with a 400', (_, raw) => {
    expect(() => normalizeQuery(raw)).toThrow(expect.objectContaining({ status: 400, code: 'invalid_request' }));
  });
});

describe('escapeRegex', () => {
  it('makes every regex metacharacter literal', () => {
    const q = '.*+?^${}()|[]\\';
    expect(new RegExp(escapeRegex(q)).test(`x${q}y`)).toBe(true);
    expect(new RegExp(escapeRegex('a.c')).test('abc')).toBe(false);
  });
});

describe('findMatches', () => {
  it('reports 1-based lines and UTF-16 columns, case-insensitively, CRLF included', () => {
    const { matches, more } = findMatches('one\r\nTwo two\r\n\u{1F600}two\n', 'TWO');
    expect(more).toBe(false);
    expect(matches.map(({ line, column, length }) => [line, column, length])).toEqual([
      [2, 1, 3],
      [2, 5, 3],
      [3, 3, 3],
    ]);
    expect(matches[0].preview).toBe('Two two');
  });

  it('caps matches per file and flags the rest', () => {
    const { matches, more } = findMatches('a\n'.repeat(MAX_MATCHES_PER_FILE + 1), 'a');
    expect(matches).toHaveLength(MAX_MATCHES_PER_FILE);
    expect(more).toBe(true);
  });

  it('keeps previews short and centred on the match on long lines', () => {
    const line = `${'x'.repeat(5000)}needle${'y'.repeat(5000)}`;
    const [m] = findMatches(line, 'needle').matches;
    expect(m.preview.length).toBeLessThanOrEqual(160);
    expect(m.preview.slice(m.previewOffset, m.previewOffset + m.previewLength)).toBe('needle');
    expect(m.column).toBe(5001);
  });

  it('drops leading indentation from previews and keeps the offset right', () => {
    const [m] = findMatches('        return value;', 'value').matches;
    expect(m.preview).toBe('return value;');
    expect(m.preview.slice(m.previewOffset, m.previewOffset + m.previewLength)).toBe('value');
    expect(m.column).toBe(16);
  });
});

describe('textHash', () => {
  it('is a stable sha-256 of the UTF-8 text', () => {
    expect(textHash('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(textHash('a')).not.toBe(textHash('A'));
  });
});
