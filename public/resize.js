// Sizing the sections of the page. Between every two sections that stand side by side there is
// a splitter in the gap: drag it, or focus it and press the arrow keys, and the two neighbours
// trade width. A double click gives both their own width back. Sizes are kept on the device.

import { $, h, holdPointer } from './dom.js';

const KEY = 'harmonize.sizes';
// Sections with a width of their own, in pixels, held in a CSS variable on the shell.
const FIXED = {
  nav: { min: 200, max: 560, prop: '--nav-w', label: 'the list of rooms' },
  members: { min: 200, max: 520, prop: '--members-w', label: 'the people' },
};
// The rest share what is left by weight (their flex-grow).
const LABEL = { call: 'the call', main: 'this pane', reader: 'the reader', chat: 'the chat', threads: 'the threads' };
const MIN_FLEX = 280;

/** How two neighbours share a move of `dx` pixels: the new widths, held to each one's limits. */
export function trade(a, b, dx) {
  const total = a.width + b.width;
  const low = Math.max(a.min, total - b.max);
  const high = Math.min(a.max, total - b.min);
  if (low > high) return { a: a.width, b: b.width };
  const next = Math.min(high, Math.max(low, a.width + dx));
  return { a: next, b: total - next };
}

export function createResize({ narrow, store }) {
  const shell = $('shell');
  const panes = $('panes');
  const main = $('mainPane');
  const layer = h('div', { class: 'splitters' });
  shell.append(layer);
  const bars = new Map(); // "a|b" -> the splitter between those two
  let sizes = {};
  try {
    sizes = JSON.parse(store(KEY) ?? '{}') ?? {};
  } catch { /* nothing kept, or not ours: start from the page's own sizes */ }

  const keep = () => store(KEY, JSON.stringify(sizes));

  function keyOf(el) {
    if (el.id === 'nav') return 'nav';
    if (el.id === 'members') return 'members';
    if (el.id === 'callPane') return 'call';
    if (el.id === 'mainPane') return 'main';
    if (el.id === 'reader') return 'reader';
    if (el.id === 'companion') return 'threads';
    if (el.classList.contains('conversation')) return 'chat';
    if (el.classList.contains('side')) return `side${[...panes.querySelectorAll(':scope > .pane.side')].indexOf(el)}`;
    return null;
  }
  const nameOf = (key) => FIXED[key]?.label ?? LABEL[key] ?? 'the pane beside';

  /** The sections of a row that are showing, left to right. Ones that float over the page are not in the row. */
  function row(container) {
    return [...container.children]
      .filter((el) => keyOf(el) && el.offsetWidth > 0 && !el.classList.contains('min') && getComputedStyle(el).position !== 'absolute')
      .map((el) => ({ el, key: keyOf(el), box: el.getBoundingClientRect() }))
      .sort((x, y) => x.box.left - y.box.left);
  }

  /** Puts the kept sizes on the page. */
  function apply() {
    for (const [key, about] of Object.entries(FIXED)) {
      if (Number.isFinite(sizes[key])) shell.style.setProperty(about.prop, `${sizes[key]}px`);
      else if (key !== 'nav') shell.style.removeProperty(about.prop);
    }
    for (const el of [...panes.children, ...main.children]) {
      const key = keyOf(el);
      if (!key || FIXED[key]) continue;
      // one that is put away keeps its own narrow width, whatever size it had
      el.style.flexGrow = Number.isFinite(sizes[key]) && !el.classList.contains('min') ? String(sizes[key]) : '';
    }
  }

  const side = (item) => {
    const fixed = FIXED[item.key];
    return {
      width: item.el.getBoundingClientRect().width,
      min: fixed ? fixed.min : MIN_FLEX,
      max: fixed ? fixed.max : Infinity,
      grow: fixed ? null : Number(getComputedStyle(item.el).flexGrow) || 1,
    };
  };

  /** Moves the line between two neighbours by `dx` pixels from where `from` had them. */
  function move(a, b, from, dx) {
    const next = trade(from.a, from.b, dx);
    if (FIXED[a.key]) sizes[a.key] = Math.round(next.a);
    if (FIXED[b.key]) sizes[b.key] = Math.round(next.b);
    if (!FIXED[a.key] && !FIXED[b.key]) {
      // two that share by weight: the weight they hold together stays, split as their widths now are
      const weight = from.a.grow + from.b.grow;
      sizes[a.key] = +(weight * next.a / (next.a + next.b)).toFixed(4);
      sizes[b.key] = +(weight - sizes[a.key]).toFixed(4);
    }
    apply();
  }

  function splitter(a, b) {
    const bar = h('div', {
      class: 'splitter', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical',
      'aria-label': `Resize ${nameOf(a.key)} and ${nameOf(b.key)}`, title: 'Drag to resize. Double click to reset.',
    }, h('i', { 'aria-hidden': 'true' }));
    const pair = () => bar.pair;
    bar.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const [left, right] = pair();
      const from = { a: side(left), b: side(right) };
      const x = event.clientX;
      holdPointer(bar, event.pointerId);
      bar.classList.add('dragging');
      shell.classList.add('resizing');
      const drag = (moved) => move(left, right, from, moved.clientX - x);
      const stop = () => {
        bar.classList.remove('dragging');
        shell.classList.remove('resizing');
        bar.removeEventListener('pointermove', drag);
        bar.removeEventListener('pointerup', stop);
        bar.removeEventListener('pointercancel', stop);
        keep();
        layout();
      };
      bar.addEventListener('pointermove', drag);
      bar.addEventListener('pointerup', stop);
      bar.addEventListener('pointercancel', stop);
    });
    bar.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const [left, right] = pair();
      move(left, right, { a: side(left), b: side(right) }, event.key === 'ArrowRight' ? 24 : -24);
      keep();
    });
    bar.addEventListener('dblclick', () => {
      for (const item of pair()) delete sizes[item.key];
      if (pair().some((item) => item.key === 'nav')) shell.style.setProperty(FIXED.nav.prop, '264px');
      apply();
      keep();
    });
    return bar;
  }

  let queued = false;
  function layout() {
    queued = false;
    apply();
    const seen = new Set();
    if (!narrow()) {
      const frame = shell.getBoundingClientRect();
      for (const container of [panes, main]) {
        const items = row(container);
        for (let i = 0; i + 1 < items.length; i += 1) {
          const [a, b] = [items[i], items[i + 1]];
          const id = `${a.key}|${b.key}`;
          let bar = bars.get(id);
          if (!bar) {
            bar = splitter(a, b);
            bars.set(id, bar);
            layer.append(bar);
          }
          bar.pair = [a, b];
          seen.add(id);
          const top = Math.max(a.box.top, b.box.top);
          const bottom = Math.min(a.box.bottom, b.box.bottom);
          const gap = Math.max(8, b.box.left - a.box.right);
          bar.style.left = `${Math.round(a.box.right - frame.left)}px`;
          bar.style.width = `${Math.round(gap)}px`;
          bar.style.top = `${Math.round(top - frame.top)}px`;
          bar.style.height = `${Math.max(0, Math.round(bottom - top))}px`;
        }
      }
    }
    for (const [id, bar] of bars) {
      if (seen.has(id) || bar.classList.contains('dragging')) continue;
      bar.remove();
      bars.delete(id);
    }
  }
  const ask = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(layout);
  };

  // Anything that changes what stands in the row, or how wide, asks for the splitters again.
  const sized = new ResizeObserver(ask);
  const watch = () => {
    for (const el of [panes, main, ...panes.children, ...main.children]) sized.observe(el);
  };
  const changed = new MutationObserver(() => {
    watch();
    ask();
  });
  changed.observe(panes, { childList: true, attributes: true, attributeFilter: ['class', 'hidden'], subtree: false });
  changed.observe(main, { childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  changed.observe(shell, { attributes: true, attributeFilter: ['class', 'data-rooms', 'data-view'] });
  for (const el of [$('companion'), $('members'), $('reader'), $('callPane'), $('nav')]) {
    if (el) changed.observe(el, { attributes: true, attributeFilter: ['class', 'hidden'] });
  }
  window.addEventListener('resize', ask);
  watch();
  ask();

  return { layout: ask };
}
