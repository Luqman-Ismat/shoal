// The dock is you: your picture, the call you are in, what is waiting for you, your
// conversations and the controls of the app. It floats over the page, goes where you drag it,
// and opens when you press it.

import { $, h, fill, icon, holdPointer } from './dom.js';

const KEY = 'harmonize.dock.at';
const EDGE = 16; // how far from the corner it rests
const STATUSES = ['online', 'idle', 'dnd', 'invisible'];

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduced';

/**
 * `ctx` gives the dock what it shows and what it can do:
 *   me(), avatar(user, size), statusLine(user), statusLabel, setStatus(status)
 *   waiting() -> { calls, unread, items: [{ href, label, sub, count, mention, user, icon }] }
 *   conversations() -> [{ href, user, count, sub, current }]
 *   callControls() -> the buttons of the call you are in, or null
 *   layout: { tabs(), setTabs(side), rooms(), setRooms(side) }
 *   actions: { profile, look, arrange, goTo, beside, voice, markAllRead, messages, newMessage, signOut }
 */
export function createDock(ctx) {
  const dock = $('dock');
  const shell = $('shell');
  let at = ctx.loadJson(KEY, null); // { h: 'left' | 'right', v: 'top' | 'bottom', x, y }, or null: where it comes
  let open = false;
  let arranging = false; // the layout choices are folded out
  let peekTimer = null;
  let motion = null;

  const face = h('span', { class: 'dock-face' });
  const count = h('span', { class: 'dock-badge', hidden: true });
  const me = h('button', { class: 'dock-me', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'dockPanel' }, face, count);
  const who = h('div', { class: 'dock-who' });
  const call = h('div', { id: 'voiceDock', class: 'dock-call', hidden: true });
  const peek = h('a', { class: 'dock-peek', hidden: true });
  const shut = h('button', { class: 'icon-btn dock-close', type: 'button', 'aria-label': 'Close', title: 'Close', onclick: () => toggle(false) }, icon('down'));
  const bar = h('div', { class: 'dock-bar' }, me, who, call, peek, shut);
  const panel = h('div', { id: 'dockPanel', class: 'dock-panel', role: 'group', 'aria-label': 'You: status, calls, what is waiting, conversations and settings', hidden: true });
  dock.append(bar, panel);

  // ------------------------------------------------------------- where it is

  // The call you are in is drawn into the dock by the voice module: when it comes or goes, the dock changes shape.
  new MutationObserver(() => {
    dock.classList.toggle('in-call', !call.hidden);
    place();
  }).observe(call, { attributes: true, attributeFilter: ['hidden'] });

  /** Where it comes when it has never been moved: the bottom corner of the page, on the side of the rooms. */
  function resting() {
    const frame = shell.getBoundingClientRect();
    const page = $('panes').getBoundingClientRect();
    const side = ctx.layout.rooms();
    return {
      h: side, v: 'bottom',
      x: (side === 'left' ? page.left - frame.left : frame.right - page.right) + EDGE,
      y: frame.bottom - page.bottom + EDGE,
    };
  }

  function place() {
    for (const side of ['left', 'right', 'top', 'bottom']) dock.style[side] = '';
    if (ctx.narrow()) {
      // On a phone it stands at the end of the row of tabs.
      dock.dataset.h = 'right';
      dock.dataset.v = ctx.layout.tabs();
      clear();
      return;
    }
    const spot = at ?? resting();
    const frame = shell.getBoundingClientRect();
    const box = bar.getBoundingClientRect();
    const x = Math.max(8, Math.min(spot.x, frame.width - box.width - 8));
    const y = Math.max(8, Math.min(spot.y, frame.height - box.height - 8));
    dock.dataset.h = spot.h;
    dock.dataset.v = spot.v;
    dock.style[spot.h] = `${x}px`;
    dock.style[spot.v] = `${y}px`;
    clear();
  }

  /** What lies under the dock keeps clear of it: the end of a list, and the message box. */
  function clear() {
    const lists = [$('sidebar'), $('members')];
    const box = bar.getBoundingClientRect();
    const composer = $('composer');
    for (const el of lists) {
      el.style.paddingBottom = '';
      el.style.paddingTop = '';
    }
    composer.style.marginLeft = '';
    composer.style.marginRight = '';
    if (ctx.narrow() || box.width === 0) return;
    for (const el of lists) {
      const r = el.getBoundingClientRect();
      if (r.height === 0 || Math.min(r.right, box.right) - Math.max(r.left, box.left) < 12) continue;
      if (box.top < r.bottom && box.bottom > r.bottom - 140) el.style.paddingBottom = `${Math.round(r.bottom - box.top + 8)}px`;
      else if (box.bottom > r.top && box.top < r.top + 140) el.style.paddingTop = `${Math.round(box.bottom - r.top + 8)}px`;
    }
    const r = composer.getBoundingClientRect();
    if (r.height > 0 && box.bottom > r.top && box.top < r.bottom && box.right > r.left && box.left < r.right) {
      const page = composer.parentElement.getBoundingClientRect();
      if (box.left + box.width / 2 < r.left + r.width / 2) composer.style.marginLeft = `${Math.round(box.right - page.left + 10)}px`;
      else composer.style.marginRight = `${Math.round(page.right - box.left + 10)}px`;
    }
  }

  function save(spot) {
    at = spot;
    ctx.store(KEY, spot ? JSON.stringify(spot) : null);
    place();
    if (open) draw();
  }

  /** The corner nearest to where the dock was let go, and how far it stands from it. */
  function spotOf(box) {
    const frame = shell.getBoundingClientRect();
    const hSide = box.left + box.width / 2 < frame.left + frame.width / 2 ? 'left' : 'right';
    const vSide = box.top + box.height / 2 < frame.top + frame.height / 2 ? 'top' : 'bottom';
    const snap = (value) => (value < 14 ? 8 : Math.round(value)); // it stays where it is let go; only the very edge pulls it in
    return {
      h: hSide, v: vSide,
      x: snap(hSide === 'left' ? box.left - frame.left : frame.right - box.right),
      y: snap(vSide === 'top' ? box.top - frame.top : frame.bottom - box.bottom),
    };
  }

  // Carried by its bar: a press that does not travel opens it instead.
  // A picture would otherwise start a drag of its own and take the pointer away from the dock.
  dock.addEventListener('dragstart', (event) => event.preventDefault());
  let carry = null;
  let skipClick = false;
  bar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || ctx.narrow() || event.target.closest('a, .dock-call button, .dock-close')) return;
    carry = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, dx: 0, dy: 0 };
    // followed on the whole page, so a quick flick that leaves the bar still carries it
    document.addEventListener('pointermove', follow);
    document.addEventListener('pointerup', drop);
    document.addEventListener('pointercancel', drop);
  });
  const follow = (event) => {
    if (!carry || event.pointerId !== carry.id) return;
    if (!carry.moved) {
      if (Math.hypot(event.clientX - carry.x, event.clientY - carry.y) < 6) return;
      carry.moved = true;
      if (open) toggle(false, { now: true });
      hidePeek();
      holdPointer(bar, carry.id);
      const box = dock.getBoundingClientRect();
      carry.frame = shell.getBoundingClientRect();
      carry.dx = carry.x - box.left;
      carry.dy = carry.y - box.top;
      carry.w = box.width;
      carry.h = box.height;
      for (const side of ['right', 'bottom']) dock.style[side] = '';
      dock.dataset.h = 'left';
      dock.dataset.v = 'top';
      dock.classList.add('carried');
    }
    const { frame } = carry;
    const left = Math.max(4, Math.min(event.clientX - carry.dx - frame.left, frame.width - carry.w - 4));
    const top = Math.max(4, Math.min(event.clientY - carry.dy - frame.top, frame.height - carry.h - 4));
    dock.style.left = `${left}px`;
    dock.style.top = `${top}px`;
  };
  const drop = (event) => {
    if (!carry || event.pointerId !== carry.id) return;
    const { moved } = carry;
    carry = null;
    document.removeEventListener('pointermove', follow);
    document.removeEventListener('pointerup', drop);
    document.removeEventListener('pointercancel', drop);
    if (!moved) return;
    skipClick = true;
    setTimeout(() => { skipClick = false; }, 0);
    dock.classList.remove('carried');
    save(spotOf(dock.getBoundingClientRect()));
  };
  me.addEventListener('click', () => { if (!skipClick) toggle(); });

  // ------------------------------------------------------------- opening

  function toggle(want = !open, { now = false } = {}) {
    if (want === open) return;
    hidePeek();
    motion?.cancel();
    const from = dock.getBoundingClientRect();
    open = want;
    if (!open) arranging = false;
    dock.dataset.open = String(open);
    panel.hidden = !open;
    me.setAttribute('aria-expanded', String(open));
    update();
    if (!open && dock.contains(document.activeElement)) me.focus();
    if (now || still() || ctx.narrow()) return;
    const to = dock.getBoundingClientRect();
    // It grows out of your picture: the box opens from its own corner, and what it holds follows.
    // Closing, it folds back the same way; what it held is gone at once, so nothing is squeezed.
    motion = dock.animate(
      [{ width: `${from.width}px`, height: `${from.height}px` }, { width: `${to.width}px`, height: `${to.height}px` }],
      open ? { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' } : { duration: 200, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' },
    );
    dock.classList.toggle('opening', open);
    const settled = () => dock.classList.remove('opening');
    motion.finished.then(settled, settled);
  }

  document.addEventListener('pointerdown', (event) => {
    if (open && !dock.contains(event.target) && !event.target.closest('dialog')) toggle(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open && !document.querySelector('dialog[open]')) {
      event.stopPropagation();
      toggle(false);
    }
  }, true);
  window.addEventListener('hashchange', () => toggle(false));
  window.addEventListener('resize', place);

  // ------------------------------------------------------------- what it shows

  const go = (run) => () => {
    toggle(false, { now: true });
    run();
  };

  function choice(label, options, value, pick) {
    return h('div', { class: 'dock-choice', role: 'group', 'aria-label': label },
      h('span', { class: 'dock-choice-name' }, label),
      h('span', { class: 'dock-seg' }, options.map(([key, text, said]) => h('button', {
        type: 'button', 'aria-pressed': String(key === value), 'aria-label': said ?? null, title: said ?? null, onclick: () => pick(key),
      }, text))));
  }

  function row(item) {
    const many = item.count > 99 ? '99+' : String(item.count);
    return h('a', { class: `dock-row${item.count ? ' unread' : ''}`, href: item.href, 'aria-current': item.current ? 'page' : null, onclick: () => toggle(false, { now: true }) },
      item.user ? ctx.avatar(item.user, 'small') : h('span', { class: 'dock-row-mark' }, icon(item.icon ?? 'thread')),
      h('span', { class: 'dock-row-text' }, h('strong', null, item.label), item.sub && h('small', null, item.sub)),
      item.count > 0 && h('span', { class: `badge${item.mention ? ' mention' : ''}`, 'aria-label': item.mention ? `${item.count} that call on you` : `${item.count} unread` },
        item.mention ? `@${many}` : many));
  }

  function draw() {
    const user = ctx.me();
    if (!user) return;
    const due = ctx.waiting();
    const talks = ctx.conversations();
    const controls = ctx.callControls();
    const tool = (name, label, run, hint) => h('button', { class: 'dock-tool', type: 'button', title: hint ?? label, onclick: run }, icon(name), h('span', null, label));
    const spot = at ?? resting();

    fill(panel,
      h('div', { class: 'dock-part' },
        h('h3', null, 'Status'),
        h('div', { class: 'dock-seg wide', role: 'group', 'aria-label': 'Your status' }, STATUSES.map((status) => h('button', {
          type: 'button', 'aria-pressed': String(user.status === status), onclick: () => ctx.setStatus(status),
        }, h('i', { class: 'dot', dataset: { status } }), ctx.statusLabel[status])))),

      controls && h('div', { class: 'dock-part' },
        h('h3', null, 'Call'),
        h('div', { class: 'dock-controls', role: 'toolbar', 'aria-label': 'Call controls' }, controls)),

      h('div', { class: 'dock-part' },
        h('h3', null, 'Waiting for you',
          due.items.length > 0 && h('button', { class: 'link', type: 'button', onclick: go(ctx.actions.markAllRead) }, 'Mark all read')),
        due.items.length === 0
          ? h('p', { class: 'dock-none' }, icon('check'), 'Nothing is waiting.')
          : [due.items.slice(0, 5).map(row),
            due.items.length > 5 && h('a', { class: 'dock-more', href: '#/', onclick: () => toggle(false, { now: true }) }, `${due.items.length - 5} more in Catch up`)]),

      h('div', { class: 'dock-part' },
        h('h3', null, 'Messages',
          h('button', { class: 'link', type: 'button', onclick: go(ctx.actions.newMessage) }, 'New')),
        talks.length === 0
          ? h('p', { class: 'dock-none' }, 'No conversations yet.')
          : talks.slice(0, 4).map(row),
        h('button', { class: 'dock-wide', type: 'button', onclick: go(ctx.actions.messages) }, icon('thread'), h('span', null, 'Open messages'), icon('forward'))),

      h('div', { class: 'dock-part' },
        h('h3', null, 'Controls'),
        h('div', { class: 'dock-tools' },
          tool('search', 'Go to', go(ctx.actions.goTo), 'Go to a room, a person or a thread'),
          tool('columns', 'Beside', go(ctx.actions.beside), 'Open a place beside this one'),
          tool('palette', 'Look', go(ctx.actions.look), 'Colours, type and shape'),
          tool('layout', 'Layout', () => { arranging = !arranging; draw(); }, 'Where the tabs, the rooms and this dock go'),
          tool('voice', 'Sound', go(ctx.actions.voice), 'Microphone, camera and sounds'),
          tool('edit', 'Profile', go(ctx.actions.profile), 'Your name, picture and status')),
        arranging && h('div', { class: 'dock-layout' },
          choice('Tabs', [['top', 'Top'], ['bottom', 'Bottom']], ctx.layout.tabs(), (side) => { ctx.layout.setTabs(side); place(); draw(); }),
          choice('Rooms', [['left', 'Left'], ['right', 'Right']], ctx.layout.rooms(), (side) => { ctx.layout.setRooms(side); place(); draw(); }),
          choice('Dock', [['top-left', '↖', 'Top left'], ['top-right', '↗', 'Top right'], ['bottom-left', '↙', 'Bottom left'], ['bottom-right', '↘', 'Bottom right']],
            `${spot.v}-${spot.h}`, (corner) => {
              const [v, hSide] = corner.split('-');
              toggle(false, { now: true });
              save({ h: hSide, v, x: 8, y: 8 });
            }),
          h('p', { class: 'dock-hint' }, 'Or drag the dock by your picture to anywhere on the page.'),
          h('div', { class: 'dock-line' },
            h('button', { class: 'link', type: 'button', onclick: go(ctx.actions.arrange) }, 'Arrange the sections'),
            at && h('button', { class: 'link', type: 'button', onclick: () => { toggle(false, { now: true }); save(null); } }, 'Put the dock back')))),

      h('div', { class: 'dock-foot' },
        h('span', { class: 'dock-brand' }, h('img', { src: '/brand/mark.svg', alt: '', width: '16', height: '16' }), 'Harmonize'),
        h('button', { class: 'link', type: 'button', onclick: go(ctx.actions.signOut) }, 'Sign out')),
    );
    for (const [index, part] of [...panel.children].entries()) part.style.setProperty('--i', String(index));
  }

  /** Your picture, what is waiting, and your name while it is open. Cheap enough to run on every change. */
  function update() {
    const user = ctx.me();
    if (!user) return;
    const due = ctx.waiting();
    fill(face, ctx.avatar(user, 'mine'));
    const total = due.calls > 0 ? due.calls : due.unread;
    count.hidden = total === 0;
    count.textContent = due.calls > 0 ? `@${total > 99 ? '99+' : total}` : total > 99 ? '99+' : String(total);
    count.classList.toggle('mention', due.calls > 0);
    const said = due.calls > 0 ? `${due.calls} that call on you, ${due.unread} unread` : due.unread > 0 ? `${due.unread} unread` : 'nothing waiting';
    me.setAttribute('aria-label', `${user.displayName}, ${said}. ${open ? 'Close' : 'Open'} your dock`);
    me.title = open ? '' : `${user.displayName} · ${ctx.statusLine(user)}`;
    fill(who, h('strong', null, user.displayName), h('small', null, ctx.statusLine(user)));
    dock.classList.toggle('in-call', !call.hidden);
    if (open) draw();
  }

  // ------------------------------------------------------------- a word from someone

  function hidePeek() {
    clearTimeout(peekTimer);
    peek.hidden = true;
  }

  /** Something that calls on you arrived: it says so beside your picture for a few seconds. */
  function notify({ user, title, text, href }) {
    if (open || ctx.narrow()) return;
    clearTimeout(peekTimer);
    peek.href = href;
    fill(peek, user && ctx.avatar(user, 'small', { presence: false }), h('span', { class: 'dock-peek-text' }, h('strong', null, title), h('small', null, text)));
    peek.hidden = false;
    if (!still()) {
      peek.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'ease-out' });
      me.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }], { duration: 420, easing: 'ease-out' });
    }
    peekTimer = setTimeout(hidePeek, 6000);
  }
  peek.addEventListener('click', hidePeek);

  return {
    update, layout: place, notify, toggle,
    get open() { return open; },
  };
}
