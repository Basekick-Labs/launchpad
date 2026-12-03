import { beforeEach, describe, expect, it, vi } from 'vitest';

// The routes below import $env/* and $app/*, which do not resolve under plain
// vitest (see vitest.config.ts), so they are mocked here. The invite routes
// send an email; the mock keeps the suite away from any mail provider.
vi.mock('$env/dynamic/private', () => ({
  env: { LAUNCHPAD_JWT_SECRET: 'test-only-secret-not-for-deployment' },
}));
vi.mock('$app/environment', () => ({ dev: false }));
vi.mock('$lib/server/email', () => ({ sendInviteEmail: vi.fn(async () => {}) }));

import { getDb } from './db';
import { hashPassword, verifyToken } from './auth';
import { POST as signup } from '../../routes/api/v1/auth/signup/+server';
import { POST as login } from '../../routes/api/v1/auth/login/+server';
import { GET as openInviteLink } from '../../routes/invite/[token]/+server';
import { POST as createOrgInvitation } from '../../routes/api/v1/orgs/[org_id]/invitations/+server';
import { POST as createPlatformInvitation } from '../../routes/api/v1/admin/users/invite/+server';

// Each signup and login runs bcrypt at the production cost; leave room for slow CI runners.
vi.setConfig({ testTimeout: 20_000 });

const COOKIE = 'arc_pending_invite';
const PASSWORD = 'Password-123';
const BASE = 'http://127.0.0.1:5173';
const ORG = 'org-1';
const OWNER = { id: 'owner-1', email: 'owner@example.test', first_name: 'Owner', last_name: null, is_operator: 1 };

// A browser's cookie jar, reduced to what these routes use. It records which
// cookies were deleted, by name.
function browser(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const deleted: string[] = [];
  return {
    jar,
    deleted,
    get: (name: string) => jar.get(name),
    set: (name: string, value: string) => {
      jar.set(name, value);
    },
    delete: (name: string) => {
      deleted.push(name);
      jar.delete(name);
    },
  };
}
type Browser = ReturnType<typeof browser>;

// The signup and login limiters count per client address; give every call its own.
let addressCounter = 0;
const nextAddress = () => `10.115.${Math.floor(++addressCounter / 250)}.${(addressCounter % 250) + 1}`;

function jsonRequest(path: string, body: unknown) {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function callSignup(email: string, cookies: Browser) {
  const res = await signup({
    request: jsonRequest('/api/v1/auth/signup', { email, password: PASSWORD, first_name: 'New' }),
    cookies,
    getClientAddress: nextAddress,
  } as any);
  return { status: res.status, body: await res.json() };
}

async function callLogin(email: string, cookies: Browser) {
  const res = await login({
    request: jsonRequest('/api/v1/auth/login', { email, password: PASSWORD }),
    cookies,
    getClientAddress: nextAddress,
  } as any);
  return { status: res.status, body: await res.json() };
}

// GET /invite/<token>; returns the redirect target.
async function openInvite(token: string, cookies: Browser, user: { id: string; email: string } | null = null) {
  try {
    await openInviteLink({ params: { token }, locals: { user }, cookies } as any);
  } catch (e: any) {
    if (e && typeof e.status === 'number' && typeof e.location === 'string') return e.location as string;
    throw e;
  }
  throw new Error('expected a redirect');
}

// Invitations are created through the app's own routes.
async function inviteToOrg(email: string, role: string) {
  const res = await createOrgInvitation({
    request: jsonRequest(`/api/v1/orgs/${ORG}/invitations`, { email, role }),
    params: { org_id: ORG },
    locals: { user: OWNER },
    url: new URL(`${BASE}/api/v1/orgs/${ORG}/invitations`),
  } as any);
  expect(res.status).toBe(201);
  return (getDb().prepare('SELECT token FROM org_invitations WHERE email = ?').get(email) as { token: string }).token;
}

async function inviteOperator(email: string) {
  const res = await createPlatformInvitation({
    request: jsonRequest('/api/v1/admin/users/invite', { email, super_admin: true }),
    params: {},
    locals: { user: OWNER },
    url: new URL(`${BASE}/api/v1/admin/users/invite`),
  } as any);
  expect(res.status).toBe(201);
  const { inviteUrl } = (await res.json()).invitation as { inviteUrl: string };
  return inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
}

let passwordHash = '';

function addUser(id: string, email: string) {
  getDb().prepare(
    'INSERT INTO users (id, email, password_hash, first_name, email_verified) VALUES (?, ?, ?, ?, 1)',
  ).run(id, email, passwordHash, 'Existing');
  return { id, email };
}

async function seed() {
  if (!passwordHash) passwordHash = await hashPassword(PASSWORD);
  const db = getDb();
  db.exec('DELETE FROM org_invitations; DELETE FROM org_members; DELETE FROM organizations; DELETE FROM users;');
  db.prepare(
    'INSERT INTO users (id, email, password_hash, first_name, email_verified, is_operator) VALUES (?, ?, ?, ?, 1, 1)',
  ).run(OWNER.id, OWNER.email, passwordHash, OWNER.first_name);
  db.prepare('INSERT INTO organizations (id, name, owner_user_id) VALUES (?, ?, ?)').run(ORG, 'Inviting Team', OWNER.id);
  db.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'owner')").run(ORG, OWNER.id);
}

function userByEmail(email: string) {
  return getDb().prepare('SELECT id, is_operator, token_version FROM users WHERE email = ?').get(email) as
    | { id: string; is_operator: number; token_version: number }
    | undefined;
}

function roleInOrg(userId: string) {
  return (getDb().prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?').get(ORG, userId) as
    | { role: string }
    | undefined)?.role;
}

function invitationExists(token: string) {
  return getDb().prepare('SELECT 1 FROM org_invitations WHERE token = ?').get(token) !== undefined;
}

// Opens the link logged out, as the invitee's browser does first.
async function followLinkLoggedOut(token: string, cookies: Browser) {
  await openInvite(token, cookies);
  expect(cookies.jar.get(COOKIE)).toBe(token);
}

describe('signup from an invitation (#114)', () => {
  beforeEach(seed);

  it('joins the inviting organization with the invited role and consumes the invitation', async () => {
    const token = await inviteToOrg('new@example.test', 'viewer');
    const cookies = browser();
    await followLinkLoggedOut(token, cookies);

    const res = await callSignup('new@example.test', cookies);

    expect(res.status).toBe(201);
    const user = userByEmail('new@example.test')!;
    expect(roleInOrg(user.id)).toBe('viewer');
    expect(user.is_operator).toBe(0);
    expect(invitationExists(token)).toBe(false);
    expect(res.body.redirectTo).toBe('/dashboard?joined=Inviting%20Team');
    expect(cookies.deleted).toContain(COOKIE);
    expect(cookies.jar.has('arc_session')).toBe(true);
  });

  it('operator invitation: operator flag and admin membership, usable straight away', async () => {
    const token = await inviteOperator('op@example.test');
    const cookies = browser();
    await followLinkLoggedOut(token, cookies);

    const res = await callSignup('op@example.test', cookies);

    expect(res.status).toBe(201);
    const user = userByEmail('op@example.test')!;
    expect(user.is_operator).toBe(1);
    expect(roleInOrg(user.id)).toBe('admin');
    expect(invitationExists(token)).toBe(false);
    // hooks.server.ts rejects a session whose tv differs from token_version.
    const session = verifyToken(cookies.jar.get('arc_session')!);
    expect(session?.tv).toBe(user.token_version);
  });

  it('a 409 for a registered email keeps the invitation and the cookie, and logging in accepts it', async () => {
    const existing = addUser('exist-1', 'existing@example.test');
    const token = await inviteToOrg(existing.email, 'member');
    const cookies = browser();
    await followLinkLoggedOut(token, cookies);

    expect((await callSignup(existing.email, cookies)).status).toBe(409);
    expect(invitationExists(token)).toBe(true);
    expect(cookies.deleted).not.toContain(COOKIE);

    const res = await callLogin(existing.email, cookies);
    expect(res.body.redirectTo).toBe(`/invite/${token}`);
    expect(await openInvite(token, cookies, existing)).toBe('/dashboard?joined=Inviting%20Team');
    expect(roleInOrg(existing.id)).toBe('member');
  });

  it('an invitation is used once', async () => {
    const token = await inviteToOrg('once@example.test', 'member');
    const first = browser();
    await followLinkLoggedOut(token, first);
    expect((await callSignup('once@example.test', first)).status).toBe(201);

    // Another browser still holding the same link.
    expect((await callSignup('once@example.test', browser({ [COOKIE]: token }))).status).toBe(403);
    expect((await callSignup('twice@example.test', browser({ [COOKIE]: token }))).status).toBe(403);
    expect(userByEmail('twice@example.test')).toBeUndefined();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM org_members WHERE org_id = ?').get(ORG)).toEqual({ n: 2 });
  });

  it('answers a registered and an unregistered email alike when the invitation does not match', async () => {
    addUser('exist-1', 'registered@example.test');
    const someoneElsesLink = await inviteToOrg('invited@example.test', 'member');

    for (const cookieValue of ['not-a-real-token', someoneElsesLink]) {
      const probe = async (email: string) => {
        const cookies = browser({ [COOKIE]: cookieValue });
        const res = await callSignup(email, cookies);
        return { ...res, deleted: cookies.deleted };
      };
      const registered = await probe('registered@example.test');
      const unregistered = await probe('unregistered@example.test');

      expect(registered.status).toBe(403);
      expect(registered).toEqual(unregistered);
    }
    expect(userByEmail('unregistered@example.test')).toBeUndefined();
    expect(invitationExists(someoneElsesLink)).toBe(true);
  });

  it('a signup with another email keeps the cookie, so the invitee can retry with the invited one', async () => {
    const token = await inviteToOrg('right@example.test', 'member');
    const cookies = browser();
    await followLinkLoggedOut(token, cookies);

    expect((await callSignup('wrong@example.test', cookies)).status).toBe(403);
    expect(cookies.deleted).not.toContain(COOKIE);
    expect(userByEmail('wrong@example.test')).toBeUndefined();
    expect(invitationExists(token)).toBe(true);

    expect((await callSignup('right@example.test', cookies)).status).toBe(201);
    expect(roleInOrg(userByEmail('right@example.test')!.id)).toBe('member');
  });

  it('a signup with an unknown token clears the cookie', async () => {
    const cookies = browser({ [COOKIE]: 'unknown-token' });
    expect((await callSignup('ghost@example.test', cookies)).status).toBe(403);
    expect(cookies.deleted).toContain(COOKIE);
  });
});

describe('/invite/<token> (#114)', () => {
  beforeEach(seed);

  it('signing in with the wrong account first, then with the invited one, accepts the invitation', async () => {
    const invited = addUser('exist-1', 'existing@example.test');
    const other = addUser('other-1', 'other@example.test');
    const token = await inviteToOrg(invited.email, 'member');
    const cookies = browser();
    await followLinkLoggedOut(token, cookies);

    expect((await callLogin(other.email, cookies)).body.redirectTo).toBe(`/invite/${token}`);
    expect(await openInvite(token, cookies, other)).toBe('/login?error=invite_wrong_account');
    expect(cookies.deleted).not.toContain(COOKIE);
    expect(roleInOrg(other.id)).toBeUndefined();

    expect((await callLogin(invited.email, cookies)).body.redirectTo).toBe(`/invite/${token}`);
    expect(await openInvite(token, cookies, invited)).toBe('/dashboard?joined=Inviting%20Team');
    expect(roleInOrg(invited.id)).toBe('member');
    expect(invitationExists(token)).toBe(false);
  });

  it('a dead link clears the cookie when the cookie holds that link', async () => {
    const deadToken = 'd'.repeat(64); // shaped like a real token
    const cookies = browser({ [COOKIE]: deadToken });
    expect(await openInvite(deadToken, cookies)).toBe('/login?error=invite_invalid');
    expect(cookies.deleted).toContain(COOKIE);
  });

  it('a dead link clears a cookie value that cannot be an invitation token', async () => {
    // A value that is not 64 hex characters can never match an invitation link.
    const cookies = browser({ [COOKIE]: 'not-a-token' });
    expect(await openInvite('abc', cookies)).toBe('/login?error=invite_invalid');
    expect(cookies.deleted).toContain(COOKIE);
  });

  it('a dead link leaves the cookie of another pending invitation alone', async () => {
    const token = await inviteToOrg('pending@example.test', 'member');
    const cookies = browser();
    await followLinkLoggedOut(token, cookies);

    expect(await openInvite('dead-token', cookies)).toBe('/login?error=invite_invalid');
    expect(cookies.deleted).not.toContain(COOKIE);
    expect(cookies.jar.get(COOKIE)).toBe(token);

    expect((await callSignup('pending@example.test', cookies)).status).toBe(201);
    expect(roleInOrg(userByEmail('pending@example.test')!.id)).toBe('member');
  });
});
