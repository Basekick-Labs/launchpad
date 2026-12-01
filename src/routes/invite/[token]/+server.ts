import { redirect, type Cookies } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { deploymentIsHttps } from '$lib/server/auth';
import { getDb } from '$lib/server/db';

// Clear the pending-invite cookie when it holds this link's token, so a dead
// link does not discard another invitation the browser is still holding. Also
// clear a value that cannot be an invitation token (64 hex characters): it can
// never match a link, and would leave the redirect stuck.
function clearPendingInviteFor(cookies: Cookies, token: string): void {
  const pending = cookies.get('arc_pending_invite');
  if (pending !== undefined && (pending === token || !/^[0-9a-f]{64}$/.test(pending))) {
    cookies.delete('arc_pending_invite', { path: '/' });
  }
}

export const GET: RequestHandler = async ({ params, locals, cookies }) => {
  const db = getDb();

  const invitation = db.prepare(`
    SELECT i.*, o.name as org_name
    FROM org_invitations i
    JOIN organizations o ON o.id = i.org_id
    WHERE i.token = ?
  `).get(params.token) as any;

  if (!invitation) {
    clearPendingInviteFor(cookies, params.token);
    throw redirect(302, '/login?error=invite_invalid');
  }

  if (new Date(invitation.expires_at) < new Date()) {
    db.prepare('DELETE FROM org_invitations WHERE id = ?').run(invitation.id);
    clearPendingInviteFor(cookies, params.token);
    throw redirect(302, '/login?error=invite_expired');
  }

  // User is logged in — accept the invite directly
  if (locals.user) {
    // Verify the logged-in user's email matches the invitation. Keep the
    // pending-invite cookie: the login page asks the user to sign in with the
    // invited account, and that login accepts it via this cookie.
    if (locals.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
      throw redirect(302, `/login?error=invite_wrong_account`);
    }

    // Atomically add member + delete invitation (prevents double-click race)
    const acceptInvite = db.transaction(() => {
      db.prepare(
        "INSERT OR IGNORE INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)"
      ).run(invitation.org_id, locals.user!.id, invitation.role);
      if (invitation.grant_operator) {
        db.prepare(
          "UPDATE users SET is_operator = 1, token_version = token_version + 1 WHERE id = ?"
        ).run(locals.user!.id);
      }
      db.prepare('DELETE FROM org_invitations WHERE id = ?').run(invitation.id);
    });
    acceptInvite();

    // Clear pending invite cookie if it exists
    cookies.delete('arc_pending_invite', { path: '/' });

    throw redirect(302, `/dashboard?joined=${encodeURIComponent(invitation.org_name)}`);
  }

  // User is NOT logged in — store invite token in cookie and redirect to auth
  cookies.set('arc_pending_invite', params.token, {
    path: '/',
    httpOnly: true,
    secure: deploymentIsHttps,
    sameSite: 'lax',
    maxAge: 60 * 60 * 24, // 1 day
  });

  // Check if user with this email already exists
  const existingUser = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?')
    .get(invitation.email.toLowerCase());

  if (existingUser) {
    const loginParams = new URLSearchParams({
      email: invitation.email,
      org: invitation.org_name,
    });
    throw redirect(302, `/login?${loginParams.toString()}`);
  } else {
    const signupParams = new URLSearchParams({
      email: invitation.email,
      org: invitation.org_name,
    });
    throw redirect(302, `/signup?${signupParams.toString()}`);
  }
};
