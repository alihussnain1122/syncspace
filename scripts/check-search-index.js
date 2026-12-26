// Checks the workspace search index against its sources (M5-T8).
//   node scripts/check-search-index.js [--workspace <id>] [--deep] [--repair] [--out <file.json>]
// Read-only by default: reports missing, stale, ahead, corrupt, workspace-mismatched
// and orphaned entries (--deep also rebuilds each file's text from history and
// compares it). --repair rewrites only those entries of the derived index, with
// the same conditional writes as the live indexer; history and files are never
// modified. The JSON report (stdout, or --out) holds ids and counts only.
// Exit code 0 when no issue was found (or all were repaired), 2 when issues
// remain, 1 on failure.
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { createLogger } from '../server/lib/logger.js';
import { checkSearchIndex, parseWorkspaceId } from '../server/search/rebuild.js';

const args = process.argv.slice(2);
let logger = createLogger();
let db;
try {
  const valueAt = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const flags = ['--workspace', '--deep', '--repair', '--out'];
  const unknown = args.filter((a, i) => !flags.includes(a) && !['--workspace', '--out'].includes(args[i - 1]));
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}. Usage: node scripts/check-search-index.js [--workspace <id>] [--deep] [--repair] [--out <file.json>]`);
  if (args.includes('--out') && !valueAt('--out')) throw new Error('--out needs a file path');
  const workspaceId = args.includes('--workspace') ? parseWorkspaceId(valueAt('--workspace')) : undefined;
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  db = await connectDatabase(config.mongoUri, { logger, requireReplicaSet: true });
  const report = await checkSearchIndex(db, { workspaceId, deep: args.includes('--deep'), repair: args.includes('--repair'), logger });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (valueAt('--out')) writeFileSync(valueAt('--out'), json);
  else process.stdout.write(json);
  logger.info('search.check_done', 'Search index check finished', { counts: report.counts, repaired: report.repaired, errors: report.errors });
  const unresolved = report.repair ? report.issueCount - report.repaired : report.issueCount;
  process.exitCode = report.errors ? 1 : unresolved > 0 ? 2 : 0;
} catch (err) {
  logger.error('search.check_cli_failed', 'Search index check failed', { message: err?.message, errName: err?.name, errCode: err?.code ?? null });
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
