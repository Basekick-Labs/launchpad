import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { clearCookie } from '$lib/server/auth';
import { getDb } from '$lib/server/db';

// The public origin from LAUNCHPAD_BASE_URL. `url.origin` is not enough on its
// own: when ORIGIN is unset, adapter-node defaults the protocol to https, so a
// plain-HTTP deployment would never see its own browser Origin match.
const CONFIGURED_ORIGIN = (() => {
  const raw = env.LAUNCHPAD_BASE_URL?.trim();
  if (!raw) return null;
  try {
    // A value without an http(s) scheme (e.g. "host:3000") parses with the
    // opaque origin "null", which must never match a browser's `Origin: null`.
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
})();

export const POST: RequestHandler = async ({ cookies, locals, request, url }) => {
  clearCookie(cookies, 'arc_session');

  // Revoke the session server-side too, so the token stops working even if a
  // browser keeps the cookie. token_version is per user, so this signs out
  // every session of the account. Only for a request from our own origin:
  // SvelteKit's CSRF check covers form bodies only, so a cross-site POST with
  // no body would reach this handler, and it must not be able to sign a user
  // out everywhere. Browsers send Origin on every POST; without it, or from
  // another origin, the cookie is only cleared. A failed revocation is logged
  // and does not fail the logout: the cookie is already cleared.
  const origin = request.headers.get('origin');
  if (locals.user && origin !== null && (origin === url.origin || origin === CONFIGURED_ORIGIN)) {
    try {
      getDb()
        .prepare("UPDATE users SET token_version = token_version + 1, updated_at = datetime('now') WHERE id = ?")
        .run(locals.user.id);
    } catch (err) {
      console.error('[logout] token_version bump failed:', err);
    }
  }
  return json({ ok: true });
};
