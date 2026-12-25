// y-monaco imports `monaco-editor/esm/vs/editor/editor.api.js`, a path that
// monaco-editor >= 0.53 no longer exposes through its package "exports" map.
// Point it at the same module through the supported subpath so y-monaco and
// the app share one Monaco instance.
const MONACO_ALIAS = { 'monaco-editor/esm/vs/editor/editor.api.js': 'monaco-editor/editor/editor.api.js' };

import { randomBytes } from 'node:crypto';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants.js';

// One build id per `next build` (M1-T10): written to .next/BUILD_ID (served by
// the custom server as X-SyncSpace-Build) and inlined into the client bundle.
// Stored in process.env so build worker processes, which re-evaluate this
// file, inherit the same value. The dev server always uses "development".
function buildIdFor(phase) {
  if (phase === PHASE_DEVELOPMENT_SERVER) return 'development';
  process.env.SYNCSPACE_BUILD_ID ||= `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  return process.env.SYNCSPACE_BUILD_ID;
}

export default function config(phase) {
  const buildId = buildIdFor(phase);
  return { ...nextConfig, generateBuildId: async () => buildId, env: { NEXT_PUBLIC_SYNCSPACE_BUILD: buildId } };
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  turbopack: {
    resolveAlias: MONACO_ALIAS,
  },
  webpack(config) {
    config.resolve.alias = { ...config.resolve.alias, ...MONACO_ALIAS };
    return config;
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

