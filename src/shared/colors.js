// Stable, distinct collaborator colors. A user's color is derived from their
// server-issued user id so it is identical in every session and browser.
// All colors keep >= 4.5:1 contrast against the dark editor background.

export const COLLABORATOR_COLORS = [
  '#f87171', // red
  '#fb923c', // orange
  '#facc15', // yellow
  '#4ade80', // green
  '#2dd4bf', // teal
  '#38bdf8', // sky
  '#818cf8', // indigo
  '#c084fc', // purple
  '#f472b6', // pink
  '#a3e635', // lime
  '#fbbf24', // amber
  '#67e8f9', // cyan
];

export function colorForUser(userId) {
  const s = String(userId || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return COLLABORATOR_COLORS[(h >>> 0) % COLLABORATOR_COLORS.length];
}

export function initialsFor(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
