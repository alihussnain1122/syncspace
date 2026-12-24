import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluateVitestReport } from '../../scripts/ci/check-vitest-report.js';

// M1-T1 acceptance: CI must fail when Vitest executed no tests, when any test
// or test file failed, and when tests were silently skipped.

const file = (status, name = 'tests/unit/a.test.js', message = '') => ({ name, status, message, assertionResults: [] });

function report(overrides = {}) {
  return {
    numTotalTestSuites: 2,
    numPassedTestSuites: 2,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    numTotalTests: 5,
    numPassedTests: 5,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
    testResults: [file('passed')],
    ...overrides,
  };
}

describe('evaluateVitestReport', () => {
  it('accepts a run in which every executed test passed', () => {
    const r = evaluateVitestReport(report());
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.summary).toContain('5 passed');
  });

  it('fails when zero tests were executed (Phase 1 "no tests" startup failure shape)', () => {
    const r = evaluateVitestReport(
      report({
        numTotalTests: 0,
        numPassedTests: 0,
        success: false,
        testResults: [file('failed', 'tests/unit/a.test.js', "TypeError: Cannot read properties of undefined (reading 'config')")],
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/executed 0 tests/);
    expect(r.errors.join('\n')).toMatch(/reading 'config'/);
  });

  it('fails when zero tests were executed even if Vitest called the run successful', () => {
    const r = evaluateVitestReport(report({ numTotalTests: 0, numPassedTests: 0, testResults: [] }));
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/executed 0 tests/);
  });

  it('fails when a test failed', () => {
    const r = evaluateVitestReport(report({ numPassedTests: 4, numFailedTests: 1, success: false, testResults: [file('failed')] }));
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/1 test\(s\) failed/);
  });

  it('fails when a test file failed outside any test (e.g. a beforeAll hook)', () => {
    const r = evaluateVitestReport(
      report({ success: false, testResults: [file('passed'), file('failed', 'tests/integration/api.test.js', 'Hook timed out')] }),
    );
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/api\.test\.js: Hook timed out/);
  });

  it('fails when tests were skipped, unless skipping is explicitly allowed', () => {
    const skipped = report({ numTotalTests: 7, numPendingTests: 2 });
    expect(evaluateVitestReport(skipped).ok).toBe(false);
    expect(evaluateVitestReport(skipped).errors.join('\n')).toMatch(/2 test\(s\) were skipped/);
    expect(evaluateVitestReport(skipped, { allowSkipped: true }).ok).toBe(true);
    expect(evaluateVitestReport(report({ numTodoTests: 1 })).ok).toBe(false);
  });

  it('fails on a missing, malformed or incomplete report', () => {
    expect(evaluateVitestReport(null).ok).toBe(false);
    expect(evaluateVitestReport([]).ok).toBe(false);
    expect(evaluateVitestReport({ success: true }).ok).toBe(false);
    expect(evaluateVitestReport(report({ numFailedTests: -1 })).ok).toBe(false);
    expect(evaluateVitestReport(report({ testResults: undefined })).ok).toBe(false);
  });
});

describe('check-vitest-report CLI exit codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ss-ci-guard-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(process.cwd(), 'scripts', 'ci', 'check-vitest-report.js');
  const run = (args) => {
    try {
      execFileSync(process.execPath, [script, ...args], { stdio: 'pipe' });
      return 0;
    } catch (err) {
      return err.status;
    }
  };
  const write = (name, content) => {
    const p = join(dir, name);
    writeFileSync(p, content);
    return p;
  };

  it('exits 0 for a passing report', () => {
    expect(run([write('ok.json', JSON.stringify(report()))])).toBe(0);
  });

  it('exits 1 for a zero-test report', () => {
    expect(run([write('zero.json', JSON.stringify(report({ numTotalTests: 0, numPassedTests: 0, testResults: [] })))])).toBe(1);
  });

  it('exits 1 when the report file is missing or not JSON', () => {
    expect(run([join(dir, 'does-not-exist.json')])).toBe(1);
    expect(run([write('bad.json', '{not json')])).toBe(1);
  });

  it('exits 2 without a report argument', () => {
    expect(run([])).toBe(2);
  });
});
