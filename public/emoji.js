// Emoji: the picker, a space's own custom emoji, and the dialog that manages them.
// Any emoji works as a reaction; the ones listed here are the ones offered.

import { h, fill, appendAll, icon } from './dom.js';
import { uploadFile, fileSize } from './files.js';
import { P, has, spacePerms } from './perms.js';

export const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '👀'];

const GROUPS = [
  ['Faces', '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😋 😛 😜 🤪 🤗 🤭 🤫 🤔 🤐 😐 😑 😶 😏 😒 🙄 😬 😌 😔 😪 😴 😷 🤒 🤕 🤢 🥵 🥶 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 💀 💩 🤡 👻 👽 🤖'],
  ['People', '👋 🤚 ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💪 🧠 👀 👁️ 👅 👄 🫶 🫡 🫠 🤷 🤦 🙋 🙇 💃 🕺 🧑‍💻 🧑‍🔬 🧑‍🎨 🧑‍🚀'],
  ['Nature', '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🦆 🦅 🦉 🐺 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐠 🐬 🐳 🦈 🌵 🌲 🌳 🌴 🌱 🍀 🍁 🍂 🌷 🌹 🌻 🌙 ⭐ 🌟 ✨ ⚡ 🔥 🌈 ☀️ ⛅ ☁️ 🌧️ ❄️ 🌊'],
  ['Food', '🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥑 🍅 🥕 🌽 🥔 🍞 🥐 🧀 🥚 🍳 🥞 🥓 🍔 🍟 🍕 🌭 🥪 🌮 🌯 🥗 🍝 🍜 🍣 🍱 🍚 🍪 🎂 🍰 🧁 🍫 🍬 🍩 🍿 ☕ 🍵 🧃 🥤 🍺 🍷 🥂'],
  ['Things', '⚽ 🏀 🏈 ⚾ 🎾 🏐 🎱 🏓 🥊 🎯 🎮 🕹️ 🎲 🧩 🎸 🎹 🥁 🎧 🎤 🎬 🎨 📷 📱 💻 ⌨️ 🖥️ 💡 🔦 📚 📝 ✏️ 📌 📎 🔗 🔒 🔑 🔨 🛠️ ⚙️ 🧪 🔭 💰 🎁 🏆 🥇 🚗 🚲 ✈️ 🚀 ⛵ 🏠 🗺️ ⏰ 📅'],
  ['Signs', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💯 ✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ❓ ❗ ‼️ ⚠️ 🚫 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🔶 🔷 ▶️ ⏸️ ⏹️ 🔁 🔔 🔕 💬 💭 🆗 🆕 🆒 🎉 🎊 👑 💎'],
];

const EMOJI = /^\p{Extended_Pictographic}(?:\u200d\p{Extended_Pictographic}|\ufe0f|[\u{1F3FB}-\u{1F3FF}])*$/u;
const CUSTOM_NAME = /^[a-z][a-z0-9_]{1,31}$/;
const CUSTOM_TYPES = 'image/png,image/gif,image/webp,image/jpeg,image/avif';

/** A custom emoji as a small picture. If the picture is gone, its name is shown as it was written. */
export function emojiImage(name, file, cls = 'emoji') {
  const img = h('img', { class: cls, src: `/api/files/${file}`, alt: `:${name}:`, title: `:${name}:`, draggable: 'false' });
  img.addEventListener('error', () => img.replaceWith(document.createTextNode(`:${name}:`)), { once: true });
  return img;
}

/**
 * The custom emoji someone can use, as groups for the picker: the space they
 * are looking at first, then their other spaces. For text, a name that an
 * earlier group already has is left out, because writing it would mean the
 * earlier one; the server looks names up in this same order.
 */
export function customGroups(spaces, here, { forText = false } = {}) {
  const others = [...spaces.values()].filter((space) => space !== here).sort((a, b) => a.id - b.id);
  const taken = new Set();
  const groups = [];
  for (const space of [here, ...others]) {
    if (!space?.emoji?.length) continue;
    const items = forText ? space.emoji.filter((emoji) => !taken.has(emoji.name)) : space.emoji;
    for (const emoji of items) taken.add(emoji.name);
    if (items.length > 0) groups.push({ label: space.name, items });
  }
  return groups;
}

/**
 * A grid of emoji in groups, plus a box for any emoji that is not listed.
 * onPick gets an emoji character, or a custom emoji as { id, name, file }.
 */
export function emojiPicker(onPick, { custom = [] } = {}) {
  const own = h('input', { maxlength: '16', placeholder: 'Or type any emoji', 'aria-label': 'Any emoji', autocomplete: 'off' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true }, 'That is not a single emoji.');
  const form = h('form', {
    class: 'row',
    onsubmit: (event) => {
      event.preventDefault();
      const value = own.value.trim();
      error.hidden = EMOJI.test(value);
      if (error.hidden) onPick(value);
    },
  }, own, h('button', { class: 'btn', type: 'submit' }, 'Use'));

  const customSections = custom.map((group) => {
    const buttons = group.items.map((emoji) => h('button', {
      class: 'icon-btn', type: 'button', title: `:${emoji.name}:`, 'aria-label': `:${emoji.name}:`, dataset: { name: emoji.name },
      onclick: () => onPick(emoji),
    }, emojiImage(emoji.name, emoji.file)));
    return { buttons, node: h('section', null, h('h3', null, group.label), h('div', { class: 'emoji-grid' }, buttons)) };
  });
  const total = custom.reduce((sum, group) => sum + group.items.length, 0);
  const none = h('p', { class: 'muted', hidden: true }, 'No custom emoji with that name.');
  const find = total > 12 && h('input', {
    type: 'search', placeholder: 'Find a custom emoji by name', 'aria-label': 'Find a custom emoji by name', autocomplete: 'off',
    oninput: () => {
      const typed = find.value.trim().toLowerCase().replace(/:/g, '');
      let shown = 0;
      for (const section of customSections) {
        let inGroup = 0;
        for (const button of section.buttons) {
          button.hidden = !button.dataset.name.includes(typed);
          if (!button.hidden) inGroup += 1;
        }
        section.node.hidden = inGroup === 0;
        shown += inGroup;
      }
      none.hidden = shown > 0;
    },
  });

  return h('div', { class: 'emoji-picker' },
    find, none,
    customSections.map((section) => section.node),
    GROUPS.map(([name, list]) => h('section', null,
      h('h3', null, name),
      h('div', { class: 'emoji-grid' }, list.split(' ').map((emoji) => h('button', {
        class: 'icon-btn', type: 'button', 'aria-label': emoji, onclick: () => onPick(emoji),
      }, emoji))))),
    form, error);
}

/** Puts an emoji into a space's list, or updates it there. The list stays in name order. */
export function upsertEmoji(space, emoji) {
  space.emoji = [...(space.emoji ?? []).filter((item) => item.id !== emoji.id), emoji].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function removeEmoji(space, emojiId) {
  space.emoji = (space.emoji ?? []).filter((item) => item.id !== emojiId);
}

/** A file's name as an emoji name: "Happy Seal.png" becomes "happy_seal". */
function nameFrom(fileName) {
  const base = fileName.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 32);
  return CUSTOM_NAME.test(base) ? base : '';
}

/** A space's custom emoji. Everyone can look; people who may manage emoji add, rename and remove. */
export function openEmojiManager(ctx, spaceId) {
  const { api, state, toast, openDialog, confirmDialog } = ctx;
  const limits = state.limits;
  openDialog('Emoji', (body) => {
    const draw = () => {
      const space = state.spaces.get(spaceId);
      if (!space) return;
      const manage = has(spacePerms({ role: space.role, roles: space.myRoles ?? [] }, space), P.MANAGE_EMOJI);
      const list = space.emoji ?? [];

      const file = h('input', { type: 'file', accept: CUSTOM_TYPES, 'aria-label': 'Picture' });
      const name = h('input', { maxlength: '32', placeholder: 'name', 'aria-label': 'Name', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
      const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
      const add = h('button', { class: 'btn primary', type: 'submit' }, 'Add emoji');
      const fail = (message) => {
        error.textContent = message;
        error.hidden = false;
      };
      file.addEventListener('change', () => {
        if (file.files[0] && !name.value) name.value = nameFrom(file.files[0].name);
      });
      const form = h('form', {
        class: 'emoji-add',
        onsubmit: async (event) => {
          event.preventDefault();
          error.hidden = true;
          const picked = file.files[0];
          const wanted = name.value.trim().toLowerCase().replace(/^:|:$/g, '');
          if (!picked) return fail('Choose a picture first.');
          if (!CUSTOM_NAME.test(wanted)) return fail('Names are 2 to 32 letters, numbers or underscores, starting with a letter.');
          if (picked.size > limits.emojiBytes) return fail(`An emoji can be at most ${fileSize(limits.emojiBytes)}. This picture is ${fileSize(picked.size)}.`);
          add.disabled = true;
          try {
            const stored = await uploadFile(picked);
            const { emoji } = await api('POST', `/spaces/${spaceId}/emoji`, { name: wanted, file: stored.token });
            upsertEmoji(space, emoji);
            draw();
          } catch (err) {
            fail(err.message);
            add.disabled = false;
          }
          return undefined;
        },
      },
      h('label', null, 'Picture', file),
      h('label', null, 'Name, written between colons', name),
      add);

      const row = (emoji) => {
        const input = h('input', { maxlength: '32', value: emoji.name, 'aria-label': `Name of :${emoji.name}:`, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
        const save = h('button', { class: 'btn mini', type: 'submit', disabled: true }, 'Rename');
        input.addEventListener('input', () => { save.disabled = input.value.trim().toLowerCase() === emoji.name; });
        return h('li', { class: 'emoji-row' },
          emojiImage(emoji.name, emoji.file, 'emoji large'),
          manage
            ? h('form', {
              class: 'row',
              onsubmit: async (event) => {
                event.preventDefault();
                try {
                  const { emoji: updated } = await api('PATCH', `/emoji/${emoji.id}`, { name: input.value });
                  upsertEmoji(space, updated);
                  draw();
                } catch (err) {
                  toast(err.message);
                }
              },
            }, input, save)
            : h('code', null, `:${emoji.name}:`),
          manage && h('button', {
            class: 'icon-btn', type: 'button', title: 'Remove', 'aria-label': `Remove :${emoji.name}:`,
            onclick: async () => {
              const sure = await confirmDialog(`Remove :${emoji.name}:?`,
                'Messages that used it will show its name as text, and reactions made with it will go.', 'Remove emoji');
              if (sure) {
                try {
                  await api('DELETE', `/emoji/${emoji.id}`);
                  removeEmoji(space, emoji.id);
                } catch (err) {
                  toast(err.message);
                }
              }
              openEmojiManager(ctx, spaceId); // the question took the dialog's place
            },
          }, icon('trash')));
      };

      fill(body);
      appendAll(body, [
        h('p', { class: 'muted' },
          `Write an emoji as :name: in a message, or pick it from the emoji button. Everyone here can use them, in this space and in their others. `
          + `${list.length} of ${limits.emojiPerSpace} used. Animated pictures work, and nothing here costs anything.`),
        manage && (list.length < limits.emojiPerSpace
          ? [form, error]
          : h('p', { class: 'muted' }, 'This space has as many emoji as this server allows. Remove one to add another.')),
        list.length > 0
          ? h('ul', { class: 'emoji-list' }, list.map(row))
          : h('p', { class: 'muted' }, manage ? 'No emoji yet. Add the first one above.' : 'This space has no emoji of its own yet.'),
      ]);
    };
    draw();
  });
}
