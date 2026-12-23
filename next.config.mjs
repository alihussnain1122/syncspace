// y-monaco imports `monaco-editor/esm/vs/editor/editor.api.js`, a path that
// monaco-editor >= 0.53 no longer exposes through its package "exports" map.
// Point it at the same module through the supported subpath so y-monaco and
// the app share one Monaco instance.
const MONACO_ALIAS = { 'monaco-editor/esm/vs/editor/editor.api.js': 'monaco-editor/editor/editor.api.js' };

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

export default nextConfig;
