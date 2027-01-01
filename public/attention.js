// A quick way to anywhere.

import { h, fill, icon } from './dom.js';

/** Type a few letters, go anywhere: rooms, topics, people, or a search of messages. With ctx.beside, the place opens in a pane beside. */
export function openSwitcher(ctx) {
  const { state, openDialog, waiting, hashFor, navigate, openSearch, openPersonById, roomHref, beside = false } = ctx;

  const places = () => {
    const list = [{ label: 'Catch up', where: 'What is new since you were last here', glyph: () => icon('home'), go: () => navigate('#/'), due: 0 }];
    for (const space of state.spaces.values()) {
      for (const room of space.rooms) {
        const due = waiting(room);
        list.push({ label: room.name, where: space.name, glyph: () => h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'), go: () => navigate(roomHref(room)), due: due.unread + due.calls * 1000 });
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
      if (beside || member.id === state.me.id || known.has(member.id)) continue;
      list.push({ label: member.displayName, where: `@${member.username}`, glyph: () => ctx.avatar(member, 'small'), go: () => openPersonById(member.id), due: 0, keep: true });
    }
    return list;
  };

  openDialog(beside ? 'Open beside' : 'Go to', (body, close) => {
    const input = h('input', { type: 'search', placeholder: beside ? 'A room, a thread or a conversation to open beside' : 'A room, a thread, a person, or words to search for', 'aria-label': 'Go to', autocomplete: 'off', spellcheck: 'false' });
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
      if (text.length >= 2 && !beside) {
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
