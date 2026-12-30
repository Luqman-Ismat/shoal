// What is waiting for someone, and how loudly rooms may call for them:
// the inbox, marking things read in bulk, notification levels and favourites.

export function registerInbox(kit) {
  const { db, route, v, HttpError, limit, requireMember, roomAccess, shapeMessages, visibleRoomIds, roomContext, MESSAGE_SELECT, marks } = kit;

  /** Moves the read marker of each of these rooms to its newest message. */
  function markRead(userId, roomIds) {
    if (roomIds.length === 0) return;
    db.tx(() => {
      // In batches, to stay well inside SQLite's limit on bound values.
      for (let at = 0; at < roomIds.length; at += 500) {
        const batch = roomIds.slice(at, at + 500);
        db.allUncached(
          `INSERT INTO read_state (user_id, room_id, last_read_id)
           SELECT ?, m.room_id, MAX(m.id) FROM messages m WHERE m.room_id IN (${marks(batch)}) GROUP BY m.room_id
           ON CONFLICT (user_id, room_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
          userId, ...batch);
      }
    });
  }

  // Everything in one space.
  route('POST', '/spaces/:id/read', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireMember(ctx.user.id, spaceId);
    markRead(ctx.user.id, visibleRoomIds(ctx.user.id, { spaceId }));
    return { ok: true };
  });

  // Everything, everywhere.
  route('POST', '/read', (ctx) => {
    markRead(ctx.user.id, visibleRoomIds(ctx.user.id));
    return { ok: true };
  });

  // The unread messages that call on you, newest first, wherever they are.
  /** How loudly each of these rooms may call for someone. A thread goes by the room it hangs off; a conversation always counts. */
  function levels(userId, roomIds) {
    const set = new Map(db.all('SELECT scope, target_id AS targetId, level FROM notify WHERE user_id = ?', userId)
      .map((row) => [`${row.scope}:${row.targetId}`, row.level]));
    const out = new Map();
    for (let at = 0; at < roomIds.length; at += 500) {
      const batch = roomIds.slice(at, at + 500);
      for (const room of db.allUncached(`SELECT id, space_id AS spaceId, parent_id AS parentId FROM rooms WHERE id IN (${marks(batch)})`, ...batch)) {
        out.set(room.id, room.spaceId === null ? 'all' : set.get(`room:${room.parentId ?? room.id}`) ?? set.get(`space:${room.spaceId}`) ?? 'all');
      }
    }
    return out;
  }

  // Quiet rooms stay out of it: "none" lists nothing, "mentions" only what names you.
  route('GET', '/inbox', (ctx) => {
    const userId = ctx.user.id;
    const level = levels(userId, visibleRoomIds(userId, { allThreads: false }));
    const loud = [...level].filter(([, value]) => value === 'all').map(([id]) => id).slice(0, 5000);
    const named = [...level].filter(([, value]) => value === 'mentions').map(([id]) => id).slice(0, 5000);
    if (loud.length + named.length === 0) return { mentions: [], rooms: {} };
    const direct = 'EXISTS (SELECT 1 FROM mentions mt WHERE mt.message_id = m.id AND mt.user_id = ?)';
    const where = [];
    const binds = [];
    if (loud.length > 0) {
      where.push(`(m.room_id IN (${marks(loud)}) AND (m.mentions_all = 1 OR ${direct}))`);
      binds.push(...loud, userId);
    }
    if (named.length > 0) {
      where.push(`(m.room_id IN (${marks(named)}) AND ${direct})`);
      binds.push(...named, userId);
    }
    const rows = db.allUncached(
      `${MESSAGE_SELECT}
       WHERE (${where.join(' OR ')}) AND m.author_id != ?
         AND m.id > COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = m.room_id), 0)
       ORDER BY m.id DESC LIMIT 50`,
      ...binds, userId, userId);
    const mentions = shapeMessages(rows);
    return { mentions, rooms: roomContext(mentions.map((message) => message.roomId)) };
  });

  // Catching up: every conversation with something new since you last read it, each with its
  // latest few new messages, so it can be read and answered without going there. Quiet rooms
  // stay out of it, as in the inbox: "none" lists nothing, "mentions" only what names you.
  route('GET', '/catchup', (ctx) => {
    const userId = ctx.user.id;
    const level = levels(userId, visibleRoomIds(userId, { allThreads: false }));
    const heard = [...level].filter(([, value]) => value !== 'none').map(([id]) => id).slice(0, 5000);
    const found = [];
    for (let at = 0; at < heard.length; at += 500) {
      const batch = heard.slice(at, at + 500);
      found.push(...db.allUncached(
        `SELECT m.room_id AS roomId, COUNT(*) AS unread, MAX(m.id) AS lastId, MAX(m.created_at) AS lastAt,
                COALESCE(SUM(m.mentions_all), 0) AS everyone,
                COALESCE(SUM(EXISTS (SELECT 1 FROM mentions mt WHERE mt.message_id = m.id AND mt.user_id = ?)), 0) AS direct,
                COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = m.room_id), 0) AS readId
         FROM messages m
         WHERE m.room_id IN (${marks(batch)}) AND m.author_id != ?
           AND m.id > COALESCE((SELECT rs.last_read_id FROM read_state rs WHERE rs.user_id = ? AND rs.room_id = m.room_id), 0)
         GROUP BY m.room_id`,
        userId, userId, ...batch, userId, userId));
    }
    const context = roomContext(found.map((row) => row.roomId));
    const waiting = found
      .map((row) => {
        const named = level.get(row.roomId) === 'mentions';
        const conversation = context[row.roomId].spaceId === null;
        return { ...row, named, calls: conversation ? row.unread : row.direct + (named ? 0 : row.everyone) };
      })
      // Where only being named counts, a room with nothing that names you is not waiting.
      .filter((row) => !row.named || row.direct > 0)
      .sort((a, b) => (b.calls > 0) - (a.calls > 0) || b.lastId - a.lastId);
    const shown = waiting.slice(0, 40);
    const items = shown.map((row) => {
      const only = row.named ? 'AND EXISTS (SELECT 1 FROM mentions mt WHERE mt.message_id = m.id AND mt.user_id = ?)' : '';
      const rows = db.all(
        `${MESSAGE_SELECT} WHERE m.room_id = ? AND m.author_id != ? AND m.id > ? ${only} ORDER BY m.id DESC LIMIT 3`,
        row.roomId, userId, row.readId, ...(row.named ? [userId] : []));
      return {
        roomId: row.roomId, unread: row.named ? row.direct : row.unread, calls: row.calls, lastAt: row.lastAt,
        messages: shapeMessages(rows).reverse(),
      };
    });
    return { items, rooms: Object.fromEntries(items.map((item) => [item.roomId, context[item.roomId]])), more: waiting.length - shown.length };
  });

  // -- how loudly a space or a room may call: all (every message counts), mentions (only being called on), none (quiet)

  const setLevel = (userId, scope, targetId, level) => {
    if (level === null) db.run('DELETE FROM notify WHERE user_id = ? AND scope = ? AND target_id = ?', userId, scope, targetId);
    else db.run('INSERT OR REPLACE INTO notify (user_id, scope, target_id, level) VALUES (?, ?, ?, ?)', userId, scope, targetId, level);
  };

  route('PUT', '/spaces/:id/notify', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    requireMember(ctx.user.id, spaceId);
    const level = v.notifyLevel((await ctx.json()).level);
    setLevel(ctx.user.id, 'space', spaceId, level === 'all' ? null : level);
    return { level };
  });

  // A room follows its space unless it is given a level of its own; null gives that up again.
  route('PUT', '/rooms/:id/notify', async (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!room.spaceId) throw new HttpError(400, 'not_a_space_room', 'Direct messages have no level to set.');
    const body = await ctx.json();
    const level = body.level === null ? null : v.notifyLevel(body.level);
    setLevel(ctx.user.id, 'room', room.id, level);
    return { level };
  });

  // -- taking a room with you: its whole history as one Markdown file, for anyone who can read it

  route('GET', '/rooms/:id/export', (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    limit(`export:${ctx.user.id}`, 6, 60_000);
    const title = room.spaceId ? room.name : 'conversation';
    const safe = title.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'room';
    ctx.raw = true;
    ctx.res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="harmonize-${room.id}.md"; filename*=UTF-8''${encodeURIComponent(`${safe}.md`)}`,
      'Cache-Control': 'no-store',
    });
    const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
    ctx.res.write(`# ${title}\n\nExported ${stamp(Date.now())} UTC.\n`);
    let after = 0;
    for (;;) {
      const rows = db.all(
        `SELECT m.id, m.body, m.created_at AS createdAt, m.edited_at AS editedAt, u.display_name AS name, u.username
         FROM messages m JOIN users u ON u.id = m.author_id WHERE m.room_id = ? AND m.id > ? ORDER BY m.id LIMIT 500`,
        room.id, after);
      if (rows.length === 0) break;
      const byMessage = new Map();
      for (const file of db.allUncached(
        `SELECT message_id AS messageId, name FROM files WHERE message_id IN (${marks(rows)}) ORDER BY rowid`, ...rows.map((row) => row.id))) {
        if (byMessage.has(file.messageId)) byMessage.get(file.messageId).push(file.name);
        else byMessage.set(file.messageId, [file.name]);
      }
      const polls = new Map();
      for (const option of db.allUncached(
        `SELECT p.message_id AS messageId, p.question, o.label,
                (SELECT COUNT(*) FROM poll_votes pv WHERE pv.option_id = o.id) AS votes
         FROM polls p JOIN poll_options o ON o.message_id = p.message_id
         WHERE p.message_id IN (${marks(rows)}) ORDER BY o.position, o.id`, ...rows.map((row) => row.id))) {
        if (!polls.has(option.messageId)) polls.set(option.messageId, `Poll: ${option.question}`);
        polls.set(option.messageId, `${polls.get(option.messageId)}\n- ${option.label} (${option.votes})`);
      }
      let text = '';
      for (const row of rows) {
        const names = byMessage.get(row.id);
        const poll = polls.get(row.id);
        text += `\n**${row.name}** (@${row.username}) ${stamp(row.createdAt)}${row.editedAt ? ' (edited)' : ''}\n\n${row.body}\n`;
        if (poll) text += `${row.body ? '\n' : ''}${poll}\n`;
        if (names) text += `\n${names.map((name) => `[file: ${name}]`).join(' ')}\n`;
      }
      ctx.res.write(text);
      after = rows.at(-1).id;
    }
    ctx.res.end();
  });

  // -- favourites: the rooms you keep at hand, whichever space they are in

  const favourite = (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!room.spaceId || room.parentId) throw new HttpError(400, 'not_a_room', 'Only rooms of a space can be favourites.');
    return room;
  };

  route('PUT', '/rooms/:id/favourite', (ctx) => {
    const room = favourite(ctx);
    db.run('INSERT OR IGNORE INTO favourites (user_id, room_id, created_at) VALUES (?, ?, ?)', ctx.user.id, room.id, Date.now());
    return { favourite: true };
  });

  route('DELETE', '/rooms/:id/favourite', (ctx) => {
    const room = favourite(ctx);
    db.run('DELETE FROM favourites WHERE user_id = ? AND room_id = ?', ctx.user.id, room.id);
    return { favourite: false };
  });
}
