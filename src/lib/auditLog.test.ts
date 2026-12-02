import { describe, expect, it } from 'vitest';
import {
  canLoadOlder,
  compareEvents,
  endOfListNote,
  eventTone,
  inputToIso,
  isAfter,
  mergeNodePages,
  mergeStats,
  parseAuditEntries,
  parseAuditEntry,
  parseAuditStats,
  rangeBounds,
  showTurnOnPanel,
  CURSOR_SEEN_MAX,
  type AuditEvent,
  type NodePage,
} from './auditLog';

/** An entry as Arc's /api/v1/audit/logs sends it (internal/audit/audit.go AuditEntry). */
const raw = (o: Record<string, unknown> = {}) => ({
  id: 1,
  timestamp: '2026-11-13T10:00:00.123456789Z',
  event_type: 'token.created',
  actor: 'admin',
  method: 'POST',
  path: '/api/v1/auth/tokens',
  status_code: 201,
  ip_address: '10.0.0.5',
  user_agent: 'curl/8.5.0',
  duration_ms: 3,
  ...o,
});

const ev = (nodeId: string, id: number, timestamp: string): AuditEvent =>
  parseAuditEntry(raw({ id, timestamp }), nodeId) as AuditEvent;

describe('parseAuditEntry', () => {
  it('reads the fields Arc sends, tagged with the node', () => {
    expect(parseAuditEntry(raw({ database: 'prod', measurement: 'cpu' }), 'w1')).toEqual({
      nodeId: 'w1',
      id: 1,
      timestamp: '2026-11-13T10:00:00.123456789Z',
      eventType: 'token.created',
      actor: 'admin',
      method: 'POST',
      path: '/api/v1/auth/tokens',
      database: 'prod',
      measurement: 'cpu',
      statusCode: 201,
      ipAddress: '10.0.0.5',
      userAgent: 'curl/8.5.0',
      durationMs: 3,
      detail: null,
    });
  });

  it('drops rows it cannot order or describe', () => {
    expect(parseAuditEntry(raw({ id: -1 }), 'a')).toBeNull();
    expect(parseAuditEntry(raw({ timestamp: 'yesterday' }), 'a')).toBeNull();
    expect(parseAuditEntry(raw({ event_type: '' }), 'a')).toBeNull();
    expect(parseAuditEntry(raw({ method: 'post' }), 'a')).toBeNull();
    expect(parseAuditEntry(raw({ path: '' }), 'a')).toBeNull();
    expect(parseAuditEntry([], 'a')).toBeNull();
  });

  it('keeps RBAC event types, which carry a raw path segment', () => {
    // classifyEvent: "rbac." + the first segment after /api/v1/rbac/ + action.
    expect(parseAuditEntry(raw({ event_type: 'rbac.Foo%20Bar.read', method: 'GET' }), 'a')?.eventType).toBe('rbac.Foo%20Bar.read');
  });

  it('reads Arc\'s empty columns as absent', () => {
    // A NULL status or actor scans to 0 and "" in Arc.
    const e = parseAuditEntry(raw({ status_code: 0, actor: '', ip_address: '', database: undefined }), 'a');
    expect(e).toMatchObject({ statusCode: null, actor: 'anonymous', ipAddress: null, database: null });
  });

  it('bounds strings and strips control characters', () => {
    const e = parseAuditEntry(raw({ user_agent: `evil\u001b[31m${'x'.repeat(400)}` }), 'a');
    expect(e?.userAgent).not.toContain('\u001b');
    expect(e?.userAgent?.length).toBe(257);
  });

  it('reads the detail map Arc stores as JSON, and keeps anything else as one value', () => {
    expect(parseAuditEntry(raw({ detail: '{"path":"db/cpu/f.parquet","reason":"operator"}' }), 'a')?.detail)
      .toEqual([['path', 'db/cpu/f.parquet'], ['reason', 'operator']]);
    expect(parseAuditEntry(raw({ detail: 'not json' }), 'a')?.detail).toEqual([['detail', 'not json']]);
    expect(parseAuditEntry(raw({ detail: '{}' }), 'a')?.detail).toBeNull();
  });
});

describe('parseAuditEntries and parseAuditStats', () => {
  it('reads a page, Arc\'s null for no match, and refuses other shapes', () => {
    const p = parseAuditEntries({ success: true, data: [{ bogus: true }, raw({ id: 7 })], count: 2 }, 'a', 100);
    // The unusable row is skipped but still counted; without a time of its own, the first usable row bounds the page.
    expect(p).toMatchObject({ received: 2, newest: '2026-11-13T10:00:00.123456789Z' });
    expect(p?.entries.map((e) => e.id)).toEqual([7]);
    expect(parseAuditEntries({ data: [raw({ id: 2, timestamp: '2026-11-13T10:00:05Z', event_type: '' }), raw({ id: 1 })] }, 'a', 100)?.newest)
      .toBe('2026-11-13T10:00:05Z');
    expect(parseAuditEntries({ success: true, data: null, count: 0 }, 'a', 100)).toEqual({ entries: [], received: 0, newest: null });
    expect(parseAuditEntries({ success: true }, 'a', 100)).toBeNull();
    expect(parseAuditEntries({ data: [raw({ id: 1 }), raw({ id: 2 }), raw({ id: 3 })] }, 'a', 2)?.received).toBe(2);
  });

  it('reads counts per type', () => {
    expect(parseAuditStats({ success: true, data: { 'auth.failed': 4, 'data.write': 10, 'rbac.Foo.read': 1, 'token.created': -1, '': 3 }, since: 'x' }))
      .toEqual(Object.assign(Object.create(null), { 'auth.failed': 4, 'data.write': 10, 'rbac.Foo.read': 1 }));
    expect(Object.keys(parseAuditStats(JSON.parse('{"data":{"__proto__":2}}')) ?? {})).toEqual(['__proto__']);
    expect(parseAuditStats({ success: true, data: null })).toEqual({});
    expect(parseAuditStats({ success: true, data: [] })).toBeNull();
  });

  it('sums counts over nodes, most frequent first', () => {
    expect(mergeStats([{ 'auth.failed': 2, 'data.write': 5 }, { 'auth.failed': 4 }, {}])).toEqual([
      { eventType: 'auth.failed', count: 6 },
      { eventType: 'data.write', count: 5 },
    ]);
  });
});

describe('ordering', () => {
  it('orders newest first, below the millisecond too', () => {
    const a = ev('a', 1, '2026-11-13T10:00:00.000000100Z');
    const b = ev('a', 2, '2026-11-13T10:00:00.000000200Z');
    const c = ev('a', 3, '2026-11-13T10:00:01Z');
    expect([a, b, c].sort(compareEvents).map((e) => e.id)).toEqual([3, 2, 1]);
  });

  it('compares times with an offset by the instant', () => {
    const utc = ev('a', 1, '2026-11-13T10:00:00Z');
    const plus = ev('a', 2, '2026-11-13T11:30:00+02:00'); // 09:30Z
    expect([plus, utc].sort(compareEvents).map((e) => e.id)).toEqual([1, 2]);
  });

  it('tells which of two instants is later, below the millisecond and across offsets', () => {
    expect(isAfter('2026-11-13T10:00:00.000000200Z', '2026-11-13T10:00:00.000000100Z')).toBe(true);
    expect(isAfter('2026-11-13T10:00:00.000000100Z', '2026-11-13T10:00:00.000000200Z')).toBe(false);
    expect(isAfter('2026-11-13T10:00:00Z', '2026-11-13T10:00:00.000Z')).toBe(false);
    // 07:30-03:00 is 10:30Z: later, although it sorts first as text.
    expect(isAfter('2026-11-13T07:30:00-03:00', '2026-11-13T10:00:00Z')).toBe(true);
    expect(isAfter('2026-11-13T10:00:00Z', '2026-11-13T07:30:00-03:00')).toBe(false);
  });

  it('breaks ties by node, then id, so the order is total', () => {
    const t = '2026-11-13T10:00:00Z';
    expect([ev('b', 1, t), ev('a', 1, t), ev('a', 2, t)].sort(compareEvents).map((e) => `${e.nodeId}${e.id}`)).toEqual(['a2', 'a1', 'b1']);
  });
});

describe('mergeNodePages', () => {
  const t = (s: number) => `2026-11-13T10:00:${String(s).padStart(2, '0')}Z`;
  const page = (nodeId: string, seconds: number[], requested: number, from: NodePage['from'] = null): NodePage => ({
    nodeId,
    entries: seconds.map((s, i) => ev(nodeId, 100 - i, t(s))),
    received: seconds.length,
    newest: seconds.length ? t(seconds[0]) : null,
    requested,
    from,
  });

  it('interleaves nodes by time and continues each from the last event it showed', () => {
    const m = mergeNodePages([page('a', [50, 30, 10], 3), page('b', [40, 20, 5], 3)], 3);
    expect(m.events.map((e) => `${e.nodeId}@${e.timestamp.slice(17, 19)}`)).toEqual(['a@50', 'b@40', 'a@30']);
    // A keyset, not an offset: an event written meanwhile cannot shift it.
    expect(m.next).toEqual({ a: { until: t(30), seen: [99] }, b: { until: t(40), seen: [100] } });
  });

  it('marks a node done once a short page was all shown', () => {
    const m = mergeNodePages([page('a', [10], 3, { until: t(50), seen: [7] })], 3);
    expect(m.events).toHaveLength(1);
    expect(m.next).toEqual({});
  });

  it('keeps a node that filled its page even when all of it was used', () => {
    const m = mergeNodePages([page('a', [50, 40], 2)], 5);
    expect(m.events).toHaveLength(2);
    expect(m.next).toEqual({ a: { until: t(40), seen: [99] } });
  });

  it('keeps the cursor of a node nothing was shown from', () => {
    // b's events are all older than this page: it continues where it was, or from its newest row on the first page.
    const from = { until: t(45), seen: [3] };
    expect(mergeNodePages([page('a', [50, 49], 2), page('b', [20, 10], 2, from)], 2).next.b).toBe(from);
    expect(mergeNodePages([page('a', [50, 49], 2), page('b', [20, 10], 2)], 2).next.b).toEqual({ until: t(20), seen: [] });
  });

  it('remembers every id shown at the cursor\'s instant, across pages', () => {
    const same = t(30);
    const tie = (ids: number[], requested: number, from: NodePage['from'] = null): NodePage =>
      ({ nodeId: 'a', entries: ids.map((id) => ev('a', id, same)), received: ids.length + (from?.seen.length ?? 0), newest: same, requested, from });
    // Three events at one instant, a page of two: the tie group spans pages.
    const first = mergeNodePages([tie([5, 4, 3], 3)], 2);
    expect(first.next.a).toEqual({ until: same, seen: [5, 4] });
    // Arc returns all three again (until is inclusive); the server drops 5 and 4 before the merge.
    const second = mergeNodePages([tie([3], 4, first.next.a)], 2);
    expect(second.events.map((e) => e.id)).toEqual([3]);
    expect(second.next).toEqual({});
  });

  it('stops a node whose full page held no row it could use, rather than ask again forever', () => {
    const p: NodePage = { nodeId: 'a', entries: [], received: 2, newest: t(50), requested: 2, from: null };
    expect(mergeNodePages([p], 2)).toMatchObject({ next: {}, stopped: ['a'] });
  });

  it('stops a node once the ids at one instant would overflow the cursor', () => {
    const same = t(30);
    const from = { until: same, seen: Array.from({ length: CURSOR_SEEN_MAX }, (_, i) => i + 1000) };
    const p: NodePage = { nodeId: 'a', entries: [ev('a', 1, same), ev('a', 0, t(20))], received: CURSOR_SEEN_MAX + 2, newest: same, requested: CURSOR_SEEN_MAX + 2, from };
    expect(mergeNodePages([p], 1)).toMatchObject({ next: {}, stopped: ['a'] });
    expect(mergeNodePages([p], 2)).toMatchObject({ next: { a: { until: t(20), seen: [0] } }, stopped: [] });
  });

  it('keeps a node whose id spells an Object.prototype key', () => {
    const m = mergeNodePages([page('__proto__', [50, 40], 2)], 1);
    expect(Object.keys(m.next)).toEqual(['__proto__']);
    expect(m.next['__proto__']).toEqual({ until: t(50), seen: [100] });
  });

  it('drops nodes with nothing to read', () => {
    expect(mergeNodePages([page('a', [], 3), page('b', [9], 3)], 3)).toMatchObject({ next: {}, stopped: [] });
  });

  it('takes each node\'s entries in the order Arc returned them', () => {
    const same = '2026-11-13T10:00:00Z';
    const p: NodePage = { nodeId: 'a', entries: [ev('a', 1, same), ev('a', 2, same)], received: 2, newest: same, requested: 2, from: null };
    const m = mergeNodePages([p], 1);
    expect(m.events.map((e) => e.id)).toEqual([1]);
    expect(m.next.a).toEqual({ until: same, seen: [1] });
  });
});

describe('showTurnOnPanel', () => {
  const st = (state: 'on' | 'off' | 'refused' | 'unreachable') => ({ nodeId: 'n', source: null, state, issue: null });
  it.each([
    // [what, page nodes or null, node filter, capability, error, panel?]
    ['before any answer, capability off', null, null, 'disabled', null, true],
    ['before any answer, capability off, first load failed', null, null, 'disabled', 'boom', false],
    ['before any answer, capability available', null, null, 'available', null, false],
    ['every node off', ['off', 'off'], null, 'disabled', null, true],
    ['every node off, a recheck failed', ['off', 'off'], null, 'disabled', 'boom', true],
    ['endpoint off, another node on', ['off', 'on'], null, 'disabled', null, false],
    ['node filter on a node that is off', ['off'], 'w2', 'available', null, false],
    ['a node off, another unreachable', ['off', 'unreachable'], null, 'disabled', null, false],
    ['no nodes answered', [], null, 'disabled', null, false],
  ] as const)('%s', (_what, nodes, node, cap, err, want) => {
    expect(showTurnOnPanel(nodes === null ? null : { nodes: nodes.map(st) }, node, cap, err)).toBe(want);
  });
});

describe('canLoadOlder', () => {
  it.each([
    // [what, next, reload loading, older page loading, allowed?]
    ['a cursor, nothing loading', 'c1', false, false, true],
    ['no cursor', null, false, false, false],
    ['an older page already loading', 'c1', false, true, false],
    // A reload keeps the previous list and its cursor until it answers.
    ['a reload loading, the previous cursor still shown', 'c1', true, false, false],
  ] as const)('%s', (_what, next, loading, loadingMore, want) => {
    expect(canLoadOlder(next, loading, loadingMore)).toBe(want);
  });
});

describe('endOfListNote', () => {
  // `missing` holds the nodes left out: state not 'on', or 'on' with an issue (stopped early).
  const st = (state: 'on' | 'off' | 'refused' | 'unreachable') => ({ state });
  it.each([
    // [what, missing nodes, windowed, note]
    ['every node done, a window', [], true, 'No older events in this window.'],
    ['every node done, no window', [], false, 'No older events.'],
    ['a node with audit logging off', [st('off')], true, 'No older events in this window.'],
    ['a node not reachable (first page, or failed later in the walk)', [st('unreachable')], true, 'End of what can be listed in this window.'],
    ['a node refused (license lapsed, token not admin)', [st('refused')], true, 'End of what can be listed in this window.'],
    ['the only node stopped early', [st('on')], true, 'End of what can be listed in this window.'],
    ['a node off and another not reachable', [st('off'), st('unreachable')], false, 'End of what can be listed.'],
  ] as const)('%s', (_what, missing, windowed, want) => {
    expect(endOfListNote(missing, windowed)).toBe(want);
  });
});

describe('presentation helpers', () => {
  it('tells refusals, failures, changes and reads apart', () => {
    expect(eventTone({ eventType: 'auth.failed', method: 'POST', statusCode: 401 })).toBe('failure');
    expect(eventTone({ eventType: 'database.created', method: 'POST', statusCode: 500 })).toBe('error');
    expect(eventTone({ eventType: 'token.deleted', method: 'DELETE', statusCode: 200 })).toBe('change');
    expect(eventTone({ eventType: 'data.query', method: 'POST', statusCode: 200 })).toBe('read');
    expect(eventTone({ eventType: 'api.get', method: 'GET', statusCode: 200 })).toBe('read');
  });

  it('turns a preset into bounds ending now', () => {
    const now = Date.parse('2026-11-13T12:00:00Z');
    expect(rangeBounds('1h', now)).toEqual({ since: '2026-11-13T11:00:00.000Z', until: null });
    expect(rangeBounds('all', now)).toEqual({ since: null, until: null });
  });

  it('reads custom times in the console\'s timezone', () => {
    expect(inputToIso('2026-11-13T09:30', 'utc')).toBe('2026-11-13T09:30:00.000Z');
    expect(inputToIso('2026-11-13T09:30', 'local')).toBe(new Date(2026, 10, 13, 9, 30).toISOString());
    expect(inputToIso('', 'utc')).toBeNull();
    expect(inputToIso('2026-13-45T99:99', 'utc')).toBeNull();
  });
});
