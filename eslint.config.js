import nextVitals from 'eslint-config-next/core-web-vitals';

const config = [
  ...nextVitals,
  {
    ignores: ['.next/**', 'node_modules/**', 'coverage/**', 'test-results/**', 'playwright-report/**'],
  },
  {
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'off',
    },
  },
  {
    // Node-side code: server, scripts, tests and config files.
    files: ['server/**/*.js', 'server.js', 'scripts/**/*.js', 'tests/**/*.{js,jsx}', '*.config.{js,mjs}'],
    rules: {
      '@next/next/no-assign-module-variable': 'off',
    },
  },
];

export default config;
