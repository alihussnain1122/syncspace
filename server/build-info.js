import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Build id for the X-SyncSpace-Build header (Phase 2 M1-T10, D2-19). In
// production it is the Next.js build id from `.next/BUILD_ID` (set by
// next.config.mjs's generateBuildId, which also inlines it into the client
// bundle). The dev server always uses "development" on both sides.
export function readBuildId({ production, distDir = '.next' } = {}) {
  if (!production) return 'development';
  try {
    return readFileSync(join(distDir, 'BUILD_ID'), 'utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}
