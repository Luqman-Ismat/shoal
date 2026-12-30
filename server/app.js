import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { openDb } from './db.js';
import { HttpError, Router, readJson, sendJson, serveStatic, parseCookies } from './http.js';
import { hashPassword, verifyPassword, burnPasswordCheck, newToken, hashToken, inviteCode, INVITE_PATTERN } from './auth.js';
import { Hub } from './hub.js';
import { RateLimiter } from './ratelimit.js';
import * as v from './validate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const COOKIE = 'shoal_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RANK = { member: 1, admin: 2, owner: 3 };
const LIMITS = { spacesPerUser: 100, roomsPerSpace: 200, emojiPerMessage: 20, socketsPerUser: 10 };

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
};

const MESSAGE_SELECT = `
  SELECT m.id, m.room_id AS roomId, m.body, m.created_at AS createdAt, m.edited_at AS editedAt,
         u.id AS authorId, u.username, u.display_name AS displayName
  FROM messages m JOIN users u ON u.id = m.author_id`;

// Counts messages by other people that are newer than the user's read marker.
// Binds: userId, userId.
const UNREAD = `(
  SELECT COUNT(*) FROM messages m
  WHERE m.room_id = r.id AND m.author_id != ?
    AND m.id > COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = r.id), 0)
)`;

/**
 * Builds a Shoal server. Nothing listens until you call server.listen().
 *
 * options:
 *   dbPath         SQLite file, or ':memory:' (default)
 *   publicDir      folder with the web client
 *   secureCookies  add the Secure flag to the session cookie (use behind HTTPS)
 *   trustProxy     read the client address and host from X-Forwarded-* headers
 *   registration   'open' (default) or 'closed'
 *   rateLimit      set false to turn rate limits off (tests)
 */
export function createApp(options = {}) {
  const config = {
    dbPath: options.dbPath ?? ':memory:',
    publicDir: options.publicDir ?? path.join(HERE, '..', 'public'),
    secureCookies: options.secureCookies ?? false,
    trustProxy: options.trustProxy ?? false,
    registration: options.registration ?? 'open',
    rateLimit: options.rateLimit ?? true,
    log: options.log ?? console,
  };

  const db = openDb(config.dbPath);
  const hub = new Hub();
  const limiter = new RateLimiter();
  const router = new Router();

  // ---------------------------------------------------------------- helpers

  function limit(key, max, windowMs) {
    if (!config.rateLimit) return;
    if (!limiter.hit(key, max, windowMs)) {
      throw new HttpError(429, 'rate_limited', 'Too many requests. Slow down and try again shortly.');
    }
  }

  function clientIp(req) {
    if (config.trustProxy) {
      const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (forwarded.length) return forwarded[forwarded.length - 1];
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  /** Browsers send Origin on every state-changing request; it must be this site. */
  function originAllowed(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true; // not a browser
    const host = (config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    try {
      return new URL(origin).host === String(host).split(',')[0].trim();
    } catch {
      return false;
    }
  }

  function authenticate(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const tokenHash = hashToken(token);
    const row = db.get(
      `SELECT s.expires_at AS expiresAt, u.id, u.username, u.display_name AS displayName
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      tokenHash,
    );
    if (!row || row.expiresAt <= Date.now()) return null;
    return {
      user: { id: row.id, username: row.username, displayName: row.displayName },
      tokenHash,
      expiresAt: row.expiresAt,
    };
  }

  function sessionCookie(value, maxAgeSeconds) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${config.secureCookies ? '; Secure' : ''}`;
  }

  function startSession(res, userId) {
    const token = newToken();
    const now = Date.now();
    db.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      hashToken(token), userId, now, now + SESSION_TTL_MS);
    res.setHeader('Set-Cookie', sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)));
  }

  const ids = (rows) => rows.map((row) => row.id);
  const spaceMemberIds = (spaceId) => ids(db.all('SELECT user_id AS id FROM members WHERE space_id = ?', spaceId));
  const dmMemberIds = (roomId) => ids(db.all('SELECT user_id AS id FROM dm_members WHERE room_id = ?', roomId));
  const roomAudience = (room) => (room.spaceId ? spaceMemberIds(room.spaceId) : dmMemberIds(room.id));

  /** Everyone who can see this user: people in shared spaces and DM partners, plus the user. */
  function relatedUserIds(userId) {
    const rows = db.all(
      `SELECT m2.user_id AS id FROM members m1 JOIN members m2 ON m2.space_id = m1.space_id WHERE m1.user_id = ?
       UNION
       SELECT d2.user_id FROM dm_members d1 JOIN dm_members d2 ON d2.room_id = d1.room_id WHERE d1.user_id = ?`,
      userId, userId,
    );
    return [...new Set([userId, ...ids(rows)])];
  }

  function requireMember(userId, spaceId) {
    const member = db.get('SELECT role FROM members WHERE space_id = ? AND user_id = ?', spaceId, userId);
    if (!member) throw new HttpError(404, 'not_found', 'Space not found.');
    return member;
  }

  function requireRank(member, role) {
    if (RANK[member.role] < RANK[role]) {
      throw new HttpError(403, 'forbidden', 'You do not have permission to do that.');
    }
  }

  /** The room and the caller's role in it. A room you cannot see looks like one that does not exist. */
  function roomAccess(userId, roomId) {
    const room = db.get('SELECT id, space_id AS spaceId, name, topic, position FROM rooms WHERE id = ?', roomId);
    if (room?.spaceId) {
      const member = db.get('SELECT role FROM members WHERE space_id = ? AND user_id = ?', room.spaceId, userId);
      if (member) return { room, role: member.role };
    } else if (room && db.get('SELECT 1 AS ok FROM dm_members WHERE room_id = ? AND user_id = ?', roomId, userId)) {
      return { room, role: 'member' };
    }
    throw new HttpError(404, 'not_found', 'Room not found.');
  }

  function messageAccess(userId, messageId) {
    const message = db.get('SELECT id, room_id AS roomId, author_id AS authorId FROM messages WHERE id = ?', messageId);
    if (!message) throw new HttpError(404, 'not_found', 'Message not found.');
    try {
      return { message, ...roomAccess(userId, message.roomId) };
    } catch {
      throw new HttpError(404, 'not_found', 'Message not found.');
    }
  }

  function reactionsFor(messageIds) {
    const byMessage = new Map();
    if (messageIds.length === 0) return byMessage;
    const rows = db.allUncached(
      `SELECT message_id AS messageId, emoji, user_id AS userId FROM reactions
       WHERE message_id IN (${messageIds.map(() => '?').join(',')}) ORDER BY created_at, rowid`,
      ...messageIds,
    );
    for (const row of rows) {
      let list = byMessage.get(row.messageId);
      if (!list) byMessage.set(row.messageId, (list = []));
      let entry = list.find((item) => item.emoji === row.emoji);
      if (!entry) list.push((entry = { emoji: row.emoji, userIds: [] }));
      entry.userIds.push(row.userId);
    }
    return byMessage;
  }

  function shapeMessages(rows) {
    const reactions = reactionsFor(rows.map((row) => row.id));
    return rows.map((row) => ({
      id: row.id,
      roomId: row.roomId,
      body: row.body,
      createdAt: row.createdAt,
      editedAt: row.editedAt,
      author: { id: row.authorId, username: row.username, displayName: row.displayName },
      reactions: reactions.get(row.id) ?? [],
    }));
  }

  const loadMessage = (messageId) => shapeMessages([db.get(`${MESSAGE_SELECT} WHERE m.id = ?`, messageId)])[0];

  const roomView = (roomId) =>
    db.get('SELECT id, space_id AS spaceId, name, topic, position, 0 AS unread FROM rooms WHERE id = ?', roomId);

  const spaceInfo = (spaceId) => db.get('SELECT id, name, owner_id AS ownerId FROM spaces WHERE id = ?', spaceId);

  /** A space as one member sees it: their role, the rooms, and unread counts. */
  function spaceSummary(userId, spaceId) {
    const space = db.get(
      `SELECT s.id, s.name, s.owner_id AS ownerId, m.role
       FROM spaces s JOIN members m ON m.space_id = s.id AND m.user_id = ? WHERE s.id = ?`,
      userId, spaceId,
    );
    space.rooms = db.all(
      `SELECT r.id, r.space_id AS spaceId, r.name, r.topic, r.position, ${UNREAD} AS unread
       FROM rooms r WHERE r.space_id = ? ORDER BY r.position, r.id`,
      userId, userId, spaceId,
    );
    return space;
  }

  function memberView(spaceId, userId) {
    const member = db.get(
      `SELECT u.id, u.username, u.display_name AS displayName, m.role
       FROM members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ? AND m.user_id = ?`,
      spaceId, userId,
    );
    return member && { ...member, online: hub.isOnline(member.id) };
  }

  const DM_SELECT = `
    SELECT r.id AS roomId, u.id, u.username, u.display_name AS displayName, ${UNREAD} AS unread
    FROM dm_members mine
    JOIN rooms r ON r.id = mine.room_id
    JOIN dm_members theirs ON theirs.room_id = r.id AND theirs.user_id != mine.user_id
    JOIN users u ON u.id = theirs.user_id
    WHERE mine.user_id = ?`;

  const shapeDm = (row) => ({
    roomId: row.roomId,
    unread: row.unread,
    user: { id: row.id, username: row.username, displayName: row.displayName, online: hub.isOnline(row.id) },
  });

  const dmView = (userId, roomId) =>
    shapeDm(db.get(`${DM_SELECT} AND r.id = ?`, userId, userId, userId, roomId));

  const listDms = (userId) =>
    db.all(
      `${DM_SELECT} ORDER BY COALESCE((SELECT MAX(id) FROM messages WHERE room_id = r.id), 0) DESC, r.id DESC`,
      userId, userId, userId,
    ).map(shapeDm);

  function removeMember(spaceId, userId) {
    const audience = spaceMemberIds(spaceId);
    db.tx(() => {
      db.run('DELETE FROM read_state WHERE user_id = ? AND room_id IN (SELECT id FROM rooms WHERE space_id = ?)', userId, spaceId);
      db.run('DELETE FROM members WHERE space_id = ? AND user_id = ?', spaceId, userId);
    });
    hub.send(audience, { type: 'member.leave', spaceId, userId });
  }

  function liveInvite(code) {
    const invite = INVITE_PATTERN.test(code)
      ? db.get('SELECT code, space_id AS spaceId, expires_at AS expiresAt FROM invites WHERE code = ?', code)
      : null;
    if (!invite || invite.expiresAt <= Date.now()) {
      throw new HttpError(404, 'invite_not_found', 'That invite is invalid or has expired.');
    }
    return invite;
  }

  // ----------------------------------------------------------------- routes

  const route = (method, pattern, handler, opts) => router.add(method, `/api${pattern}`, handler, opts);

  // -- accounts

  route('POST', '/register', async (ctx) => {
    if (config.registration !== 'open') {
      throw new HttpError(403, 'registration_closed', 'Registration is closed on this server.');
    }
    limit(`auth:${ctx.ip}`, 10, 60_000);
    const body = await ctx.json();
    const username = v.username(body.username);
    const password = v.password(body.password);
    const displayName = body.displayName === undefined || body.displayName === null || body.displayName === ''
      ? username
      : v.displayName(body.displayName);

    const taken = () => new HttpError(409, 'username_taken', 'That username is already taken.');
    if (db.get('SELECT 1 AS ok FROM users WHERE username = ?', username)) throw taken();
    const { hash, salt } = await hashPassword(password);
    let id;
    try {
      id = db.run('INSERT INTO users (username, display_name, pass_hash, pass_salt, created_at) VALUES (?, ?, ?, ?, ?)',
        username, displayName, hash, salt, Date.now()).lastInsertRowid;
    } catch (err) {
      // Two sign-ups for one name can both pass the check above while hashing.
      if (String(err.message).includes('UNIQUE')) throw taken();
      throw err;
    }
    startSession(ctx.res, id);
    ctx.status = 201;
    return { user: { id, username, displayName } };
  }, { auth: false });

  route('POST', '/login', async (ctx) => {
    limit(`auth:${ctx.ip}`, 10, 60_000);
    const body = await ctx.json();
    const wrong = () => new HttpError(401, 'invalid_credentials', 'Wrong username or password.');
    if (typeof body.username !== 'string' || typeof body.password !== 'string' || body.password.length > 200) throw wrong();

    const user = db.get(
      'SELECT id, username, display_name AS displayName, pass_hash AS hash, pass_salt AS salt FROM users WHERE username = ?',
      body.username.trim().toLowerCase(),
    );
    if (!user) {
      await burnPasswordCheck(body.password);
      throw wrong();
    }
    if (!(await verifyPassword(body.password, user.salt, user.hash))) throw wrong();
    startSession(ctx.res, user.id);
    return { user: { id: user.id, username: user.username, displayName: user.displayName } };
  }, { auth: false });

  route('POST', '/logout', (ctx) => {
    db.run('DELETE FROM sessions WHERE token_hash = ?', ctx.tokenHash);
    hub.closeSession(ctx.tokenHash);
    ctx.res.setHeader('Set-Cookie', sessionCookie('', 0));
    return { ok: true };
  });

  route('GET', '/me', (ctx) => {
    const userId = ctx.user.id;
    const spaceIds = ids(db.all('SELECT space_id AS id FROM members WHERE user_id = ? ORDER BY joined_at, space_id', userId));
    return {
      user: ctx.user,
      spaces: spaceIds.map((spaceId) => spaceSummary(userId, spaceId)),
      dms: listDms(userId),
    };
  });

  route('PATCH', '/me', async (ctx) => {
    const body = await ctx.json();
    const displayName = v.displayName(body.displayName);
    db.run('UPDATE users SET display_name = ? WHERE id = ?', displayName, ctx.user.id);
    const user = { ...ctx.user, displayName };
    hub.updateUser(user.id, { displayName });
    hub.send(relatedUserIds(user.id), { type: 'user.update', user });
    return { user };
  });

  // -- spaces

  route('POST', '/spaces', async (ctx) => {
    const userId = ctx.user.id;
    limit(`create:${userId}`, 10, 60_000);
    const body = await ctx.json();
    const name = v.spaceName(body.name);
    const joined = db.get('SELECT COUNT(*) AS n FROM members WHERE user_id = ?', userId).n;
    if (joined >= LIMITS.spacesPerUser) throw new HttpError(409, 'too_many_spaces', 'You are in too many spaces.');

    const spaceId = db.tx(() => {
      const now = Date.now();
      const id = db.run('INSERT INTO spaces (name, owner_id, created_at) VALUES (?, ?, ?)', name, userId, now).lastInsertRowid;
      db.run("INSERT INTO members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)", id, userId, now);
      db.run("INSERT INTO rooms (space_id, name, topic, position, created_at) VALUES (?, 'general', '', 0, ?)", id, now);
      return id;
    });
    ctx.status = 201;
    return { space: spaceSummary(userId, spaceId) };
  });

  route('GET', '/spaces/:id', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireMember(ctx.user.id, spaceId);
    const members = db.all(
      `SELECT u.id, u.username, u.display_name AS displayName, m.role
       FROM members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ?
       ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.display_name COLLATE NOCASE, u.id`,
      spaceId,
    ).map((member) => ({ ...member, online: hub.isOnline(member.id) }));
    return { space: spaceSummary(ctx.user.id, spaceId), members };
  });

  route('PATCH', '/spaces/:id', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireRank(requireMember(ctx.user.id, spaceId), 'admin');
    const body = await ctx.json();
    db.run('UPDATE spaces SET name = ? WHERE id = ?', v.spaceName(body.name), spaceId);
    const space = spaceInfo(spaceId);
    hub.send(spaceMemberIds(spaceId), { type: 'space.update', space });
    return { space };
  });

  route('DELETE', '/spaces/:id', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireRank(requireMember(ctx.user.id, spaceId), 'owner');
    const audience = spaceMemberIds(spaceId);
    db.run('DELETE FROM spaces WHERE id = ?', spaceId); // rooms, messages, members and invites cascade
    hub.send(audience, { type: 'space.delete', spaceId });
    return { ok: true };
  });

  route('POST', '/spaces/:id/leave', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const member = requireMember(ctx.user.id, spaceId);
    if (member.role === 'owner') {
      throw new HttpError(409, 'owner_cannot_leave', 'Transfer ownership or delete the space before leaving.');
    }
    removeMember(spaceId, ctx.user.id);
    return { ok: true };
  });

  // -- invites

  route('POST', '/spaces/:id/invites', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireMember(ctx.user.id, spaceId);
    limit(`invite:${ctx.user.id}`, 20, 60_000);
    const now = Date.now();
    const code = inviteCode();
    db.run('INSERT INTO invites (code, space_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      code, spaceId, ctx.user.id, now, now + INVITE_TTL_MS);
    ctx.status = 201;
    return { invite: { code, spaceId, expiresAt: now + INVITE_TTL_MS } };
  });

  route('GET', '/invites/:code', (ctx) => {
    limit(`invite-lookup:${ctx.user.id}`, 30, 60_000);
    const invite = liveInvite(ctx.params.code);
    const space = db.get(
      'SELECT s.id, s.name, (SELECT COUNT(*) FROM members WHERE space_id = s.id) AS memberCount FROM spaces s WHERE s.id = ?',
      invite.spaceId,
    );
    const alreadyMember = Boolean(db.get('SELECT 1 AS ok FROM members WHERE space_id = ? AND user_id = ?', space.id, ctx.user.id));
    return { invite: { code: invite.code, expiresAt: invite.expiresAt, space, alreadyMember } };
  });

  route('POST', '/invites/:code/join', (ctx) => {
    const userId = ctx.user.id;
    limit(`invite-lookup:${userId}`, 30, 60_000);
    const { code, spaceId } = liveInvite(ctx.params.code);
    if (!db.get('SELECT 1 AS ok FROM members WHERE space_id = ? AND user_id = ?', spaceId, userId)) {
      const joined = db.get('SELECT COUNT(*) AS n FROM members WHERE user_id = ?', userId).n;
      if (joined >= LIMITS.spacesPerUser) throw new HttpError(409, 'too_many_spaces', 'You are in too many spaces.');
      db.tx(() => {
        db.run("INSERT INTO members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", spaceId, userId, Date.now());
        db.run('UPDATE invites SET uses = uses + 1 WHERE code = ?', code);
        // History that predates joining does not count as unread.
        db.run(
          `INSERT OR REPLACE INTO read_state (user_id, room_id, last_read_id)
           SELECT ?, r.id, COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.room_id = r.id), 0)
           FROM rooms r WHERE r.space_id = ?`,
          userId, spaceId,
        );
      });
      hub.send(spaceMemberIds(spaceId), { type: 'member.join', spaceId, member: memberView(spaceId, userId) });
    }
    return { space: spaceSummary(userId, spaceId) };
  });

  // -- members

  route('PATCH', '/spaces/:id/members/:userId', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    requireRank(requireMember(ctx.user.id, spaceId), 'owner');
    const body = await ctx.json();
    const role = v.role(body.role);
    if (targetId === ctx.user.id) throw new HttpError(400, 'invalid_target', 'You cannot change your own role.');
    if (!db.get('SELECT 1 AS ok FROM members WHERE space_id = ? AND user_id = ?', spaceId, targetId)) {
      throw new HttpError(404, 'not_found', 'Member not found.');
    }

    const audience = spaceMemberIds(spaceId);
    if (role === 'owner') {
      // Transferring ownership: the previous owner stays on as an admin.
      db.tx(() => {
        db.run("UPDATE members SET role = 'admin' WHERE space_id = ? AND user_id = ?", spaceId, ctx.user.id);
        db.run("UPDATE members SET role = 'owner' WHERE space_id = ? AND user_id = ?", spaceId, targetId);
        db.run('UPDATE spaces SET owner_id = ? WHERE id = ?', targetId, spaceId);
      });
      hub.send(audience, { type: 'space.update', space: spaceInfo(spaceId) });
      hub.send(audience, { type: 'member.update', spaceId, member: memberView(spaceId, ctx.user.id) });
    } else {
      db.run('UPDATE members SET role = ? WHERE space_id = ? AND user_id = ?', role, spaceId, targetId);
    }
    const member = memberView(spaceId, targetId);
    hub.send(audience, { type: 'member.update', spaceId, member });
    return { member };
  });

  route('DELETE', '/spaces/:id/members/:userId', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    const actor = requireMember(ctx.user.id, spaceId);
    requireRank(actor, 'admin');
    if (targetId === ctx.user.id) throw new HttpError(400, 'invalid_target', 'Use leave to remove yourself.');
    const target = db.get('SELECT role FROM members WHERE space_id = ? AND user_id = ?', spaceId, targetId);
    if (!target) throw new HttpError(404, 'not_found', 'Member not found.');
    if (RANK[actor.role] <= RANK[target.role]) {
      throw new HttpError(403, 'forbidden', 'You can only remove members below your own role.');
    }
    removeMember(spaceId, targetId);
    return { ok: true };
  });

  // -- rooms

  const roomNameTaken = () => new HttpError(409, 'room_name_taken', 'A room with that name already exists.');

  route('POST', '/spaces/:id/rooms', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireRank(requireMember(ctx.user.id, spaceId), 'admin');
    const body = await ctx.json();
    const name = v.roomName(body.name);
    const topic = body.topic === undefined || body.topic === null ? '' : v.topic(body.topic);

    const stats = db.get('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS last FROM rooms WHERE space_id = ?', spaceId);
    if (stats.n >= LIMITS.roomsPerSpace) throw new HttpError(409, 'too_many_rooms', 'This space has too many rooms.');
    if (db.get('SELECT 1 AS ok FROM rooms WHERE space_id = ? AND name = ?', spaceId, name)) throw roomNameTaken();

    const id = db.run('INSERT INTO rooms (space_id, name, topic, position, created_at) VALUES (?, ?, ?, ?, ?)',
      spaceId, name, topic, stats.last + 1, Date.now()).lastInsertRowid;
    const room = roomView(id);
    hub.send(spaceMemberIds(spaceId), { type: 'room.new', room });
    ctx.status = 201;
    return { room };
  });

  route('PATCH', '/rooms/:id', async (ctx) => {
    const { room, role } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!room.spaceId) throw new HttpError(400, 'not_a_space_room', 'Direct messages cannot be renamed.');
    requireRank({ role }, 'admin');
    const body = await ctx.json();
    const name = body.name === undefined ? room.name : v.roomName(body.name);
    const topic = body.topic === undefined ? room.topic : v.topic(body.topic);
    if (name !== room.name && db.get('SELECT 1 AS ok FROM rooms WHERE space_id = ? AND name = ? AND id != ?', room.spaceId, name, room.id)) {
      throw roomNameTaken();
    }
    db.run('UPDATE rooms SET name = ?, topic = ? WHERE id = ?', name, topic, room.id);
    const { unread, ...updated } = roomView(room.id);
    hub.send(spaceMemberIds(room.spaceId), { type: 'room.update', room: updated });
    return { room: updated };
  });

  route('DELETE', '/rooms/:id', (ctx) => {
    const { room, role } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!room.spaceId) throw new HttpError(400, 'not_a_space_room', 'Direct messages cannot be deleted.');
    requireRank({ role }, 'admin');
    if (db.get('SELECT COUNT(*) AS n FROM rooms WHERE space_id = ?', room.spaceId).n <= 1) {
      throw new HttpError(409, 'last_room', 'A space needs at least one room.');
    }
    db.run('DELETE FROM rooms WHERE id = ?', room.id);
    hub.send(spaceMemberIds(room.spaceId), { type: 'room.delete', spaceId: room.spaceId, roomId: room.id });
    return { ok: true };
  });

  // -- messages

  route('GET', '/rooms/:id/messages', (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    const beforeParam = ctx.query.get('before');
    const limitParam = ctx.query.get('limit');
    const before = beforeParam === null ? Number.MAX_SAFE_INTEGER : Number(beforeParam);
    const count = limitParam === null ? 50 : Number(limitParam);
    if (!Number.isInteger(before) || before < 1 || !Number.isInteger(count) || count < 1 || count > 100) {
      throw new HttpError(400, 'invalid_query', 'before must be a message id and limit must be 1 to 100.');
    }
    const rows = db.all(`${MESSAGE_SELECT} WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`, room.id, before, count + 1);
    const hasMore = rows.length > count;
    return { messages: shapeMessages(rows.slice(0, count).reverse()), hasMore };
  });

  route('POST', '/rooms/:id/messages', async (ctx) => {
    const userId = ctx.user.id;
    const { room } = roomAccess(userId, v.id(ctx.params.id));
    limit(`message:${userId}`, 15, 10_000);
    const body = await ctx.json(16 * 1024 * 4);
    const text = v.messageBody(body.body);

    const id = db.tx(() => {
      const messageId = db.run('INSERT INTO messages (room_id, author_id, body, created_at) VALUES (?, ?, ?, ?)',
        room.id, userId, text, Date.now()).lastInsertRowid;
      db.run(
        `INSERT INTO read_state (user_id, room_id, last_read_id) VALUES (?, ?, ?)
         ON CONFLICT (user_id, room_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        userId, room.id, messageId,
      );
      return messageId;
    });
    const message = loadMessage(id);
    hub.send(roomAudience(room), { type: 'message.new', message });
    ctx.status = 201;
    return { message };
  });

  route('PATCH', '/messages/:id', async (ctx) => {
    const { message, room } = messageAccess(ctx.user.id, v.id(ctx.params.id));
    if (message.authorId !== ctx.user.id) throw new HttpError(403, 'forbidden', 'You can only edit your own messages.');
    limit(`message:${ctx.user.id}`, 15, 10_000);
    const body = await ctx.json(16 * 1024 * 4);
    db.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', v.messageBody(body.body), Date.now(), message.id);
    const updated = loadMessage(message.id);
    hub.send(roomAudience(room), { type: 'message.edit', message: updated });
    return { message: updated };
  });

  route('DELETE', '/messages/:id', (ctx) => {
    const { message, room, role } = messageAccess(ctx.user.id, v.id(ctx.params.id));
    const moderator = Boolean(room.spaceId) && RANK[role] >= RANK.admin;
    if (message.authorId !== ctx.user.id && !moderator) {
      throw new HttpError(403, 'forbidden', 'You cannot delete that message.');
    }
    db.run('DELETE FROM messages WHERE id = ?', message.id);
    hub.send(roomAudience(room), { type: 'message.delete', roomId: room.id, id: message.id });
    return { ok: true };
  });

  function reactionRoute(method, change) {
    route(method, '/messages/:id/reactions/:emoji', (ctx) => {
      const { message, room } = messageAccess(ctx.user.id, v.id(ctx.params.id));
      const emoji = v.emoji(ctx.params.emoji);
      limit(`react:${ctx.user.id}`, 30, 10_000);
      change(message.id, ctx.user.id, emoji);
      const reactions = reactionsFor([message.id]).get(message.id) ?? [];
      hub.send(roomAudience(room), { type: 'reaction.update', roomId: room.id, messageId: message.id, reactions });
      return { reactions };
    });
  }

  reactionRoute('PUT', (messageId, userId, emoji) => {
    const used = db.all('SELECT DISTINCT emoji FROM reactions WHERE message_id = ?', messageId).map((row) => row.emoji);
    if (!used.includes(emoji) && used.length >= LIMITS.emojiPerMessage) {
      throw new HttpError(409, 'too_many_reactions', 'This message has too many different reactions.');
    }
    db.run('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)',
      messageId, userId, emoji, Date.now());
  });

  reactionRoute('DELETE', (messageId, userId, emoji) => {
    db.run('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', messageId, userId, emoji);
  });

  route('POST', '/rooms/:id/read', async (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    const body = await ctx.json();
    if (!Number.isInteger(body.lastReadId) || body.lastReadId < 0) {
      throw new HttpError(400, 'invalid_read_marker', 'lastReadId must be a message id.');
    }
    const newest = db.get('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE room_id = ?', room.id).id;
    const lastReadId = Math.min(body.lastReadId, newest);
    db.run(
      `INSERT INTO read_state (user_id, room_id, last_read_id) VALUES (?, ?, ?)
       ON CONFLICT (user_id, room_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
      ctx.user.id, room.id, lastReadId,
    );
    return { ok: true };
  });

  // -- direct messages

  route('POST', '/dms', async (ctx) => {
    const userId = ctx.user.id;
    const body = await ctx.json();
    if (!Number.isInteger(body.userId) || body.userId < 1) throw new HttpError(400, 'invalid_user', 'userId must be a user id.');
    const otherId = body.userId;
    if (otherId === userId) throw new HttpError(400, 'invalid_user', 'You cannot message yourself.');

    const existing = db.get(
      `SELECT r.id FROM rooms r
       JOIN dm_members a ON a.room_id = r.id AND a.user_id = ?
       JOIN dm_members b ON b.room_id = r.id AND b.user_id = ?
       WHERE r.space_id IS NULL`,
      userId, otherId,
    );
    if (existing) return { dm: dmView(userId, existing.id) };

    // New conversations can only be started with someone you share a space with.
    const shared = db.get(
      'SELECT 1 AS ok FROM members a JOIN members b ON b.space_id = a.space_id WHERE a.user_id = ? AND b.user_id = ?',
      userId, otherId,
    );
    if (!shared) throw new HttpError(404, 'not_found', 'User not found.');
    limit(`create:${userId}`, 10, 60_000);

    const roomId = db.tx(() => {
      const id = db.run("INSERT INTO rooms (space_id, name, created_at) VALUES (NULL, '', ?)", Date.now()).lastInsertRowid;
      db.run('INSERT INTO dm_members (room_id, user_id) VALUES (?, ?), (?, ?)', id, userId, id, otherId);
      return id;
    });
    const dm = dmView(userId, roomId);
    hub.send([userId], { type: 'dm.new', dm });
    hub.send([otherId], { type: 'dm.new', dm: dmView(otherId, roomId) });
    ctx.status = 201;
    return { dm };
  });

  // ------------------------------------------------------------- http server

  async function handleApi(req, res, url) {
    const ip = clientIp(req);
    try {
      limit(`ip:${ip}`, 600, 60_000);
      if (req.method !== 'GET' && req.method !== 'HEAD' && !originAllowed(req)) {
        throw new HttpError(403, 'bad_origin', 'Cross-site requests are not allowed.');
      }
      const { route: matched, params } = router.match(req.method, url.pathname);
      const auth = authenticate(req);
      if (matched.auth && !auth) throw new HttpError(401, 'unauthenticated', 'Sign in first.');

      const ctx = {
        req,
        res,
        ip,
        params,
        query: url.searchParams,
        user: auth?.user ?? null,
        tokenHash: auth?.tokenHash ?? null,
        status: 200,
        json: (maxBytes) => readJson(req, maxBytes),
      };
      const body = await matched.handler(ctx);
      sendJson(res, ctx.status, body);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        // After an error the request body may be unread; do not reuse the connection.
        sendJson(res, err.status, { error: { code: err.code, message: err.message } }, { Connection: 'close' });
      } else {
        config.log.error(err);
        sendJson(res, 500, { error: { code: 'internal_error', message: 'Something went wrong on the server.' } }, { Connection: 'close' });
      }
    }
  }

  const server = http.createServer((req, res) => {
    for (const [header, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(header, value);
    let url;
    try {
      url = new URL(req.url, 'http://shoal.invalid');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) handleApi(req, res, url);
    else serveStatic(req, res, config.publicDir, url.pathname);
  });

  // --------------------------------------------------------------- realtime

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

  function refuseUpgrade(socket, status) {
    socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    let pathname;
    try {
      pathname = new URL(req.url, 'http://shoal.invalid').pathname;
    } catch {
      return refuseUpgrade(socket, 400);
    }
    if (pathname !== '/ws') return refuseUpgrade(socket, 404);
    if (!originAllowed(req)) return refuseUpgrade(socket, 403);
    const auth = authenticate(req);
    if (!auth) return refuseUpgrade(socket, 401);
    if (hub.count(auth.user.id) >= LIMITS.socketsPerUser) return refuseUpgrade(socket, 429);

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.user = auth.user;
      ws.tokenHash = auth.tokenHash;
      ws.expiresAt = auth.expiresAt;
      ws.alive = true;
      ws.lastTyping = 0;

      if (hub.add(ws)) {
        hub.send(relatedUserIds(ws.user.id), { type: 'presence', userId: ws.user.id, online: true });
      }
      ws.send(JSON.stringify({ type: 'hello', userId: ws.user.id }));

      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        if (hub.remove(ws) && !closed) {
          hub.send(relatedUserIds(ws.user.id), { type: 'presence', userId: ws.user.id, online: false });
        }
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let event;
        try {
          event = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }
        if (event?.type !== 'typing' || !Number.isInteger(event.roomId) || event.roomId < 1) return;
        const now = Date.now();
        if (now - ws.lastTyping < 1500) return;
        ws.lastTyping = now;
        let room;
        try {
          ({ room } = roomAccess(ws.user.id, event.roomId));
        } catch {
          return;
        }
        hub.send(roomAudience(room), {
          type: 'typing', roomId: room.id, userId: ws.user.id, displayName: ws.user.displayName,
        }, { except: ws.user.id });
      });
    });
  });

  // Drop dead connections and connections whose session has run out.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const ws of [...hub.all()]) {
      if (!ws.alive) {
        ws.terminate();
      } else if (ws.expiresAt <= now) {
        ws.close(4001, 'session expired');
      } else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 30_000);
  heartbeat.unref();

  const sweep = () => {
    const now = Date.now();
    db.run('DELETE FROM sessions WHERE expires_at <= ?', now);
    db.run('DELETE FROM invites WHERE expires_at <= ?', now);
  };
  sweep();
  const sweeper = setInterval(sweep, 60 * 60 * 1000);
  sweeper.unref();

  let closed = false;

  /** Stops the server and releases the database. */
  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(heartbeat);
    clearInterval(sweeper);
    limiter.close();
    for (const ws of [...hub.all()]) ws.terminate();
    wss.close();
    return new Promise((resolve) => {
      const finish = () => {
        db.close();
        resolve();
      };
      if (!server.listening) return finish();
      server.close(finish);
      server.closeAllConnections();
    });
  }

  return { server, close };
}
