// The two pages that are not a stream of messages: the landing page, and a room's threads.

import { h, fill, icon } from './dom.js';

const plural = (count, one, many) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

/**
 * Who is in voice right now, across every space and conversation: the room, the faces in it, and
 * one press to join. It stands on the landing page and is filled again whenever someone joins or
 * leaves, without the rest of the page being drawn again.
 */
export function fillTalking(ctx, el) {
  if (!el) return;
  const live = ctx.talking();
  el.hidden = live.length === 0;
  fill(el, live.length > 0 && [
    h('h2', { class: 'label' }, 'In voice now'),
    h('div', { class: 'talking-list', role: 'list' }, live.map((item) => h('div', { class: `talking${item.mine ? ' mine' : ''}`, role: 'listitem' },
      h('a', { class: 'talking-where', href: item.href, onclick: (event) => ctx.follow(event, item.href) },
        h('strong', null, item.name),
        h('small', null, item.where)),
      item.faces,
      item.mine
        ? h('span', { class: 'chip on' }, h('span', { class: 'live-dot', 'aria-hidden': 'true' }), 'You are here')
        : item.may && h('button', { class: 'btn primary mini', type: 'button', title: item.busy ? 'You leave the call you are in and join this one' : 'You join with your microphone on', onclick: () => ctx.joinVoice(item.roomId) },
          icon('voice'), item.busy ? 'Switch here' : 'Join voice')))),
  ]);
}

/**
 * The landing page. It uses the whole window: what is new since you were last here, readable and
 * answerable in place, beside who is in voice and every space you are in.
 * ctx.state.catchup is { items, rooms, more, loading, error }.
 */
export function catchupNode(ctx) {
  const { state, hashFor, badge, avatar, bodyNode, stamp, drafts } = ctx;
  const { items, rooms, more, loading, error } = state.catchup;

  if (state.spaces.size === 0 && state.dms.size === 0) {
    return h('div', { class: 'catch' },
      h('header', { class: 'catch-hero' },
        h('p', { class: 'label' }, 'Welcome'),
        h('h1', null, 'Harmonize'),
        h('p', { class: 'catch-lead' }, 'Create a space for your people, or join one with an invite link.'),
        h('div', { class: 'catch-acts' }, h('button', { class: 'btn primary', type: 'button', onclick: ctx.openAddSpace }, icon('plus'), 'Create or join a space'))));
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
      return { glyph: icon('thread'), name: info.name, where: `Thread in ≈ ${info.parentName ?? 'a room'}${space ? ` · ${space}` : ''}`, label: info.name };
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
    const send = h('button', { class: 'btn primary icon-only', type: 'submit', title: 'Send', 'aria-label': 'Send' }, icon('send'));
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
        h('a', { class: 'catch-where', href, onclick: (event) => ctx.follow(event, href, item.roomId) },
          at.glyph, h('span', { class: 'name' }, at.name), at.where && h('small', null, at.where)),
        badge(item.unread, item.calls),
        h('button', { class: 'btn mini flat', type: 'button', onclick: () => ctx.markRoomRead(item.roomId) }, icon('check'), 'Mark read')),
      earlier > 0 && h('a', { class: 'catch-earlier', href, onclick: (event) => ctx.follow(event, href) },
        `${plural(earlier, 'earlier new message', 'earlier new messages')}. Open to read from the start.`),
      h('div', { class: 'catch-msgs' }, item.messages.map((message) => h('div', { class: 'catch-msg' },
        avatar(message.author, 'small', { presence: false }),
        h('div', null,
          h('div', { class: 'msg-head' },
            h('span', { class: 'who' }, message.author.displayName),
            h('time', { datetime: new Date(message.createdAt).toISOString() }, stamp(message.createdAt)),
            ctx.viaTag(message)),
          message.body && h('div', { class: 'msg-body' }, bodyNode(message, rooms)),
          message.poll && h('p', { class: 'muted' }, `A poll: ${message.poll.question}`),
          message.attachments.length > 0 && h('p', { class: 'muted' },
            message.attachments.length === 1 ? `1 file: ${message.attachments[0].name}` : `${message.attachments.length} files`))))),
      ctx.canSend(item.roomId, rooms) && form);
  };

  const calling = items.filter((item) => item.calls > 0);
  const rest = items.filter((item) => item.calls === 0);
  const totals = ctx.totals();
  const figure = (value, word, note) => h('div', { class: `figure${value > 0 ? ' some' : ''}`, title: note },
    h('strong', null, String(value)), h('span', { class: 'label' }, word));

  const hero = h('header', { class: 'catch-hero' },
    h('p', { class: 'label' }, ctx.today()),
    h('h1', null, items.length === 0 ? 'You are caught up' : 'Catch up'),
    h('p', { class: 'catch-lead' }, items.length === 0
      ? 'Nothing new in your rooms, your conversations or the threads you follow.'
      : `${plural(items.length + more, 'conversation has', 'conversations have')} something new since you were last here.`),
    h('div', { class: 'catch-figures' },
      figure(totals.unread, 'Unread', 'Messages you have not read'),
      figure(totals.calls, 'Mentions', 'Messages that call on you by name'),
      figure(totals.voice, 'In voice', 'People in voice right now'),
      figure(state.spaces.size, state.spaces.size === 1 ? 'Space' : 'Spaces')),
    h('div', { class: 'catch-acts' },
      items.length > 0 && h('button', { class: 'btn flat', type: 'button', onclick: ctx.markAllRead }, icon('check'), 'Mark everything read'),
      h('button', { class: 'btn flat', type: 'button', onclick: ctx.goTo }, icon('search'), 'Go to', h('kbd', null, ctx.goToKey)),
      h('button', { class: 'btn flat', type: 'button', onclick: ctx.newMessage }, icon('edit'), 'New message')));

  // What is new: the larger part of the page.
  const fresh = [];
  if (error) fresh.push(h('p', { class: 'form-error', role: 'alert' }, error, ' ', h('button', { class: 'link', type: 'button', onclick: ctx.reload }, 'Try again')));
  if (calling.length > 0) {
    fresh.push(h('section', { class: 'catch-part' },
      h('h2', { class: 'label' }, 'Calling on you', h('span', { class: 'badge mention' }, `@${calling.reduce((sum, item) => sum + item.calls, 0)}`)),
      h('div', { class: 'catch-cards' }, calling.map(card))));
  }
  if (rest.length > 0) {
    fresh.push(h('section', { class: 'catch-part' },
      h('h2', { class: 'label' }, 'New since you were last here'),
      h('div', { class: 'catch-cards' }, rest.map(card))));
  }
  if (more > 0) {
    fresh.push(h('p', { class: 'muted' }, `${plural(more, 'more conversation has', 'more conversations have')} something new. Open a space below to see them.`));
  }

  // Around it: who is in voice, and every place you can go.
  const talking = h('section', { class: 'catch-part talking-part', id: 'talkingNow', 'aria-label': 'In voice now' });
  fillTalking(ctx, talking);

  const spaceCard = (space) => {
    const due = ctx.spaceWaiting(space);
    const weight = (room) => {
      const waits = ctx.waiting(room);
      return (waits.calls > 0 ? 8 : 0) + (waits.unread > 0 ? 4 : 0) + (ctx.inVoice(room.id) > 0 ? 2 : 0) + (room.favourite ? 1 : 0);
    };
    const listed = space.rooms.map((room, at) => ({ room, at })).sort((a, b) => weight(b.room) - weight(a.room) || a.at - b.at).slice(0, 6);
    const href = `#/s/${space.id}`;
    return h('article', { class: 'space-card', 'aria-label': space.name },
      h('a', { class: 'space-card-head', href, onclick: (event) => ctx.follow(event, href) },
        ctx.spaceMark(space), h('strong', null, space.name), badge(due.unread, due.calls),
        h('span', { class: 'go' }, 'Open', icon('arrowRight'))),
      h('div', { class: 'space-card-rooms' }, listed.map(({ room }) => {
        const waits = ctx.waiting(room);
        const to = ctx.roomHref(room);
        return h('a', { class: `room-link${waits.unread || waits.calls ? ' unread' : ''}`, href: to, onclick: (event) => ctx.follow(event, to) },
          h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'), h('span', { class: 'name' }, room.name),
          ctx.faces(room.id), badge(waits.unread, waits.calls));
      })),
      space.rooms.length > listed.length && h('a', { class: 'space-card-more', href, onclick: (event) => ctx.follow(event, href) },
        `${plural(space.rooms.length - listed.length, 'more room', 'more rooms')}`));
  };

  const people = [...state.dms.values()].sort((a, b) => (b.unread > 0) - (a.unread > 0)).slice(0, 5);
  const around = [
    talking,
    h('section', { class: 'catch-part' },
      h('h2', { class: 'label' }, 'Your spaces'),
      h('div', { class: 'space-cards' }, [...state.spaces.values()].map(spaceCard),
        h('button', { class: 'space-card add', type: 'button', onclick: ctx.openAddSpace }, icon('plus'), h('strong', null, 'Create or join a space')))),
    people.length > 0 && h('section', { class: 'catch-part' },
      h('h2', { class: 'label' }, 'Messages'),
      h('div', { class: 'catch-people' }, people.map((dm) => {
        const to = `#/dm/${dm.roomId}`;
        return h('a', { class: `person-link${dm.unread ? ' unread' : ''}`, href: to },
          avatar(dm.user), h('span', { class: 'name' }, dm.user.displayName), badge(dm.unread, 0));
      }))),
  ];

  const favourites = [];
  for (const space of state.spaces.values()) {
    for (const room of space.rooms) {
      if (!room.favourite) continue;
      const href = ctx.roomHref(room);
      favourites.push(h('a', { class: 'room-link', href, onclick: (event) => ctx.follow(event, href) },
        icon('starOn'), h('span', { class: 'name' }, room.name), h('span', { class: 'where' }, space.name)));
    }
  }
  if (favourites.length > 0) {
    around.push(h('section', { class: 'catch-part' }, h('h2', { class: 'label' }, 'Favourites'), h('div', { class: 'catch-links' }, favourites)));
  }

  return h('div', { class: `catch${fresh.length === 0 ? ' clear' : ''}` },
    hero,
    h('div', { class: 'trace', 'aria-hidden': 'true' }),
    h('div', { class: 'catch-grid' },
      fresh.length > 0 && h('div', { class: 'catch-main' }, fresh),
      h('div', { class: 'catch-side' }, around)));
}

/**
 * The topics of a room, as a table of rows or as a board of columns by state.
 * ctx.board is { list, loaded, error }.
 */
export function boardNode(ctx) {
  const { state, room, board, badge, waiting, excerpt, stamp } = ctx;
  const filter = state.boardFilter;
  const asBoard = state.boardView === 'board';
  const choice = (on, label, title, onclick) => h('button', { type: 'button', 'aria-pressed': String(on), title, onclick }, label);
  const setFilter = (value) => {
    state.boardFilter = value;
    ctx.redraw();
  };
  const setView = (value) => {
    state.boardView = value;
    ctx.store('harmonize.boardView', value === 'board' ? 'board' : null);
    ctx.redraw();
  };

  const isAnswered = (topic) => topic.answerId !== null && topic.answerId !== undefined;
  const stateOf = (topic) => (isAnswered(topic) ? 'answered' : topic.closed ? 'closed' : 'open');
  const STATES = { open: ['thread', 'Open'], answered: ['check', 'Answered'], closed: ['lock', 'Closed'] };
  const hrefOf = (topic) => `#/s/${topic.spaceId}/r/${topic.parentId}/t/${topic.id}`;
  const replies = (topic) => (topic.count === 0 ? 'No replies' : plural(topic.count, 'reply', 'replies'));
  const classes = (base, topic, waits) => `${base}${waits.unread || waits.calls ? ' unread' : ''}${topic.closed ? ' closed' : ''}`;
  const follows = (topic) => topic.following && h('span', { class: 'topic-follow', title: 'You follow this thread' }, icon('bell'), h('span', { class: 'sr' }, 'Following'));
  const cell = (...content) => h('span', { class: 'topic-cell' }, content);

  const row = (topic) => {
    const waits = waiting(topic);
    const href = hrefOf(topic);
    const [glyph, word] = STATES[stateOf(topic)];
    return h('div', { class: classes('topic-row', topic, waits), role: 'listitem' },
      h('a', { class: 'topic-link', href, onclick: () => ctx.remember(topic) },
        h('span', { class: 'topic-state', 'aria-hidden': 'true' }, icon(glyph)),
        h('span', { class: 'topic-main' },
          h('span', { class: 'topic-top' }, h('strong', { class: 'topic-title' }, topic.name), follows(topic), badge(waits.unread, waits.calls)),
          topic.excerpt && h('span', { class: 'topic-excerpt' }, excerpt(topic.excerpt))),
        h('span', { class: 'topic-cells' },
          h('span', { class: `topic-cell status ${stateOf(topic)}` }, word, isAnswered(topic) && topic.closed && ', closed'),
          cell(h('span', { class: 'sr' }, 'Started by '), topic.starterName ?? ''),
          cell(replies(topic)),
          cell(h('span', { class: 'sr' }, 'Last activity '), stamp(topic.lastAt ?? topic.createdAt)))),
      ctx.canBeside() && h('button', {
        class: 'icon-btn', type: 'button', title: 'Open beside', 'aria-label': `Open ${topic.name} beside`, onclick: () => { ctx.remember(topic); ctx.openBeside(href); },
      }, icon('columns')));
  };

  const card = (topic) => {
    const waits = waiting(topic);
    const href = hrefOf(topic);
    return h('a', { class: classes('board-card', topic, waits), role: 'listitem', href, onclick: () => ctx.remember(topic) },
      h('span', { class: 'topic-top' }, h('strong', { class: 'topic-title' }, topic.name), follows(topic), badge(waits.unread, waits.calls)),
      topic.excerpt && h('span', { class: 'topic-excerpt' }, excerpt(topic.excerpt)),
      h('small', { class: 'topic-meta' }, [topic.starterName, replies(topic), stamp(topic.lastAt ?? topic.createdAt)].filter(Boolean).join(' · ')));
  };

  let body;
  if (!board || (!board.loaded && !board.error)) {
    body = h('p', { class: 'muted pad' }, 'Loading threads…');
  } else if (board.error) {
    body = h('p', { class: 'form-error pad', role: 'alert' }, board.error, ' ', h('button', { class: 'link', type: 'button', onclick: ctx.reload }, 'Try again'));
  } else if (board.list.length === 0) {
    body = h('div', { class: 'board-empty' },
      h('h3', null, 'No threads yet'),
      h('p', { class: 'muted' }, 'A thread is a conversation with a title. It stays findable, people follow only the ones they care about, and one reply can be marked as the answer.'),
      ctx.canStart && h('button', { class: 'btn primary', type: 'button', onclick: ctx.newTopic }, icon('plus'), 'Start the first thread'));
  } else {
    const newest = (a, b) => (b.lastAt ?? b.createdAt) - (a.lastAt ?? a.createdAt);
    if (asBoard) {
      body = h('div', { class: 'board-cols' }, Object.entries(STATES).map(([key, [glyph, word]]) => {
        const list = board.list.filter((topic) => stateOf(topic) === key).sort(newest);
        return h('section', { class: 'board-col', 'aria-label': `${word}: ${plural(list.length, 'thread', 'threads')}` },
          h('h3', null, icon(glyph), word, h('span', { class: 'count' }, String(list.length))),
          list.length > 0 ? h('div', { class: 'board-stack', role: 'list' }, list.map(card)) : h('p', { class: 'muted' }, 'Nothing here.'));
      }));
    } else {
      const shown = board.list
        .filter((topic) => (filter === 'open' ? stateOf(topic) === 'open' : filter === 'answered' ? isAnswered(topic) : true))
        .sort((a, b) => Number(a.closed) - Number(b.closed) || newest(a, b));
      body = shown.length === 0
        ? h('div', { class: 'board-empty' }, h('p', { class: 'muted' }, filter === 'open' ? 'Every thread here is answered or closed.' : 'No thread here has an answer yet.'))
        : [h('div', { class: 'topic-row topic-header', 'aria-hidden': 'true' },
          h('div', { class: 'topic-link' },
            h('span', { class: 'topic-state' }), h('span', { class: 'topic-main' }, 'Thread'),
            h('span', { class: 'topic-cells' }, cell('Status'), cell('Started by'), cell('Replies'), cell('Last activity'))),
          ctx.canBeside() && h('span', { class: 'topic-pad' })),
        h('div', { class: 'topic-rows', role: 'list' }, shown.map(row))];
    }
  }

  return h('div', { class: `board${asBoard ? ' as-board' : ''}` },
    h('div', { class: 'board-bar' },
      h('div', { class: 'nav-filter', role: 'group', 'aria-label': 'How to lay the threads out' },
        choice(!asBoard, 'Table', 'One row for each thread', () => setView('list')),
        choice(asBoard, 'Board', 'A column for each state: open, answered, closed', () => setView('board'))),
      !asBoard && h('div', { class: 'nav-filter', role: 'group', 'aria-label': 'Which threads to list' },
        choice(filter === 'all', 'All', null, () => setFilter('all')),
        choice(filter === 'open', 'Open', 'Threads without an answer that are not closed', () => setFilter('open')),
        choice(filter === 'answered', 'Answered', null, () => setFilter('answered'))),
      h('span', { class: 'spacer' }),
      ctx.canStart && h('button', { class: 'btn primary', type: 'button', onclick: ctx.newTopic }, icon('plus'), 'New thread')),
    body);
}
