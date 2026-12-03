import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// Every cookie this app sets carries `secure: deploymentIsHttps`. A delete has
// to carry the same flag: SvelteKit defaults `secure` to true except on
// http://localhost, and a browser ignores a `Secure` Set-Cookie sent from a
// plain-HTTP origin, so on a plain-HTTP deployment a bare `cookies.delete`
// is dropped and the cookie survives (logout leaves the session in place).
//
// `deploymentIsHttps` is computed once, at module evaluation, from
// LAUNCHPAD_BASE_URL. Each case therefore resets the module graph, mocks
// $env/dynamic/private for that deployment and imports the routes again.
// Resetting also discards the `:memory:` database singleton, so every case
// seeds its own data through the freshly imported db module.

// Each signup runs bcrypt at the production cost; leave room for slow CI runners.
vi.setConfig({ testTimeout: 20_000 });

const SECRET = 'test-only-secret-not-for-deployment';
const PASSWORD = 'Password-123';

type CookieOptions = Record<string, unknown>;
type Write = { name: string; value: string; options: CookieOptions; applied: boolean };

// A browser cookie jar behind SvelteKit's `cookies` API, reduced to what these
// routes use. It models the two rules this bug is made of:
//  - SvelteKit's defaults (kit/src/runtime/server/cookie.js, get_cookies):
//    httpOnly, sameSite=lax and `secure` true unless the request is
//    http://localhost; `delete(name, opts)` is `set(name, '', {...opts, maxAge: 0})`.
//  - The browser: a `Secure` cookie written from an http:// origin is ignored.
function browserAt(origin: string, initial: Record<string, string> = {}) {
  const url = new URL(origin);
  const defaults = {
    httpOnly: true,
    sameSite: 'lax',
    secure: !(url.hostname === 'localhost' && url.protocol === 'http:'),
  };
  const jar = new Map(Object.entries(initial));
  const writes: Write[] = [];
  const set = (name: string, value: string, options: CookieOptions) => {
    const effective: CookieOptions = { ...defaults, ...options };
    const applied = !(effective.secure && url.protocol === 'http:');
    writes.push({ name, value, options: effective, applied });
    if (!applied) return;
    if (effective.maxAge === 0) jar.delete(name);
    else jar.set(name, value);
  };
  return {
    jar,
    writes,
    get: (name: string) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set,
    delete: (name: string, options: CookieOptions) => set(name, '', { ...options, maxAge: 0 }),
    serialize: () => '',
  };
}
type Browser = ReturnType<typeof browserAt>;

const clearsOf = (b: Browser, name: string) => b.writes.filter((w) => w.name === name && w.options.maxAge === 0);
const setsOf = (b: Browser, name: string) => b.writes.filter((w) => w.name === name && w.options.maxAge !== 0);

// Loads the routes as a deployment with this LAUNCHPAD_BASE_URL would.
async function deployment(baseUrl: string | undefined) {
  vi.resetModules();
  vi.doMock('$env/dynamic/private', () => ({
    env: { LAUNCHPAD_JWT_SECRET: SECRET, ...(baseUrl === undefined ? {} : { LAUNCHPAD_BASE_URL: baseUrl }) },
  }));
  vi.doMock('$app/environment', () => ({ dev: false }));
  vi.doMock('$lib/server/email', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./email')>()),
    sendInviteEmail: vi.fn(async () => {}),
    sendWelcomeEmail: vi.fn(async () => {}),
  }));
  // hooks.server.ts schedules background jobs at module evaluation; keep them
  // inert (mocked, and scheduled on a fake clock that is then discarded).
  vi.doMock('$lib/server/instance', () => ({
    purgeExpiredInstances: vi.fn(),
    refreshAllInstanceHealth: vi.fn(async () => {}),
  }));
  vi.doMock('$lib/server/alertEvaluator', () => ({ evaluateAlerts: vi.fn(async () => {}) }));
  vi.doMock('$lib/server/gchatAlert', () => ({ notifyOps: vi.fn(async () => {}), cleanupAlertDedup: vi.fn() }));
  vi.doMock('$lib/server/instanceChangeLog', () => ({ purgeOldChanges: vi.fn() }));

  // Everything except hooks is imported on real timers: bcryptjs captures
  // setImmediate when it loads, and a fake one would hang every hash.
  const db = (await import('./db')).getDb();
  const auth = await import('./auth');
  const logout = (await import('../../routes/api/v1/auth/logout/+server')).POST;
  const signup = (await import('../../routes/api/v1/auth/signup/+server')).POST;
  const invite = (await import('../../routes/invite/[token]/+server')).GET;
  vi.useFakeTimers();
  let hooks: typeof import('../../hooks.server');
  try {
    hooks = await import('../../hooks.server');
  } finally {
    vi.useRealTimers();
  }
  return { db, auth, handle: hooks.handle, logout, signup, invite };
}
type Deployment = Awaited<ReturnType<typeof deployment>>;

let addressCounter = 0;
const nextAddress = () => `10.116.${Math.floor(++addressCounter / 250)}.${(addressCounter % 250) + 1}`;

function addUser(d: Deployment, id: string, email: string, tokenVersion = 0) {
  d.db.prepare(
    'INSERT INTO users (id, email, password_hash, first_name, email_verified, token_version) VALUES (?, ?, ?, ?, 1, ?)',
  ).run(id, email, 'unused', 'Test', tokenVersion);
  return { id, email, first_name: 'Test', last_name: '', is_operator: false };
}

function addInvitation(d: Deployment, email: string) {
  const owner = addUser(d, 'owner-1', 'owner@example.test');
  d.db.prepare('INSERT INTO organizations (id, name, owner_user_id) VALUES (?, ?, ?)').run('org-1', 'Org One', owner.id);
  const token = 'a'.repeat(64);
  d.db.prepare(
    "INSERT INTO org_invitations (id, org_id, email, role, token, invited_by, expires_at) VALUES (?, 'org-1', ?, 'member', ?, ?, datetime('now', '+1 day'))",
  ).run('inv-1', email, token, owner.id);
  return token;
}

async function redirectOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (e: any) {
    if (e && typeof e.status === 'number' && typeof e.location === 'string') return e.location as string;
    throw e;
  }
  throw new Error('expected a redirect');
}

afterEach(() => {
  vi.useRealTimers();
});

const DEPLOYMENTS = [
  // The case that was broken: plain HTTP on a name other than localhost.
  { name: 'plain HTTP (LAUNCHPAD_BASE_URL=http://launchpad.internal:3000)', baseUrl: 'http://launchpad.internal:3000', origin: 'http://launchpad.internal:3000', secure: false },
  { name: 'HTTPS (LAUNCHPAD_BASE_URL=https://launchpad.example)', baseUrl: 'https://launchpad.example', origin: 'https://launchpad.example', secure: true },
  // Unset in production means "assume HTTPS"; served over https it must keep Secure.
  { name: 'LAUNCHPAD_BASE_URL unset, served over https', baseUrl: undefined, origin: 'https://launchpad.example', secure: true },
];

describe.each(DEPLOYMENTS)('cookie clears match their set: $name', ({ baseUrl, origin, secure }) => {
  // Every clearing write carries the deployment's `secure` and path '/', and the browser applies it.
  function expectCleared(b: Browser, name: string) {
    const clears = clearsOf(b, name);
    expect(clears.length).toBeGreaterThan(0);
    for (const c of clears) {
      expect(c.options).toMatchObject({ path: '/', secure });
      expect(c.applied).toBe(true);
    }
    expect(b.jar.has(name)).toBe(false);
  }

  it('logout removes the session cookie', async () => {
    const d = await deployment(baseUrl);
    const b = browserAt(origin, { arc_session: 'session-value' });
    const url = new URL('/api/v1/auth/logout', origin);
    const res = await d.logout({
      cookies: b,
      locals: { user: null },
      request: new Request(url, { method: 'POST' }),
      url,
    } as any);
    expect(res.status).toBe(200);
    expectCleared(b, 'arc_session');
  });

  it('hooks clear a session cookie that is not a valid token, and still resolve the request', async () => {
    const d = await deployment(baseUrl);
    addUser(d, 'user-1', 'user@example.test');
    const b = browserAt(origin, { arc_session: 'not-a-jwt' });
    const url = new URL('/dashboard', origin);
    const event: any = { cookies: b, url, request: new Request(url), locals: {} };
    const resolveFn = vi.fn(async () => new Response('ok'));
    await d.handle({ event, resolve: resolveFn } as any);
    expect(resolveFn).toHaveBeenCalledOnce();
    expect(event.locals.user).toBeNull();
    expectCleared(b, 'arc_session');
  });

  it('hooks clear a revoked session token (token_version moved on), and still resolve the request', async () => {
    const d = await deployment(baseUrl);
    const user = addUser(d, 'user-1', 'user@example.test', 1);
    const stale = d.auth.createToken({ userId: user.id, email: user.email, name: 'Test' }, 0);
    const b = browserAt(origin, { arc_session: stale });
    const url = new URL('/dashboard', origin);
    const event: any = { cookies: b, url, request: new Request(url), locals: {} };
    const resolveFn = vi.fn(async () => new Response('ok'));
    await d.handle({ event, resolve: resolveFn } as any);
    expect(resolveFn).toHaveBeenCalledOnce();
    expect(event.locals.user).toBeNull();
    expectCleared(b, 'arc_session');
  });

  it('signup through an invitation removes the pending-invite cookie', async () => {
    const d = await deployment(baseUrl);
    const token = addInvitation(d, 'invitee@example.test');
    const b = browserAt(origin, { arc_pending_invite: token });
    const res = await d.signup({
      request: new Request(new URL('/api/v1/auth/signup', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'invitee@example.test', password: PASSWORD, first_name: 'New' }),
      }),
      cookies: b,
      getClientAddress: nextAddress,
    } as any);
    expect(res.status).toBe(201);
    expectCleared(b, 'arc_pending_invite');
    // The session it sets uses the same flag, so the browser keeps it.
    expect(setsOf(b, 'arc_session')[0].options.secure).toBe(secure);
    expect(b.jar.has('arc_session')).toBe(true);
  });

  it('signup with an unknown invitation token removes the pending-invite cookie', async () => {
    const d = await deployment(baseUrl);
    addUser(d, 'user-1', 'user@example.test');
    const b = browserAt(origin, { arc_pending_invite: 'b'.repeat(64) });
    const res = await d.signup({
      request: new Request(new URL('/api/v1/auth/signup', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'stranger@example.test', password: PASSWORD, first_name: 'New' }),
      }),
      cookies: b,
      getClientAddress: nextAddress,
    } as any);
    expect(res.status).toBe(403);
    expectCleared(b, 'arc_pending_invite');
  });

  it('an invite link with an unknown token removes the pending-invite cookie it held', async () => {
    const d = await deployment(baseUrl);
    const dead = 'c'.repeat(64);
    const b = browserAt(origin, { arc_pending_invite: dead });
    const location = await redirectOf(() => d.invite({ params: { token: dead }, locals: { user: null }, cookies: b } as any));
    expect(location).toBe('/login?error=invite_invalid');
    expectCleared(b, 'arc_pending_invite');
  });

  it('accepting an invite while signed in removes the pending-invite cookie', async () => {
    const d = await deployment(baseUrl);
    const token = addInvitation(d, 'invitee@example.test');
    const user = addUser(d, 'user-1', 'invitee@example.test');
    const b = browserAt(origin, { arc_pending_invite: token });
    const location = await redirectOf(() => d.invite({ params: { token }, locals: { user }, cookies: b } as any));
    expect(location).toBe('/dashboard?joined=Org%20One');
    expectCleared(b, 'arc_pending_invite');
  });
});

describe('cookie clears go through clearCookie', () => {
  // A bare `cookies.delete(name, { path: '/' })` reintroduces the bug on
  // plain-HTTP deployments; the only one allowed is inside clearCookie.
  it('no source file outside src/lib/server/auth.ts calls cookies.delete(', () => {
    const root = resolve(__dirname, '../..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|js|svelte)$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name)) {
          const rel = relative(root, path);
          if (rel !== join('lib', 'server', 'auth.ts') && readFileSync(path, 'utf-8').includes('cookies.delete(')) {
            offenders.push(rel);
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
    expect(readFileSync(join(root, 'lib', 'server', 'auth.ts'), 'utf-8')).toContain('export function clearCookie(');
  });
});

describe('logout revokes the session server-side', () => {
  const ORIGIN = 'http://launchpad.internal:3000';

  // Runs the session hook for a request carrying this token; returns the user it resolved.
  async function sessionUser(d: Deployment, token: string) {
    const b = browserAt(ORIGIN, { arc_session: token });
    const url = new URL('/dashboard', ORIGIN);
    const event: any = { cookies: b, url, request: new Request(url), locals: {} };
    await d.handle({ event, resolve: async () => new Response('ok') } as any);
    return event.locals.user as { id: string } | null;
  }

  async function signedIn(d: Deployment) {
    const user = addUser(d, 'user-1', 'user@example.test');
    const token = d.auth.createToken({ userId: user.id, email: user.email, name: 'Test' }, 0);
    expect(await sessionUser(d, token)).toMatchObject({ id: user.id });
    return { user, token };
  }

  // POST /api/v1/auth/logout. `serverOrigin` is what SvelteKit sees as url.origin
  // (adapter-node derives it from ORIGIN, or defaults the protocol to https).
  async function logoutWith(
    d: Deployment,
    token: string | null,
    origin: string | null,
    serverOrigin = ORIGIN,
    browserOrigin = ORIGIN,
  ) {
    const locals = { user: token === null ? null : await sessionUser(d, token) };
    const url = new URL('/api/v1/auth/logout', serverOrigin);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (origin !== null) headers.origin = origin;
    const b = browserAt(browserOrigin, token === null ? {} : { arc_session: token });
    if (token === null) b.jar.set('arc_session', 'stale-value');
    const res = await d.logout({ cookies: b, locals, request: new Request(url, { method: 'POST', headers }), url } as any);
    expect(res.status).toBe(200);
    expect(b.jar.has('arc_session')).toBe(false);
  }

  const tokenVersion = (d: Deployment, id: string) =>
    (d.db.prepare('SELECT token_version FROM users WHERE id = ?').get(id) as { token_version: number }).token_version;

  it('a same-origin logout bumps token_version, and the old token is then rejected', async () => {
    const d = await deployment(ORIGIN);
    const { user, token } = await signedIn(d);
    await logoutWith(d, token, ORIGIN);
    expect(tokenVersion(d, user.id)).toBe(1);
    expect(await sessionUser(d, token)).toBeNull();
  });

  it.each([
    ['from another origin', 'https://attacker.example'],
    ['without an Origin header', null],
  ])('a logout %s only clears the cookie', async (_label, origin) => {
    const d = await deployment(ORIGIN);
    const { user, token } = await signedIn(d);
    await logoutWith(d, token, origin);
    expect(tokenVersion(d, user.id)).toBe(0);
    expect(await sessionUser(d, token)).toMatchObject({ id: user.id });
  });

  it('accepts the LAUNCHPAD_BASE_URL origin when url.origin differs (adapter-node without ORIGIN defaults to https)', async () => {
    const d = await deployment(ORIGIN);
    const { user, token } = await signedIn(d);
    await logoutWith(d, token, ORIGIN, 'https://launchpad.internal:3000');
    expect(tokenVersion(d, user.id)).toBe(1);
  });

  it('an invalid LAUNCHPAD_BASE_URL is ignored: only url.origin matches', async () => {
    // Invalid falls back to the production default (HTTPS), so serve over https.
    const HTTPS = 'https://launchpad.example';
    const d = await deployment('not a url');
    const { user, token } = await signedIn(d);
    await logoutWith(d, token, 'not a url', HTTPS, HTTPS);
    expect(tokenVersion(d, user.id)).toBe(0);
    await logoutWith(d, token, HTTPS, HTTPS, HTTPS);
    expect(tokenVersion(d, user.id)).toBe(1);
  });

  it('a LAUNCHPAD_BASE_URL without a scheme never matches Origin: null', async () => {
    const d = await deployment('localhost:3000');
    const { user, token } = await signedIn(d);
    await logoutWith(d, token, 'null');
    expect(tokenVersion(d, user.id)).toBe(0);
  });

  it('a logged-out same-origin logout clears the cookie and writes nothing', async () => {
    const d = await deployment(ORIGIN);
    const prepare = vi.spyOn(d.db, 'prepare');
    await logoutWith(d, null, ORIGIN);
    expect(prepare.mock.calls.filter(([sql]) => /UPDATE/i.test(String(sql)))).toEqual([]);
    prepare.mockRestore();
  });

  it('a failed revocation is logged, and the logout still clears the cookie', async () => {
    const d = await deployment(ORIGIN);
    const { user, token } = await signedIn(d);
    const locals = { user: await sessionUser(d, token) };
    const prepare = vi.spyOn(d.db, 'prepare').mockImplementation(() => {
      throw new Error('database is locked');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const url = new URL('/api/v1/auth/logout', ORIGIN);
      const b = browserAt(ORIGIN, { arc_session: token });
      const res = await d.logout({
        cookies: b,
        locals,
        request: new Request(url, { method: 'POST', headers: { origin: ORIGIN } }),
        url,
      } as any);
      expect(res.status).toBe(200);
      expect(b.jar.has('arc_session')).toBe(false);
      expect(logged).toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      logged.mockRestore();
    }
    expect(tokenVersion(d, user.id)).toBe(0);
  });
});

describe('email verification', () => {
  const ORIGIN = 'http://launchpad.internal:3000';

  // A verification link issues its session at token_version 0 (never the
  // user's current version: that would let it stand in for MFA and outlive a
  // revocation). For a user whose version moved on, such a session would be
  // rejected, so the link must set no session at all rather than overwrite a
  // valid one.
  async function setup(tokenVersion: number, mfa = false) {
    const d = await deployment(ORIGIN);
    const verify = (await import('../../routes/auth/verify/+server')).GET;
    const { hashToken } = await import('./email');
    const user = addUser(d, 'user-1', 'user@example.test', tokenVersion);
    d.db.prepare('UPDATE users SET email_verified = 0 WHERE id = ?').run(user.id);
    if (mfa) d.db.prepare("UPDATE users SET mfa_secret = 'secret', mfa_enabled_at = datetime('now') WHERE id = ?").run(user.id);
    d.db.prepare('INSERT INTO email_verification_tokens (token, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hashToken('verify-me'), user.id, new Date(Date.now() + 3_600_000).toISOString());
    const sessionUser = async (token: string) => {
      const b = browserAt(ORIGIN, { arc_session: token });
      const url = new URL('/dashboard', ORIGIN);
      const event: any = { cookies: b, url, request: new Request(url), locals: {} };
      await d.handle({ event, resolve: async () => new Response('ok') } as any);
      return event.locals.user as { id: string } | null;
    };
    const run = (b: Browser, locals: { user: unknown }) =>
      redirectOf(() => verify({ url: new URL('/auth/verify?token=verify-me', ORIGIN), cookies: b, locals } as any));
    const verified = () =>
      (d.db.prepare('SELECT email_verified FROM users WHERE id = ?').get(user.id) as { email_verified: number }).email_verified;
    return { d, user, sessionUser, run, verified };
  }

  it('keeps the current session of a signed-in user whose token_version moved on', async () => {
    const { d, user, sessionUser, run, verified } = await setup(2);
    const current = d.auth.createToken({ userId: user.id, email: user.email, name: 'Test' }, 2);
    const locals = { user: await sessionUser(current) };
    expect(locals.user).toMatchObject({ id: user.id });
    const b = browserAt(ORIGIN, { arc_session: current });
    expect(await run(b, locals)).toBe('/dashboard');
    expect(setsOf(b, 'arc_session')).toEqual([]);
    expect(b.jar.get('arc_session')).toBe(current);
    expect(await sessionUser(current)).toMatchObject({ id: user.id });
    expect(verified()).toBe(1);
  });

  it('sends a signed-out user whose token_version moved on to /login, with no session', async () => {
    const { run, verified } = await setup(1);
    const b = browserAt(ORIGIN);
    expect(await run(b, { user: null })).toBe('/login');
    expect(setsOf(b, 'arc_session')).toEqual([]);
    expect(verified()).toBe(1);
  });

  it('keeps the pending-invite redirect for a user whose token_version moved on', async () => {
    const { run } = await setup(1);
    const pending = 'f'.repeat(64);
    const b = browserAt(ORIGIN, { arc_pending_invite: pending });
    expect(await run(b, { user: null })).toBe(`/invite/${pending}`);
    expect(setsOf(b, 'arc_session')).toEqual([]);
  });

  it('gives an MFA user (token_version >= 1) no session', async () => {
    const { run } = await setup(1, true);
    const b = browserAt(ORIGIN);
    expect(await run(b, { user: null })).toBe('/login');
    expect(setsOf(b, 'arc_session')).toEqual([]);
    expect(b.jar.has('arc_session')).toBe(false);
  });

  it('issues a session at token_version 0 to a user still at 0, as before', async () => {
    const { user, sessionUser, run } = await setup(0);
    const b = browserAt(ORIGIN);
    expect(await run(b, { user: null })).toBe('/dashboard');
    const session = b.jar.get('arc_session');
    expect(session).toBeTruthy();
    expect(await sessionUser(session!)).toMatchObject({ id: user.id });
  });
});
