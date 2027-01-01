import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { openDb } from './db.js';
import { HttpError, Router, readJson, sendJson, serveStatic, parseCookies } from './http.js';
import { hashPassword, verifyPassword, burnPasswordCheck, newToken, hashToken, inviteCode, INVITE_PATTERN } from './auth.js';
import { Hub } from './hub.js';
import { RateLimiter } from './ratelimit.js';
import { createFiles } from './files.js';
import { registerModeration } from './moderation.js';
import { registerRoles } from './roles.js';
import { registerThreads } from './threads.js';
import { registerInbox } from './inbox.js';
import { createEmoji } from './emoji.js';
import { createPolls } from './polls.js';
import { createPreviews } from './previews.js';
import { createVoice } from './voice.js';
import { registerCommands } from './commands.js';
import { createMusic } from './music.js';
import { startStun } from './stun.js';
import { parseAllowFrom, allows, addressText } from './network.js';
import { createAccess, P, ALL, DM_PERMS, ROOM_BITS, DEFAULT_EVERYONE, has } from './access.js';
import * as v from './validate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const COOKIE = 'harmonize_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RANK = { member: 1, admin: 2, owner: 3 };
const NEVER = 253402300799000; // an invite that never runs out: the last day of the year 9999
const LIMITS = {
  spacesPerUser: 100, roomsPerSpace: 200, emojiPerMessage: 20, socketsPerUser: 10, pinsPerRoom: 250, filesPerMessage: 10,
  emojiBytes: 512 * 1024,
};
const MESSAGE_LENGTH = 4000;
const SLOW_MODE_MAX_SECONDS = 6 * 60 * 60;
const AUDIT_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN', // the app shows itself in side panes, and nobody else may frame it
  'Referrer-Policy': 'same-origin',
};

// What other people may know about someone.
const USER_COLS = `u.id, u.username, u.display_name AS displayName, u.avatar, u.accent,
  u.status, u.status_text AS statusText, u.status_emoji AS statusEmoji`;

const ROOM_COLS = `id, space_id AS spaceId, name, topic, kind, position, slow_seconds AS slowSeconds, category_id AS categoryId,
  parent_id AS parentId, root_message_id AS rootMessageId, closed, created_by AS createdBy`;

const MESSAGE_SELECT = `
  SELECT m.id, m.room_id AS roomId, m.body, m.created_at AS createdAt, m.edited_at AS editedAt,
         m.reply_to AS replyTo, m.pinned_at AS pinnedAt, m.mentions_all AS mentionsAll, m.via,
         u.id AS authorId, u.username, u.display_name AS displayName, u.avatar, u.accent
  FROM messages m JOIN users u ON u.id = m.author_id`;

// Counts messages by other people that are newer than the user's read marker.
// Binds: userId, userId.
const UNREAD = `(
  SELECT COUNT(*) FROM messages m
  WHERE m.room_id = r.id AND m.author_id != ?
    AND m.id > COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = r.id), 0)
)`;

// The same, counting only messages that call on the user: by name, by a reply,
// or by calling on everyone. Binds: userId, userId, userId.
const MENTIONED = `(
  SELECT COUNT(*) FROM messages m
  WHERE m.room_id = r.id AND m.author_id != ?
    AND m.id > COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = r.id), 0)
    AND (m.mentions_all = 1 OR EXISTS (SELECT 1 FROM mentions mt WHERE mt.message_id = m.id AND mt.user_id = ?))
)`;

// The same again, counting only messages that call on the user themself: by name or by a reply,
// not by calling on everyone. Binds: userId, userId, userId.
const DIRECT = `(
  SELECT COUNT(*) FROM messages m
  WHERE m.room_id = r.id AND m.author_id != ?
    AND m.id > COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = r.id), 0)
    AND EXISTS (SELECT 1 FROM mentions mt WHERE mt.message_id = m.id AND mt.user_id = ?)
)`;

// @name in a message. Not inside a word, an address or another mention.
const MENTION = /(?<![\p{L}\p{N}_.@/])@([a-z0-9_.]{2,32})/giu;

/**
 * Builds a Harmonize server. Nothing listens until you call server.listen().
 *
 * options:
 *   dbPath         SQLite file, or ':memory:' (default)
 *   publicDir      folder with the web client
 *   secureCookies  add the Secure flag to the session cookie (use behind HTTPS)
 *   trustProxy     read the client address and host from X-Forwarded-* headers
 *   allowFrom      who may connect: 'local', 'lan', 'tailnet', 'any' (default), or a comma list of those and of
 *                  address ranges. Everyone else gets a plain 403 before any route runs. See network.js.
 *   tls            { cert, key } in PEM form: the server speaks HTTPS itself, and session cookies are HTTPS-only
 *   registration   'open' (default) or 'closed'
 *   filesDir       folder for uploaded files (default: "files" beside the database)
 *   maxUploadBytes largest file anyone may upload (default 100 MB)
 *   rateLimit      set false to turn rate limits off (tests)
 *   maxEmoji       how many custom emoji one space may have (default 500)
 *   linkPreviews   set false to never fetch the pages that messages link to
 *   previewsUnsafeLocal  lets link previews reach servers on this machine. For tests only.
 *   maxVoice       how many people the call in one room holds (default 12)
 *   stunPort       UDP port for the built in STUN server; null (default) leaves it off
 *   stunHost       address the STUN server listens on (default 0.0.0.0)
 *   iceServers     extra STUN or TURN servers handed to browsers: [{ urls, username, credential }]
 *   iceRelayOnly   browsers connect only through a TURN server, so people in a call never learn each other's address
 *   pingsDir       folder with this server's own ping pictures (default: "pings" beside the database)
 *   mcp            set false to turn commands from connected MCP servers off
 *   mcpAllowLocal  lets spaces connect MCP servers on this machine and its network, over http too
 *   mcpTimeoutMs   how long one command may take (default 20 seconds)
 *   mcpTickMs      how often timers are looked at (default 15 seconds; 0 leaves them to runTimers)
 */
export function createApp(options = {}) {
  const config = {
    dbPath: options.dbPath ?? ':memory:',
    publicDir: options.publicDir ?? path.join(HERE, '..', 'public'),
    secureCookies: options.secureCookies ?? Boolean(options.tls),
    trustProxy: options.trustProxy ?? false,
    allowFrom: parseAllowFrom(options.allowFrom), // throws on a list it cannot read
    tls: options.tls ?? null,
    registration: options.registration ?? 'open',
    rateLimit: options.rateLimit ?? true,
    maxUploadBytes: options.maxUploadBytes ?? 100 * 1024 * 1024,
    maxEmoji: options.maxEmoji ?? 500,
    linkPreviews: options.linkPreviews ?? true,
    previewsUnsafeLocal: options.previewsUnsafeLocal ?? false,
    maxVoice: options.maxVoice ?? 12,
    voiceRecheckMs: options.voiceRecheckMs ?? 3000,
    stunPort: options.stunPort ?? null,
    stunHost: options.stunHost ?? '0.0.0.0',
    iceServers: options.iceServers ?? [],
    iceRelayOnly: options.iceRelayOnly ?? false,
    mcp: options.mcp ?? true,
    mcpAllowLocal: options.mcpAllowLocal ?? false,
    mcpTimeoutMs: options.mcpTimeoutMs ?? 20_000,
    mcpTickMs: options.mcpTickMs ?? 15_000,
    log: options.log ?? console,
  };

  // With an in-memory database, uploads go to a folder that is removed on close.
  const tempFilesDir = options.filesDir === undefined && config.dbPath === ':memory:'
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-files-'))
    : null;
  const filesDir = options.filesDir ?? tempFilesDir ?? path.join(path.dirname(config.dbPath), 'files');

  config.pingsDir = options.pingsDir ?? (config.dbPath === ':memory:' ? null : path.join(path.dirname(config.dbPath), 'pings'));

  const db = openDb(config.dbPath);
  let voice = null; // set once the routes it leans on exist
  let music = null; // the player of each room; set with the feature modules, further down
  let stun = null;
  const files = createFiles({ dir: filesDir, db, maxBytes: config.maxUploadBytes });
  const hub = new Hub();
  const limiter = new RateLimiter();
  const router = new Router();
  const acl = createAccess(db);
  // Feature modules hang work on these; the message routes call them.
  const hooks = { afterMessage: () => {} };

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

  // Who may connect at all. The address judged is the one the rest of the server goes by:
  // the forwarded one behind a trusted proxy, the connection's own otherwise.
  const refusedOnce = new Set();
  function mayConnect(req) {
    if (config.allowFrom.any) return true;
    const address = clientIp(req);
    if (allows(config.allowFrom, address)) return true;
    const shown = addressText(address) ?? 'an address that could not be read';
    if (refusedOnce.size < 50 && !refusedOnce.has(shown)) {
      refusedOnce.add(shown);
      config.log.info?.(`Refused a connection from ${shown}: ALLOW_FROM=${config.allowFrom.text} does not include it.`);
    }
    return false;
  }
  const REFUSED = 'This server does not accept connections from your address.\n';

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
      `SELECT s.expires_at AS expiresAt, u.id, u.username, u.display_name AS displayName, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      tokenHash,
    );
    if (!row || row.expiresAt <= Date.now()) return null;
    return {
      user: { id: row.id, username: row.username, displayName: row.displayName, status: row.status },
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
  /** Everyone who can see a room. A thread is seen by whoever sees the room it hangs off. */
  const roomAudience = (room) => (room.spaceId ? acl.viewers(room) : dmMemberIds(room.id));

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
    const member = acl.member(spaceId, userId);
    if (!member) throw new HttpError(404, 'not_found', 'Space not found.');
    return member;
  }

  /** The caller's standing in a space: their membership, what they may do there, and their rank. */
  function spaceAccess(userId, spaceId) {
    const member = requireMember(userId, spaceId);
    const rules = acl.spaceRules(spaceId);
    return { member, rules, perms: acl.inSpace(spaceId, member, rules), rank: acl.rankOf(spaceId, member, rules) };
  }

  function allow(perms, bit) {
    if (!has(perms, bit)) throw new HttpError(403, 'forbidden', 'You do not have permission to do that.');
  }

  function requireRank(member, role) {
    if (RANK[member.role] < RANK[role]) {
      throw new HttpError(403, 'forbidden', 'You do not have permission to do that.');
    }
  }

  /** The room and the caller's standing in it. A room you cannot see looks like one that does not exist. */
  function roomAccess(userId, roomId) {
    const room = db.get(`SELECT ${ROOM_COLS} FROM rooms WHERE id = ?`, roomId);
    if (room?.spaceId) {
      const member = acl.member(room.spaceId, userId);
      const perms = member ? acl.inRoom(room, member) : 0;
      if (has(perms, P.VIEW)) return { room, role: member.role, mutedUntil: member.mutedUntil, perms, member };
    } else if (room && db.get('SELECT 1 AS ok FROM dm_members WHERE room_id = ? AND user_id = ?', roomId, userId)) {
      return { room, role: 'member', mutedUntil: 0, perms: DM_PERMS, member: null };
    }
    throw new HttpError(404, 'not_found', 'Room not found.');
  }

  /** Someone who is timed out can read, but cannot post, edit or react until it ends. */
  function requireVoice(access) {
    if (access.mutedUntil > Date.now()) {
      throw new HttpError(403, 'timed_out', 'You are timed out in this space. You can read, but not post or react, until it ends.');
    }
  }

  function messageAccess(userId, messageId) {
    const message = db.get('SELECT id, room_id AS roomId, author_id AS authorId, pinned_at AS pinnedAt, via FROM messages WHERE id = ?', messageId);
    if (!message) throw new HttpError(404, 'not_found', 'Message not found.');
    try {
      return { message, ...roomAccess(userId, message.roomId) };
    } catch {
      throw new HttpError(404, 'not_found', 'Message not found.');
    }
  }

  /** Someone as other people see them. A person who chose to be invisible looks offline. */
  function person(row) {
    const online = hub.isOnline(row.id) && row.status !== 'invisible';
    return {
      id: row.id,
      username: row.username,
      displayName: row.displayName,
      avatar: row.avatar ?? null,
      accent: row.accent ?? null,
      statusText: row.statusText,
      statusEmoji: row.statusEmoji,
      online,
      status: online ? row.status : 'offline',
    };
  }

  const personById = (userId) => person(db.get(`SELECT ${USER_COLS} FROM users u WHERE u.id = ?`, userId));

  /** Your own account, as only you see it. */
  function selfView(userId) {
    const row = db.get(
      `SELECT ${USER_COLS}, u.bio, u.pronouns, u.banner, u.look, u.created_at AS createdAt FROM users u WHERE u.id = ?`,
      userId,
    );
    let look = null;
    try {
      look = row.look ? JSON.parse(row.look) : null;
    } catch {
      look = null;
    }
    return { ...person(row), status: row.status, bio: row.bio, pronouns: row.pronouns, banner: row.banner ?? null, createdAt: row.createdAt, look };
  }

  /** One of the user's own uploads with what it is used for, or null. */
  function ownFile(userId, token) {
    const file = typeof token === 'string'
      ? db.get(
        `SELECT kind, type, size, owner_id AS ownerId, message_id AS messageId,
                EXISTS (SELECT 1 FROM users WHERE avatar = files.token OR banner = files.token) AS onProfile,
                EXISTS (SELECT 1 FROM emoji WHERE file = files.token) AS isEmoji,
                EXISTS (SELECT 1 FROM previews WHERE image = files.token) AS isPreview
         FROM files WHERE token = ?`,
        token,
      )
      : null;
    return file && file.ownerId === userId ? file : null;
  }

  /** One of the user's own uploads that nothing uses yet, or null. */
  function unusedFile(userId, token) {
    const file = ownFile(userId, token);
    return file && file.messageId === null && !file.onProfile && !file.isEmoji && !file.isPreview ? file : null;
  }

  /** Checks that a file is the user's own picture and free to use on their profile. */
  function ownImage(userId, token) {
    const file = ownFile(userId, token);
    if (!file || file.kind !== 'image' || file.messageId !== null || file.isEmoji || file.isPreview) {
      throw new HttpError(400, 'invalid_file', 'Upload a picture first, then use it here.');
    }
    return token;
  }

  const marks = (list) => list.map(() => '?').join(',');

  // A thread as its first message shows it.
  const THREAD_BRIEF = `
    SELECT r.id, r.name, r.closed, r.root_message_id AS rootMessageId,
           (SELECT COUNT(*) FROM messages tm WHERE tm.room_id = r.id) AS count,
           (SELECT MAX(tm.created_at) FROM messages tm WHERE tm.room_id = r.id) AS lastAt,
           EXISTS (SELECT 1 FROM messages am WHERE am.id = r.answer_id AND am.room_id = r.id) AS answered
    FROM rooms r`;
  const threadBrief = (row) => ({ id: row.id, name: row.name, closed: row.closed === 1, count: row.count, lastAt: row.lastAt, answered: row.answered === 1 });

  function reactionsFor(messageIds) {
    const byMessage = new Map();
    if (messageIds.length === 0) return byMessage;
    // A reaction made with a custom emoji is stored as a colon and the emoji's id.
    const rows = db.allUncached(
      `SELECT r.message_id AS messageId, r.emoji, r.user_id AS userId, e.name, e.file
       FROM reactions r LEFT JOIN emoji e ON r.emoji LIKE ':%' AND e.id = CAST(substr(r.emoji, 2) AS INTEGER)
       WHERE r.message_id IN (${marks(messageIds)}) ORDER BY r.created_at, r.rowid`,
      ...messageIds,
    );
    for (const row of rows) {
      const custom = row.emoji.startsWith(':');
      if (custom && row.name === null) continue; // the emoji is gone
      let list = byMessage.get(row.messageId);
      if (!list) byMessage.set(row.messageId, (list = []));
      let entry = list.find((item) => item.emoji === row.emoji);
      if (!entry) list.push((entry = custom ? { emoji: row.emoji, name: row.name, file: row.file, userIds: [] } : { emoji: row.emoji, userIds: [] }));
      entry.userIds.push(row.userId);
    }
    return byMessage;
  }

  /** Where a message's text came from, when it is a command's answer and not its author's own words. */
  function viaOf(text) {
    if (!text) return null;
    try {
      const { server, tool, args, error, read, timer } = JSON.parse(text);
      return { server: String(server), tool: String(tool), args: String(args ?? ''), error: error === true, read: read === true, timer: timer === true };
    } catch {
      return null;
    }
  }

  function shapeMessages(rows) {
    const messageIds = rows.map((row) => row.id);
    const reactions = reactionsFor(messageIds);
    const shown = customEmoji.forMessages(messageIds);
    const asked = polls.forMessages(messageIds);
    const linked = previews.forMessages(messageIds);
    const mentions = new Map();
    const attachments = new Map();
    const parents = new Map();
    const threads = new Map();
    const collect = (map, key, value) => {
      const list = map.get(key);
      if (list) list.push(value);
      else map.set(key, [value]);
    };

    if (messageIds.length) {
      for (const row of db.allUncached(
        `SELECT message_id AS messageId, user_id AS userId FROM mentions WHERE message_id IN (${marks(messageIds)})`, ...messageIds)) {
        collect(mentions, row.messageId, row.userId);
      }
      for (const row of db.allUncached(
        `SELECT ${files.COLS}, message_id AS messageId FROM files WHERE message_id IN (${marks(messageIds)}) ORDER BY rowid`, ...messageIds)) {
        collect(attachments, row.messageId, files.view(row));
      }
      for (const row of db.allUncached(
        `${THREAD_BRIEF} WHERE r.root_message_id IN (${marks(messageIds)})`, ...messageIds)) {
        threads.set(row.rootMessageId, threadBrief(row));
      }
      const parentIds = [...new Set(rows.map((row) => row.replyTo).filter((id) => id !== null))];
      if (parentIds.length) {
        for (const row of db.allUncached(
          `SELECT m.id, substr(m.body, 1, 160) AS body, u.id AS authorId, u.username, u.display_name AS displayName
           FROM messages m JOIN users u ON u.id = m.author_id WHERE m.id IN (${marks(parentIds)})`, ...parentIds)) {
          parents.set(row.id, { id: row.id, body: row.body, author: { id: row.authorId, username: row.username, displayName: row.displayName } });
        }
      }
    }

    return rows.map((row) => ({
      id: row.id,
      roomId: row.roomId,
      body: row.body,
      createdAt: row.createdAt,
      editedAt: row.editedAt,
      author: { id: row.authorId, username: row.username, displayName: row.displayName, avatar: row.avatar ?? null, accent: row.accent ?? null },
      reactions: reactions.get(row.id) ?? [],
      replyTo: row.replyTo === null ? null : parents.get(row.replyTo) ?? null,
      pinned: row.pinnedAt !== null,
      mentions: mentions.get(row.id) ?? [],
      mentionsAll: row.mentionsAll === 1,
      attachments: attachments.get(row.id) ?? [],
      thread: threads.get(row.id) ?? null,
      emoji: shown.get(row.id) ?? {},
      poll: asked.get(row.id) ?? null,
      previews: linked.get(row.id) ?? [],
      via: viaOf(row.via),
    }));
  }

  const loadMessage = (messageId) => shapeMessages([db.get(`${MESSAGE_SELECT} WHERE m.id = ?`, messageId)])[0];

  /**
   * Who a message calls on. @name reaches a person in the room; @everyone and
   * @here reach the whole room, but only when an admin writes them. Names inside
   * code are left alone.
   */
  function findMentions(text, room, authorId, perms) {
    const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
    const names = new Set();
    for (const match of plain.matchAll(MENTION)) {
      const name = match[1].toLowerCase();
      names.add(name);
      names.add(name.replace(/\.+$/, '')); // "@ben." at the end of a sentence
    }
    const all = Boolean(room.spaceId) && has(perms, P.MENTION_ALL) && (names.has('everyone') || names.has('here'));
    names.delete('everyone');
    names.delete('here');
    names.delete('');
    const list = [...names].slice(0, 50);
    if (list.length === 0) return { all, userIds: [] };
    const sql = room.spaceId
      ? `SELECT u.id FROM users u JOIN members m ON m.user_id = u.id AND m.space_id = ? WHERE u.username IN (${marks(list)})`
      : `SELECT u.id FROM users u JOIN dm_members d ON d.user_id = u.id AND d.room_id = ? WHERE u.username IN (${marks(list)})`;
    let userIds = ids(db.allUncached(sql, room.spaceId ?? room.id, ...list)).filter((id) => id !== authorId);
    if (room.spaceId && userIds.length) {
      // Calling on someone who cannot see the room would tell them it exists.
      const canSee = new Set(acl.viewers(room));
      userIds = userIds.filter((id) => canSee.has(id));
    }
    return { all, userIds };
  }

  /** Records who a message calls on. Replying to someone calls on them too. */
  function saveMentions(messageId, text, room, authorId, perms, parentAuthorId = null) {
    const found = findMentions(text, room, authorId, perms);
    if (parentAuthorId !== null && parentAuthorId !== authorId) found.userIds.push(parentAuthorId);
    db.run('DELETE FROM mentions WHERE message_id = ?', messageId);
    for (const userId of new Set(found.userIds)) {
      db.run('INSERT OR IGNORE INTO mentions (message_id, user_id) VALUES (?, ?)', messageId, userId);
    }
    db.run('UPDATE messages SET mentions_all = ? WHERE id = ?', found.all ? 1 : 0, messageId);
    return [...new Set(found.userIds)];
  }

  const roomShape = (row, overrides) => ({
    id: row.id, spaceId: row.spaceId, name: row.name, topic: row.topic, kind: row.kind, position: row.position,
    slowSeconds: row.slowSeconds, categoryId: row.categoryId, overrides,
  });

  /** A room as an event carries it: nothing in it belongs to one person. */
  function roomEvent(roomId) {
    const row = db.get(`SELECT ${ROOM_COLS} FROM rooms WHERE id = ?`, roomId);
    return roomShape(row, acl.overrides(row));
  }

  const roomView = (roomId) => ({ ...roomEvent(roomId), unread: 0, mentions: 0, direct: 0, notify: null, favourite: false, topics: 0 });

  const spaceInfo = (spaceId) => db.get('SELECT id, name, owner_id AS ownerId FROM spaces WHERE id = ?', spaceId);

  // A thread as one person sees it. Binds: userId x9, then whatever the WHERE needs.
  const THREAD_SELECT = `
    SELECT r.id, r.space_id AS spaceId, r.parent_id AS parentId, r.root_message_id AS rootMessageId, r.name, r.closed,
           r.created_by AS createdBy, r.created_at AS createdAt,
           (SELECT COUNT(*) FROM messages tm WHERE tm.room_id = r.id) AS count,
           (SELECT MAX(tm.created_at) FROM messages tm WHERE tm.room_id = r.id) AS lastAt,
           ${UNREAD} AS unread, ${MENTIONED} AS mentions, ${DIRECT} AS direct,
           EXISTS (SELECT 1 FROM thread_follows tf WHERE tf.room_id = r.id AND tf.user_id = ?) AS following,
           (SELECT am.id FROM messages am WHERE am.id = r.answer_id AND am.room_id = r.id) AS answerId,
           (SELECT su.display_name FROM messages sm JOIN users su ON su.id = sm.author_id WHERE sm.id = r.root_message_id) AS starterName,
           (SELECT substr(sm.body, 1, 240) FROM messages sm WHERE sm.id = r.root_message_id) AS excerpt
    FROM rooms r`;

  const listThreads = (userId, where, ...params) =>
    db.all(`${THREAD_SELECT} ${where}`, ...Array(9).fill(userId), ...params)
      .map((row) => ({ ...row, closed: row.closed === 1, following: row.following === 1 }));

  /** The ids of the rooms someone can read: rooms they can see, threads under those, and their conversations. */
  function visibleRoomIds(userId, { spaceId = null, allThreads = true } = {}) {
    const spaceIds = spaceId ? [spaceId] : ids(db.all('SELECT space_id AS id FROM members WHERE user_id = ?', userId));
    const out = [];
    for (const id of spaceIds) {
      const who = acl.member(id, userId);
      if (!who) continue;
      const { perms } = acl.roomPermsMap(id, who);
      const seen = new Set([...perms].filter(([, bits]) => has(bits, P.VIEW)).map(([roomId]) => roomId));
      out.push(...seen);
      const threads = allThreads
        ? db.all('SELECT id, parent_id AS parentId FROM rooms WHERE space_id = ? AND parent_id IS NOT NULL', id)
        : db.all(
          `SELECT r.id, r.parent_id AS parentId FROM thread_follows tf JOIN rooms r ON r.id = tf.room_id
           WHERE tf.user_id = ? AND r.space_id = ?`, userId, id);
      for (const thread of threads) if (seen.has(thread.parentId)) out.push(thread.id);
    }
    if (!spaceId) out.push(...ids(db.all('SELECT room_id AS id FROM dm_members WHERE user_id = ?', userId)));
    return out;
  }

  /** Where a set of rooms sits, so a message found by search or the inbox can be labelled and opened. */
  function roomContext(roomIds) {
    const context = {};
    const list = [...new Set(roomIds)];
    if (list.length === 0) return context;
    for (const row of db.allUncached(
      `SELECT r.id, r.space_id AS spaceId, r.name, r.parent_id AS parentId, p.name AS parentName
       FROM rooms r LEFT JOIN rooms p ON p.id = r.parent_id WHERE r.id IN (${marks(list)})`, ...list)) {
      context[row.id] = row;
    }
    return context;
  }

  /** A space as one member sees it: what they may do, the rooms they can see, and what is waiting for them. */
  function spaceSummary(userId, spaceId) {
    const space = db.get(
      `SELECT s.id, s.name, s.owner_id AS ownerId, m.role, m.muted_until AS mutedUntil,
              COALESCE((SELECT level FROM notify n WHERE n.user_id = m.user_id AND n.scope = 'space' AND n.target_id = s.id), 'all') AS notify
       FROM spaces s JOIN members m ON m.space_id = s.id AND m.user_id = ? WHERE s.id = ?`,
      userId, spaceId,
    );
    const rules = acl.spaceRules(spaceId);
    const who = acl.member(spaceId, userId);
    const { perms, overrides } = acl.roomPermsMap(spaceId, who, rules);
    space.everyone = rules.everyone;
    space.roles = rules.roles;
    space.myRoles = who.roles;
    space.permissions = acl.inSpace(spaceId, who, rules);
    space.categories = db.all('SELECT id, name, position FROM categories WHERE space_id = ? ORDER BY position, id', spaceId);
    space.emoji = customEmoji.inSpace(spaceId);
    space.rooms = db.all(
      `SELECT r.id, r.space_id AS spaceId, r.name, r.topic, r.kind, r.position, r.slow_seconds AS slowSeconds, r.category_id AS categoryId,
              ${UNREAD} AS unread, ${MENTIONED} AS mentions, ${DIRECT} AS direct,
              (SELECT level FROM notify n WHERE n.user_id = ? AND n.scope = 'room' AND n.target_id = r.id) AS notify,
              EXISTS (SELECT 1 FROM favourites f WHERE f.user_id = ? AND f.room_id = r.id) AS favourite,
              (SELECT COUNT(*) FROM rooms t WHERE t.parent_id = r.id) AS topics
       FROM rooms r WHERE r.space_id = ? AND r.parent_id IS NULL ORDER BY r.position, r.id`,
      ...Array(10).fill(userId), spaceId,
    ).filter((room) => has(perms.get(room.id) ?? 0, P.VIEW))
      .map((room) => ({ ...room, favourite: room.favourite === 1, overrides: overrides.get(room.id) ?? [] }));
    // Only the threads this person follows call for their attention.
    const seen = new Set(space.rooms.map((room) => room.id));
    space.threads = listThreads(userId,
      `JOIN thread_follows mine ON mine.room_id = r.id AND mine.user_id = ? WHERE r.space_id = ? AND r.closed = 0 ORDER BY r.id`,
      userId, spaceId).filter((thread) => seen.has(thread.parentId));
    return space;
  }

  const MEMBER_SELECT = `SELECT ${USER_COLS}, m.role, m.muted_until AS mutedUntil FROM members m JOIN users u ON u.id = m.user_id`;
  const shapeMember = (row, roles) => ({ ...person(row), role: row.role, mutedUntil: row.mutedUntil, roles });

  function memberView(spaceId, userId) {
    const row = db.get(`${MEMBER_SELECT} WHERE m.space_id = ? AND m.user_id = ?`, spaceId, userId);
    return row && shapeMember(row, acl.member(spaceId, userId).roles);
  }

  const DM_SELECT = `
    SELECT r.id AS roomId, ${USER_COLS}, ${UNREAD} AS unread
    FROM dm_members mine
    JOIN rooms r ON r.id = mine.room_id
    JOIN dm_members theirs ON theirs.room_id = r.id AND theirs.user_id != mine.user_id
    JOIN users u ON u.id = theirs.user_id
    WHERE mine.user_id = ?`;

  // The last thing said goes with a conversation, so a list of them can say what each is about.
  const lastSaid = (roomId) => {
    const row = db.get('SELECT body, author_id AS authorId, created_at AS at FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1', roomId);
    return row ? { body: row.body.slice(0, 160), authorId: row.authorId, at: row.at } : null;
  };
  const shapeDm = (row) => ({ roomId: row.roomId, unread: row.unread, user: person(row), last: lastSaid(row.roomId) });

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
      db.run('DELETE FROM thread_follows WHERE user_id = ? AND room_id IN (SELECT id FROM rooms WHERE space_id = ?)', userId, spaceId);
      db.run('DELETE FROM favourites WHERE user_id = ? AND room_id IN (SELECT id FROM rooms WHERE space_id = ?)', userId, spaceId);
      db.run("DELETE FROM notify WHERE user_id = ? AND scope = 'room' AND target_id IN (SELECT id FROM rooms WHERE space_id = ?)", userId, spaceId);
      db.run("DELETE FROM notify WHERE user_id = ? AND scope = 'space' AND target_id = ?", userId, spaceId);
      db.run('DELETE FROM members WHERE space_id = ? AND user_id = ?', spaceId, userId); // their roles go with them
    });
    hub.send(audience, { type: 'member.leave', spaceId, userId });
    voice.recheck(); // out of the space is out of its voice rooms
  }

  function liveInvite(code) {
    const invite = INVITE_PATTERN.test(code)
      ? db.get('SELECT code, space_id AS spaceId, expires_at AS expiresAt, uses, max_uses AS maxUses FROM invites WHERE code = ?', code)
      : null;
    if (!invite || invite.expiresAt <= Date.now() || (invite.maxUses > 0 && invite.uses >= invite.maxUses)) {
      throw new HttpError(404, 'invite_not_found', 'That invite is invalid or has expired.');
    }
    return invite;
  }

  /** Writes one line to a space's audit log. */
  function audit(spaceId, actorId, action, targetUserId = null, detail = {}) {
    db.run('INSERT INTO audit_log (space_id, actor_id, action, target_user_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      spaceId, actorId, action, targetUserId, JSON.stringify(detail), Date.now());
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
    return { user: selfView(id) };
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
    return { user: selfView(user.id) };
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
      user: selfView(userId),
      spaces: spaceIds.map((spaceId) => spaceSummary(userId, spaceId)),
      dms: listDms(userId),
      limits: {
        uploadBytes: config.maxUploadBytes, filesPerMessage: LIMITS.filesPerMessage, messageLength: MESSAGE_LENGTH,
        emojiBytes: LIMITS.emojiBytes, emojiPerSpace: config.maxEmoji, voicePeople: config.maxVoice, commands: config.mcp,
      },
      // Who is in each voice room, and what browsers need to reach each other.
      voice: voice.snapshot(userId),
      rtc: { stunPort: stun?.port ?? null, iceServers: config.iceServers, relayOnly: config.iceRelayOnly },
      // This server's own pictures for pings, where its operator has put some in place.
      pingArt: voice.pingArt(),
    };
  });

  // Any part of your profile, your status, or your saved look. Send only what changes.
  route('PATCH', '/me', async (ctx) => {
    const userId = ctx.user.id;
    const body = await ctx.json(64 * 1024);
    const columns = [];
    const values = [];
    const change = (column, value) => {
      columns.push(`${column} = ?`);
      values.push(value);
    };
    if (body.displayName !== undefined) change('display_name', v.displayName(body.displayName));
    if (body.bio !== undefined) change('bio', v.bio(body.bio));
    if (body.pronouns !== undefined) change('pronouns', v.pronouns(body.pronouns));
    if (body.accent !== undefined) change('accent', v.accent(body.accent));
    if (body.status !== undefined) change('status', v.status(body.status));
    if (body.statusText !== undefined) change('status_text', v.statusText(body.statusText));
    if (body.statusEmoji !== undefined) change('status_emoji', v.optionalEmoji(body.statusEmoji));
    if (body.look !== undefined) change('look', v.look(body.look));
    if (body.avatar !== undefined) change('avatar', body.avatar === null ? null : ownImage(userId, body.avatar));
    if (body.banner !== undefined) change('banner', body.banner === null ? null : ownImage(userId, body.banner));
    if (columns.length === 0) throw new HttpError(400, 'nothing_to_change', 'Send at least one thing to change.');

    db.run(`UPDATE users SET ${columns.join(', ')} WHERE id = ?`, ...values, userId);
    const user = selfView(userId);
    hub.updateUser(userId, { displayName: user.displayName, status: user.status });
    hub.send(relatedUserIds(userId), { type: 'user.update', user: personById(userId) });
    return { user };
  });

  // Someone's profile. Only people you share a space or a conversation with.
  route('GET', '/users/:id', (ctx) => {
    const targetId = v.id(ctx.params.id);
    if (!relatedUserIds(ctx.user.id).includes(targetId)) throw new HttpError(404, 'not_found', 'User not found.');
    const row = db.get(`SELECT ${USER_COLS}, u.bio, u.pronouns, u.banner, u.created_at AS createdAt FROM users u WHERE u.id = ?`, targetId);
    return { user: { ...person(row), bio: row.bio, pronouns: row.pronouns, banner: row.banner ?? null, createdAt: row.createdAt } };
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
      const id = db.run('INSERT INTO spaces (name, owner_id, everyone_perms, created_at) VALUES (?, ?, ?, ?)', name, userId, DEFAULT_EVERYONE, now).lastInsertRowid;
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
      `${MEMBER_SELECT} WHERE m.space_id = ?
       ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.display_name COLLATE NOCASE, u.id`,
      spaceId,
    );
    const held = new Map(acl.members(spaceId).map((who) => [who.userId, who.roles]));
    return { space: spaceSummary(ctx.user.id, spaceId), members: members.map((row) => shapeMember(row, held.get(row.id) ?? [])) };
  });

  route('PATCH', '/spaces/:id', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    allow(spaceAccess(ctx.user.id, spaceId).perms, P.MANAGE_SPACE);
    const body = await ctx.json();
    db.run('UPDATE spaces SET name = ? WHERE id = ?', v.spaceName(body.name), spaceId);
    const space = spaceInfo(spaceId);
    audit(spaceId, ctx.user.id, 'space.update', null, { name: space.name });
    hub.send(spaceMemberIds(spaceId), { type: 'space.update', space });
    return { space };
  });

  route('DELETE', '/spaces/:id', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireRank(requireMember(ctx.user.id, spaceId), 'owner');
    const audience = spaceMemberIds(spaceId);
    music.closeSpace(spaceId);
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

  // An invite lasts a week and has no limit on uses unless you say otherwise.
  route('POST', '/spaces/:id/invites', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    allow(spaceAccess(ctx.user.id, spaceId).perms, P.INVITE);
    limit(`invite:${ctx.user.id}`, 20, 60_000);
    const body = await ctx.optionalJson();
    const maxUses = body.maxUses === undefined ? 0 : v.intIn(body.maxUses, 0, 100, 'invalid_invite', 'maxUses');
    const expiresIn = body.expiresIn === undefined
      ? INVITE_TTL_MS / 1000
      : v.intIn(body.expiresIn, 0, 30 * 24 * 60 * 60, 'invalid_invite', 'expiresIn');
    const now = Date.now();
    const expiresAt = expiresIn === 0 ? NEVER : now + expiresIn * 1000;
    const code = inviteCode();
    db.run('INSERT INTO invites (code, space_id, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?)',
      code, spaceId, ctx.user.id, now, expiresAt, maxUses);
    ctx.status = 201;
    return { invite: { code, spaceId, expiresAt: expiresAt === NEVER ? null : expiresAt, maxUses } };
  });

  route('GET', '/invites/:code', (ctx) => {
    limit(`invite-lookup:${ctx.user.id}`, 30, 60_000);
    const invite = liveInvite(ctx.params.code);
    const space = db.get(
      'SELECT s.id, s.name, (SELECT COUNT(*) FROM members WHERE space_id = s.id) AS memberCount FROM spaces s WHERE s.id = ?',
      invite.spaceId,
    );
    const alreadyMember = Boolean(db.get('SELECT 1 AS ok FROM members WHERE space_id = ? AND user_id = ?', space.id, ctx.user.id));
    return { invite: { code: invite.code, expiresAt: invite.expiresAt >= NEVER ? null : invite.expiresAt, space, alreadyMember } };
  });

  route('POST', '/invites/:code/join', (ctx) => {
    const userId = ctx.user.id;
    limit(`invite-lookup:${userId}`, 30, 60_000);
    const { code, spaceId } = liveInvite(ctx.params.code);
    if (!db.get('SELECT 1 AS ok FROM members WHERE space_id = ? AND user_id = ?', spaceId, userId)) {
      if (db.get('SELECT 1 AS ok FROM bans WHERE space_id = ? AND user_id = ?', spaceId, userId)) {
        throw new HttpError(403, 'banned', 'You are banned from this space.');
      }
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
    audit(spaceId, ctx.user.id, 'member.role', targetId, { role });
    const member = memberView(spaceId, targetId);
    hub.send(audience, { type: 'member.update', spaceId, member });
    return { member };
  });

  route('DELETE', '/spaces/:id/members/:userId', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    const actor = spaceAccess(ctx.user.id, spaceId);
    allow(actor.perms, P.KICK);
    if (targetId === ctx.user.id) throw new HttpError(400, 'invalid_target', 'Use leave to remove yourself.');
    const target = acl.member(spaceId, targetId);
    if (!target) throw new HttpError(404, 'not_found', 'Member not found.');
    if (actor.rank <= acl.rankOf(spaceId, target, actor.rules)) {
      throw new HttpError(403, 'forbidden', 'You can only remove members below your own role.');
    }
    removeMember(spaceId, targetId);
    audit(spaceId, ctx.user.id, 'member.kick', targetId);
    return { ok: true };
  });

  // -- rooms

  const roomNameTaken = () => new HttpError(409, 'room_name_taken', 'A room with that name already exists.');

  function categoryIn(spaceId, value) {
    const found = Number.isInteger(value) ? db.get('SELECT id FROM categories WHERE id = ? AND space_id = ?', value, spaceId) : null;
    if (!found) throw new HttpError(400, 'invalid_category', 'That category is not in this space.');
    return found.id;
  }

  /** Rooms are managed by people who may manage rooms across the space. Threads have their own routes. */
  function managedRoom(ctx) {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!room.spaceId) throw new HttpError(400, 'not_a_space_room', 'Direct messages cannot be changed.');
    if (room.parentId) throw new HttpError(400, 'not_a_room', 'That is a thread. Change it as a thread.');
    allow(spaceAccess(ctx.user.id, room.spaceId).perms, P.MANAGE_ROOMS);
    return room;
  }

  route('POST', '/spaces/:id/rooms', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    allow(spaceAccess(ctx.user.id, spaceId).perms, P.MANAGE_ROOMS);
    const body = await ctx.json();
    const name = v.roomName(body.name);
    const topic = body.topic === undefined || body.topic === null ? '' : v.topic(body.topic);
    const kind = body.kind === undefined ? 'text' : v.roomKind(body.kind);
    const categoryId = body.categoryId === undefined || body.categoryId === null ? null : categoryIn(spaceId, body.categoryId);

    const stats = db.get('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS last FROM rooms WHERE space_id = ? AND parent_id IS NULL', spaceId);
    if (stats.n >= LIMITS.roomsPerSpace) throw new HttpError(409, 'too_many_rooms', 'This space has too many rooms.');
    if (db.get('SELECT 1 AS ok FROM rooms WHERE space_id = ? AND name = ? AND parent_id IS NULL', spaceId, name)) throw roomNameTaken();

    const id = db.run('INSERT INTO rooms (space_id, name, topic, kind, position, category_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      spaceId, name, topic, kind, stats.last + 1, categoryId, Date.now()).lastInsertRowid;
    const room = roomView(id);
    audit(spaceId, ctx.user.id, 'room.create', null, { room: name, kind });
    hub.send(roomAudience({ id, spaceId, parentId: null }), { type: 'room.new', room });
    ctx.status = 201;
    return { room };
  });

  route('PATCH', '/rooms/:id', async (ctx) => {
    const room = managedRoom(ctx);
    const body = await ctx.json();
    const name = body.name === undefined ? room.name : v.roomName(body.name);
    const topic = body.topic === undefined ? room.topic : v.topic(body.topic);
    if (name !== room.name && db.get('SELECT 1 AS ok FROM rooms WHERE space_id = ? AND name = ? AND id != ? AND parent_id IS NULL', room.spaceId, name, room.id)) {
      throw roomNameTaken();
    }
    const slowSeconds = body.slowSeconds === undefined
      ? room.slowSeconds
      : v.intIn(body.slowSeconds, 0, SLOW_MODE_MAX_SECONDS, 'invalid_slow_mode', 'slowSeconds');
    const categoryId = body.categoryId === undefined ? room.categoryId
      : body.categoryId === null ? null : categoryIn(room.spaceId, body.categoryId);
    db.run('UPDATE rooms SET name = ?, topic = ?, slow_seconds = ?, category_id = ? WHERE id = ?', name, topic, slowSeconds, categoryId, room.id);
    audit(room.spaceId, ctx.user.id, 'room.update', null, { room: name });
    const updated = roomEvent(room.id);
    hub.send(roomAudience(room), { type: 'room.update', room: updated });
    return { room: updated };
  });

  route('DELETE', '/rooms/:id', (ctx) => {
    const room = managedRoom(ctx);
    if (db.get('SELECT COUNT(*) AS n FROM rooms WHERE space_id = ? AND parent_id IS NULL', room.spaceId).n <= 1) {
      throw new HttpError(409, 'last_room', 'A space needs at least one room.');
    }
    voice.closeRoom(room.id);
    music.closeRoom(room.id);
    db.run("DELETE FROM notify WHERE scope = 'room' AND target_id IN (SELECT id FROM rooms WHERE id = ? OR parent_id = ?)", room.id, room.id);
    db.run('DELETE FROM rooms WHERE id = ?', room.id); // its threads go with it; files lose their message and are swept later
    audit(room.spaceId, ctx.user.id, 'room.delete', null, { room: room.name });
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
    const access = roomAccess(userId, v.id(ctx.params.id));
    const { room, perms } = access;
    allow(perms, P.SEND);
    requireVoice(access);
    if (room.closed) throw new HttpError(403, 'thread_closed', 'This thread is closed. Reopen it to post here.');
    limit(`message:${userId}`, 15, 10_000);
    const body = await ctx.json(16 * 1024 * 4);
    const tokens = v.fileTokens(body.files, LIMITS.filesPerMessage);
    if (tokens.length) allow(perms, P.ATTACH);
    const poll = body.poll === undefined || body.poll === null ? null : v.poll(body.poll);
    const text = v.messageBody(body.body, { allowEmpty: tokens.length > 0 || poll !== null });
    const now = Date.now();

    // Slow mode holds people to one message per interval, except those who manage messages.
    if (room.slowSeconds > 0 && !has(perms, P.MANAGE_MESSAGES)) {
      const last = db.get('SELECT created_at AS at FROM messages WHERE room_id = ? AND author_id = ? ORDER BY id DESC LIMIT 1', room.id, userId);
      const wait = last ? Math.ceil((last.at + room.slowSeconds * 1000 - now) / 1000) : 0;
      if (wait > 0) throw new HttpError(429, 'slow_mode', `Slow mode is on. You can post here again in ${wait} seconds.`);
    }

    let parent = null;
    if (body.replyTo !== undefined && body.replyTo !== null) {
      parent = Number.isInteger(body.replyTo)
        ? db.get('SELECT id, author_id AS authorId FROM messages WHERE id = ? AND room_id = ?', body.replyTo, room.id)
        : null;
      if (!parent) throw new HttpError(400, 'invalid_reply', 'The message you are replying to is gone.');
    }

    for (const token of tokens) {
      if (!unusedFile(userId, token)) {
        throw new HttpError(400, 'invalid_file', 'One of the files could not be attached. Upload it again.');
      }
    }

    let called = [];
    const id = db.tx(() => {
      const messageId = db.run('INSERT INTO messages (room_id, author_id, body, created_at, reply_to) VALUES (?, ?, ?, ?, ?)',
        room.id, userId, text, now, parent?.id ?? null).lastInsertRowid;
      called = saveMentions(messageId, text, room, userId, perms, parent?.authorId ?? null);
      customEmoji.link(messageId, text, room, userId);
      if (poll) polls.create(messageId, poll, now);
      for (const token of tokens) db.run('UPDATE files SET message_id = ? WHERE token = ?', messageId, token);
      db.run(
        `INSERT INTO read_state (user_id, room_id, last_read_id) VALUES (?, ?, ?)
         ON CONFLICT (user_id, room_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        userId, room.id, messageId,
      );
      return messageId;
    });
    previews.sync(id, userId, text);
    const message = loadMessage(id);
    const audience = roomAudience(room);
    hub.send(audience, { type: 'message.new', message });
    hooks.afterMessage(room, message, called, audience);
    ctx.status = 201;
    return { message };
  });

  route('PATCH', '/messages/:id', async (ctx) => {
    const access = messageAccess(ctx.user.id, v.id(ctx.params.id));
    const { message, room, perms } = access;
    if (message.authorId !== ctx.user.id) throw new HttpError(403, 'forbidden', 'You can only edit your own messages.');
    // It is marked as what a command said, so it has to stay what the command said.
    if (message.via) throw new HttpError(403, 'not_editable', 'The answer of a command cannot be edited. Delete it and run the command again.');
    requireVoice(access);
    limit(`message:${ctx.user.id}`, 15, 10_000);
    const body = await ctx.json(16 * 1024 * 4);
    const hasFiles = Boolean(db.get('SELECT 1 AS ok FROM files WHERE message_id = ?', message.id));
    const text = v.messageBody(body.body, { allowEmpty: hasFiles || polls.has(message.id) });
    db.tx(() => {
      db.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', text, Date.now(), message.id);
      const parent = db.get('SELECT p.author_id AS authorId FROM messages m JOIN messages p ON p.id = m.reply_to WHERE m.id = ?', message.id);
      saveMentions(message.id, text, room, ctx.user.id, perms, parent?.authorId ?? null);
      customEmoji.link(message.id, text, room, ctx.user.id);
    });
    previews.sync(message.id, ctx.user.id, text);
    const updated = loadMessage(message.id);
    hub.send(roomAudience(room), { type: 'message.edit', message: updated });
    return { message: updated };
  });

  route('DELETE', '/messages/:id', (ctx) => {
    const { message, room, perms } = messageAccess(ctx.user.id, v.id(ctx.params.id));
    const moderator = Boolean(room.spaceId) && has(perms, P.MANAGE_MESSAGES);
    if (message.authorId !== ctx.user.id && !moderator) {
      throw new HttpError(403, 'forbidden', 'You cannot delete that message.');
    }
    const tokens = [...db.all('SELECT token FROM files WHERE message_id = ?', message.id).map((row) => row.token), ...previews.images(message.id)];
    db.run('DELETE FROM messages WHERE id = ?', message.id);
    files.remove(tokens);
    if (message.authorId !== ctx.user.id) audit(room.spaceId, ctx.user.id, 'message.delete', message.authorId, { room: room.name });
    hub.send(roomAudience(room), { type: 'message.delete', roomId: room.id, id: message.id });
    return { ok: true };
  });

  function reactionRoute(method, change) {
    route(method, '/messages/:id/reactions/:emoji', (ctx) => {
      const access = messageAccess(ctx.user.id, v.id(ctx.params.id));
      const { message, room } = access;
      const { key, customId } = v.reactionKey(ctx.params.emoji);
      if (method === 'PUT') {
        allow(access.perms, P.REACT);
        requireVoice(access);
        if (customId !== null) customEmoji.requireUsable(customId, room, ctx.user.id, message.id);
      }
      limit(`react:${ctx.user.id}`, 30, 10_000);
      change(message.id, ctx.user.id, key);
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

  // -- pins: in a space, whoever may pin; in a direct conversation, either person

  function pinRoute(method, pinned) {
    route(method, '/messages/:id/pin', (ctx) => {
      const access = messageAccess(ctx.user.id, v.id(ctx.params.id));
      const { message, room } = access;
      allow(access.perms, P.PIN);
      requireVoice(access);
      if (pinned && message.pinnedAt === null) {
        const count = db.get('SELECT COUNT(*) AS n FROM messages WHERE room_id = ? AND pinned_at IS NOT NULL', room.id).n;
        if (count >= LIMITS.pinsPerRoom) throw new HttpError(409, 'too_many_pins', 'This room has too many pinned messages. Unpin one first.');
      }
      if (pinned !== (message.pinnedAt !== null)) {
        db.run('UPDATE messages SET pinned_at = ? WHERE id = ?', pinned ? Date.now() : null, message.id);
        if (room.spaceId) audit(room.spaceId, ctx.user.id, pinned ? 'message.pin' : 'message.unpin', message.authorId, { room: room.name });
      }
      const updated = loadMessage(message.id);
      hub.send(roomAudience(room), { type: 'message.edit', message: updated });
      return { message: updated };
    });
  }
  pinRoute('PUT', true);
  pinRoute('DELETE', false);

  route('GET', '/rooms/:id/pins', (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    const rows = db.all(`${MESSAGE_SELECT} WHERE m.room_id = ? AND m.pinned_at IS NOT NULL ORDER BY m.pinned_at DESC`, room.id);
    return { messages: shapeMessages(rows) };
  });

  // -- search: by text, by who wrote it, by what it carries and by when; in one room, one space, or everywhere

  const HAS = {
    link: { sql: "(m.body LIKE '%http://%' OR m.body LIKE '%https://%')" },
    file: { sql: 'EXISTS (SELECT 1 FROM files f WHERE f.message_id = m.id)' },
    image: { sql: "EXISTS (SELECT 1 FROM files f WHERE f.message_id = m.id AND f.kind = 'image')" },
    video: { sql: "EXISTS (SELECT 1 FROM files f WHERE f.message_id = m.id AND f.kind = 'video')" },
    audio: { sql: "EXISTS (SELECT 1 FROM files f WHERE f.message_id = m.id AND f.kind = 'audio')" },
  };

  route('GET', '/search', (ctx) => {
    limit(`search:${ctx.user.id}`, 30, 60_000);
    const q = ctx.query;
    const invalid = (message) => new HttpError(400, 'invalid_query', message);
    const when = (key) => {
      if (q.get(key) === null) return null;
      const value = Number(q.get(key));
      if (!Number.isInteger(value) || value < 0) throw invalid(`${key} must be a time in milliseconds.`);
      return value;
    };
    const beforeParam = q.get('before');
    const before = beforeParam === null ? Number.MAX_SAFE_INTEGER : Number(beforeParam);
    if (!Number.isInteger(before) || before < 1) throw invalid('before must be a message id.');

    const where = [];
    const binds = [];
    if (q.get('q') !== null && q.get('q').trim() !== '') {
      const text = v.searchQuery(q.get('q'));
      // A poll is found by its question as well as by the text around it.
      where.push("(m.body LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM polls p WHERE p.message_id = m.id AND p.question LIKE ? ESCAPE '\\'))");
      const pattern = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      binds.push(pattern, pattern);
    }
    if (q.get('from') !== null) {
      where.push('m.author_id = ?');
      binds.push(v.id(q.get('from')));
    }
    if (q.get('has') !== null) {
      const kind = HAS[q.get('has')];
      if (!kind) throw invalid('has must be link, file, image, video or audio.');
      where.push(kind.sql);
    }
    if (q.get('pinned') === '1') where.push('m.pinned_at IS NOT NULL');
    if (q.get('mentions') === 'me') {
      where.push('(m.mentions_all = 1 OR EXISTS (SELECT 1 FROM mentions mt WHERE mt.message_id = m.id AND mt.user_id = ?))');
      binds.push(ctx.user.id);
    }
    const since = when('since');
    const until = when('until');
    if (since !== null) {
      where.push('m.created_at >= ?');
      binds.push(since);
    }
    if (until !== null) {
      where.push('m.created_at <= ?');
      binds.push(until);
    }
    if (where.length === 0) throw invalid('Search for 2 to 100 characters, or pick a filter.');

    let roomIds;
    if (q.get('room') !== null) {
      const { room } = roomAccess(ctx.user.id, v.id(q.get('room')));
      // A room is searched together with the threads under it.
      roomIds = [room.id, ...ids(db.all('SELECT id FROM rooms WHERE parent_id = ?', room.id))];
    } else if (q.get('space') !== null) {
      const spaceId = v.id(q.get('space'));
      requireMember(ctx.user.id, spaceId);
      roomIds = visibleRoomIds(ctx.user.id, { spaceId });
    } else {
      roomIds = visibleRoomIds(ctx.user.id);
    }
    if (roomIds.length === 0) return { messages: [], hasMore: false, rooms: {} };

    const rows = db.allUncached(
      `${MESSAGE_SELECT} WHERE m.room_id IN (${marks(roomIds)}) AND ${where.join(' AND ')} AND m.id < ? ORDER BY m.id DESC LIMIT 26`,
      ...roomIds, ...binds, before);
    const messages = shapeMessages(rows.slice(0, 25));
    return { messages, hasMore: rows.length > 25, rooms: roomContext(messages.map((message) => message.roomId)) };
  });

  // -- files: upload first, then attach the token to a message or use it on your profile

  route('POST', '/files', async (ctx) => {
    limit(`upload:${ctx.user.id}`, 30, 60_000);
    const side = (key) => {
      const value = Number(ctx.query.get(key));
      return Number.isInteger(value) && value > 0 && value <= 32768 ? value : null;
    };
    const file = await files.save(ctx.req, {
      ownerId: ctx.user.id, name: v.fileName(ctx.query.get('name')), width: side('w'), height: side('h'),
    });
    ctx.status = 201;
    return { file };
  });

  route('GET', '/files/:token', (ctx) => {
    files.serve(ctx.req, ctx.res, v.fileToken(ctx.params.token));
    ctx.raw = true; // the file has been sent; there is no JSON to add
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

  const withinLimit = (key, max, windowMs) => !config.rateLimit || limiter.hit(key, max, windowMs);
  const customEmoji = createEmoji({ db, marks, HttpError });
  const polls = createPolls({ db, marks, HttpError });
  const previews = createPreviews({ db, files, hub, marks, config, withinLimit, loadMessage, roomAudience, ROOM_COLS, HttpError });
  voice = createVoice({
    db, hub, config, roomAccess, roomAudience, has, P, ROOM_COLS,
    personOf: (userId) => person(db.get(`SELECT ${USER_COLS} FROM users u WHERE u.id = ?`, userId)),
  });

  const kit = {
    db, hub, route, v, HttpError, P, ALL, ROOM_BITS, has, acl, allow, limit, hooks, files, LIMITS, USER_COLS, NEVER, MESSAGE_SELECT,
    config, ROOM_COLS, unusedFile, MESSAGE_LENGTH,
    requireMember, requireVoice, spaceAccess, roomAccess, messageAccess, spaceMemberIds, roomAudience, memberView, removeMember,
    audit, person, loadMessage, shapeMessages, listThreads, visibleRoomIds, roomContext, roomEvent, marks, ids,
  };
  registerModeration(kit);
  registerRoles(kit);
  registerThreads(kit);
  registerInbox(kit);
  // Every room has a music player, and the commands system offers it as a server that is built in.
  music = createMusic(kit, { inVoice: (roomId) => voice.count(roomId) });
  kit.builtIns = [music.server];
  const commands = registerCommands(kit);
  customEmoji.routes(kit);
  polls.routes(kit);
  previews.routes(kit);
  voice.routes(kit);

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
        // For requests whose body is optional: no Content-Type means no body.
        optionalJson: () => (req.headers['content-type'] === undefined ? Promise.resolve({}) : readJson(req)),
        raw: false,
      };
      const body = await matched.handler(ctx);
      if (!ctx.raw) sendJson(res, ctx.status, body);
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

  const onRequest = (req, res) => {
    if (!mayConnect(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(REFUSED), Connection: 'close' });
      res.end(REFUSED);
      return;
    }
    for (const [header, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(header, value);
    let url;
    try {
      url = new URL(req.url, 'http://harmonize.invalid');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) handleApi(req, res, url);
    else serveStatic(req, res, config.publicDir, url.pathname);
  };
  const server = config.tls ? https.createServer({ cert: config.tls.cert, key: config.tls.key }, onRequest) : http.createServer(onRequest);

  // --------------------------------------------------------------- realtime

  const wss = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024 }); // room for a connection offer

  function refuseUpgrade(socket, status) {
    socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!mayConnect(req)) return refuseUpgrade(socket, 403);
    let pathname;
    try {
      pathname = new URL(req.url, 'http://harmonize.invalid').pathname;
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

      // Someone invisible comes and goes without anyone being told.
      if (hub.add(ws) && ws.user.status !== 'invisible') {
        hub.send(relatedUserIds(ws.user.id), { type: 'presence', userId: ws.user.id, online: true, status: ws.user.status });
      }
      ws.send(JSON.stringify({ type: 'hello', userId: ws.user.id }));

      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        if (!closed) voice.drop(ws);
        if (hub.remove(ws) && !closed && ws.user.status !== 'invisible') {
          hub.send(relatedUserIds(ws.user.id), { type: 'presence', userId: ws.user.id, online: false, status: 'offline' });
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
        if (voice.handle(ws, event)) return;
        if (event?.type !== 'typing' || !Number.isInteger(event.roomId) || event.roomId < 1) return;
        const now = Date.now();
        if (now - ws.lastTyping < 1500) return;
        ws.lastTyping = now;
        let room;
        try {
          const access = roomAccess(ws.user.id, event.roomId);
          if (access.mutedUntil > now || !has(access.perms, P.SEND)) return;
          ({ room } = access);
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
    db.run('DELETE FROM audit_log WHERE created_at <= ?', now - AUDIT_KEEP_MS);
    customEmoji.sweep();
    files.sweep();
  };
  sweep();
  const sweeper = setInterval(sweep, 60 * 60 * 1000);
  sweeper.unref();

  let closed = false;

  // Answers "what address do you see me at?" so browsers on different networks can find a way to each other.
  const ready = config.stunPort === null
    ? Promise.resolve()
    : startStun({ port: config.stunPort, host: config.stunHost, log: config.log, allow: (address) => allows(config.allowFrom, address) }).then((started) => {
      if (closed) started?.close();
      else stun = started;
    });

  /** Stops the server and releases the database. */
  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(heartbeat);
    clearInterval(sweeper);
    previews.stop();
    voice.stop();
    music.stop();
    commands.stop();
    stun?.close();
    limiter.close();
    for (const ws of [...hub.all()]) ws.terminate();
    wss.close();
    return new Promise((resolve) => {
      const finish = () => {
        db.close();
        if (tempFilesDir) fs.rmSync(tempFilesDir, { recursive: true, force: true });
        resolve();
      };
      if (!server.listening) return finish();
      server.close(finish);
      server.closeAllConnections();
    });
  }

  return { server, close, ready, sweepFiles: (olderThanMs) => files.sweep(olderThanMs), runTimers: (now) => commands.tick(now), sweepMusic: (now) => music.sweep(now) };
}
