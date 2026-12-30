// Arranging a space: categories, and which rooms sit where, in what order.
// A new category is made at once; everything else waits for Save.

import { h, fill, icon } from './dom.js';

export function openArrange(ctx, spaceId) {
  const { api, openDialog, state, reloadSpace } = ctx;
  const space = state.spaces.get(spaceId);
  if (!space) return;

  const groups = () => [{ id: null, name: 'No category' }, ...state.spaces.get(spaceId).categories];
  // Each room once, in the order it is shown: group by group.
  let rooms = groups().flatMap((group) => space.rooms.filter((room) => (room.categoryId ?? null) === group.id))
    .map((room) => ({ id: room.id, name: room.name, categoryId: room.categoryId ?? null }));
  let order = space.categories.map((category) => category.id);
  const renamed = new Map(); // category id -> the name typed for it
  const removed = new Set(); // category ids to delete on save

  openDialog(`Arrange ${space.name}`, (body, close) => {
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const fail = (err) => {
      error.textContent = err.message;
      error.hidden = false;
    };
    const swap = (list, a, b) => { [list[a], list[b]] = [list[b], list[a]]; };

    const draw = () => {
      const now = state.spaces.get(spaceId);
      if (!now) return close();
      const names = new Map(now.categories.map((category) => [category.id, category.name]));
      for (const id of removed) names.delete(id);
      order = order.filter((id) => names.has(id));
      for (const id of names.keys()) if (!order.includes(id)) order.push(id);
      for (const [id, name] of renamed) if (names.has(id)) names.set(id, name);
      for (const room of rooms) if (room.categoryId !== null && !names.has(room.categoryId)) room.categoryId = null;
      const choices = [[null, 'No category'], ...order.map((id) => [id, names.get(id)])];

      const roomRow = (room, siblings, index) => {
        const where = h('select', {
          'aria-label': `Category of ${room.name}`,
          onchange: () => {
            room.categoryId = where.value === '' ? null : Number(where.value);
            rooms = [...rooms.filter((item) => item !== room), room]; // to the end of its new group
            draw();
          },
        }, choices.map(([id, name]) => h('option', { value: id === null ? '' : String(id) }, name)));
        where.value = room.categoryId === null ? '' : String(room.categoryId);
        const move = (by) => () => {
          swap(rooms, rooms.indexOf(room), rooms.indexOf(siblings[index + by]));
          draw();
        };
        return h('div', { class: 'role-row' },
          h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'),
          h('span', { class: 'name' }, room.name),
          where,
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Move ${room.name} up`, title: 'Move up', disabled: index === 0, onclick: move(-1) }, icon('up')),
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Move ${room.name} down`, title: 'Move down', disabled: index === siblings.length - 1, onclick: move(1) }, icon('down')));
      };

      const group = (id, name, index) => {
        const inside = rooms.filter((room) => room.categoryId === id);
        return h('section', { class: 'arrange-group' },
          h('div', { class: 'role-row head' },
            id === null
              ? h('span', { class: 'name' }, name)
              : h('input', {
                class: 'name', maxlength: 40, value: name, 'aria-label': 'Category name', autocomplete: 'off',
                oninput: (event) => renamed.set(id, event.target.value),
              }),
            id !== null && [
              h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Move ${name} up`, title: 'Move up', disabled: index === 0, onclick: () => { swap(order, index, index - 1); draw(); } }, icon('up')),
              h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Move ${name} down`, title: 'Move down', disabled: index === order.length - 1, onclick: () => { swap(order, index, index + 1); draw(); } }, icon('down')),
              h('button', {
                class: 'icon-btn', type: 'button', 'aria-label': `Delete the category ${name}`, title: 'Delete category. Its rooms stay.',
                onclick: () => { removed.add(id); draw(); },
              }, icon('trash')),
            ]),
          inside.length === 0 ? h('p', { class: 'muted indent' }, 'No rooms here.') : inside.map((room, at) => roomRow(room, inside, at)));
      };

      const fresh = h('input', { maxlength: 40, placeholder: 'New category', 'aria-label': 'New category name', autocomplete: 'off' });
      fill(body,
        h('p', { class: 'muted' }, 'Rooms outside a category come first. Changes apply for everyone when you save.'),
        group(null, 'No category', 0),
        order.map((id, index) => group(id, names.get(id), index)),
        h('form', {
          class: 'row',
          onsubmit: (event) => {
            event.preventDefault();
            if (!fresh.value.trim()) return;
            api('POST', `/spaces/${spaceId}/categories`, { name: fresh.value.trim() }).then(() => reloadSpace(spaceId)).then(draw).catch(fail);
          },
        }, fresh, h('button', { class: 'btn', type: 'submit' }, 'Add category')),
        error,
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', onclick: close }, 'Cancel'),
          h('button', {
            class: 'btn primary', type: 'button',
            onclick: async () => {
              try {
                const before = new Map(state.spaces.get(spaceId).categories.map((category) => [category.id, category.name]));
                for (const id of removed) if (before.has(id)) await api('DELETE', `/categories/${id}`);
                for (const [id, name] of renamed) {
                  if (!removed.has(id) && before.has(id) && name.trim() && name.trim() !== before.get(id)) await api('PATCH', `/categories/${id}`, { name: name.trim() });
                }
                const flat = [null, ...order].flatMap((id) => rooms.filter((room) => room.categoryId === id));
                await api('PUT', `/spaces/${spaceId}/layout`, { categories: order, rooms: flat.map((room) => ({ id: room.id, categoryId: room.categoryId })) });
                await reloadSpace(spaceId);
                close();
              } catch (err) {
                fail(err);
              }
            },
          }, 'Save')));
    };
    draw();
  });
}
