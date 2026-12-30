// What is waiting for you, in one place, and a quick way to anywhere.

import { h, fill, icon } from './dom.js';

/**
 * The inbox: messages that call on you, then everything unread, then your
 * favourites. It is drawn from what the app already holds; only the calls are
 * fetched. ctx.inbox is { mentions, rooms, loading, error }.
 */
export function inboxNode(ctx) {
  const { state, waiting, hashFor, resultNode, markRoomRead, markSpaceRead, markAllRead, reloadInbox } = ctx;
  const inbox = state.inbox;
  const parts = [];

  const row = (href, glyph, name, where, count, onRead) => h('div', { class: 'inbox-row' },
    h('a', { class: 'room-link', href },
      glyph,
      h('span', { class: 'name' }, name, where && h('small', null, where)),
      count),
    onRead && h('button', { class: 'btn mini', type: 'button', onclick: onRead }, 'Mark read'));

  // -- calling on you
  const calls = inbox.mentions ?? [];
  parts.push(h('section', { class: 'inbox-part' },
    h('h3', null, 'Calling on you', calls.length > 0 && h('span', { class: 'badge mention' }, `@${calls.length}`)),
    inbox.error
      ? h('p', { class: 'form-error', role: 'alert' }, inbox.error, ' ', h('button', { class: 'link', type: 'button', onclick: reloadInbox }, 'Try again'))
      : inbox.loading && !inbox.mentions
        ? h('p', { class: 'muted' }, 'Loading…')
        : calls.length === 0
          ? h('p', { class: 'muted' }, 'Nobody is waiting on you.')
          : calls.map((message) => resultNode(message, () => {}, null, inbox.rooms))));

  // -- unread, space by space
  const unread = [];
  for (const space of state.spaces.values()) {
    const rows = [];
    for (const room of space.rooms) {
      const due = waiting(room);
      if (due.unread > 0 || due.calls > 0) {
        rows.push(row(hashFor(room.id), h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'), room.name, null, ctx.badge(due.unread, due.calls), () => markRoomRead(room.id)));
      }
      for (const thread of space.threads.filter((item) => item.parentId === room.id && !item.closed)) {
        const waits = waiting(thread);
        if (waits.unread > 0 || waits.calls > 0) {
          rows.push(row(hashFor(thread.id), icon('thread'), thread.name, `in ≈ ${room.name}`, ctx.badge(waits.unread, waits.calls), () => markRoomRead(thread.id)));
        }
      }
    }
    if (rows.length > 0) {
      unread.push(h('div', { class: 'inbox-space' },
        h('div', { class: 'side-label' }, space.name,
          h('button', { class: 'btn mini', type: 'button', onclick: () => markSpaceRead(space.id) }, 'Mark all read')),
        rows));
    }
  }
  const dms = [...state.dms.values()].filter((dm) => dm.unread > 0);
  if (dms.length > 0) {
    unread.push(h('div', { class: 'inbox-space' },
      h('div', { class: 'side-label' }, 'Direct messages'),
      dms.map((dm) => row(hashFor(dm.roomId), ctx.avatar(dm.user, 'small'), dm.user.displayName, null, ctx.badge(dm.unread, 0), () => markRoomRead(dm.roomId)))));
  }
  parts.push(h('section', { class: 'inbox-part' },
    h('h3', null, 'Unread',
      unread.length > 0 && h('button', { class: 'btn mini', type: 'button', onclick: markAllRead }, 'Mark everything read')),
    unread.length === 0 ? h('p', { class: 'muted' }, 'You are all caught up.') : unread));

  // -- favourites
  const favourites = [];
  for (const space of state.spaces.values()) {
    for (const room of space.rooms) {
      if (room.favourite) favourites.push(row(hashFor(room.id), icon('star'), room.name, space.name, null, null));
    }
  }
  parts.push(h('section', { class: 'inbox-part' },
    h('h3', null, 'Favourites'),
    favourites.length === 0
      ? h('p', { class: 'muted' }, 'Rooms you mark as favourites are kept here, whichever space they are in. Use a room\'s options to add one.')
      : favourites));

  return h('div', { class: 'inbox' }, parts);
}

/** Type a few letters, go anywhere: rooms, threads, people, or a search of messages. */
export function openSwitcher(ctx) {
  const { state, openDialog, waiting, hashFor, navigate, openSearch, openPersonById } = ctx;

  const places = () => {
    const list = [{ label: 'Inbox', where: 'What is waiting for you', glyph: () => icon('inbox'), go: () => navigate('#/inbox'), due: 0 }];
    for (const space of state.spaces.values()) {
      for (const room of space.rooms) {
        const due = waiting(room);
        list.push({ label: room.name, where: space.name, glyph: () => h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'), go: () => navigate(hashFor(room.id)), due: due.unread + due.calls * 1000 });
      }
      for (const thread of space.threads) {
        if (thread.closed) continue;
        const due = waiting(thread);
        list.push({ label: thread.name, where: `Thread in ${space.name}`, glyph: () => icon('thread'), go: () => navigate(hashFor(thread.id)), due: due.unread + due.calls * 1000 });
      }
    }
    for (const dm of state.dms.values()) {
      list.push({ label: dm.user.displayName, where: `@${dm.user.username}`, glyph: () => ctx.avatar(dm.user, 'small'), go: () => navigate(hashFor(dm.roomId)), due: dm.unread * 1000 });
    }
    const known = new Set([...state.dms.values()].map((dm) => dm.user.id));
    for (const member of state.members.get(state.spaceId) ?? []) {
      if (member.id === state.me.id || known.has(member.id)) continue;
      list.push({ label: member.displayName, where: `@${member.username}`, glyph: () => ctx.avatar(member, 'small'), go: () => openPersonById(member.id), due: 0, keep: true });
    }
    return list;
  };

  openDialog('Go to', (body, close) => {
    const input = h('input', { type: 'search', placeholder: 'A room, a thread, a person, or words to search for', 'aria-label': 'Go to', autocomplete: 'off', spellcheck: 'false' });
    const results = h('div', { class: 'switch-list', role: 'listbox', 'aria-label': 'Places' });
    const all = places();
    let shown = [];
    let index = 0;

    const pick = (item) => {
      if (!item.keep) close();
      item.go();
    };
    const draw = () => {
      const text = input.value.trim().toLowerCase();
      const scored = all
        .map((item) => {
          const name = item.label.toLowerCase();
          const at = name.indexOf(text);
          return { item, score: text === '' ? 0 : at === 0 ? 2 : at > 0 ? 1 : item.where.toLowerCase().includes(text) ? 0.5 : -1 };
        })
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score || b.item.due - a.item.due || a.item.label.localeCompare(b.item.label));
      shown = scored.slice(0, 12).map((entry) => entry.item);
      if (text.length >= 2) {
        shown.push({ label: `Search messages for “${input.value.trim()}”`, where: 'Everywhere you can read', glyph: () => icon('search'), go: () => openSearch({ text: input.value.trim(), scope: 'all' }), keep: true });
      }
      index = Math.min(index, Math.max(0, shown.length - 1));
      fill(results, shown.length === 0
        ? h('p', { class: 'muted' }, 'Nothing by that name.')
        : shown.map((item, at) => h('button', {
          class: 'switch-item', type: 'button', role: 'option', 'aria-selected': String(at === index), onclick: () => pick(item),
        }, item.glyph(), h('span', { class: 'name' }, item.label), h('small', null, item.where), item.due > 0 && h('span', { class: 'dot', 'aria-label': 'has something new' }))));
    };
    input.addEventListener('input', () => { index = 0; draw(); });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (shown.length) index = (index + (event.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length;
        draw();
        results.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (shown[index]) pick(shown[index]);
      }
    });
    body.append(input, results, h('p', { class: 'muted hint-keys' }, 'Up and down to choose, Enter to go. Open this from anywhere with Ctrl or Cmd and K.'));
    draw();
    queueMicrotask(() => input.focus());
  });
}
