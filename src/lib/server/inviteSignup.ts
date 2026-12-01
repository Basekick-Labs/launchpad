import type Database from 'better-sqlite3';

export type SignupInvitation = {
  id: string;
  org_id: string;
  email: string;
  role: string;
  grant_operator: number;
  org_name: string;
};

export function findSignupInvitation(db: Database.Database, token: string, email: string): SignupInvitation | null {
  const invitation = db.prepare(
    `SELECT i.id, i.org_id, i.email, i.role, i.grant_operator, o.name as org_name
     FROM org_invitations i
     JOIN organizations o ON o.id = i.org_id
     WHERE i.token = ? AND i.expires_at > datetime('now')`
  ).get(token) as SignupInvitation | undefined;

  return invitation && invitation.email.toLowerCase() === email ? invitation : null;
}

export function applySignupInvitation(db: Database.Database, userId: string, invitation: SignupInvitation): void {
  db.prepare('INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)')
    .run(invitation.org_id, userId, invitation.role);
  if (invitation.grant_operator === 1) {
    db.prepare('UPDATE users SET is_operator = 1 WHERE id = ?').run(userId);
  }
  db.prepare('DELETE FROM org_invitations WHERE id = ?').run(invitation.id);
}
