// Threads: a side conversation that hangs off one message. A thread is stored
// as a room whose parent is the room the message is in, so messages, pins,
// search and read markers all work in it. Whoever can see the parent room can
// see its threads; people hear about a thread only once they follow it.

export function registerThreads(kit) {
  const { db, hub, route, v, HttpError, P, allow, limit, hooks, files, requireVoice, roomAccess, messageAccess, roomAudience, loadMessage, listThreads } = kit;

  const NEUTRAL = `
    SELECT r.id, r.space_id AS spaceId, r.parent_id AS parentId, r.root_message_id AS rootMessageId, r.name, r.closed,
           r.created_by AS createdBy, r.created_at AS createdAt,
           (SELECT COUNT(*) FROM messages tm WHERE tm.room_id = r.id) AS count,
           (SELECT MAX(tm.created_at) FROM messages tm WHERE tm.room_id = r.id) AS lastAt,
           (SELECT am.id FROM messages am WHERE am.id = r.answer_id AND am.room_id = r.id) AS answerId
    FROM rooms r WHERE r.id = ?`;

  /** A thread as an event carries it: nothing in it belongs to one person. */
  function neutral(threadId) {
    const row = db.get(NEUTRAL, threadId);
    return { ...row, closed: row.closed === 1 };
  }

  const forUser = (userId, threadId) => listThreads(userId, 'WHERE r.id = ?', threadId)[0];

  /** Starts following, and tells that person's other windows. Returns true if they were not following before. */
  function follow(threadId, userId) {
    const { changes } = db.run('INSERT OR IGNORE INTO thread_follows (room_id, user_id) VALUES (?, ?)', threadId, userId);
    if (changes) hub.send([userId], { type: 'thread.follow', thread: forUser(userId, threadId) });
    return changes > 0;
  }

  /** The thread's first message shows the thread, so it is sent again when the thread changes. */
  function touchRoot(thread, parentAudience) {
    if (thread.rootMessageId !== null) hub.send(parentAudience, { type: 'message.edit', message: loadMessage(thread.rootMessageId) });
  }

  function threadAccess(userId, id) {
    const access = roomAccess(userId, id);
    if (!access.room.parentId) throw new HttpError(404, 'not_found', 'Thread not found.');
    return access;
  }

  /** Whoever started a thread may rename and close it; so may anyone who manages messages. */
  function requireKeeper(access, userId) {
    if (access.room.createdBy !== userId) allow(access.perms, P.MANAGE_MESSAGES);
  }

  route('POST', '/messages/:id/thread', async (ctx) => {
    const userId = ctx.user.id;
    const access = messageAccess(userId, v.id(ctx.params.id));
    const { message, room } = access;
    if (!room.spaceId || room.parentId) {
      throw new HttpError(400, 'no_thread_here', 'Threads start from a message in a room of a space.');
    }
    const existing = db.get('SELECT id FROM rooms WHERE root_message_id = ?', message.id);
    if (existing) return { thread: forUser(userId, existing.id) };

    allow(access.perms, P.THREADS);
    requireVoice(access);
    limit(`thread:${userId}`, 10, 60_000);
    const body = await ctx.optionalJson();
    let name;
    if (body.name !== undefined && body.name !== null && body.name !== '') {
      name = v.threadName(body.name);
    } else {
      // Named after how the message starts.
      const text = db.get('SELECT body FROM messages WHERE id = ?', message.id).body
        || db.get('SELECT question FROM polls WHERE message_id = ?', message.id)?.question || '';
      const first = text.replace(/```[\s\S]*?```/g, ' ').replace(/[*_~`|>#]/g, '').replace(/\s+/g, ' ').trim();
      name = first === '' ? 'Thread' : (first.length > 60 ? `${first.slice(0, 57).trimEnd()}...` : first);
    }

    const id = db.tx(() => {
      const threadId = db.run(
        'INSERT INTO rooms (space_id, name, parent_id, root_message_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        room.spaceId, name, room.id, message.id, userId, Date.now()).lastInsertRowid;
      return threadId;
    });
    const audience = roomAudience(room);
    const thread = neutral(id);
    hub.send(audience, { type: 'thread.new', thread });
    touchRoot(thread, audience);
    follow(id, userId);
    if (message.authorId !== userId && audience.includes(message.authorId)) follow(id, message.authorId);
    ctx.status = 201;
    return { thread: forUser(userId, id) };
  });

  // Every thread under a room: open ones first, then the most recently active.
  route('GET', '/rooms/:id/threads', (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (room.parentId) throw new HttpError(400, 'not_a_room', 'A thread has no threads of its own.');
    return { threads: listThreads(ctx.user.id, 'WHERE r.parent_id = ? ORDER BY r.closed, COALESCE(lastAt, r.created_at) DESC', room.id) };
  });

  route('GET', '/threads/:id', (ctx) => {
    const { room } = threadAccess(ctx.user.id, v.id(ctx.params.id));
    // The message the thread hangs off comes along, so a thread opened from a link can show where it started.
    return { thread: forUser(ctx.user.id, room.id), root: room.rootMessageId === null ? null : loadMessage(room.rootMessageId) };
  });

  route('PATCH', '/threads/:id', async (ctx) => {
    const access = threadAccess(ctx.user.id, v.id(ctx.params.id));
    const { room } = access;
    requireKeeper(access, ctx.user.id);
    requireVoice(access);
    const body = await ctx.json();
    const name = body.name === undefined ? room.name : v.threadName(body.name);
    const closed = body.closed === undefined ? room.closed : (body.closed === true ? 1 : 0);
    db.run('UPDATE rooms SET name = ?, closed = ? WHERE id = ?', name, closed, room.id);
    const audience = roomAudience(room);
    const thread = neutral(room.id);
    hub.send(audience, { type: 'thread.update', thread });
    touchRoot(thread, audience);
    return { thread: forUser(ctx.user.id, room.id) };
  });

  // Deleting a thread deletes what was said in it. The message it hung off stays.
  route('DELETE', '/threads/:id', (ctx) => {
    const access = threadAccess(ctx.user.id, v.id(ctx.params.id));
    const { room } = access;
    const others = db.get('SELECT 1 AS ok FROM messages WHERE room_id = ? AND author_id != ? LIMIT 1', room.id, ctx.user.id);
    // Your own thread is yours to delete until someone else has spoken in it.
    if (room.createdBy !== ctx.user.id || others) allow(access.perms, P.MANAGE_MESSAGES);
    const audience = roomAudience(room);
    const tokens = db.all('SELECT f.token FROM files f JOIN messages m ON m.id = f.message_id WHERE m.room_id = ?', room.id).map((row) => row.token);
    db.tx(() => {
      db.run("DELETE FROM notify WHERE scope = 'room' AND target_id = ?", room.id);
      db.run('DELETE FROM rooms WHERE id = ?', room.id);
    });
    files.remove(tokens);
    hub.send(audience, { type: 'thread.delete', id: room.id, parentId: room.parentId, spaceId: room.spaceId });
    touchRoot(room, audience);
    return { ok: true };
  });

  // One message in a thread can be marked as its answer, by whoever started the thread,
  // whoever wrote the message it hangs off, or anyone who manages messages.
  function requireAsker(access, userId) {
    const { room } = access;
    if (room.createdBy === userId) return;
    const root = room.rootMessageId === null ? null : db.get('SELECT author_id AS authorId FROM messages WHERE id = ?', room.rootMessageId);
    if (root?.authorId !== userId) allow(access.perms, P.MANAGE_MESSAGES);
  }

  function setAnswer(ctx, messageId) {
    const access = threadAccess(ctx.user.id, v.id(ctx.params.id));
    const { room } = access;
    requireAsker(access, ctx.user.id);
    requireVoice(access);
    if (messageId !== null && !db.get('SELECT 1 AS ok FROM messages WHERE id = ? AND room_id = ?', messageId, room.id)) {
      throw new HttpError(400, 'invalid_answer', 'The answer has to be a message in this thread.');
    }
    db.run('UPDATE rooms SET answer_id = ? WHERE id = ?', messageId, room.id);
    const audience = roomAudience(room);
    const thread = neutral(room.id);
    hub.send(audience, { type: 'thread.update', thread });
    touchRoot(thread, audience);
    return { thread: forUser(ctx.user.id, room.id) };
  }

  route('PUT', '/threads/:id/answer', async (ctx) => {
    const { messageId } = await ctx.json();
    if (!Number.isInteger(messageId) || messageId < 1) throw new HttpError(400, 'invalid_answer', 'messageId must be the id of a message in this thread.');
    return setAnswer(ctx, messageId);
  });
  route('DELETE', '/threads/:id/answer', (ctx) => setAnswer(ctx, null));

  route('PUT', '/threads/:id/follow', (ctx) => {
    const { room } = threadAccess(ctx.user.id, v.id(ctx.params.id));
    follow(room.id, ctx.user.id);
    return { thread: forUser(ctx.user.id, room.id) };
  });

  route('DELETE', '/threads/:id/follow', (ctx) => {
    const { room } = threadAccess(ctx.user.id, v.id(ctx.params.id));
    const { changes } = db.run('DELETE FROM thread_follows WHERE room_id = ? AND user_id = ?', room.id, ctx.user.id);
    if (changes) hub.send([ctx.user.id], { type: 'thread.unfollow', id: room.id, spaceId: room.spaceId });
    return { thread: forUser(ctx.user.id, room.id) };
  });

  // Speaking in a thread, or being called on in one, makes you a follower of it.
  hooks.afterMessage = (room, message, called, audience) => {
    if (!room.parentId) return;
    follow(room.id, message.author.id);
    for (const userId of called) if (audience.includes(userId)) follow(room.id, userId);
    const thread = neutral(room.id);
    hub.send(audience, { type: 'thread.update', thread });
    touchRoot(thread, audience);
  };

}
