import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

// Q5 (roadmap M2-T3): the size check bounds the characters an update can add by
// its byte length. This property test checks `update.byteLength >= growth of
// Y.Text in UTF-16 code units` for every update shape a client can send: single
// transactions, typing bursts, merged updates and sync step 2 diffs, over ASCII,
// multi-byte, astral (surrogate pairs), emoji sequences and lone surrogates.

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABETS = [
  'abcdefghijklmnopqrstuvwxyz \n\t{}();',
  'äöüßéèçñ€£¥©®±µ', // 2-3 byte UTF-8
  '中文日本語한국어', // 3 byte UTF-8, 1 code unit each
  ['😀', '👍🏽', '🧑‍💻', '𝄞', '🇵🇰'], // surrogate pairs, ZWJ and flag sequences
  ['\uD800', '\uDFFF', 'a\uDC00b'], // lone surrogates (encoded as U+FFFD by TextEncoder)
];

function randomString(rand, maxLen) {
  const alphabet = ALPHABETS[Math.floor(rand() * ALPHABETS.length)];
  const pieces = typeof alphabet === 'string' ? [...alphabet] : alphabet;
  let out = '';
  const n = 1 + Math.floor(rand() * maxLen);
  for (let i = 0; i < n; i++) out += pieces[Math.floor(rand() * pieces.length)];
  return out;
}

function mutate(rand, text) {
  const len = text.length;
  if (len > 0 && rand() < 0.3) {
    const at = Math.floor(rand() * len);
    text.delete(at, 1 + Math.floor(rand() * Math.min(20, len - at)));
  } else {
    text.insert(Math.floor(rand() * (len + 1)), randomString(rand, rand() < 0.1 ? 400 : 12));
  }
}

function growth(baseState, update) {
  const doc = new Y.Doc();
  if (baseState) Y.applyUpdate(doc, baseState);
  const before = doc.getText('content').length;
  Y.applyUpdate(doc, update);
  return doc.getText('content').length - before;
}

describe('Q5: update byte length bounds inserted UTF-16 code units', () => {
  it('holds for single transactions, typing bursts, merged updates and sync step 2 diffs', () => {
    const rand = prng(20261225);
    let checked = 0;
    for (let round = 0; round < 60; round++) {
      // Two replicas with shared history, as in a real room.
      const server = new Y.Doc();
      const client = new Y.Doc({ gc: rand() < 0.5 });
      client.clientID = 1000 + round;
      const updates = [];
      client.on('update', (u) => updates.push(u));
      const text = client.getText('content');
      for (let step = 0; step < 40; step++) {
        const base = Y.encodeStateAsUpdate(server);
        const sv = Y.encodeStateVector(server);
        updates.length = 0;
        const burst = rand() < 0.3 ? 1 + Math.floor(rand() * 8) : 1;
        if (rand() < 0.5) client.transact(() => { for (let i = 0; i < burst; i++) mutate(rand, text); });
        else for (let i = 0; i < burst; i++) mutate(rand, text);

        const shapes = [...updates];
        if (updates.length > 1) shapes.push(Y.mergeUpdates(updates)); // client-side merged batch
        shapes.push(Y.encodeStateAsUpdate(client, sv)); // sync step 2 diff
        for (const u of shapes) {
          const g = growth(base, u);
          expect(u.byteLength, `growth ${g} > ${u.byteLength} bytes (round ${round}, step ${step})`).toBeGreaterThanOrEqual(g);
          checked += 1;
        }
        Y.applyUpdate(server, Y.encodeStateAsUpdate(client, sv));
      }
      // Same length on both replicas. (Not the same string: the v1 encoding turns a lone
      // surrogate into U+FFFD on the wire, one code unit for one code unit.)
      expect(server.getText('content').length).toBe(text.length);
    }
    expect(checked).toBeGreaterThan(4000);
  });

  it('holds for the worst case per code unit: one ASCII character per update', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    for (let i = 0; i < 200; i++) {
      const base = Y.encodeStateAsUpdate(doc);
      let update;
      doc.once('update', (u) => (update = u));
      text.insert(i, 'x');
      expect(update.byteLength).toBeGreaterThanOrEqual(growth(base, update));
    }
  });
});
