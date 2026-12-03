import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { clearCookie } from '$lib/server/auth';
import { getDb } from '$lib/server/db';

export const POST: RequestHandler = async ({ cookies, locals, request, url }) => {
  // Revoke the session server-side too, so the token stops working even if a
  // browser keeps the cookie. token_version is per user, so this signs out
  // every session of the account. Only for a request from our own origin:
  // SvelteKit's CSRF check covers form bodies only, so a cross-site POST with
  // no body would reach this handler, and it must not be able to sign a user
  // out everywhere. Browsers send Origin on every POST; without it, or from
  // another origin, the cookie is only cleared.
  if (locals.user && request.headers.get('origin') === url.origin) {
    getDb()
      .prepare("UPDATE users SET token_version = token_version + 1, updated_at = datetime('now') WHERE id = ?")
      .run(locals.user.id);
  }
  clearCookie(cookies, 'arc_session');
  return json({ ok: true });
};
