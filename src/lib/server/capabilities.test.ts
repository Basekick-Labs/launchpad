import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '../capabilities';
import { discoverCapabilities, resetCapabilityCacheForTests, type DiscoveryTarget } from './capabilities';
import { getDb } from './db';

/**
 * A fake Arc: each path answers from `routes`, and every request is recorded
 * so tests can assert what discovery sent.
 */
/** `destroy`: drop the connection without answering (a transport error). */
type Route = { status: number; body: string; delayMs?: number; destroy?: boolean };
let routes: Record<string, Route> = {};
let requests: Array<{ path: string; method: string; auth: string | undefined }> = [];
let server: http.Server;
let base = '';

const json = (status: number, body: unknown): Route => ({ status, body: JSON.stringify(body) });

function enterpriseRoutes(): Record<string, Route> {
  return {
    '/health': json(200, { status: 'ok', license: { tier: 'enterprise', status: 'active', expires_at: '2031-01-07T19:20:56Z' } }),
    '/api/v1/auth/verify': json(200, { valid: true, permissions: ['read', 'write', 'delete', 'admin'] }),
    '/api/v1/cluster': json(200, {
      enabled: true, mode: 'cluster', local_node_id: 'n1', nodes: [{ id: 'n1', version: '27.01.1' }],
      license: { valid: true, tier: 'enterprise', features: ['clustering', 'rbac', 'tiering'] },
    }),
    '/api/v1/schedulers': json(200, {
      cq_scheduler: { running: true, license_valid: true, job_count: 1, jobs: [{ cq_id: 1, cq_name: 'cpu_1m', interval: '1m0s' }] },
      retention_scheduler: {
        enabled: false,
        reason: 'Retention feature not enabled (retention.enabled=false), or the scheduler failed to start (see the startup log)',
      },
    }),
    '/api/v1/rbac/organizations': json(200, { count: 0, organizations: [] }),
    '/api/v1/tiering/policies': json(404, { error: 'Cannot GET /api/v1/tiering/policies' }),
    '/api/v1/governance/policies': json(404, { error: 'Cannot GET' }),
    '/api/v1/queries/active': json(404, { error: 'Cannot GET' }),
    '/api/v1/audit/logs?limit=1': json(404, { error: 'Cannot GET' }),
    '/api/v1/backup/status': json(200, { status: 'idle' }),
    '/api/v1/compaction/status': json(200, { manager: {} }),
    '/api/v1/retention': json(200, []),
    '/api/v1/continuous_queries': json(404, { error: 'Cannot GET /api/v1/continuous_queries' }),
    '/api/v1/auth/tokens': json(200, { success: true, tokens: [], count: 0 }),
  };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push({ path: req.url ?? '', method: req.method ?? '', auth: req.headers.authorization });
    const route = routes[req.url ?? ''] ?? { status: 404, body: '{}' };
    const send = () => {
      res.writeHead(route.status, { 'content-type': 'application/json' });
      res.end(route.body);
    };
    if (route.destroy) req.socket.destroy();
    else if (route.delayMs) setTimeout(send, route.delayMs);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let seq = 0;
function seedInstance(token: string | null = 'admin-token'): DiscoveryTarget {
  const db = getDb();
  const id = `inst-${++seq}`;
  db.prepare('INSERT OR IGNORE INTO users (id, email) VALUES (?, ?)').run('u1', 'u1@example.test');
  db.prepare('INSERT OR IGNORE INTO organizations (id, name, owner_user_id) VALUES (?, ?, ?)').run('o1', 'Org', 'u1');
  db.prepare('INSERT INTO instances (id, org_id, resource_id, endpoint_url, status, admin_token) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, 'o1', `res-${seq}`, base, 'running', token);
  return { id, endpoint_url: base, admin_token: token };
}

const opts = { allowPrivate: true };

beforeEach(() => {
  resetCapabilityCacheForTests();
  routes = enterpriseRoutes();
  requests = [];
});

afterEach(() => {
  vi.useRealTimers();
});

const PROBE_COUNT = 4 + CAPABILITIES.filter((d) => d.probePath).length; // health, verify, cluster, schedulers
const paths = () => requests.map((r) => r.path).sort();

describe('discoverCapabilities', () => {
  it('sends the admin token on every probe, /health included, and only GETs', async () => {
    await discoverCapabilities(seedInstance(), opts);
    expect(requests.length).toBe(PROBE_COUNT);
    expect(requests.every((r) => r.auth === 'Bearer admin-token' && r.method === 'GET')).toBe(true);
  });

  it('derives states from the answers and persists the reported version', async () => {
    const t = seedInstance();
    const caps = await discoverCapabilities(t, opts);
    expect(caps.capabilities.cluster.state).toBe('available');
    expect(caps.capabilities.rbac.state).toBe('available');
    expect(caps.capabilities.tiering).toEqual({ state: 'disabled', reason: 'disabled_in_config' });
    expect(caps.capabilities.audit_log).toEqual({ state: 'unlicensed', reason: 'not_licensed' });
    expect(caps.capabilities.cq_scheduler).toEqual({
      state: 'available', reason: 'ok', scheduler: { jobCount: 1, schedule: null, nextRun: null, canRun: null, nodeRole: null },
    });
    expect(caps.capabilities.retention_scheduler).toEqual({ state: 'disabled', reason: 'off_or_failed_to_start' });
    expect(caps.capabilities.retention).toEqual({ state: 'available', reason: 'ok' });
    expect(caps.capabilities.continuous_queries).toEqual({ state: 'disabled', reason: 'turned_off' });
    expect(caps.capabilities.tokens).toEqual({ state: 'available', reason: 'ok' });
    const row = getDb().prepare('SELECT detected_arc_version FROM instances WHERE id = ?').get(t.id) as { detected_arc_version: string };
    expect(row.detected_arc_version).toBe('27.01.1');
  });

  it('does not write a version to a row whose endpoint changed meanwhile', async () => {
    const t = seedInstance();
    getDb().prepare("UPDATE instances SET endpoint_url = 'https://elsewhere.example' WHERE id = ?").run(t.id);
    await discoverCapabilities(t, opts);
    const row = getDb().prepare('SELECT detected_arc_version FROM instances WHERE id = ?').get(t.id) as { detected_arc_version: string | null };
    expect(row.detected_arc_version).toBeNull();
  });

  it('treats a large healthy body as available, reading only its head', async () => {
    routes['/api/v1/rbac/organizations'] = json(200, { organizations: 'x'.repeat(2 * 1024 * 1024) });
    const caps = await discoverCapabilities(seedInstance(), opts);
    expect(caps.capabilities.rbac.state).toBe('available');
  });

  it('clears the stored version when the cluster reports none', async () => {
    const t = seedInstance();
    getDb().prepare("UPDATE instances SET detected_arc_version = '26.09.3' WHERE id = ?").run(t.id);
    routes['/api/v1/cluster'] = json(200, { enabled: false, mode: 'standalone', reason: 'Clustering not enabled in configuration' });
    await discoverCapabilities(t, opts);
    const row = getDb().prepare('SELECT detected_arc_version FROM instances WHERE id = ?').get(t.id) as { detected_arc_version: string | null };
    expect(row.detected_arc_version).toBeNull();
  });

  it('shares one probe set between concurrent callers', async () => {
    const t = seedInstance();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => discoverCapabilities(t, opts)));
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(requests.filter((r) => r.path === '/health').length).toBe(1);
  });

  it('serves the cache until forced, and rate-limits forcing', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    await discoverCapabilities(t, opts);
    await discoverCapabilities(t, { ...opts, force: true }); // within MIN_REFRESH_INTERVAL_MS
    expect(requests.filter((r) => r.path === '/health').length).toBe(1);
  });

  it('re-probes on a forced refresh once the minimum interval has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    vi.setSystemTime(Date.now() + 11_000);
    await discoverCapabilities(t, { ...opts, force: true });
    expect(requests.filter((r) => r.path === '/health').length).toBe(2);
  });

  it('caches a partial failure only briefly', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    routes['/api/v1/governance/policies'] = json(500, {});
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    vi.setSystemTime(Date.now() + 16_000);
    await discoverCapabilities(t, opts);
    expect(requests.filter((r) => r.path === '/health').length).toBe(2);
  });

  it('re-probes when the stored token changes', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    await discoverCapabilities({ ...t, admin_token: 'rotated' }, opts);
    expect(requests.filter((r) => r.path === '/health').map((r) => r.auth)).toEqual(['Bearer admin-token', 'Bearer rotated']);
  });

  it('stops after /health when Arc is down, and caches the failure', async () => {
    routes['/health'] = json(503, {});
    const t = seedInstance();
    const caps = await discoverCapabilities(t, opts);
    await discoverCapabilities(t, opts);
    expect(caps.reachable).toBe(false);
    expect(paths()).toEqual(['/api/v1/auth/verify', '/health']);
  });

  it('stops after the token check when Arc rejects the token', async () => {
    routes['/api/v1/auth/verify'] = json(401, { valid: false });
    const caps = await discoverCapabilities(seedInstance(), opts);
    expect(paths()).toEqual(['/api/v1/auth/verify', '/health']);
    expect(caps.capabilities.rbac.reason).toBe('token_rejected');
    expect(caps.capabilities.cluster.reason).toBe('token_rejected');
  });

  it('reports why the schedulers probe failed, and caches that only briefly', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    routes['/api/v1/schedulers'] = json(500, {});
    const t = seedInstance();
    const caps = await discoverCapabilities(t, opts);
    expect(caps.capabilities.cq_scheduler).toEqual({ state: 'unknown', reason: 'error' });
    expect(caps.capabilities.retention_scheduler).toEqual({ state: 'unknown', reason: 'error' });
    vi.setSystemTime(Date.now() + 16_000);
    await discoverCapabilities(t, opts);
    expect(requests.filter((r) => r.path === '/api/v1/schedulers').length).toBe(2);
  });

  it('reports why the cluster probe failed', async () => {
    routes['/api/v1/cluster'] = json(500, {});
    const caps = await discoverCapabilities(seedInstance(), opts);
    expect(caps.capabilities.cluster).toEqual({ state: 'unknown', reason: 'error' });
  });


  it('probes only /health and the public verify route without a stored token', async () => {
    routes['/api/v1/auth/verify'] = json(401, { valid: false, error: 'No token provided' });
    const caps = await discoverCapabilities(seedInstance(null), opts);
    expect(paths()).toEqual(['/api/v1/auth/verify', '/health']);
    expect(requests.every((r) => r.auth === undefined)).toBe(true);
    expect(caps.license?.tier).toBe('enterprise');
    expect(caps.capabilities.rbac.reason).toBe('no_token');
    expect(caps.capabilities.tokens.reason).toBe('no_token');
  });

  it('only a verify 404 counts as Arc running without auth', async () => {
    for (const verify of [json(500, {}), json(200, { valid: false })]) {
      resetCapabilityCacheForTests();
      requests = [];
      routes['/api/v1/auth/verify'] = verify;
      const caps = await discoverCapabilities(seedInstance(null), opts);
      expect(paths()).toEqual(['/api/v1/auth/verify', '/health']);
      expect(caps.capabilities.tokens.reason).toBe('no_token');
    }
  });

  it('probes an Arc without auth when no token is stored', async () => {
    // Arc registers /api/v1/auth/* only when auth is on, verify included.
    for (const p of ['/api/v1/auth/verify', '/api/v1/auth/tokens', '/api/v1/rbac/organizations']) {
      routes[p] = json(404, { error: `Cannot GET ${p}` });
    }
    const caps = await discoverCapabilities(seedInstance(null), opts);
    expect(requests.length).toBe(PROBE_COUNT);
    expect(requests.every((r) => r.auth === undefined && r.method === 'GET')).toBe(true);
    expect(caps.capabilities.tokens).toEqual({ state: 'disabled', reason: 'arc_auth_off' });
    expect(caps.capabilities.rbac).toEqual({ state: 'disabled', reason: 'arc_auth_off' });
    expect(caps.capabilities.retention).toEqual({ state: 'available', reason: 'ok' });
    expect(caps.capabilities.continuous_queries).toEqual({ state: 'disabled', reason: 'turned_off' });
  });

  it('reports a non-admin token instead of probing admin routes with it', async () => {
    routes['/api/v1/auth/verify'] = json(200, { valid: true, permissions: ['read', 'write'] });
    const caps = await discoverCapabilities(seedInstance(), opts);
    // Each 403 would be an auth-failure tick in Arc; cluster and schedulers
    // take any token.
    expect(paths()).toEqual(['/api/v1/auth/verify', '/api/v1/cluster', '/api/v1/schedulers', '/health']);
    expect(caps.tokenIsAdmin).toBe(false);
    expect(caps.capabilities.rbac.reason).toBe('token_not_admin');
    expect(caps.capabilities.cluster.state).toBe('available');
    expect(caps.capabilities.cq_scheduler.state).toBe('available');
  });

  it('reads the 403 wording when verify gave no permissions', async () => {
    routes['/api/v1/auth/verify'] = json(500, {});
    routes['/api/v1/tiering/policies'] = json(403, { error: 'Permission denied: admin required', success: false });
    const caps = await discoverCapabilities(seedInstance(), opts);
    expect(caps.capabilities.tiering).toEqual({ state: 'unknown', reason: 'token_not_admin' });
  });
});

/**
 * Stale-if-error for the /api/v1/cluster answer. Every test runs one Arc
 * process (started an hour before the test) whose /health reports its uptime
 * as the clock moves, and its cluster lists `audit_logging`, so a gated 404
 * on audit is `disabled_in_config` only while a cluster answer is at hand.
 */
describe('discoverCapabilities: a failed cluster probe', () => {
  let arcStart = 0;
  const health = (license: Record<string, unknown> = { tier: 'enterprise', status: 'active', expires_at: '2031-01-07T19:20:56Z' }) =>
    json(200, { status: 'ok', uptime_sec: (Date.now() - arcStart) / 1000, license });
  const clusterOk = json(200, {
    enabled: true, mode: 'cluster', local_node_id: 'n1', nodes: [{ id: 'n1', version: '27.01.1' }],
    license: { valid: true, tier: 'enterprise', features: ['clustering', 'audit_logging'] },
  });
  /** Move the clock; /health keeps reporting the same process unless told otherwise. */
  const tick = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    routes['/health'] = health();
  };
  const clusterCalls = () => requests.filter((r) => r.path === '/api/v1/cluster').length;
  const fail = () => {
    routes['/api/v1/cluster'] = json(500, { error: 'boom' });
  };
  const recover = () => {
    routes['/api/v1/cluster'] = clusterOk;
  };
  const good = { cluster: { state: 'available', reason: 'ok' }, audit_log: { state: 'disabled', reason: 'disabled_in_config' } };
  const degraded = { cluster: { state: 'unknown', reason: 'error' }, audit_log: { state: 'unavailable', reason: 'not_enabled' } };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    arcStart = Date.now() - 3600_000;
    routes['/health'] = health();
    recover();
  });

  it('keeps the last good cluster answer for a forced refresh and the load after it, marked stale', async () => {
    const t = seedInstance();
    const first = await discoverCapabilities(t, opts);
    expect(first.capabilities).toMatchObject(good);
    expect('stale' in first).toBe(false);
    tick(11_000);
    fail();
    const forced = await discoverCapabilities(t, { ...opts, force: true });
    expect(forced.capabilities).toMatchObject(good);
    expect(forced.stale).toBe(true);
    expect(forced.version).toBe('27.01.1');
    expect(await discoverCapabilities(t, opts)).toBe(forced);
    expect(clusterCalls()).toBe(2);
    // The object the first caller holds is not touched.
    expect('stale' in first).toBe(false);
    // A failed probe does not clear the stored version.
    const row = getDb().prepare('SELECT detected_arc_version FROM instances WHERE id = ?').get(t.id) as { detected_arc_version: string };
    expect(row.detected_arc_version).toBe('27.01.1');
  });

  it('shows the failure once it has lasted 60 s, does not re-arm, and recovers fresh', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    fail();
    for (let i = 0; i < 4; i++) {
      // First failure at 0 s, then 16, 32 and 48 s into the run of failures.
      const caps = await discoverCapabilities(t, { ...opts, force: true });
      expect(caps.capabilities).toMatchObject(good);
      expect(caps.stale).toBe(true);
      tick(16_000);
    }
    // 64 s after the first failure.
    const late = await discoverCapabilities(t, { ...opts, force: true });
    expect(late.capabilities).toMatchObject(degraded);
    expect(late.stale).toBeUndefined();
    tick(16_000);
    expect((await discoverCapabilities(t, { ...opts, force: true })).capabilities).toMatchObject(degraded);
    expect(clusterCalls()).toBe(7);
    recover();
    tick(16_000);
    const back = await discoverCapabilities(t, { ...opts, force: true });
    expect(back.capabilities).toMatchObject(good);
    expect(back.stale).toBeUndefined();
    // A new failure after a clean answer starts a new window.
    tick(11_000);
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBe(true);
  });

  it('stops serving stale at the window edge without a new probe', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    fail();
    await discoverCapabilities(t, { ...opts, force: true }); // first failure: t0
    tick(50_000);
    expect((await discoverCapabilities(t, opts)).stale).toBe(true); // t0+50 s, re-probed, cached until t0+65 s
    tick(9_000);
    expect((await discoverCapabilities(t, opts)).stale).toBe(true); // t0+59 s, cached
    tick(2_000);
    const calls = clusterCalls();
    const after = await discoverCapabilities(t, opts); // t0+61 s, same cache entry
    expect(after.capabilities).toMatchObject(degraded);
    expect(clusterCalls()).toBe(calls);
  });

  it('does not use a cluster answer older than the success TTL plus the window', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(5 * 60_000 + 50_000);
    fail();
    expect((await discoverCapabilities(t, opts)).stale).toBe(true);

    const u = seedInstance();
    recover();
    await discoverCapabilities(u, opts);
    tick(6 * 60_000 + 1000);
    fail();
    expect((await discoverCapabilities(u, opts)).capabilities).toMatchObject(degraded);
  });

  it('never carries an answer over to a rotated token', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBe(true);
    const rotated = await discoverCapabilities({ ...t, admin_token: 'rotated' }, opts);
    expect(rotated.capabilities).toMatchObject(degraded);
    expect(rotated.stale).toBeUndefined();
    // The old connection keeps its own answer.
    expect((await discoverCapabilities(t, opts)).stale).toBe(true);
  });

  it('starts over after a run where Arc did not answer /health', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBe(true);
    tick(11_000);
    routes['/health'] = json(503, {});
    expect((await discoverCapabilities(t, { ...opts, force: true })).reachable).toBe(false);
    tick(11_000);
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).capabilities).toMatchObject(degraded);
  });

  it('starts over when Arc restarted, or does not report its uptime', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    arcStart = Date.now() - 8000; // restarted 8 s ago
    routes['/health'] = health();
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).capabilities).toMatchObject(degraded);

    const u = seedInstance();
    routes['/health'] = json(200, { status: 'ok', license: { tier: 'enterprise', status: 'active', expires_at: '2031-01-07T19:20:56Z' } });
    recover();
    await discoverCapabilities(u, opts);
    tick(11_000);
    routes['/health'] = json(200, { status: 'ok', license: { tier: 'enterprise', status: 'active', expires_at: '2031-01-07T19:20:56Z' } });
    fail();
    expect((await discoverCapabilities(u, { ...opts, force: true })).capabilities).toMatchObject(degraded);
  });

  it('only stands in for a transient failure: a 404 or a 403 starts over', async () => {
    for (const answer of [json(404, { error: 'Cannot GET /api/v1/cluster' }), json(403, { error: 'Permission denied: admin required' })]) {
      const t = seedInstance();
      recover();
      await discoverCapabilities(t, opts);
      tick(11_000);
      routes['/api/v1/cluster'] = answer;
      expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBeUndefined();
      tick(11_000);
      fail(); // and a 500 right after does not bring the old answer back
      expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBeUndefined();
    }
  });

  it('a transport error stands in like a 5xx', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    routes['/api/v1/cluster'] = { status: 200, body: '{}', destroy: true };
    const caps = await discoverCapabilities(t, { ...opts, force: true });
    expect(caps.capabilities.cluster).toEqual({ state: 'available', reason: 'ok' });
    expect(caps.stale).toBe(true);
  });

  it('tells one Arc process from another by its start time', async () => {
    // Up to 5 s of difference is measurement; more is another process.
    for (const [shiftMs, stale] of [[4000, true], [-4000, true], [6000, undefined], [-6000, undefined]] as const) {
      const t = seedInstance();
      recover();
      routes['/health'] = health();
      await discoverCapabilities(t, opts);
      tick(11_000);
      arcStart += shiftMs;
      routes['/health'] = health();
      fail();
      expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBe(stale);
      arcStart -= shiftMs;
    }
  });

  it('starts over when the answering process started after the last answer (a quick restart)', async () => {
    arcStart = Date.now() - 2000; // up 2 s when the good answer arrives
    routes['/health'] = health();
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    arcStart = Date.now() - 9000; // restarted 2 s after that answer: starts only 4 s apart
    routes['/health'] = health();
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBeUndefined();
  });

  it('does not trust an uptime_sec of 1e10 or more', async () => {
    // One consistent process whose uptime reaches exactly 1e10 s on the
    // failed run: only the bound refuses it.
    const huge = (base: number) => json(200, { status: 'ok', uptime_sec: base + (Date.now() - arcStart) / 1000 });
    const t = seedInstance();
    routes['/health'] = json(200, { status: 'ok', uptime_sec: 1e10 - 11 });
    await discoverCapabilities(t, opts);
    tick(11_000);
    routes['/health'] = json(200, { status: 'ok', uptime_sec: 1e10 });
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBeUndefined();

    // Just under the bound, the same process stands in.
    const u = seedInstance();
    recover();
    routes['/health'] = huge(1e10 - 1e6);
    await discoverCapabilities(u, opts);
    tick(11_000);
    routes['/health'] = huge(1e10 - 1e6);
    fail();
    expect((await discoverCapabilities(u, { ...opts, force: true })).stale).toBe(true);
  });

  it('holds at the exact edges: 5 s apart is one process, the window ends at 60 s, 6 min is too old', async () => {
    // Exactly 5000 ms between the two start estimates.
    const t = seedInstance();
    routes['/health'] = health();
    await discoverCapabilities(t, opts);
    tick(11_000);
    arcStart += 5000;
    routes['/health'] = health();
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBe(true);
    arcStart -= 5000;

    // A read exactly at `until` (60 s after the first failed run) gets the degraded answer.
    const u = seedInstance();
    recover();
    routes['/health'] = health();
    await discoverCapabilities(u, opts);
    tick(11_000);
    fail();
    expect((await discoverCapabilities(u, { ...opts, force: true })).stale).toBe(true); // failingSince
    tick(50_000);
    expect((await discoverCapabilities(u, opts)).stale).toBe(true); // re-probed at +50 s, cached until +65 s
    tick(9_999);
    expect((await discoverCapabilities(u, opts)).stale).toBe(true); // +59.999 s
    tick(1);
    expect((await discoverCapabilities(u, opts)).stale).toBeUndefined(); // +60 s exactly

    // A cluster answer exactly 6 min old is not used.
    const w = seedInstance();
    recover();
    routes['/health'] = health();
    await discoverCapabilities(w, opts);
    tick(6 * 60_000);
    fail();
    expect((await discoverCapabilities(w, opts)).stale).toBeUndefined();
  });

  it('takes the cluster role a running scheduler is judged by from the stand-in', async () => {
    routes['/api/v1/cluster'] = clusterOk;
    const body = JSON.parse(clusterOk.body);
    const readerCluster = json(200, { ...body, local_role: 'reader' });
    routes['/api/v1/schedulers'] = json(200, { cq_scheduler: { running: true, license_valid: true, job_count: 1 } });
    routes['/api/v1/cluster'] = readerCluster;
    const t = seedInstance();
    const first = await discoverCapabilities(t, opts);
    expect(first.capabilities.cq_scheduler).toMatchObject({ state: 'available', scheduler: { canRun: false, nodeRole: 'reader' } });
    tick(11_000);
    fail();
    const caps = await discoverCapabilities(t, { ...opts, force: true });
    expect(caps.stale).toBe(true);
    expect(caps.capabilities.cq_scheduler).toMatchObject({ state: 'available', scheduler: { canRun: false, nodeRole: 'reader' } });
  });

  it('logs the failure with the stand-in, and once more when it ends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const t = seedInstance();
      await discoverCapabilities(t, opts);
      tick(11_000);
      fail();
      for (let i = 0; i < 6; i++) {
        await discoverCapabilities(t, { ...opts, force: true });
        tick(16_000);
      }
      const flags = warn.mock.calls
        .filter(([msg]) => msg === '[capabilities] discovery degraded')
        .map(([, detail]) => (detail as { serving_last_cluster_answer: boolean }).serving_last_cluster_answer);
      expect(flags).toEqual([true, false]);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps every other area fresh: the license, and a retention 503 stays unknown (#110)", async () => {
    const t = seedInstance();
    routes['/api/v1/retention'] = json(404, { error: 'Cannot GET /api/v1/retention' });
    const first = await discoverCapabilities(t, opts);
    expect(first.capabilities.retention).toEqual({ state: 'disabled', reason: 'turned_off' });
    tick(11_000);
    fail();
    routes['/api/v1/retention'] = json(503, { error: 'retry in a few seconds' });
    routes['/health'] = health({ tier: 'enterprise', status: 'expired', expires_at: '2020-01-01T00:00:00Z' });
    const caps = await discoverCapabilities(t, { ...opts, force: true });
    expect(caps.stale).toBe(true);
    expect(caps.capabilities.cluster.state).toBe('available');
    expect(caps.capabilities.retention).toEqual({ state: 'unknown', reason: 'error' });
    expect(caps.license?.status).toBe('expired');
  });

  it('paces probes exactly as without a stand-in', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    fail();
    // A forced refresh every 5 s and a plain load in between, for 90 s.
    for (let s = 0; s < 90; s += 5) {
      await discoverCapabilities(t, { ...opts, force: true });
      await discoverCapabilities(t, opts);
      tick(5000);
    }
    // Probes at 0, 10, 20, ... 80 s: one per forced refresh once 10 s have passed.
    expect(clusterCalls()).toBe(1 + 9);

    // Plain loads re-probe once the 15 s failure TTL has passed, stand-in or not.
    const u = seedInstance();
    recover();
    await discoverCapabilities(u, opts);
    tick(5 * 60_000 + 1000);
    fail();
    const before = clusterCalls();
    for (let i = 0; i < 3; i++) {
      expect((await discoverCapabilities(u, opts)).stale).toBe(true);
      tick(16_000);
    }
    expect(clusterCalls()).toBe(before + 3);
  });

  it('starts over after a run where Arc rejected the token', async () => {
    const t = seedInstance();
    await discoverCapabilities(t, opts);
    tick(11_000);
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).stale).toBe(true);
    tick(11_000);
    routes['/api/v1/auth/verify'] = json(401, { valid: false });
    expect((await discoverCapabilities(t, { ...opts, force: true })).capabilities.cluster.reason).toBe('token_rejected');
    tick(11_000);
    routes['/api/v1/auth/verify'] = enterpriseRoutes()['/api/v1/auth/verify'];
    fail();
    expect((await discoverCapabilities(t, { ...opts, force: true })).capabilities).toMatchObject(degraded);
  });
});
