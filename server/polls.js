// Polls: a question with 2 to 10 answers that rides on a message. Anyone who
// can read the room can vote, read-only rooms included; who voted for what is
// open, like reactions. A poll closes at the time it was given, or when its
// author (or someone who manages messages) closes it; it never reopens.

export function createPolls({ db, marks, HttpError }) {
  const isClosed = (row, now = Date.now()) => row.closedAt !== null || (row.closesAt !== null && row.closesAt <= now);

  /** Saves the poll of a new message. Call it inside the transaction that saves the message. */
  function create(messageId, poll, now) {
    db.run('INSERT INTO polls (message_id, question, multiple, closes_at) VALUES (?, ?, ?, ?)',
      messageId, poll.question, poll.multiple ? 1 : 0, poll.closesIn > 0 ? now + poll.closesIn * 1000 : null);
    poll.options.forEach((label, position) => {
      db.run('INSERT INTO poll_options (message_id, position, label) VALUES (?, ?, ?)', messageId, position, label);
    });
  }

  /** messageId -> poll, for the messages that carry one. Nothing in a poll belongs to one reader. */
  function forMessages(messageIds) {
    const byMessage = new Map();
    if (messageIds.length === 0) return byMessage;
    const now = Date.now();
    const polls = db.allUncached(
      `SELECT message_id AS messageId, question, multiple, closes_at AS closesAt, closed_at AS closedAt
       FROM polls WHERE message_id IN (${marks(messageIds)})`,
      ...messageIds,
    );
    if (polls.length === 0) return byMessage;
    for (const row of polls) {
      byMessage.set(row.messageId, {
        question: row.question, multiple: row.multiple === 1, closesAt: row.closesAt, closedAt: row.closedAt, closed: isClosed(row, now), options: [],
      });
    }
    const pollIds = polls.map((row) => row.messageId);
    const options = new Map();
    for (const row of db.allUncached(
      `SELECT id, message_id AS messageId, label FROM poll_options WHERE message_id IN (${marks(pollIds)}) ORDER BY position, id`, ...pollIds)) {
      const option = { id: row.id, label: row.label, userIds: [] };
      options.set(row.id, option);
      byMessage.get(row.messageId).options.push(option);
    }
    for (const row of db.allUncached(
      `SELECT v.option_id AS optionId, v.user_id AS userId FROM poll_votes v JOIN poll_options o ON o.id = v.option_id
       WHERE o.message_id IN (${marks(pollIds)}) ORDER BY v.created_at, v.rowid`, ...pollIds)) {
      options.get(row.optionId).userIds.push(row.userId);
    }
    return byMessage;
  }

  const forMessage = (messageId) => forMessages([messageId]).get(messageId) ?? null;
  const has = (messageId) => Boolean(db.get('SELECT 1 AS ok FROM polls WHERE message_id = ?', messageId));

  function routes(kit) {
    const { hub, route, v, P, has: holds, limit, requireVoice, messageAccess, roomAudience, audit } = kit;

    function pollOf(messageId) {
      const poll = db.get('SELECT multiple, closes_at AS closesAt, closed_at AS closedAt FROM polls WHERE message_id = ?', messageId);
      if (!poll) throw new HttpError(404, 'not_found', 'That message has no poll.');
      return poll;
    }

    function announce(room, messageId) {
      const poll = forMessage(messageId);
      hub.send(roomAudience(room), { type: 'poll.update', roomId: room.id, messageId, poll });
      return { poll };
    }

    // Your answers to a poll, as a whole: send the full list you want to stand, or none to withdraw.
    route('PUT', '/messages/:id/poll/votes', async (ctx) => {
      const userId = ctx.user.id;
      const access = messageAccess(userId, v.id(ctx.params.id));
      const { message, room } = access;
      const poll = pollOf(message.id);
      requireVoice(access);
      limit(`vote:${userId}`, 30, 10_000);
      const body = await ctx.json();
      if (!Array.isArray(body.options) || body.options.length > 10 || body.options.some((id) => !Number.isInteger(id) || id < 1)) {
        throw new HttpError(400, 'invalid_vote', 'options must be a list of answer ids.');
      }
      if (isClosed(poll)) throw new HttpError(409, 'poll_closed', 'This poll is closed.');
      const wanted = [...new Set(body.options)];
      if (!poll.multiple && wanted.length > 1) throw new HttpError(400, 'invalid_vote', 'This poll takes one answer.');
      const offered = db.all('SELECT id FROM poll_options WHERE message_id = ?', message.id).map((row) => row.id);
      if (wanted.some((id) => !offered.includes(id))) throw new HttpError(400, 'invalid_vote', 'That answer is not part of this poll.');

      db.tx(() => {
        const now = Date.now();
        for (const optionId of offered) {
          if (wanted.includes(optionId)) {
            db.run('INSERT OR IGNORE INTO poll_votes (option_id, user_id, created_at) VALUES (?, ?, ?)', optionId, userId, now);
          } else {
            db.run('DELETE FROM poll_votes WHERE option_id = ? AND user_id = ?', optionId, userId);
          }
        }
      });
      return announce(room, message.id);
    });

    route('POST', '/messages/:id/poll/close', (ctx) => {
      const { message, room, perms } = messageAccess(ctx.user.id, v.id(ctx.params.id));
      const poll = pollOf(message.id);
      const moderator = Boolean(room.spaceId) && holds(perms, P.MANAGE_MESSAGES);
      if (message.authorId !== ctx.user.id && !moderator) throw new HttpError(403, 'forbidden', 'Only whoever asked can close this poll.');
      if (!isClosed(poll)) {
        db.run('UPDATE polls SET closed_at = ? WHERE message_id = ?', Date.now(), message.id);
        if (message.authorId !== ctx.user.id) audit(room.spaceId, ctx.user.id, 'poll.close', message.authorId, { room: room.name });
      }
      return announce(room, message.id);
    });
  }

  return { create, forMessages, has, routes };
}
