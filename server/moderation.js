// Moderation: bans, timeouts, the audit log, and managing a space's invites.
// `kit` is the set of helpers the main app shares with its feature modules.

const TIMEOUT_MAX_SECONDS = 28 * 24 * 60 * 60;

export function registerModeration(kit) {
  const { db, hub, route, v, HttpError, P, acl, allow, USER_COLS, NEVER, spaceAccess, spaceMemberIds, memberView, removeMember, audit, person } = kit;

  /** People act only on those who stand below them. Returns the target's membership, if any. */
  function requireAbove(actor, spaceId, targetId, bit, selfMessage) {
    allow(actor.perms, bit);
    if (targetId === actor.id) throw new HttpError(400, 'invalid_target', selfMessage);
    const target = acl.member(spaceId, targetId);
    if (target && actor.rank <= acl.rankOf(spaceId, target, actor.rules)) {
      throw new HttpError(403, 'forbidden', 'You can only do that to members below your own role.');
    }
    return target;
  }

  const actorOf = (ctx, spaceId) => ({ id: ctx.user.id, ...spaceAccess(ctx.user.id, spaceId) });
  const requirePerm = (ctx, spaceId, bit) => allow(spaceAccess(ctx.user.id, spaceId).perms, bit);

  // -- bans

  route('GET', '/spaces/:id/bans', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requirePerm(ctx, spaceId, P.BAN);
    const rows = db.all(
      `SELECT ${USER_COLS}, b.reason, b.created_at AS createdAt FROM bans b JOIN users u ON u.id = b.user_id
       WHERE b.space_id = ? ORDER BY b.created_at DESC`,
      spaceId,
    );
    return { bans: rows.map((row) => ({ user: person(row), reason: row.reason, createdAt: row.createdAt })) };
  });

  route('PUT', '/spaces/:id/bans/:userId', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    const target = requireAbove(actorOf(ctx, spaceId), spaceId, targetId, P.BAN, 'You cannot ban yourself.');
    if (!db.get('SELECT 1 AS ok FROM users WHERE id = ?', targetId)) throw new HttpError(404, 'not_found', 'User not found.');
    const reason = v.reason((await ctx.optionalJson()).reason);

    db.run('INSERT OR REPLACE INTO bans (space_id, user_id, banned_by, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      spaceId, targetId, ctx.user.id, reason, Date.now());
    if (target) removeMember(spaceId, targetId);
    audit(spaceId, ctx.user.id, 'member.ban', targetId, { reason });
    return { ok: true };
  });

  route('DELETE', '/spaces/:id/bans/:userId', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    requirePerm(ctx, spaceId, P.BAN);
    const { changes } = db.run('DELETE FROM bans WHERE space_id = ? AND user_id = ?', spaceId, targetId);
    if (changes) audit(spaceId, ctx.user.id, 'member.unban', targetId);
    return { ok: true };
  });

  // -- timeouts: the member stays and can read, but cannot post or react until it ends

  route('PUT', '/spaces/:id/members/:userId/timeout', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    const target = requireAbove(actorOf(ctx, spaceId), spaceId, targetId, P.TIMEOUT, 'You cannot time yourself out.');
    if (!target) throw new HttpError(404, 'not_found', 'Member not found.');
    const seconds = v.intIn((await ctx.json()).seconds, 0, TIMEOUT_MAX_SECONDS, 'invalid_timeout', 'seconds');

    const until = seconds === 0 ? 0 : Date.now() + seconds * 1000;
    db.run('UPDATE members SET muted_until = ? WHERE space_id = ? AND user_id = ?', until, spaceId, targetId);
    audit(spaceId, ctx.user.id, seconds === 0 ? 'member.timeout.end' : 'member.timeout', targetId, { seconds });
    const member = memberView(spaceId, targetId);
    hub.send(spaceMemberIds(spaceId), { type: 'member.update', spaceId, member });
    return { member };
  });

  // -- audit log: who did what, newest first

  route('GET', '/spaces/:id/audit', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requirePerm(ctx, spaceId, P.MANAGE_SPACE);
    const beforeParam = ctx.query.get('before');
    const before = beforeParam === null ? Number.MAX_SAFE_INTEGER : Number(beforeParam);
    if (!Number.isInteger(before) || before < 1) throw new HttpError(400, 'invalid_query', 'before must be an entry id.');

    const rows = db.all(
      `SELECT a.id, a.action, a.detail, a.created_at AS createdAt,
              actor.id AS actorId, actor.username AS actorUsername, actor.display_name AS actorName,
              target.id AS targetId, target.username AS targetUsername, target.display_name AS targetName
       FROM audit_log a
       LEFT JOIN users actor ON actor.id = a.actor_id
       LEFT JOIN users target ON target.id = a.target_user_id
       WHERE a.space_id = ? AND a.id < ? ORDER BY a.id DESC LIMIT 51`,
      spaceId, before,
    );
    const entries = rows.slice(0, 50).map((row) => ({
      id: row.id,
      action: row.action,
      detail: JSON.parse(row.detail),
      createdAt: row.createdAt,
      actor: row.actorId ? { id: row.actorId, username: row.actorUsername, displayName: row.actorName } : null,
      target: row.targetId ? { id: row.targetId, username: row.targetUsername, displayName: row.targetName } : null,
    }));
    return { entries, hasMore: rows.length > 50 };
  });

  // -- invites

  route('GET', '/spaces/:id/invites', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requirePerm(ctx, spaceId, P.MANAGE_SPACE);
    const rows = db.all(
      `SELECT i.code, i.uses, i.max_uses AS maxUses, i.expires_at AS expiresAt, i.created_at AS createdAt,
              u.id, u.username, u.display_name AS displayName
       FROM invites i JOIN users u ON u.id = i.created_by
       WHERE i.space_id = ? AND i.expires_at > ? ORDER BY i.created_at DESC`,
      spaceId, Date.now(),
    );
    return {
      invites: rows.map((row) => ({
        code: row.code,
        uses: row.uses,
        maxUses: row.maxUses,
        expiresAt: row.expiresAt >= NEVER ? null : row.expiresAt,
        createdAt: row.createdAt,
        createdBy: { id: row.id, username: row.username, displayName: row.displayName },
      })),
    };
  });

  route('DELETE', '/invites/:code', (ctx) => {
    const invite = db.get('SELECT code, space_id AS spaceId, created_by AS createdBy FROM invites WHERE code = ?', ctx.params.code);
    const member = invite && acl.member(invite.spaceId, ctx.user.id);
    if (!member) throw new HttpError(404, 'invite_not_found', 'That invite is invalid or has expired.');
    if (invite.createdBy !== ctx.user.id) allow(acl.inSpace(invite.spaceId, member), P.MANAGE_SPACE);
    db.run('DELETE FROM invites WHERE code = ?', invite.code);
    return { ok: true };
  });
}
