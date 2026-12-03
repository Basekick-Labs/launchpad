import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { clearCookie } from '$lib/server/auth';

export const POST: RequestHandler = async ({ cookies }) => {
  clearCookie(cookies, 'arc_session');
  return json({ ok: true });
};
