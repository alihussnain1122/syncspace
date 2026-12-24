// CI guard for Vitest runs (Phase 2, M1-T1 / D2-2).
//
// Vitest's exit code alone is not enough evidence that the suite ran: a run
// can start no tests at all (the intermittent "no tests" startup failure seen
// in Phase 1), or report a whole file as skipped (integration tests were once
// reported as skipped when the in-memory MongoDB could not start). This script
// reads Vitest's JSON report and fails unless tests were actually executed and
// every one of them passed.
//
// Usage: node scripts/ci/check-vitest-report.js <report.json> [--allow-skipped]

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Pure check of a parsed Vitest JSON report.
 * @returns {{ ok: boolean, errors: string[], summary: string }}
 */
export function evaluateVitestReport(report, { allowSkipped = false } = {}) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, errors: ['The report is not a JSON object.'], summary: 'no usable report' };
  }
  const count = (key) => (Number.isInteger(report[key]) && report[key] >= 0 ? report[key] : null);
  const total = count('numTotalTests');
  const passed = count('numPassedTests');
  const failed = count('numFailedTests');
  const skipped = (count('numPendingTests') ?? 0) + (count('numTodoTests') ?? 0);
  const files = Array.isArray(report.testResults) ? report.testResults : null;

  if (total === null || passed === null || failed === null || files === null) {
    errors.push('The report is missing test counts or file results; it was not produced by a complete Vitest run.');
    return { ok: false, errors, summary: 'incomplete report' };
  }

  const executed = passed + failed;
  if (executed === 0) errors.push('Vitest executed 0 tests. The run did not test anything.');
  if (failed > 0) errors.push(`${failed} test(s) failed.`);
  if (report.success !== true) errors.push('Vitest reported the run as unsuccessful.');

  const failedFiles = files.filter((f) => f && f.status === 'failed');
  for (const f of failedFiles) {
    const message = typeof f.message === 'string' && f.message ? `: ${f.message.split('\n')[0]}` : '';
    errors.push(`Test file failed: ${f.name ?? '(unknown)'}${message}`);
  }
  if (files.length === 0) errors.push('The report lists no test files.');

  if (skipped > 0 && !allowSkipped) {
    errors.push(`${skipped} test(s) were skipped or marked todo. Skips hide failures in CI; fix them, or pass --allow-skipped deliberately.`);
  }

  const summary = `${files.length} file(s), ${total} test(s): ${passed} passed, ${failed} failed, ${skipped} skipped/todo`;
  return { ok: errors.length === 0, errors, summary };
}

function main(argv) {
  const args = argv.slice(2);
  const allowSkipped = args.includes('--allow-skipped');
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('Usage: node scripts/ci/check-vitest-report.js <report.json> [--allow-skipped]');
    return 2;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`Vitest report check FAILED: cannot read ${file} (${err.code || err.message}). Did Vitest run at all?`);
    return 1;
  }
  const { ok, errors, summary } = evaluateVitestReport(report, { allowSkipped });
  if (ok) {
    console.log(`Vitest report check passed: ${summary}.`);
    return 0;
  }
  console.error(`Vitest report check FAILED (${summary}):`);
  for (const e of errors) console.error(`  - ${e}`);
  return 1;
}

// Run as a CLI only when executed directly (not when imported by tests).
// Real paths are compared so a symlink or different path spelling can never
// turn the guard into a silent no-op that exits 0.
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) process.exitCode = main(process.argv);
