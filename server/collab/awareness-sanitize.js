import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

const MAX_STATE_JSON = 4096;

/**
 * Rewrites an incoming awareness update so a client can only describe itself:
 *  - entries for clientIDs owned by a different connection are dropped;
 *  - the `user` field is replaced by the server-authenticated identity, so
 *    names/colors can never be spoofed;
 *  - oversized or malformed states are dropped.
 * Returns { update, clientIds } or null if nothing valid remains.
 */
export function sanitizeAwarenessUpdate(update, { identity, isForeignClient }) {
  const decoder = decoding.createDecoder(update);
  const len = decoding.readVarUint(decoder);
  if (len > 64) return null;
  const entries = [];
  for (let i = 0; i < len; i++) {
    const clientId = decoding.readVarUint(decoder);
    const clock = decoding.readVarUint(decoder);
    const json = decoding.readVarString(decoder);
    if (isForeignClient(clientId)) continue;
    if (json.length > MAX_STATE_JSON) continue;
    let state;
    try {
      state = JSON.parse(json);
    } catch {
      continue;
    }
    if (state !== null && (typeof state !== 'object' || Array.isArray(state))) continue;
    if (state !== null) state = { ...state, user: identity };
    entries.push({ clientId, clock, json: JSON.stringify(state) });
  }
  if (!entries.length) return null;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const e of entries) {
    encoding.writeVarUint(encoder, e.clientId);
    encoding.writeVarUint(encoder, e.clock);
    encoding.writeVarString(encoder, e.json);
  }
  return { update: encoding.toUint8Array(encoder), clientIds: entries.map((e) => e.clientId) };
}
