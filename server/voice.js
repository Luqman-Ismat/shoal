// Voice rooms: who is in which, and passing their connection offers to each
// other. Sound and picture never pass through this server: browsers send them
// to each other directly, encrypted between them.

import fs from 'node:fs';
import path from 'node:path';

const OPEN = 1;
const SIGNAL_BYTES = 64 * 1024;
const BUDGET = 600; // messages one person may send about voice in ten seconds
const PING_KINDS = new Set(['danger', 'omw', 'assist', 'missing']);
const PING_BURST = 6; // pings one person may send in five seconds
const PING_ART_BYTES = 256 * 1024;
// A ping's picture is told by its first bytes, never by its name.
const PICTURES = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/gif', [0x47, 0x49, 0x46, 0x38]],
  ['image/webp', [0x52, 0x49, 0x46, 0x46], [8, [0x57, 0x45, 0x42, 0x50]]],
];
const starts = (bytes, at, want) => want.every((byte, index) => bytes[at + index] === byte);

export function createVoice({ db, hub, config, roomAccess, roomAudience, personOf, has, P, ROOM_COLS }) {
  const rooms = new Map(); // roomId -> Map<userId, participant>
  const where = new Map(); // userId -> roomId

  const view = (p) => ({
    userId: p.userId, user: p.user, muted: p.muted, deafened: p.deafened, video: p.video, screen: p.screen,
    pings: p.pings, silenced: p.silenced, since: p.since,
  });
  const list = (roomId) => [...(rooms.get(roomId)?.values() ?? [])].map(view);
  const tell = (ws, event) => {
    if (ws.readyState === OPEN) ws.send(JSON.stringify(event));
  };
  const fail = (ws, code, message) => tell(ws, { type: 'voice.error', code, message });

  function announce(roomId) {
    const room = db.get(`SELECT ${ROOM_COLS} FROM rooms WHERE id = ?`, roomId);
    if (room) hub.send(roomAudience(room), { type: 'voice.update', roomId, participants: list(roomId) });
  }

  /** The caller's standing in a voice room, or null when there is no such room for them. */
  function accessTo(userId, roomId) {
    try {
      const access = roomAccess(userId, roomId);
      // Voice rooms of a space, and any direct conversation: those can always turn into a call.
      if (access.room.parentId) return null;
      return access.room.kind === 'voice' || !access.room.spaceId ? access : null;
    } catch {
      return null;
    }
  }

  function remove(userId, reason) {
    const roomId = where.get(userId);
    if (roomId === undefined) return false;
    const inside = rooms.get(roomId);
    const p = inside.get(userId);
    inside.delete(userId);
    if (inside.size === 0) rooms.delete(roomId);
    where.delete(userId);
    tell(p.ws, { type: 'voice.left', roomId, reason });
    announce(roomId);
    return true;
  }

  const mine = (ws) => {
    const p = rooms.get(where.get(ws.user.id))?.get(ws.user.id);
    return p && p.ws === ws ? p : null;
  };

  /** False once someone has sent too much in a short while. */
  function within(p) {
    const now = Date.now();
    if (now - p.windowAt > 10_000) {
      p.windowAt = now;
      p.sent = 0;
    }
    p.sent += 1;
    return p.sent <= BUDGET;
  }

  function join(ws, event) {
    const { roomId } = event;
    const userId = ws.user.id;
    const access = Number.isInteger(roomId) ? accessTo(userId, roomId) : null;
    if (!access) return fail(ws, 'not_found', 'There is no voice room here.');
    if (!has(access.perms, P.CONNECT)) return fail(ws, 'forbidden', 'You may not join voice in this room.');
    if (access.mutedUntil > Date.now()) return fail(ws, 'timed_out', 'You are timed out in this space, so you cannot join voice until it ends.');
    const already = where.get(userId);
    const others = (rooms.get(roomId)?.size ?? 0) - (already === roomId ? 1 : 0);
    if (others >= config.maxVoice) return fail(ws, 'full', `This voice room is full. It holds ${config.maxVoice} people.`);
    // One place at a time: joining here leaves any other room, and any other device.
    if (already !== undefined) remove(userId, 'moved');

    const { id, username, displayName, avatar, accent } = personOf(userId);
    const p = {
      userId, ws, user: { id, username, displayName, avatar, accent }, muted: event.muted === true, deafened: event.deafened === true, video: false, screen: false,
      pings: event.pings !== false, silenced: false, since: Date.now(), windowAt: Date.now(), sent: 0, pingAt: 0, pinged: 0,
    };
    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    rooms.get(roomId).set(userId, p);
    where.set(userId, roomId);
    tell(ws, { type: 'voice.joined', roomId, participants: list(roomId) });
    announce(roomId);
    return undefined;
  }

  function setState(ws, event) {
    const p = mine(ws);
    if (!p || !within(p)) return;
    const roomId = where.get(p.userId);
    const access = accessTo(p.userId, roomId);
    if (!access || !has(access.perms, P.CONNECT)) {
      remove(p.userId, 'access');
      return;
    }
    const mayShow = has(access.perms, P.VIDEO);
    if (typeof event.muted === 'boolean') p.muted = event.muted;
    if (typeof event.deafened === 'boolean') p.deafened = event.deafened;
    if (typeof event.video === 'boolean') p.video = event.video && mayShow;
    if (typeof event.screen === 'boolean') p.screen = event.screen && mayShow;
    if (typeof event.pings === 'boolean') p.pings = event.pings;
    if ((event.video === true || event.screen === true) && !mayShow) fail(ws, 'forbidden', 'You may not share your camera or screen in this room.');
    announce(roomId);
  }

  /** Passes one person's connection offer, answer or route to another in the same room. */
  function signal(ws, event) {
    const p = mine(ws);
    if (!p || !within(p)) return;
    const roomId = where.get(p.userId);
    const target = rooms.get(roomId)?.get(event.to);
    if (!target || target === p) return;
    if (event.data === null || typeof event.data !== 'object') return;
    const text = JSON.stringify({ type: 'voice.signal', roomId, from: p.userId, data: event.data });
    if (text.length > SIGNAL_BYTES) return;
    if (target.ws.readyState === OPEN) target.ws.send(text);
  }

  /**
   * A ping: a mark someone puts on a shared screen for everyone in the call to see.
   * x and y are parts of the picture, from 0 at the left and top to 1 at the right and bottom.
   */
  function ping(ws, event) {
    const p = mine(ws);
    if (!p || !within(p)) return;
    const roomId = where.get(p.userId);
    const inside = rooms.get(roomId);
    const target = inside.get(event.to);
    const { kind, x, y } = event;
    if (!target || !target.screen || !PING_KINDS.has(kind)) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return;
    if (p.silenced) return fail(ws, 'forbidden', 'A moderator has silenced you here, so you cannot ping.');
    if (!target.pings && target !== p) return fail(ws, 'pings_off', `${target.user.displayName} has turned pings off for their screen.`);
    const now = Date.now();
    if (now - p.pingAt > 5000) {
      p.pingAt = now;
      p.pinged = 0;
    }
    p.pinged += 1;
    if (p.pinged > PING_BURST) {
      if (p.pinged === PING_BURST + 1) fail(ws, 'slow_down', 'That is a lot of pings. Wait a few seconds.');
      return;
    }
    const text = JSON.stringify({
      type: 'voice.ping', roomId, from: p.userId, to: target.userId, kind, x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000,
    });
    for (const other of inside.values()) {
      if (other.ws.readyState === OPEN) other.ws.send(text);
    }
  }

  // A server can show its own pictures for pings: danger, omw, assist and missing, each a
  // .png, .gif or .webp in the pings folder. Kinds without a picture keep the drawn icon.
  let art = { at: 0, found: new Map() };
  function pingPictures() {
    if (Date.now() - art.at < 5000) return art.found;
    const found = new Map();
    for (const kind of config.pingsDir ? PING_KINDS : []) {
      for (const ext of ['png', 'webp', 'gif']) {
        try {
          const file = path.join(config.pingsDir, `${kind}.${ext}`);
          const stat = fs.statSync(file);
          if (!stat.isFile() || stat.size > PING_ART_BYTES) continue;
          const bytes = fs.readFileSync(file);
          const type = PICTURES.find(([, head, more]) => starts(bytes, 0, head) && (!more || starts(bytes, more[0], more[1])))?.[0];
          if (!type) continue;
          found.set(kind, { bytes, type, version: Math.round(stat.mtimeMs).toString(36) });
          break;
        } catch { /* no picture of this kind */ }
      }
    }
    art = { at: Date.now(), found };
    return found;
  }
  /** Where a browser fetches each ping's picture, for the kinds that have one. */
  const pingArt = () => Object.fromEntries([...pingPictures()].map(([kind, picture]) => [kind, `/api/pings/${kind}?v=${picture.version}`]));

  /** Something a connection sent about voice. Returns false when the message is not about voice. */
  function handle(ws, event) {
    switch (event?.type) {
      case 'voice.join': join(ws, event); return true;
      case 'voice.leave': if (mine(ws)) remove(ws.user.id, 'left'); return true;
      case 'voice.state': setState(ws, event); return true;
      case 'voice.signal': signal(ws, event); return true;
      case 'voice.ping': ping(ws, event); return true;
      default: return false;
    }
  }

  /** A connection closed: whoever was in voice through it has left. */
  function drop(ws) {
    if (mine(ws)) remove(ws.user.id, 'disconnected');
  }

  /** Puts out anyone who may no longer be where they are: removed, timed out, or shut out of the room. */
  function recheck() {
    for (const [roomId, inside] of [...rooms]) {
      for (const p of [...inside.values()]) {
        const access = accessTo(p.userId, roomId);
        if (!access || !has(access.perms, P.CONNECT)) remove(p.userId, 'access');
        else if (access.mutedUntil > Date.now()) remove(p.userId, 'timed_out');
        else if ((p.video || p.screen) && !has(access.perms, P.VIDEO)) {
          p.video = false;
          p.screen = false;
          fail(p.ws, 'forbidden', 'You may no longer share your camera or screen in this room.');
          announce(roomId);
        }
      }
    }
  }
  const timer = setInterval(() => {
    if (rooms.size > 0) recheck();
  }, config.voiceRecheckMs);
  timer.unref();

  /** A room is going away: everyone in it is put out first, while they can still be told. */
  function closeRoom(roomId) {
    for (const p of [...(rooms.get(roomId)?.values() ?? [])]) {
      where.delete(p.userId);
      tell(p.ws, { type: 'voice.left', roomId, reason: 'room_deleted' });
    }
    rooms.delete(roomId);
  }

  /** Who is in each voice room this person can see. */
  function snapshot(userId) {
    const out = {};
    for (const roomId of rooms.keys()) {
      if (accessTo(userId, roomId)) out[roomId] = list(roomId);
    }
    return out;
  }

  function routes({ route, v, HttpError, spaceAccess, acl, allow, audit }) {
    /** The room, and the person in it that a moderator is acting on. */
    function target(ctx) {
      const roomId = v.id(ctx.params.id);
      const userId = v.id(ctx.params.userId);
      const access = accessTo(ctx.user.id, roomId);
      if (!access) throw new HttpError(404, 'not_found', 'Room not found.');
      if (!access.room.spaceId) throw new HttpError(403, 'forbidden', 'Nobody moderates a direct conversation.');
      const actor = spaceAccess(ctx.user.id, access.room.spaceId);
      allow(actor.perms, P.VOICE_MODERATE);
      const p = rooms.get(roomId)?.get(userId);
      if (!p) throw new HttpError(404, 'not_in_voice', 'That person is not in this voice room.');
      if (userId !== ctx.user.id) {
        const member = acl.member(access.room.spaceId, userId);
        if (member && actor.rank <= acl.rankOf(access.room.spaceId, member, actor.rules)) {
          throw new HttpError(403, 'forbidden', 'You can only do that to members below your own role.');
        }
      }
      return { room: access.room, p };
    }

    route('GET', '/pings/:kind', (ctx) => {
      const picture = pingPictures().get(ctx.params.kind);
      if (!picture) throw new HttpError(404, 'not_found', 'This server has no picture for that ping.');
      ctx.res.writeHead(200, {
        'Content-Type': picture.type,
        'Content-Length': picture.bytes.length,
        'Cache-Control': 'private, max-age=604800',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      ctx.res.end(picture.bytes);
      ctx.raw = true;
    });

    // Silenced: everyone's browser stops playing this person, and their own stops sending.
    route('PUT', '/rooms/:id/voice/:userId', async (ctx) => {
      const { room, p } = target(ctx);
      const body = await ctx.json();
      if (typeof body.silenced !== 'boolean') throw new HttpError(400, 'invalid_silenced', 'silenced must be true or false.');
      if (p.silenced !== body.silenced) {
        p.silenced = body.silenced;
        audit(room.spaceId, ctx.user.id, body.silenced ? 'voice.silence' : 'voice.unsilence', p.userId, { room: room.name });
        announce(room.id);
      }
      return { participant: view(p) };
    });

    route('DELETE', '/rooms/:id/voice/:userId', (ctx) => {
      const { room, p } = target(ctx);
      audit(room.spaceId, ctx.user.id, 'voice.disconnect', p.userId, { room: room.name });
      remove(p.userId, 'removed');
      return { ok: true };
    });
  }

  return { handle, drop, recheck, closeRoom, snapshot, pingArt, routes, stop: () => clearInterval(timer) };
}
