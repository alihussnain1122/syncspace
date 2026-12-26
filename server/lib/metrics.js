// Minimal Prometheus text-format registry (Phase 2 M1-T5, architecture §8).
//
// Every label has a fixed list of allowed values declared with the metric; any
// other value is recorded as "other". Ids, names or paths can therefore never
// become label values, and label cardinality stays bounded.

import { DIRECTIVES } from '../http/csp.js';

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escapeHelp(s) {
  return s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function labelKey(names, labels) {
  return names.map((n) => labels[n]).join('\u0000');
}

function formatLabels(labels) {
  const entries = Object.entries(labels);
  if (!entries.length) return '';
  return `{${entries.map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`).join(',')}}`;
}

function formatNumber(n) {
  if (n === Infinity) return '+Inf';
  return Number.isFinite(n) ? String(n) : 'NaN';
}

export function createRegistry() {
  const metrics = [];

  function normalizeLabels(allowed, labels = {}) {
    const out = {};
    for (const [name, values] of Object.entries(allowed)) {
      const v = labels[name];
      out[name] = values.includes(v) ? v : 'other';
    }
    return out;
  }

  function define(type, name, help, allowed) {
    const names = Object.keys(allowed);
    const series = new Map();
    const metric = { type, name, help, allowed, names, series };
    metrics.push(metric);
    return metric;
  }

  return {
    /** @param {Record<string, string[]>} [labels] allowed values per label name */
    counter(name, help, labels = {}) {
      const m = define('counter', name, help, labels);
      return {
        inc(values, by = 1) {
          const l = normalizeLabels(labels, values);
          const key = labelKey(m.names, l);
          const s = m.series.get(key) ?? { labels: l, value: 0 };
          s.value += by;
          m.series.set(key, s);
        },
      };
    },

    /** Gauge whose samples are read at scrape time; `collect` returns [{ labels, value }]. */
    gauge(name, help, labels, collect) {
      const m = define('gauge', name, help, labels);
      m.collect = () => collect().map((s) => ({ labels: normalizeLabels(labels, s.labels), value: s.value }));
      return m;
    },

    histogram(name, help, labels = {}, buckets = DEFAULT_BUCKETS) {
      const m = define('histogram', name, help, labels);
      m.buckets = buckets;
      return {
        observe(values, seconds) {
          const l = normalizeLabels(labels, values);
          const key = labelKey(m.names, l);
          const s = m.series.get(key) ?? { labels: l, counts: buckets.map(() => 0), sum: 0, count: 0 };
          buckets.forEach((b, i) => {
            if (seconds <= b) s.counts[i] += 1;
          });
          s.sum += seconds;
          s.count += 1;
          m.series.set(key, s);
        },
      };
    },

    /** Prometheus text exposition format 0.0.4. */
    render() {
      const out = [];
      for (const m of metrics) {
        out.push(`# HELP ${m.name} ${escapeHelp(m.help)}`, `# TYPE ${m.name} ${m.type}`);
        if (m.type === 'gauge') {
          // Sum samples that share labels (e.g. several rooms of one kind).
          const merged = new Map();
          for (const s of m.collect()) {
            const key = labelKey(m.names, s.labels);
            const prev = merged.get(key);
            merged.set(key, { labels: s.labels, value: (prev?.value ?? 0) + s.value });
          }
          for (const s of merged.values()) out.push(`${m.name}${formatLabels(s.labels)} ${formatNumber(s.value)}`);
        } else if (m.type === 'counter') {
          for (const s of m.series.values()) out.push(`${m.name}${formatLabels(s.labels)} ${formatNumber(s.value)}`);
        } else {
          for (const s of m.series.values()) {
            m.buckets.forEach((b, i) => out.push(`${m.name}_bucket${formatLabels({ ...s.labels, le: formatNumber(b) })} ${s.counts[i]}`));
            out.push(`${m.name}_bucket${formatLabels({ ...s.labels, le: '+Inf' })} ${s.count}`);
            out.push(`${m.name}_sum${formatLabels(s.labels)} ${s.sum}`, `${m.name}_count${formatLabels(s.labels)} ${s.count}`);
          }
        }
      }
      return `${out.join('\n')}\n`;
    },
  };
}

/**
 * SyncSpace's instruments. Later milestones add theirs here (architecture §8).
 * @param {{ rooms: () => Iterable<{ kind: string, conns: Set<unknown> }> }} sources
 */
export function createAppMetrics({ rooms = () => [] } = {}) {
  const registry = createRegistry();
  const result = ['ok', 'error'];
  // Rows of doc_updates marked as orphaned (§9.6); refreshed by the migration and the sweeper.
  let orphanRows = 0;
  registry.gauge('doc_updates_orphan_rows', 'History rows marked as orphaned (file record missing); never deleted automatically.', {}, () => [{ labels: {}, value: orphanRows }]);
  return {
    registry,
    orphanRows: {
      set(n) {
        orphanRows = n;
      },
    },
    roomsOpen: registry.gauge('rooms_open', 'Collaboration rooms currently loaded in memory.', { kind: ['file', 'workspace'] }, () =>
      [...rooms()].map((r) => ({ labels: { kind: r.kind }, value: 1 })).concat([{ labels: { kind: 'file' }, value: 0 }, { labels: { kind: 'workspace' }, value: 0 }]),
    ),
    wsConnections: registry.gauge('ws_connections', 'Open collaboration WebSocket connections.', {}, () => [
      { labels: {}, value: [...rooms()].reduce((n, r) => n + r.conns.size, 0) },
    ]),
    wsUpgrades: registry.counter('ws_upgrades_total', 'Collaboration WebSocket upgrade attempts by outcome.', { result: ['accepted', 'rejected', 'unavailable', 'aborted'] }),
    persistFlush: registry.counter('persist_flush_total', 'Document update flushes to MongoDB by outcome.', { result }),
    persistFlushSeconds: registry.histogram('persist_flush_seconds', 'Duration of document update flushes.', {}),
    persistCompaction: registry.counter('persist_compaction_total', 'Document history compactions by outcome.', { result }),
    updatesRejected: registry.counter('updates_rejected_total', 'Document updates refused before being applied, by reason.', { reason: ['too_large', 'viewer', 'deleting'] }),
    lifecycleTransitions: registry.counter('lifecycle_transitions_total', 'File lifecycle transitions, by target state.', { to: ['deleting', 'trashed', 'active', 'purging', 'removed'] }),
    workspaceTransitions: registry.counter('workspace_transitions_total', 'Workspace lifecycle transitions, by target state (M4-T8).', { to: ['deleting', 'trashed', 'active', 'purging', 'removed'] }),
    ownershipTransfers: registry.counter('ownership_transfers_total', 'Ownership transfer attempts by outcome (M4-T7).', {
      result: ['transferred', 'unverified', 'limit', 'conflict', 'invalid'],
    }),
    persistOversize: registry.counter('persist_oversize_total', 'Document writes refused by the BSON size guard, by operation.', { op: ['flush', 'compaction'] }),
    invitations: registry.counter('invitations_total', 'Invitation events by outcome (M4).', {
      result: ['created', 'revoked', 'accepted', 'mismatch', 'unverified', 'already_member', 'invalid'],
    }),
    // Search (M5): index writes (skipped = a newer entry was already there), queries, verifier passes.
    searchIndexWrites: registry.counter('search_index_writes_total', 'Search index entry writes by outcome (M5).', { result: ['written', 'skipped', 'error'] }),
    searchQueries: registry.counter('search_queries_total', 'Search requests by outcome (M5).', { result: ['ok', 'invalid', 'limited', 'timeout', 'unavailable'] }),
    searchVerifier: registry.counter('search_verifier_runs_total', 'Background search index verifier passes by outcome (M5).', { result: ['ok', 'error'] }),
    cspReports: registry.counter('csp_reports_total', 'CSP report-only violations received, by directive.', { directive: DIRECTIVES }),
  };
}

export function upgradeResult(status) {
  if (status === 101) return 'accepted';
  if (status === 499) return 'aborted';
  if (status >= 500) return 'unavailable';
  return 'rejected';
}
