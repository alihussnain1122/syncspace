import { describe, expect, it } from 'vitest';
import { validateEmail } from '../../src/shared/names.js';

// Q16 (M4 Batch 2): email normalization stays exactly Phase 1's rule — trim
// surrounding whitespace, then String.prototype.toLowerCase(). No Unicode
// normalization (NFC/NFKC), no IDN (punycode) conversion, no provider rules
// (dots, +tags). Changing it would change which existing account an address
// matches. Every comparison of addresses (register, login, add member,
// verification, operator scripts) goes through validateEmail, so these cases
// pin the behavior for all of them.

const norm = (s) => validateEmail(s).value;

describe('email normalization (Q16: the Phase 1 rule, unchanged)', () => {
  it('trims and lowercases', () => {
    expect(norm('  Bob@Example.COM \t')).toBe('bob@example.com');
  });

  it('lowercases non-ASCII letters with JavaScript toLowerCase', () => {
    expect(norm('ÄNNE@Example.com')).toBe('änne@example.com');
    // Turkish dotted capital I lowercases to "i" + U+0307 (combining dot), as in Phase 1.
    expect(norm('İ@example.com')).toBe('i\u0307@example.com');
  });

  it('does not apply Unicode normalization: precomposed and decomposed forms stay different', () => {
    const nfc = norm('jos\u00e9@example.com');
    const nfd = norm('jose\u0301@example.com');
    expect(nfc).toBe('jos\u00e9@example.com');
    expect(nfd).toBe('jose\u0301@example.com');
    expect(nfc).not.toBe(nfd);
    // Nor compatibility normalization (full-width letters stay full-width).
    expect(norm('ＢＯＢ@example.com')).toBe('ｂｏｂ@example.com');
  });

  it('does not convert internationalized domain names', () => {
    expect(norm('a@Bücher.de')).toBe('a@bücher.de');
    expect(norm('a@xn--bcher-kva.de')).toBe('a@xn--bcher-kva.de');
    expect(norm('a@bücher.de')).not.toBe(norm('a@xn--bcher-kva.de'));
  });

  it('keeps provider-specific forms distinct (dots and +tags are not removed)', () => {
    expect(norm('first.last+tag@gmail.com')).toBe('first.last+tag@gmail.com');
    expect(norm('firstlast@gmail.com')).not.toBe(norm('first.last@gmail.com'));
  });

  it('rejects what Phase 1 rejected', () => {
    for (const bad of ['', '   ', 'no-at.example.com', 'a@b', 'a b@example.com', `${'a'.repeat(250)}@example.com`, null, 42]) {
      expect(validateEmail(bad).ok).toBe(false);
    }
  });
});
