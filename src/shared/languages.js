// Maps a file name to a Monaco language id. Only languages that ship with
// Monaco's built-in tokenizers are listed; everything else is plaintext.

const BY_EXTENSION = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json',
  html: 'html', htm: 'html',
  css: 'css', scss: 'scss', less: 'less',
  md: 'markdown', markdown: 'markdown',
  py: 'python',
  java: 'java',
  c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'csharp',
  go: 'go',
  rs: 'rust',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  kt: 'kotlin', kts: 'kotlin',
  scala: 'scala',
  sql: 'sql',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  ps1: 'powershell',
  yaml: 'yaml', yml: 'yaml',
  xml: 'xml', svg: 'xml',
  graphql: 'graphql', gql: 'graphql',
  lua: 'lua',
  r: 'r',
  dart: 'dart',
  ini: 'ini', toml: 'ini', cfg: 'ini',
  txt: 'plaintext',
};

const BY_NAME = {
  dockerfile: 'dockerfile',
  makefile: 'plaintext',
  '.env': 'ini',
  '.gitignore': 'plaintext',
};

const LABELS = {
  javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON', html: 'HTML', css: 'CSS',
  scss: 'SCSS', less: 'Less', markdown: 'Markdown', python: 'Python', java: 'Java', c: 'C',
  cpp: 'C++', csharp: 'C#', go: 'Go', rust: 'Rust', ruby: 'Ruby', php: 'PHP', swift: 'Swift',
  kotlin: 'Kotlin', scala: 'Scala', sql: 'SQL', shell: 'Shell', powershell: 'PowerShell',
  yaml: 'YAML', xml: 'XML', graphql: 'GraphQL', lua: 'Lua', r: 'R', dart: 'Dart', ini: 'INI',
  dockerfile: 'Dockerfile', plaintext: 'Plain Text',
};

export function languageForFile(name) {
  const lower = String(name || '').toLowerCase();
  if (BY_NAME[lower]) return BY_NAME[lower];
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return 'plaintext';
  return BY_EXTENSION[lower.slice(dot + 1)] || 'plaintext';
}

export function languageLabel(id) {
  return LABELS[id] || id;
}
