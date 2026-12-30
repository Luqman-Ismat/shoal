// Custom emoji: a small picture with a name, owned by a space. In a message it
// is written as :name: and may come from the room's own space or from any other
// space the writer is in. Nothing about emoji is sold: the count and the size
// are limits the server operator sets, the same for everyone, and animated
// pictures are just pictures.

const TYPES = new Set(['image/png', 'image/gif', 'image/webp', 'image/jpeg', 'image/avif']);
const WRITTEN = /:([a-z][a-z0-9_]{1,31}):/g;
const COLS = 'id, space_id AS spaceId, name, file, created_by AS createdBy';

export function createEmoji({ db, marks, HttpError }) {
  const inSpace = (spaceId) => db.all(`SELECT ${COLS} FROM emoji WHERE space_id = ? ORDER BY name`, spaceId);
  const byId = (emojiId) => db.get(`SELECT ${COLS} FROM emoji WHERE id = ?`, emojiId);

  /**
   * Records which custom emoji a message shows. A name is looked for in the
   * room's own space first, then in the writer's other spaces, oldest space
   * first. Call it inside the transaction that saves the message.
   */
  function link(messageId, text, room, userId) {
    db.run('DELETE FROM message_emoji WHERE message_id = ?', messageId);
    const names = [...new Set([...text.matchAll(WRITTEN)].map((match) => match[1]))].slice(0, 50);
    if (names.length === 0) return;
    const rows = db.allUncached(
      `SELECT id, name FROM emoji WHERE name IN (${marks(names)})
         AND (space_id IS ? OR space_id IN (SELECT space_id FROM members WHERE user_id = ?))
       ORDER BY (space_id IS ?) DESC, space_id, id`,
      ...names, room.spaceId, userId, room.spaceId,
    );
    const done = new Set();
    for (const row of rows) {
      if (done.has(row.name)) continue;
      done.add(row.name);
      db.run('INSERT INTO message_emoji (message_id, name, emoji_id) VALUES (?, ?, ?)', messageId, row.name, row.id);
    }
  }

  /** messageId -> { name: { id, file } } for the messages that show custom emoji. */
  function forMessages(messageIds) {
    const byMessage = new Map();
    if (messageIds.length === 0) return byMessage;
    const rows = db.allUncached(
      `SELECT me.message_id AS messageId, me.name, e.id, e.file FROM message_emoji me JOIN emoji e ON e.id = me.emoji_id
       WHERE me.message_id IN (${marks(messageIds)})`,
      ...messageIds,
    );
    for (const row of rows) {
      let shown = byMessage.get(row.messageId);
      if (!shown) byMessage.set(row.messageId, (shown = {}));
      shown[row.name] = { id: row.id, file: row.file };
    }
    return byMessage;
  }

  /**
   * Whether someone may start reacting to a message with a custom emoji: it
   * has to belong to the room's space or to a space they are in. Joining a
   * reaction that is already on the message is always fine.
   */
  function requireUsable(emojiId, room, userId, messageId) {
    const emoji = db.get(
      `SELECT e.space_id AS spaceId,
              EXISTS (SELECT 1 FROM members m WHERE m.space_id = e.space_id AND m.user_id = ?) AS member,
              EXISTS (SELECT 1 FROM reactions r WHERE r.message_id = ? AND r.emoji = ?) AS present
       FROM emoji e WHERE e.id = ?`,
      userId, messageId, `:${emojiId}`, emojiId,
    );
    if (!emoji || !(emoji.spaceId === room.spaceId || emoji.member || emoji.present)) {
      throw new HttpError(404, 'not_found', 'Emoji not found.');
    }
  }

  /** Reactions made with emoji that no longer exist. */
  function sweep() {
    db.run("DELETE FROM reactions WHERE emoji LIKE ':%' AND CAST(substr(emoji, 2) AS INTEGER) NOT IN (SELECT id FROM emoji)");
  }

  function routes(kit) {
    const { hub, route, v, P, allow, limit, files, spaceAccess, requireMember, spaceMemberIds, audit, LIMITS, config } = kit;

    const taken = () => new HttpError(409, 'emoji_name_taken', 'This space already has an emoji with that name.');
    const isTaken = (err) => String(err.message).includes('UNIQUE');

    function managed(ctx) {
      const emoji = byId(v.id(ctx.params.id));
      // Someone outside the space learns nothing, not even that the emoji exists.
      if (!emoji || !kit.acl.member(emoji.spaceId, ctx.user.id)) throw new HttpError(404, 'not_found', 'Emoji not found.');
      allow(spaceAccess(ctx.user.id, emoji.spaceId).perms, P.MANAGE_EMOJI);
      return emoji;
    }

    route('GET', '/spaces/:id/emoji', (ctx) => {
      const spaceId = v.id(ctx.params.id);
      requireMember(ctx.user.id, spaceId);
      return { emoji: inSpace(spaceId), limit: config.maxEmoji };
    });

    // The picture is uploaded first, like any file, then given a name here.
    route('POST', '/spaces/:id/emoji', async (ctx) => {
      const spaceId = v.id(ctx.params.id);
      allow(spaceAccess(ctx.user.id, spaceId).perms, P.MANAGE_EMOJI);
      limit(`emoji:${ctx.user.id}`, 30, 60_000);
      const body = await ctx.json();
      const name = v.emojiName(body.name);
      const file = kit.unusedFile(ctx.user.id, body.file);
      if (!file) throw new HttpError(400, 'invalid_file', 'Upload a picture first, then use it here.');
      if (file.kind !== 'image' || !TYPES.has(file.type)) {
        throw new HttpError(400, 'invalid_file', 'An emoji is a PNG, GIF, WebP, JPEG or AVIF picture.');
      }
      if (file.size > LIMITS.emojiBytes) {
        throw new HttpError(413, 'file_too_large', `An emoji can be at most ${Math.round(LIMITS.emojiBytes / 1024)} KB.`);
      }
      if (db.get('SELECT COUNT(*) AS n FROM emoji WHERE space_id = ?', spaceId).n >= config.maxEmoji) {
        throw new HttpError(409, 'too_many_emoji', `A space can have ${config.maxEmoji} emoji on this server. Remove one first.`);
      }
      let id;
      try {
        id = db.run('INSERT INTO emoji (space_id, name, file, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
          spaceId, name, body.file, ctx.user.id, Date.now()).lastInsertRowid;
      } catch (err) {
        if (isTaken(err)) throw taken();
        throw err;
      }
      audit(spaceId, ctx.user.id, 'emoji.create', null, { emoji: name });
      const emoji = byId(id);
      hub.send(spaceMemberIds(spaceId), { type: 'emoji.new', emoji });
      ctx.status = 201;
      return { emoji };
    });

    route('PATCH', '/emoji/:id', async (ctx) => {
      const emoji = managed(ctx);
      const body = await ctx.json();
      const name = v.emojiName(body.name);
      if (name !== emoji.name) {
        try {
          db.run('UPDATE emoji SET name = ? WHERE id = ?', name, emoji.id);
        } catch (err) {
          if (isTaken(err)) throw taken();
          throw err;
        }
        audit(emoji.spaceId, ctx.user.id, 'emoji.update', null, { emoji: name, was: emoji.name });
      }
      const updated = byId(emoji.id);
      hub.send(spaceMemberIds(emoji.spaceId), { type: 'emoji.update', emoji: updated });
      return { emoji: updated };
    });

    // Messages that used it show its name as text again, and reactions made with it go.
    route('DELETE', '/emoji/:id', (ctx) => {
      const emoji = managed(ctx);
      // Tell everyone who may be looking at it: the space, and rooms elsewhere that it was used in.
      const users = new Set(spaceMemberIds(emoji.spaceId));
      const elsewhere = db.all(
        `SELECT DISTINCT m.room_id AS id FROM messages m
         WHERE m.id IN (SELECT message_id FROM message_emoji WHERE emoji_id = ?)
            OR m.id IN (SELECT message_id FROM reactions WHERE emoji = ?)`,
        emoji.id, `:${emoji.id}`,
      );
      for (const { id } of elsewhere) {
        const room = db.get(`SELECT ${kit.ROOM_COLS} FROM rooms WHERE id = ?`, id);
        if (room && room.spaceId !== emoji.spaceId) for (const userId of kit.roomAudience(room)) users.add(userId);
      }
      db.tx(() => {
        db.run('DELETE FROM reactions WHERE emoji = ?', `:${emoji.id}`);
        db.run('DELETE FROM emoji WHERE id = ?', emoji.id);
      });
      files.remove([emoji.file]);
      audit(emoji.spaceId, ctx.user.id, 'emoji.delete', null, { emoji: emoji.name });
      hub.send([...users], { type: 'emoji.delete', spaceId: emoji.spaceId, id: emoji.id });
      return { ok: true };
    });
  }

  return { inSpace, link, forMessages, requireUsable, sweep, routes };
}
