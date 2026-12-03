import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySignupInvitation, findSignupInvitation } from './inviteSignup';

describe('signup invitations', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, is_operator INTEGER DEFAULT 0, token_version INTEGER DEFAULT 0);
      CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE org_members (org_id TEXT, user_id TEXT, role TEXT, PRIMARY KEY (org_id, user_id));
      CREATE TABLE org_invitations (
        id TEXT PRIMARY KEY, org_id TEXT, email TEXT, role TEXT, token TEXT UNIQUE,
        grant_operator INTEGER DEFAULT 0, expires_at TEXT NOT NULL
      );
      INSERT INTO users (id) VALUES ('new-user');
      INSERT INTO organizations (id, name) VALUES ('invited-org', 'Invited Org');
      INSERT INTO org_invitations (id, org_id, email, role, token, grant_operator, expires_at)
        VALUES ('invite-1', 'invited-org', 'person@example.com', 'admin', 'valid-token', 1, datetime('now', '+1 hour'));
    `);
  });

  afterEach(() => db.close());

  it('adds the new account to the invited organisation and consumes the invitation atomically', () => {
    const invitation = findSignupInvitation(db, 'valid-token', 'person@example.com');
    expect(invitation).not.toBeNull();

    db.transaction(() => applySignupInvitation(db, 'new-user', invitation!))();

    expect(db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?')
      .get('invited-org', 'new-user')).toEqual({ role: 'admin' });
    expect(db.prepare('SELECT is_operator, token_version FROM users WHERE id = ?').get('new-user'))
      .toEqual({ is_operator: 1, token_version: 0 });
    expect(db.prepare('SELECT id FROM org_invitations WHERE id = ?').get('invite-1')).toBeUndefined();
  });

  it('does not return an invitation for a different email or an expired token', () => {
    expect(findSignupInvitation(db, 'valid-token', 'other@example.com')).toBeNull();
    db.prepare("UPDATE org_invitations SET expires_at = datetime('now', '-1 hour') WHERE id = ?").run('invite-1');
    expect(findSignupInvitation(db, 'valid-token', 'person@example.com')).toBeNull();
    expect(db.prepare('SELECT id FROM org_invitations WHERE id = ?').get('invite-1')).toBeDefined();
  });
});
