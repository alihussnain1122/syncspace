// Decides whether every change a replica knows about is contained in the
// state the server has durably persisted. Used for the honest "Saved" badge.
//
// A Y.Snapshot is (stateVector, deleteSet). Inserts advance the state vector;
// deletions only appear in the delete set, so both must be compared — a
// state-vector-only check would report a pure deletion as saved too early.

function mergedRanges(items) {
  const sorted = [...items].sort((a, b) => a.clock - b.clock);
  const out = [];
  for (const { clock, len } of sorted) {
    const last = out[out.length - 1];
    if (last && clock <= last.end) last.end = Math.max(last.end, clock + len);
    else out.push({ start: clock, end: clock + len });
  }
  return out;
}

function rangeCovered(ranges, start, end) {
  // ranges are sorted and non-overlapping
  let pos = start;
  for (const r of ranges) {
    if (r.end <= pos) continue;
    if (r.start > pos) return false;
    pos = r.end;
    if (pos >= end) return true;
  }
  return pos >= end;
}

/**
 * @param {{ sv: Map<number, number>, ds: { clients: Map<number, Array<{clock:number,len:number}>> } }} local
 * @param {{ sv: Map<number, number>, ds: { clients: Map<number, Array<{clock:number,len:number}>> } } | null} persisted
 */
export function isSnapshotCovered(local, persisted) {
  if (!persisted) return false;
  for (const [client, clock] of local.sv) {
    if (clock > 0 && (persisted.sv.get(client) || 0) < clock) return false;
  }
  for (const [client, items] of local.ds.clients) {
    if (!items.length) continue;
    const persistedItems = persisted.ds.clients.get(client);
    if (!persistedItems || !persistedItems.length) return false;
    const ranges = mergedRanges(persistedItems);
    for (const { clock, len } of items) {
      if (len > 0 && !rangeCovered(ranges, clock, clock + len)) return false;
    }
  }
  return true;
}
