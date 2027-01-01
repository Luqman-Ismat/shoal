// The sections of the page stand in a row: the list of places, a call, the conversation,
// the people, and the places opened beside. Their order is yours. This module keeps it,
// applies it, and offers a way to change it: drag a section by the handle in its head,
// or use the arrows while arranging.

import { $, h, fill, icon, dragSort, holdPointer } from './dom.js';

const KEY = 'harmonize.sections';
const DEFAULT = ['places', 'call', 'main', 'people', 'side0', 'side1'];

function normalise(raw) {
  const order = Array.isArray(raw) ? raw.filter((key, at) => DEFAULT.includes(key) && raw.indexOf(key) === at) : [];
  for (const key of DEFAULT) if (!order.includes(key)) order.push(key);
  return order;
}

/**
 * `ctx.elements()` gives the element of every section by key, and `ctx.describe(key)` what to
 * call it: { label, sub, icon, close, closeLabel }. `ctx.offers()` lists sections that could be
 * shown and are not: [{ label, run }].
 */
export function createSections(ctx) {
  let order = normalise(ctx.loadJson(KEY, null));
  let mode = null; // while arranging: { list, sorter, opener, onKey }
  const save = () => ctx.store(KEY, JSON.stringify(order));

  /** A section that stands in the row right now: shown, and not lying over the others. */
  const inRow = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).position !== 'absolute';

  function standing() {
    const all = ctx.elements();
    return order.filter((key) => inRow(all[key]));
  }

  /** Gives every section its place, and marks the one at the start of the row, which needs no line before it. */
  // Where each section stood when the row was last settled, so that a change can glide.
  let stood = new Map();
  let stoodAs = null;
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduced' || ctx.narrow();

  function apply() {
    const all = ctx.elements();
    order.forEach((key, at) => { if (all[key]) all[key].style.order = String(at); });
    const row = order.filter((key) => inRow(all[key]));
    const now = new Map(row.map((key) => [key, all[key].getBoundingClientRect()]));
    if (stoodAs !== null && stoodAs !== row.join() && !still()) {
      for (const [key, box] of now) {
        const was = stood.get(key);
        const frames = was
          ? Math.abs(was.left - box.left) > 1 && [{ transform: `translateX(${was.left - box.left}px)` }, { transform: 'none' }]
          : [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }];
        if (frames) all[key].animate(frames, { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
      }
    }
    stood = now;
    stoodAs = row.join();
    for (const [key, el] of Object.entries(all)) {
      if (!el) continue;
      el.classList.toggle('row-first', key === row[0]);
      el.classList.toggle('row-last', key === row.at(-1));
    }
    $('shell').classList.toggle('multi', row.length > 1);
    if (mode && row.join() !== [...mode.list.children].map((tile) => tile.dataset.key).join()) retile();
    return row;
  }

  /** Takes the order of the sections that are standing from a list of their keys; the others keep their turn. */
  function setStanding(keys) {
    const slots = order.map((key, at) => (keys.includes(key) ? at : -1)).filter((at) => at >= 0);
    keys.forEach((key, n) => { order[slots[n]] = key; });
    save();
    apply();
  }

  // ---------------------------------------------------------------- arranging

  function tileFor(key) {
    const about = ctx.describe(key);
    const tile = h('div', { class: 'arrange-tile', dataset: { key } });
    const hold = h('button', {
      class: 'arrange-hold', type: 'button', 'aria-label': `${about.label}. Drag to move it, or use the arrow keys.`, title: 'Drag to move',
      onkeydown: (event) => {
        const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!by) return;
        event.preventDefault();
        mode.sorter.step(tile, by);
      },
    }, icon(about.icon), h('strong', null, about.label), about.sub && h('small', null, about.sub), h('span', { class: 'arrange-dots', 'aria-hidden': 'true' }, icon('grip')));
    hold.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      holdPointer(hold, event.pointerId);
      const drag = mode.sorter.begin(tile);
      const move = (moving) => drag.move(moving.clientX);
      const stop = () => {
        hold.removeEventListener('pointermove', move);
        drag.end();
      };
      hold.addEventListener('pointermove', move);
      hold.addEventListener('pointerup', stop, { once: true });
      hold.addEventListener('pointercancel', stop, { once: true });
    });
    const tool = (name, text, onclick) => h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${text}: ${about.label}`, title: text, onclick }, icon(name));
    fill(tile, hold, h('div', { class: 'arrange-tools' },
      tool('back', 'Move left', () => mode.sorter.step(tile, -1)),
      tool('forward', 'Move right', () => mode.sorter.step(tile, 1)),
      about.close && tool('close', about.closeLabel, () => { about.close(); retile(); })));
    return tile;
  }

  /** Draws the tiles again from the sections that are standing now. */
  function retile() {
    if (!mode) return;
    const all = ctx.elements();
    const keys = standing();
    const held = document.activeElement?.closest?.('.arrange-tile')?.dataset.key;
    fill(mode.list, keys.map((key) => {
      const tile = tileFor(key);
      tile.style.flex = `${Math.max(120, Math.round(all[key].getBoundingClientRect().width))} 1 0`;
      return tile;
    }));
    const offers = ctx.offers();
    fill(mode.more, offers.length > 0 && [h('span', { class: 'note' }, 'Also show'), offers.map((offer) => h('button', {
      class: 'chip-btn', type: 'button', onclick: () => { offer.run(); retile(); },
    }, icon('plus'), offer.label))]);
    mode.hint.textContent = keys.length > 1
      ? 'Drag a section to where you want it, or use its arrows. The order is kept on this device.'
      : 'Only one section is open. Pin the list of places, show the people, open a place beside or join a call, and it can be moved here.';
    if (held) mode.list.querySelector(`[data-key="${held}"] .arrange-hold`)?.focus();
  }

  function open(startKey = null) {
    if (ctx.narrow()) return null;
    if (!mode) {
      const overlay = $('arrange');
      const list = h('div', { class: 'arrange-row' });
      const more = h('div', { class: 'arrange-more' });
      const hint = h('p', { class: 'note' });
      mode = {
        list, more, hint, opener: document.activeElement,
        sorter: dragSort(list, { axis: 'x', onMove: (tiles) => setStanding(tiles.map((tile) => tile.dataset.key)) }),
        onKey: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            close();
          } else if (event.key === 'Tab') {
            // the page under the tiles is out of reach until arranging is done
            const stops = [...overlay.querySelectorAll('button:not(:disabled)')];
            const at = stops.indexOf(document.activeElement);
            const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at === stops.length - 1 ? 0 : at + 1);
            event.preventDefault();
            stops[next]?.focus();
          }
        },
      };
      fill(overlay,
        h('div', { class: 'arrange-bar' },
          h('h2', null, 'Arrange the page'),
          hint,
          h('button', { class: 'btn', type: 'button', onclick: () => { order = [...DEFAULT]; save(); apply(); retile(); } }, 'As it came'),
          h('button', { class: 'btn primary', type: 'button', onclick: close }, 'Done')),
        list,
        more);
      overlay.hidden = false;
      $('shell').classList.add('arranging');
      window.addEventListener('keydown', mode.onKey, true);
      retile();
      if (!startKey) overlay.querySelector('.arrange-hold')?.focus();
    }
    return startKey ? mode.list.querySelector(`[data-key="${startKey}"]`) : null;
  }

  function close() {
    if (!mode) return;
    window.removeEventListener('keydown', mode.onKey, true);
    const { opener } = mode;
    mode = null;
    $('arrange').hidden = true;
    fill($('arrange'));
    $('shell').classList.remove('arranging');
    if (opener?.isConnected) opener.focus?.();
  }

  /**
   * A section taken by the handle in its head. The tiles come up under the pointer and the
   * section follows it: returns `move(x)` and `end()` for whoever holds the pointer, which may
   * be a pane in a frame of its own. A press without a drag leaves the tiles up, to use the arrows.
   */
  function grab(key) {
    const wasOpen = Boolean(mode);
    const tile = open(key);
    if (!tile) return null;
    const drag = mode.sorter.begin(tile);
    let moved = false;
    return {
      move(x) {
        moved = true;
        drag.move(x);
      },
      end() {
        drag.end();
        if (moved && !wasOpen) close();
        else tile.querySelector('.arrange-hold')?.focus();
      },
    };
  }

  /** Brings up the tiles with one of them in hand for the keyboard. */
  function focusTile(key) {
    open();
    mode?.list.querySelector(`[data-key="${key}"] .arrange-hold`)?.focus();
  }

  /** The handle that goes in the head of a section in this window. */
  function handle(key, label) {
    const grip = h('button', {
      class: 'icon-btn section-grip', type: 'button', 'aria-label': `Move ${label}`, title: 'Drag to move this section. Press to arrange the page.',
    }, icon('grip'));
    let dragged = false;
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || ctx.narrow()) return;
      const from = event.clientX;
      let held = null;
      holdPointer(grip, event.pointerId);
      const move = (moving) => {
        if (!held && Math.abs(moving.clientX - from) < 6) return;
        held ??= grab(key);
        held?.move(moving.clientX);
      };
      // A redraw of the head can take the handle off the page mid-drag: losing the pointer ends the drag too.
      const stop = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', stop);
        grip.removeEventListener('lostpointercapture', stop);
        dragged = Boolean(held);
        held?.end();
        held = null;
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', stop);
      grip.addEventListener('lostpointercapture', stop);
    });
    grip.addEventListener('click', () => {
      if (dragged) {
        dragged = false; // the press that ended a drag is not a press of the button
        return;
      }
      focusTile(key);
    });
    return grip;
  }

  /** Whether one section comes before another in the row's order. */
  const isBefore = (a, b) => order.indexOf(a) < order.indexOf(b);
  /** Puts a section at the start or at the end of the row. */
  function moveTo(key, start) {
    if (!order.includes(key)) return;
    order = order.filter((item) => item !== key);
    if (start) order.unshift(key);
    else order.push(key);
    save();
    apply();
  }

  return { apply, open, close, grab, handle, focusTile, standing, isBefore, moveTo, get arranging() { return Boolean(mode); } };
}
