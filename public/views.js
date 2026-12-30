// The two pages that are not a stream of messages: catching up, and a room's topics.

import { h, icon } from './dom.js';

const plural = (count, one, many) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

/**
 * Catching up: every conversation with something new since you last read it, each with its
 * latest new messages and a box to answer in, so most of it never needs opening.
 * ctx.state.catchup is { items, rooms, more, loading, error }.
 */
export function catchupNode(ctx) {
  const { state, hashFor, badge, avatar, bodyNode, stamp, drafts } = ctx;
  const { items, rooms, more, loading, error } = state.catchup;

  if (state.spaces.size === 0 && state.dms.size === 0) {
    return h('div', { class: 'empty' },
      h('h3', null, 'Welcome to Harmonize'),
      h('p', null, 'Create a space for your people, or join one with an invite link.'),
      h('button', { class: 'btn primary', type: 'button', onclick: ctx.openAddSpace }, 'Create or join a space'));
  }
  if (error && !items) {
    return h('div', { class: 'empty' },
      h('p', { class: 'form-error', role: 'alert' }, error),
      h('button', { class: 'btn', type: 'button', onclick: ctx.reload }, 'Try again'));
  }
  if (!items) return h('div', { class: 'empty' }, h('p', null, loading ? 'Loading…' : ''));

  /** Where a conversation is, in words and as a link. */
  const place = (roomId) => {
    const dm = state.dms.get(roomId);
    if (dm) return { glyph: avatar(dm.user, 'small'), name: dm.user.displayName, where: 'Direct message', label: dm.user.displayName };
    const info = rooms[roomId] ?? {};
    const space = state.spaces.get(info.spaceId)?.name ?? '';
    if (info.parentId) {
      return { glyph: icon('thread'), name: info.name, where: `Topic in ≈ ${info.parentName ?? 'a room'}${space ? ` · ${space}` : ''}`, label: info.name };
    }
    return { glyph: h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'), name: info.name ?? 'A room', where: space, label: `≈ ${info.name ?? 'the room'}` };
  };

  const card = (item) => {
    const at = place(item.roomId);
    const href = hashFor(item.roomId, rooms) ?? '#/';
    const earlier = item.unread - item.messages.length;
    const input = h('input', {
      type: 'text', maxlength: String(state.limits.messageLength), autocomplete: 'off', placeholder: `Answer in ${at.label}`,
      'aria-label': `Answer in ${at.label}`, value: drafts.get(item.roomId) ?? '',
      oninput: () => drafts.set(item.roomId, input.value),
    });
    const send = h('button', { class: 'btn', type: 'submit' }, 'Send');
    const form = h('form', {
      class: 'catch-reply', dataset: { room: item.roomId },
      onsubmit: async (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text || send.disabled) return;
        send.disabled = true;
        const sent = await ctx.reply(item.roomId, text);
        send.disabled = false;
        if (sent) drafts.delete(item.roomId);
      },
    }, input, send);

    return h('article', { class: `catch-card${item.calls > 0 ? ' calls' : ''}`, 'aria-label': `${at.name}${at.where ? `, ${at.where}` : ''}` },
      h('header', { class: 'catch-head' },
        h('a', { class: 'catch-where', href, onclick: (event) => ctx.follow(event, href) },
          at.glyph, h('span', { class: 'name' }, at.name), at.where && h('small', null, at.where)),
        badge(item.unread, item.calls),
        h('span', { class: 'catch-tools' },
          ctx.canBeside() && h('button', {
            class: 'icon-btn', type: 'button', title: 'Open beside', 'aria-label': `Open ${at.name} beside`, onclick: () => ctx.openBeside(href),
          }, icon('columns')),
          h('button', { class: 'btn mini', type: 'button', onclick: () => ctx.markRoomRead(item.roomId) }, 'Mark read'))),
      earlier > 0 && h('a', { class: 'catch-earlier', href, onclick: (event) => ctx.follow(event, href) },
        `${plural(earlier, 'earlier new message', 'earlier new messages')}. Open to read from the start.`),
      h('div', { class: 'catch-msgs' }, item.messages.map((message) => h('div', { class: 'catch-msg' },
        avatar(message.author, 'small', { presence: false }),
        h('div', null,
          h('div', { class: 'msg-head' },
            h('span', { class: 'who' }, message.author.displayName),
            h('time', { datetime: new Date(message.createdAt).toISOString() }, stamp(message.createdAt))),
          message.body && h('div', { class: 'msg-body' }, bodyNode(message, rooms)),
          message.poll && h('p', { class: 'muted' }, `A poll: ${message.poll.question}`),
          message.attachments.length > 0 && h('p', { class: 'muted' },
            message.attachments.length === 1 ? `1 file: ${message.attachments[0].name}` : `${message.attachments.length} files`))))),
      ctx.canSend(item.roomId, rooms) && form);
  };

  const calling = items.filter((item) => item.calls > 0);
  const rest = items.filter((item) => item.calls === 0);
  const parts = [];
  if (error) parts.push(h('p', { class: 'form-error', role: 'alert' }, error, ' ', h('button', { class: 'link', type: 'button', onclick: ctx.reload }, 'Try again')));

  if (items.length === 0) {
    parts.push(h('div', { class: 'catch-clear' },
      icon('check'),
      h('h3', null, 'You are caught up'),
      h('p', { class: 'muted' }, 'Nothing new in your rooms, your conversations or the topics you follow.')));
  }
  if (calling.length > 0) {
    parts.push(h('section', { class: 'catch-part' },
      h('h3', null, 'Calling on you', h('span', { class: 'badge mention' }, `@${calling.reduce((sum, item) => sum + item.calls, 0)}`)),
      h('p', { class: 'muted' }, 'Messages that name you, and direct messages.'),
      calling.map(card)));
  }
  if (rest.length > 0) {
    parts.push(h('section', { class: 'catch-part' },
      h('h3', null, 'New since you were last here'),
      rest.map(card)));
  }
  if (more > 0) {
    parts.push(h('p', { class: 'muted' }, `${plural(more, 'more conversation has', 'more conversations have')} something new. `,
      h('button', { class: 'link', type: 'button', onclick: ctx.showPlaces }, 'Open Places to see them.')));
  }

  const favourites = [];
  for (const space of state.spaces.values()) {
    for (const room of space.rooms) {
      if (!room.favourite) continue;
      const href = ctx.roomHref(room);
      favourites.push(h('a', { class: 'room-link', href, onclick: (event) => ctx.follow(event, href) },
        icon('star'), h('span', { class: 'name' }, room.name), h('span', { class: 'where' }, space.name)));
    }
  }
  parts.push(h('section', { class: 'catch-part quiet' },
    h('h3', null, 'Favourites'),
    favourites.length === 0
      ? h('p', { class: 'muted' }, 'Rooms you mark as favourites are kept here, whichever space they are in. Use a room\'s options to add one.')
      : h('div', { class: 'catch-links' }, favourites),
    h('p', { class: 'muted small' }, 'Rooms you have set to quiet stay off this page, and a topic shows here once you follow it. ',
      h('button', { class: 'link', type: 'button', onclick: ctx.showPlaces }, 'Browse every place.'))));

  return h('div', { class: 'catch' }, parts);
}

/**
 * A room's topics: its running chat first, then every titled topic by latest activity.
 * ctx.board is { list, loaded, error }; ctx.room is the room.
 */
export function boardNode(ctx) {
  const { state, room, board, badge, waiting, excerpt, stamp } = ctx;
  const filter = state.boardFilter;
  const setFilter = (value) => {
    state.boardFilter = value;
    ctx.redraw();
  };
  const choice = (value, label, title) => h('button', {
    type: 'button', 'aria-pressed': String(filter === value), title, onclick: () => setFilter(value),
  }, label);

  const chatHref = `#/s/${room.spaceId}/r/${room.id}`;
  const due = waiting(room);
  const chat = h('div', { class: `topic-row chat${due.unread || due.calls ? ' unread' : ''}` },
    h('a', { class: 'topic-link', href: chatHref },
      h('span', { class: 'topic-state' }, h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈')),
      h('span', { class: 'topic-main' },
        h('strong', { class: 'topic-title' }, 'Chat'),
        h('span', { class: 'topic-excerpt' }, 'The running conversation of this room, for everything that needs no title.')),
      badge(due.unread, due.calls)),
    ctx.canBeside() && h('button', {
      class: 'icon-btn', type: 'button', title: 'Open beside', 'aria-label': 'Open the chat beside', onclick: () => ctx.openBeside(chatHref),
    }, icon('columns')));

  const row = (topic) => {
    const waits = waiting(topic);
    const href = `#/s/${topic.spaceId}/r/${topic.parentId}/t/${topic.id}`;
    const answered = topic.answerId !== null && topic.answerId !== undefined;
    return h('div', { class: `topic-row${waits.unread || waits.calls ? ' unread' : ''}${topic.closed ? ' closed' : ''}` },
      h('a', { class: 'topic-link', href, onclick: () => ctx.remember(topic) },
        h('span', { class: 'topic-state', title: answered ? 'Answered' : topic.closed ? 'Closed' : 'Open' },
          icon(answered ? 'check' : topic.closed ? 'lock' : 'thread')),
        h('span', { class: 'topic-main' },
          h('span', { class: 'topic-top' },
            h('strong', { class: 'topic-title' }, topic.name),
            answered && h('span', { class: 'role-tag answered' }, 'Answered'),
            topic.closed && h('span', { class: 'role-tag' }, 'Closed'),
            topic.following && h('span', { class: 'role-tag' }, 'Following')),
          topic.excerpt && h('span', { class: 'topic-excerpt' }, excerpt(topic.excerpt)),
          h('small', { class: 'topic-meta' },
            [topic.starterName && `Started by ${topic.starterName}`,
              topic.count === 0 ? 'No replies yet' : plural(topic.count, 'reply', 'replies'),
              topic.lastAt && `last ${stamp(topic.lastAt)}`].filter(Boolean).join(' · '))),
        badge(waits.unread, waits.calls)),
      ctx.canBeside() && h('button', {
        class: 'icon-btn', type: 'button', title: 'Open beside', 'aria-label': `Open ${topic.name} beside`, onclick: () => { ctx.remember(topic); ctx.openBeside(href); },
      }, icon('columns')));
  };

  let body;
  if (!board || (!board.loaded && !board.error)) {
    body = h('p', { class: 'muted pad' }, 'Loading topics…');
  } else if (board.error) {
    body = h('p', { class: 'form-error pad', role: 'alert' }, board.error, ' ', h('button', { class: 'link', type: 'button', onclick: ctx.reload }, 'Try again'));
  } else {
    const isAnswered = (topic) => topic.answerId !== null && topic.answerId !== undefined;
    const shown = board.list
      .filter((topic) => (filter === 'open' ? !isAnswered(topic) && !topic.closed : filter === 'answered' ? isAnswered(topic) : true))
      .sort((a, b) => Number(a.closed) - Number(b.closed) || (b.lastAt ?? b.createdAt) - (a.lastAt ?? a.createdAt));
    body = shown.length > 0 ? shown.map(row)
      : h('div', { class: 'board-empty' },
        board.list.length === 0
          ? [h('h3', null, 'No topics yet'),
            h('p', { class: 'muted' }, 'A topic is a conversation with a title. It stays findable, people follow only the ones they care about, and one reply can be marked as the answer.')]
          : h('p', { class: 'muted' }, filter === 'open' ? 'Every topic here is answered or closed.' : 'No topic here has an answer yet.'),
        ctx.canStart && board.list.length === 0 && h('button', { class: 'btn primary', type: 'button', onclick: ctx.newTopic }, icon('plus'), 'Start the first topic'));
  }

  return h('div', { class: 'board' },
    h('div', { class: 'board-bar' },
      h('div', { class: 'nav-filter', role: 'group', 'aria-label': 'Which topics to list' },
        choice('all', 'All'),
        choice('open', 'Open', 'Topics without an answer that are not closed'),
        choice('answered', 'Answered')),
      ctx.canStart && h('button', { class: 'btn primary', type: 'button', onclick: ctx.newTopic }, icon('plus'), 'New topic')),
    chat,
    body);
}
