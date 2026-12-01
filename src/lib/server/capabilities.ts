/**
 * Capability discovery for a connected Arc instance (#6).
 *
 * Arc has no capabilities endpoint, so this probes the routes that exist and
 * hands the answers to the pure decision table in $lib/capabilities. Every
 * probe carries the instance's admin token, so discovery does not depend on
 * which Arc routes answer without authentication. Without a stored token,
 * only /health and the public /api/v1/auth/verify are asked, and the rest
 * only when that shows Arc runs without auth.
 *
 * Deliberately free of $env imports (the caller passes allowPrivate) so the
 * module runs under vitest against a real local HTTP server.
 */

import { createHash } from 'node:crypto';
import { safeRequest } from './ssrf.js';
import { getDb } from './db.js';
import {
  CAPABILITIES,
  deriveCapabilities,
  type ClusterInfo,
  parseClusterInfo,
  parseHealthLicense,
  parseSchedulers,
  type InstanceCapabilities,
  type ProbeOutcome,
  type ProbeResults,
} from '../capabilities.js';

export interface DiscoveryTarget {
  id: string;
  endpoint_url: string | null;
  admin_token: string | null;
}

export interface DiscoveryOptions {
  allowPrivate: boolean;
  /** Bypass the cache (admin refresh). Still single-flighted. */
  force?: boolean;
}

const PROBE_TIMEOUT_MS = 5000;
/**
 * Whole-discovery deadline. PROBE_TIMEOUT_MS is idle-only (safeRequest), so a
 * server that drips a byte at a time would otherwise hold the shared in-flight
 * promise, and every caller for that instance, indefinitely.
 */
const DISCOVERY_DEADLINE_MS = 12_000;
/** Enough of a 403 body to tell "admin required" from "requires a license". */
const PROBE_BODY_BYTES = 512;
const HEALTH_MAX_BYTES = 64 * 1024;
/** /api/v1/cluster lists every node with stats. */
const CLUSTER_MAX_BYTES = 1024 * 1024;
/** /api/v1/schedulers lists every scheduled continuous query. */
const SCHEDULERS_MAX_BYTES = 1024 * 1024;

/**
 * Successes are cached long enough that probing does not flood Arc's audit log
 * (with include_reads on, every probe is a row) and failures briefly, so a
 * dead instance does not make every page view wait out the deadline.
 */
const SUCCESS_TTL_MS = 5 * 60 * 1000;
const FAILURE_TTL_MS = 15 * 1000;
/** A forced refresh within this window returns the cached value. */
const MIN_REFRESH_INTERVAL_MS = 10 * 1000;
const SWEEP_THRESHOLD = 256;
/**
 * Stale-if-error for the /api/v1/cluster answer only. When that one probe
 * fails transiently (a transport error or a 5xx) and the same Arc process
 * gave a parsed answer recently, discovery is derived again with that answer
 * standing in, so one failed request does not hide the Cluster tab or turn
 * gated areas into "not enabled" (they read the license feature list from
 * it). Only what derives from that answer is older: the cluster state; the
 * version; which 404 from tiering, query governance, query management and
 * audit reads as disabled or unlicensed (the feature list); the cluster role
 * (reader/compactor) used to mark a running scheduler as not running jobs on
 * this node when Arc's scheduler answer does not say; and whether clustering
 * counts as an available licensed feature, which decides the Enterprise
 * section and the console's RBAC access check when no license is reported,
 * and the expired-license notice. The license (from /health), the token
 * checks and every other probe stay fresh.
 * Bounded twice: for this long after the first failure, and never with an
 * answer older than the success TTL plus this.
 */
const CLUSTER_STALE_IF_ERROR_MS = 60 * 1000;
const CLUSTER_STALE_MAX_AGE_MS = SUCCESS_TTL_MS + CLUSTER_STALE_IF_ERROR_MS;
/**
 * Two /health answers from one Arc process put its start this close together.
 * Arc has sent uptime_sec since its Go server. Without it, or when the
 * process that answered /health started more than this apart from the one
 * that answered it last time, no answer stands in. This only proves that the
 * /health answerer did not restart: behind a load balancer, /health and
 * /api/v1/cluster may come from different nodes, and nodes started within
 * this of each other cannot be told apart.
 */
const ARC_START_TOLERANCE_MS = 5000;
/** Larger uptimes (over 300 years) are not trusted to tell processes apart. */
const MAX_UPTIME_SEC = 1e10;

const GATED = CAPABILITIES.flatMap((d) => (d.probePath ? [{ id: d.id, path: d.probePath }] : []));

/** The last parsed /api/v1/cluster answer, and the Arc process that gave it. */
interface LastCluster {
  info: ClusterInfo;
  fetchedAt: number;
  arcStartedAt: number | null;
}

interface CacheEntry {
  /** The answer from the last probe set, exactly as derived. */
  value: InstanceCapabilities;
  fetchedAt: number;
  expiresAt: number;
  /** `value` with the last good cluster answer standing in, served before `until`. */
  stale: { value: InstanceCapabilities; until: number } | null;
  lastCluster: LastCluster | null;
  /** When the current run of transient /api/v1/cluster failures started. */
  clusterFailingSince: number | null;
}

function served(entry: CacheEntry, now: number): InstanceCapabilities {
  return entry.stale && now < entry.stale.until ? entry.stale.value : entry.value;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<InstanceCapabilities>>();
/** Last logged outcome per connection, so failures log on change, not per call. */
const lastLogged = new Map<string, string>();

/**
 * Keyed by the connection, not just the instance id: after the endpoint or
 * token changes the old entry is simply never read again, and a probe still
 * in flight for the old connection cannot repopulate the new one.
 */
function cacheKey(t: DiscoveryTarget): string {
  const tokenHash = createHash('sha256').update(t.admin_token ?? '').digest('hex').slice(0, 16);
  return `${t.id}|${t.endpoint_url ?? ''}|${tokenHash}`;
}

function sweep(now: number): void {
  if (cache.size <= SWEEP_THRESHOLD) return;
  for (const [k, v] of cache) {
    if (v.expiresAt <= now) {
      cache.delete(k);
      lastLogged.delete(k);
    }
  }
}

/** Test hook: module state is per process, and tests share one. */
export function resetCapabilityCacheForTests(): void {
  cache.clear();
  inFlight.clear();
  lastLogged.clear();
}

interface ProbeContext {
  base: string;
  token: string | null;
  allowPrivate: boolean;
  signal: AbortSignal;
  /** First transport error per path, for the operator log line. */
  errors: Record<string, string>;
  /** When the Arc process that answered /health started, from its uptime_sec. */
  arcStartedAt: number | null;
}

async function probe(
  ctx: ProbeContext,
  path: string,
  size: { truncateResponseAt?: number; maxResponseBytes?: number },
): Promise<ProbeOutcome> {
  try {
    const res = await safeRequest(`${ctx.base}${path}`, {
      allowHttp: true,
      allowPrivate: ctx.allowPrivate,
      method: 'GET',
      headers: ctx.token ? { authorization: `Bearer ${ctx.token}` } : {},
      timeoutMs: PROBE_TIMEOUT_MS,
      signal: ctx.signal,
      ...size,
    });
    return { status: res.status, body: res.body.toString('utf8') };
  } catch (err) {
    ctx.errors[path] = err instanceof Error ? err.message.slice(0, 120) : 'error';
    return null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

const is2xx = (o: ProbeOutcome | undefined): o is NonNullable<ProbeOutcome> => !!o && o.status >= 200 && o.status < 300;

async function runProbes(ctx: ProbeContext): Promise<ProbeResults> {
  const results: ProbeResults = {
    hasToken: !!ctx.token, health: null, tokenPermissions: null, tokenRejected: false, cluster: null, schedulers: null,
    probes: {},
  };
  if (!ctx.base) return results;

  // Round 1: /health and the token check. Arc serves /api/v1/auth/verify
  // publicly, so it costs no auth-failure count, with or without a token.
  // Stamped when /health answers, not after verify: uptime_sec is as of then.
  let healthAt = 0;
  const [health, verify] = await Promise.all([
    probe(ctx, '/health', { maxResponseBytes: HEALTH_MAX_BYTES }).then((o) => {
      healthAt = Date.now();
      return o;
    }),
    probe(ctx, '/api/v1/auth/verify', { maxResponseBytes: HEALTH_MAX_BYTES }),
  ]);
  if (!is2xx(health)) return results;
  const healthBody = asObject(parseJson(health.body));
  results.health = { license: parseHealthLicense(healthBody?.license) };
  const uptime = healthBody?.uptime_sec;
  if (typeof uptime === 'number' && uptime >= 0 && uptime < MAX_UPTIME_SEC) ctx.arcStartedAt = healthAt - uptime * 1000;
  if (!ctx.token) {
    // Arc registers /api/v1/auth/* only when auth is on, so a 404 means no
    // route needs a token and the rest can be probed without one. Anything
    // else (the 401 an auth-on Arc gives a missing token) stops here.
    if (verify?.status !== 404) return results;
    results.arcAuthOff = true;
  }

  if (verify?.status === 401) {
    // Every further probe would be a 401, and an auth-failure tick in Arc.
    results.tokenRejected = true;
    return results;
  }
  if (is2xx(verify)) {
    const perms = asObject(parseJson(verify.body))?.permissions;
    if (Array.isArray(perms) && perms.every((p) => typeof p === 'string')) results.tokenPermissions = perms;
  }
  const tokenIsAdmin = results.tokenPermissions ? results.tokenPermissions.includes('admin') : null;

  // Round 2: /api/v1/cluster and /api/v1/schedulers take any token; the gated
  // areas need admin.
  const gated = tokenIsAdmin === false ? [] : GATED;
  const [cluster, schedulers, ...answers] = await Promise.all([
    probe(ctx, '/api/v1/cluster', { maxResponseBytes: CLUSTER_MAX_BYTES }),
    probe(ctx, '/api/v1/schedulers', { maxResponseBytes: SCHEDULERS_MAX_BYTES }),
    ...gated.map((g) => probe(ctx, g.path, { truncateResponseAt: PROBE_BODY_BYTES })),
  ]);
  results.clusterProbe = cluster;
  // A disabled cluster answers 200 with success:false and the reason.
  if (is2xx(cluster)) results.cluster = parseClusterInfo(parseJson(cluster.body));
  results.schedulersProbe = schedulers;
  // A scheduler that is not running is a 200 too, with the reason.
  if (is2xx(schedulers)) results.schedulers = parseSchedulers(parseJson(schedulers.body));
  gated.forEach((g, i) => {
    results.probes[g.id] = answers[i];
  });
  return results;
}

/** Anything worth a short TTL: an unreachable Arc or a probe that failed. */
function isDegraded(value: InstanceCapabilities): boolean {
  return !value.reachable ||
    Object.values(value.capabilities).some((c) => c.reason === 'unreachable' || c.reason === 'error');
}

/**
 * Record the version the instance reported, or clear it when a successful
 * cluster probe reported none (cluster mode turned off). Only for the
 * connection that was probed: if the endpoint changed meanwhile, the row no
 * longer matches and nothing is written.
 */
function persistVersion(t: DiscoveryTarget, results: ProbeResults, version: string | null): void {
  if (!results.cluster) return; // no answer: leave what is stored
  getDb()
    .prepare(
      `UPDATE instances SET detected_arc_version = ?
       WHERE id = ? AND endpoint_url = ? AND deleted_at IS NULL
         AND detected_arc_version IS NOT ?`,
    )
    .run(version, t.id, t.endpoint_url, version);
}

/**
 * The cluster answer to stand in for a failed /api/v1/cluster probe, and the
 * cluster state to keep. Only a transient failure (transport error or 5xx)
 * from the same Arc process keeps the last answer; anything else (a parsed
 * answer, 401/403/404, a run that never reached the probe, a restart) starts
 * over, and so does the end of the window: nothing is kept that could stand
 * in again before a parsed answer.
 */
function clusterStandIn(
  prev: CacheEntry | undefined,
  results: ProbeResults,
  arcStartedAt: number | null,
  fetchedAt: number,
): { lastCluster: LastCluster | null; failingSince: number | null; standIn: { info: ClusterInfo; until: number } | null } {
  if (results.cluster) {
    return { lastCluster: { info: results.cluster, fetchedAt, arcStartedAt }, failingSince: null, standIn: null };
  }
  const probe = results.clusterProbe;
  const transient = probe === null || (probe !== undefined && probe.status >= 500);
  const last = prev?.lastCluster ?? null;
  // Same process: the starts agree, and the one answering now did not start
  // after the last answer arrived (that would be a restart).
  const sameArc = !!last && last.arcStartedAt !== null && arcStartedAt !== null &&
    Math.abs(arcStartedAt - last.arcStartedAt) <= ARC_START_TOLERANCE_MS &&
    arcStartedAt <= last.fetchedAt;
  const none = { lastCluster: null, failingSince: null, standIn: null };
  if (!transient || !sameArc) return none;
  const failingSince = prev?.clusterFailingSince ?? fetchedAt;
  const until = Math.min(failingSince + CLUSTER_STALE_IF_ERROR_MS, last.fetchedAt + CLUSTER_STALE_MAX_AGE_MS);
  if (fetchedAt >= until) return none;
  return { lastCluster: last, failingSince, standIn: { info: last.info, until } };
}

function logOutcome(
  key: string,
  t: DiscoveryTarget,
  value: InstanceCapabilities,
  servingLastCluster: boolean,
  errors: Record<string, string>,
  ms: number,
): void {
  const failed = Object.entries(value.capabilities)
    .filter(([, c]) => c.state === 'unknown')
    .map(([id, c]) => `${id}:${c.reason}`);
  const summary = `${value.reachable}|${failed.join(',')}|${servingLastCluster}`;
  if (lastLogged.get(key) === summary) return;
  lastLogged.set(key, summary);
  if (value.reachable && failed.length === 0) return; // recovered or healthy: nothing to report
  console.warn('[capabilities] discovery degraded', {
    instance_id: t.id,
    reachable: value.reachable,
    unknown: failed,
    serving_last_cluster_answer: servingLastCluster,
    errors,
    duration_ms: ms,
  });
}

/**
 * Discover what an instance supports. Cached per connection, and concurrent
 * callers share one probe set. A transient /api/v1/cluster failure is
 * answered from the last good cluster answer for a short while, marked
 * `stale` (see CLUSTER_STALE_IF_ERROR_MS). The shared promise is deliberately
 * not tied to any caller's request signal: one client disconnecting must not
 * fail it for the others. DISCOVERY_DEADLINE_MS bounds it instead.
 */
export async function discoverCapabilities(
  t: DiscoveryTarget,
  opts: DiscoveryOptions,
): Promise<InstanceCapabilities> {
  const key = cacheKey(t);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && (opts.force ? now - hit.fetchedAt < MIN_REFRESH_INTERVAL_MS : hit.expiresAt > now)) {
    return served(hit, now);
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  const run = (async () => {
    const started = Date.now();
    const ctx: ProbeContext = {
      base: (t.endpoint_url ?? '').replace(/\/+$/, ''),
      token: t.admin_token,
      allowPrivate: opts.allowPrivate,
      signal: AbortSignal.timeout(DISCOVERY_DEADLINE_MS),
      errors: {},
      arcStartedAt: null,
    };
    try {
      const results = await runProbes(ctx);
      const value = deriveCapabilities(results);
      const fetchedAt = Date.now();
      const { lastCluster, failingSince, standIn } = clusterStandIn(cache.get(key), results, ctx.arcStartedAt, fetchedAt);
      const stale = standIn
        ? { value: { ...deriveCapabilities({ ...results, cluster: standIn.info }), stale: true as const }, until: standIn.until }
        : null;
      // `value` is degraded whenever there is a stand-in, so the failure TTL
      // and the refresh floor pace re-probing exactly as without one.
      const entry: CacheEntry = {
        value,
        fetchedAt,
        expiresAt: fetchedAt + (isDegraded(value) ? FAILURE_TTL_MS : SUCCESS_TTL_MS),
        stale,
        lastCluster,
        clusterFailingSince: failingSince,
      };
      cache.set(key, entry);
      sweep(fetchedAt);
      logOutcome(key, t, value, stale !== null, ctx.errors, fetchedAt - started);
      try {
        // The probed results, never the stand-in: nothing is written when the
        // cluster probe failed.
        persistVersion(t, results, value.version);
      } catch (err) {
        // The value is cached and correct; a locked DB must not fail callers.
        console.warn('[capabilities] could not store detected version', {
          instance_id: t.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return served(entry, fetchedAt);
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, run);
  return run;
}
