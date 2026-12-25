// TEMPORARY: verifies CI fails on a failing test (M1-T1 acceptance). Never merge.
import { describe, it, expect } from 'vitest';

describe('CI failure detection', () => {
  it('fails on purpose', () => {
    expect(1 + 1).toBe(3);
  });
});
