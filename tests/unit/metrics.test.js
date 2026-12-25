import { describe, expect, it } from 'vitest';
import { createRegistry, upgradeResult } from '../../server/lib/metrics.js';

describe('metrics registry (M1-T5)', () => {
  it('records label values outside the declared list as "other", so ids can never become labels', () => {
    const r = createRegistry();
    const c = r.counter('things_total', 'Things.', { result: ['ok', 'error'] });
    c.inc({ result: 'ok' });
    c.inc({ result: '65f0c0ffee0123456789abcd' });
    c.inc({ result: 'error', fileId: 'abc' }, 2);
    const text = r.render();
    expect(text).toContain('things_total{result="ok"} 1');
    expect(text).toContain('things_total{result="other"} 1');
    expect(text).toContain('things_total{result="error"} 2');
    expect(text).not.toContain('65f0c0ffee');
    expect(text).not.toContain('fileId');
  });

  it('renders gauges at scrape time and sums samples with equal labels', () => {
    const r = createRegistry();
    let rooms = [{ kind: 'file' }, { kind: 'file' }, { kind: 'workspace' }];
    r.gauge('rooms_open', 'Rooms.', { kind: ['file', 'workspace'] }, () => rooms.map((x) => ({ labels: { kind: x.kind }, value: 1 })));
    expect(r.render()).toContain('rooms_open{kind="file"} 2');
    rooms = [];
    expect(r.render()).not.toContain('rooms_open{kind="file"} 2');
  });

  it('renders cumulative histogram buckets, sum and count', () => {
    const r = createRegistry();
    const h = r.histogram('op_seconds', 'Op.', {}, [0.1, 1]);
    h.observe({}, 0.05);
    h.observe({}, 0.5);
    h.observe({}, 5);
    const text = r.render();
    expect(text).toContain('op_seconds_bucket{le="0.1"} 1');
    expect(text).toContain('op_seconds_bucket{le="1"} 2');
    expect(text).toContain('op_seconds_bucket{le="+Inf"} 3');
    expect(text).toContain('op_seconds_count 3');
    expect(text).toContain('op_seconds_sum 5.55');
  });

  it('maps upgrade statuses to bounded results', () => {
    expect([101, 401, 403, 404, 499, 503, 500].map(upgradeResult)).toEqual(['accepted', 'rejected', 'rejected', 'rejected', 'aborted', 'unavailable', 'unavailable']);
  });
});
