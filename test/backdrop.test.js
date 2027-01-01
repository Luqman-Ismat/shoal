// The page behind the app: bg.js (the drawing and the cursor follower), backdrop.js (the layers,
// your photo, the controls) and backdrop.css. They are checked as files the server sends, as text,
// and then run against a small stand-in for the browser: enough of a page, a canvas, a database
// and a clock to follow what the code does. What it cannot show is how any of it looks.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';
import { initBackdrop, backdropControls, setBackdropView, cleanPrefs, fitWithin, coverRect, DEFAULTS, RANGES } from '../public/backdrop.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const FILES = ['bg.js', 'backdrop.js', 'backdrop.css'];
const source = Object.fromEntries(FILES.map((name) => [name, fs.readFileSync(path.join(PUBLIC, name), 'utf8')]));

const POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'self'";

/** The text without its comments. A "//" straight after a colon is an address, not a comment, and stays. */
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;{}(),])\/\/.*$/gm, '$1');

// ---------------------------------------------------------------- as files

describe('the backdrop files, as the server sends them', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(() => server.close());

  test('are served with the right content types', async () => {
    for (const name of FILES) {
      const res = await fetch(`${server.base}/${name}`);
      assert.equal(res.status, 200, name);
      assert.equal(res.headers.get('content-type'), name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', name);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
      assert.equal(await res.text(), source[name], name);
    }
  });

  test('the security policy is what it was', async () => {
    for (const name of ['', ...FILES]) {
      const res = await fetch(`${server.base}/${name}`);
      assert.equal(res.headers.get('content-security-policy'), POLICY, name || 'the page');
      await res.arrayBuffer();
    }
  });
});

describe('the backdrop files, as text', () => {
  test('name no address on the internet', () => {
    for (const name of FILES) assert.doesNotMatch(withoutComments(source[name]), /https?:\/\//i, name);
    assert.match(withoutComments('fetch("http://example.test/x") // why'), /http:\/\/example\.test/, 'the check itself sees an address in code');
    assert.doesNotMatch(withoutComments('a(); // from https://example.test\n/* https://example.test */'), /https?:/, 'and lets one in a comment be');
  });

  test('keep to what the security policy allows', () => {
    for (const name of ['bg.js', 'backdrop.js']) {
      const code = withoutComments(source[name]);
      assert.doesNotMatch(code, /createObjectURL|blob:|data:image|innerHTML|insertAdjacentHTML|document\.write/, name);
      assert.doesNotMatch(code, /createElement\(\s*['"]style['"]/, name);
      assert.doesNotMatch(code, /setAttribute\(\s*['"]style['"]|cssText|[{,]\s*style\s*:/, name);
      assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|\bimportScripts\b|\beval\(|new Function/, name);
    }
    assert.match(source['backdrop.js'], /createImageBitmap\(/);
    assert.match(source['backdrop.js'], /drawImage\(/);
    assert.match(source['backdrop.js'], /'image\/jpeg'/);
  });

  test('bg.js says where it came from, mounts nothing by itself and has no ?still switch', () => {
    const head = source['bg.js'].slice(0, source['bg.js'].indexOf('(function(){'));
    assert.match(head, /TEN21 Labs/);
    assert.match(head, /Changed here/);
    const code = withoutComments(source['bg.js']);
    assert.doesNotMatch(code, /DOMContentLoaded|querySelectorAll|location\.search|URLSearchParams|scrollY/);
    for (const name of ['bg', 'line', 'action', 'glow', 'red', 'metal', 'text']) assert.ok(code.includes(`'${name}'`), `reads --${name}`);
  });

  test('the stylesheet places things and no more: no glass, no small text, layers where they should be', () => {
    const css = source['backdrop.css'];
    assert.doesNotMatch(css, /backdrop-filter/);
    assert.doesNotMatch(css, /@import|url\(/);
    const sizes = [...withoutComments(css).matchAll(/font(?:-size)?\s*:[^;}]*?(\d+(?:\.\d+)?)(px|rem|em)\b/g)];
    for (const [, amount, unit] of sizes) assert.ok(Number(amount) * (unit === 'px' ? 1 : 15) >= 11, `text of ${amount}${unit} is too small`);
    assert.match(css, /\.backdrop \{[^}]*position: fixed;[^}]*z-index: 0;[^}]*pointer-events: none;/);
    assert.match(css, /\.backdrop\.over \{ z-index: 60; \}/);
    assert.match(css, /\.backdrop-dim \{[^}]*background: var\(--bg\)/);
  });

  test('nothing a person reads has a long dash in it', () => {
    for (const name of FILES) assert.doesNotMatch(source[name], /[\u2012-\u2015]/, name);
  });
});

// ---------------------------------------------------------------- a stand-in for the browser

class FakeNode {}
class FakeText extends FakeNode {
  constructor(text) { super(); this.data = String(text); }
  get textContent() { return this.data; }
}

class FakeTarget extends FakeNode {
  listeners = new Map();
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatch(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type, target: this, currentTarget: this, ...event });
  }
  heard(type) { return this.listeners.get(type)?.size ?? 0; }
}

const SIZE = { width: 1200, height: 800 };

/** A 2D context that takes any call, counts it, and remembers the colours it was given. */
function fakeContext(canvas) {
  let fillStyle = '#000000';
  const expand = (v) => {
    const text = v.trim().toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(text)) return `#${[...text.slice(1)].map((c) => c + c).join('')}`;
    if (/^#[0-9a-f]{6}$/.test(text) || /^(rgba?|color)\(/.test(text)) return text;
    return null; // a browser ignores what it cannot read
  };
  const real = {
    canvas, calls: {}, args: {}, strokes: [], fills: [],
    get fillStyle() { return fillStyle; },
    set fillStyle(value) {
      if (typeof value !== 'string') { fillStyle = value; return; }
      const read = expand(value);
      if (read) { fillStyle = read; real.fills.push(read); }
    },
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({ setTransform() {} }),
    getImageData: () => ({ data: [0, 0, 0, 0] }),
  };
  return new Proxy(real, {
    get(target, key) {
      if (key in target) return target[key];
      return (...args) => {
        target.calls[key] = (target.calls[key] ?? 0) + 1;
        target.args[key] = args;
      };
    },
    set(target, key, value) {
      if (key === 'strokeStyle' && typeof value === 'string') target.strokes.push(value);
      target[key] = value;
      return true;
    },
  });
}

class FakeElement extends FakeTarget {
  children = [];
  attributes = new Map();
  dataset = {};
  parentNode = null;
  value = '';
  checked = false;
  disabled = false;
  width = 300;
  height = 150;
  style = {
    props: new Map(),
    setProperty(name, value) { this.props.set(name, String(value)); },
    getPropertyValue(name) { return this.props.get(name) ?? ''; },
  };

  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    const el = this;
    this.classList = {
      list: () => (el.attributes.get('class') ?? '').split(/\s+/).filter(Boolean),
      contains: (name) => el.classList.list().includes(name),
      add: (name) => { if (!el.classList.contains(name)) el.attributes.set('class', [...el.classList.list(), name].join(' ')); },
      remove: (name) => el.attributes.set('class', el.classList.list().filter((n) => n !== name).join(' ')),
      toggle: (name, on) => (on ? el.classList.add(name) : el.classList.remove(name)),
    };
  }

  get className() { return this.attributes.get('class') ?? ''; }
  set className(value) { this.attributes.set('class', value); }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(on) { if (on) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get parentElement() { return this.parentNode; }
  get clientWidth() { return SIZE.width; }
  get clientHeight() { return SIZE.height; }
  get textContent() { return this.children.map((child) => child.textContent).join(''); }
  set textContent(text) { this.children = text === '' ? [] : [new FakeText(text)]; }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  adopt(nodes) {
    return nodes.map((node) => {
      const child = node instanceof FakeNode ? node : new FakeText(node);
      child.parentNode = this;
      return child;
    });
  }
  append(...nodes) { this.children.push(...this.adopt(nodes)); }
  prepend(...nodes) { this.children.unshift(...this.adopt(nodes)); }
  replaceChildren(...nodes) { this.children = this.adopt(nodes); }
  getBoundingClientRect() { return { top: 0, left: 0, width: SIZE.width, height: SIZE.height }; }
  click() { this.dispatch('click'); }

  getContext() { return (this.context ??= fakeContext(this)); }
  toBlob(done, type) { setImmediate(() => done(new Blob([`a picture of ${this.width} by ${this.height}`], { type }))); }

  /** Every element under this one that passes, in page order. */
  all(pass) {
    const found = [];
    for (const child of this.children) {
      if (!(child instanceof FakeElement)) continue;
      if (pass(child)) found.push(child);
      found.push(...child.all(pass));
    }
    return found;
  }
}

/** A database with the few calls the photo store makes, answered a moment later like the real one. */
function fakeIndexedDB() {
  const dbs = new Map();
  const later = (fn) => setImmediate(fn);
  return {
    dbs,
    open(name, version) {
      const request = {};
      later(() => {
        let db = dbs.get(name);
        const handle = {
          get version() { return db.version; },
          objectStoreNames: { contains: (store) => db.stores.has(store) },
          createObjectStore: (store) => { db.stores.set(store, new Map()); },
          close() {},
          transaction(store) {
            const data = db.stores.get(store);
            if (!data) throw new Error('NotFoundError');
            const tx = {};
            let waiting = 0;
            const ask = (work) => {
              const got = {};
              waiting += 1;
              later(() => {
                got.result = work();
                waiting -= 1;
                if (!waiting) later(() => tx.oncomplete?.());
              });
              return got;
            };
            tx.objectStore = () => ({
              get: (key) => ask(() => data.get(key)),
              put: (value, key) => ask(() => { data.set(key, value); return key; }),
              delete: (key) => ask(() => { data.delete(key); }),
              getAllKeys: () => ask(() => [...data.keys()]),
            });
            return tx;
          },
        };
        request.result = handle;
        const want = version ?? db?.version ?? 1;
        if (!db || want > db.version) {
          db ??= { version: 0, stores: new Map() };
          dbs.set(name, db);
          db.version = want;
          request.onupgradeneeded?.();
        }
        request.onsuccess?.();
      });
      return request;
    },
  };
}

/** Builds the stand-in, runs bg.js in it, and puts what backdrop.js reaches for on the global object. */
function fakeBrowser() {
  const clock = { now: 1000, frames: [], timers: [], ids: 0 };
  const colours = { '--bg': '#080c0a', '--line': 'color(srgb 0.5 0.5 0.5)', '--action': '#12a574', '--glow': '#7fe0b8', '--red': '#e5677c', '--metal': '#d9a441', '--text': '#f2f0e6' };
  const media = new Map();
  const observers = [];
  const resizers = [];

  const root = new FakeElement('html');
  const body = new FakeElement('body');
  body.parentNode = root;
  const document = Object.assign(new FakeTarget(), {
    documentElement: root, body, hidden: false,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  });

  const matchMedia = (query) => {
    if (!media.has(query)) media.set(query, Object.assign(new FakeTarget(), { matches: query === '(any-hover: hover)' }));
    return media.get(query);
  };
  const requestAnimationFrame = (fn) => {
    clock.frames.push({ id: clock.ids += 1, fn });
    return clock.ids;
  };
  class MutationObserver {
    constructor(heard) { this.heard = heard; }
    observe(target, options) { observers.push({ heard: this.heard, filter: options.attributeFilter }); }
  }
  class ResizeObserver {
    constructor(heard) { this.heard = heard; resizers.push(this); }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class IntersectionObserver {
    constructor(heard) { this.heard = heard; }
    observe(target) { this.heard([{ target, isIntersecting: true }]); }
    unobserve() {}
  }
  class Path2D {
    static rects = 0;
    rect() { Path2D.rects += 1; }
    moveTo() {}
    lineTo() {}
    arc() {}
    closePath() {}
  }
  class DOMMatrix {}

  const window = Object.assign(new FakeTarget(), { matchMedia, devicePixelRatio: 1, innerWidth: 1440, innerHeight: 900 });
  const globals = {
    window, document, matchMedia, requestAnimationFrame, MutationObserver, ResizeObserver, IntersectionObserver, Path2D, DOMMatrix,
    cancelAnimationFrame: (id) => { clock.frames = clock.frames.filter((frame) => frame.id !== id); },
    setTimeout: (fn, ms) => { clock.timers.push({ id: clock.ids += 1, fn, at: clock.now + ms }); return clock.ids; },
    clearTimeout: (id) => { clock.timers = clock.timers.filter((timer) => timer.id !== id); },
    getComputedStyle: (el) => ({
      position: el.classList.contains('backdrop') ? 'fixed' : 'static',
      getPropertyValue: (name) => (el === root ? colours[name] ?? '' : ''),
    }),
    performance: { now: () => clock.now },
    devicePixelRatio: 1,
    console,
  };

  // bg.js is a classic script: it finds these names as it would find the browser's own
  new Function(...Object.keys(globals), source['bg.js'])(...Object.values(globals));

  const store = new Map();
  const indexedDB = fakeIndexedDB();
  const forModule = {
    window, document, indexedDB, MutationObserver, ResizeObserver, requestAnimationFrame,
    Node: FakeNode,
    localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, String(value)); } },
    createImageBitmap: async (from) => {
      if (from.broken) throw new Error('not a picture after all');
      return { width: from.pixels?.[0] ?? 2560, height: from.pixels?.[1] ?? 1707, close() {} };
    },
  };
  for (const [name, value] of Object.entries(forModule)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

  return {
    window, document, root, body, colours, media, store, indexedDB, clock, Path2D, resizers,
    bg: window.TEN21Bg,
    /** Lets time pass: `count` frames, `ms` apart, with the timers that fall due between them. */
    pump(count, ms = 16) {
      for (let i = 0; i < count; i += 1) {
        clock.now += ms;
        for (const timer of clock.timers.filter((t) => t.at <= clock.now)) {
          clock.timers = clock.timers.filter((t) => t !== timer);
          timer.fn();
        }
        const due = clock.frames;
        clock.frames = [];
        for (const frame of due) frame.fn(clock.now);
      }
    },
    /** Tells whoever watches <html> that an attribute changed. */
    changed(attribute) {
      for (const { heard, filter } of observers) if (filter.includes(attribute)) heard([{ attributeName: attribute }]);
    },
    /** A canvas inside a fixed layer, as backdrop.js makes them. */
    canvasInLayer(extra = '') {
      const canvas = new FakeElement('canvas');
      const layer = new FakeElement('div');
      layer.className = `backdrop ${extra}`.trim();
      layer.append(canvas);
      body.append(layer);
      return canvas;
    },
    pointer(x, y, pointerType = 'mouse') { window.dispatch('pointermove', { clientX: x, clientY: y, pointerType }); },
  };
}

const page = fakeBrowser();
const settle = async (ok, what) => {
  for (let i = 0; i < 400; i += 1) {
    if (ok()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never happened: ${what}`);
};

// ---------------------------------------------------------------- bg.js

describe('bg.js, the drawing', () => {
  const { bg } = page;

  test('still has the six motifs and the bare follower, and the calls the app needs', () => {
    assert.deepEqual(Object.keys(bg.motifs).sort(), ['cursor', 'field', 'jali', 'plan', 'route', 'stars', 'thread']);
    for (const name of ['jali', 'stars', 'route', 'plan', 'thread', 'field']) {
      assert.equal(typeof bg.motifs[name].init, 'function', name);
      assert.equal(typeof bg.motifs[name].draw, 'function', name);
    }
    assert.equal(bg.motifs.cursor.bare, true);
    for (const call of ['mount', 'unmount', 'scroll', 'recolour', 'stats']) assert.equal(typeof bg[call], 'function', call);
    assert.equal(bg.stats().canvases, 0, 'nothing mounts by itself');
    assert.equal(page.body.children.length, 0, 'and nothing is added to the page');
  });

  test('every motif draws, with the pointer over it and left alone', () => {
    for (const name of Object.keys(bg.motifs)) {
      const canvas = page.canvasInLayer();
      assert.equal(bg.mount(canvas, name), canvas, name);
      assert.equal(canvas.getAttribute('aria-hidden'), 'true');
      assert.deepEqual([canvas.width, canvas.height], [1200, 800], 'sized to its box');
      page.pump(20);
      page.pointer(400, 300);
      page.pump(40);
      const ctx = canvas.getContext();
      assert.ok(ctx.calls.clearRect > 20, `${name} is drawn again and again`);
      assert.ok((ctx.calls.stroke ?? 0) + (ctx.calls.fill ?? 0) + (ctx.calls.fillRect ?? 0) > 0, `${name} puts something on the canvas`);
      assert.ok(canvas.classList.contains('bg-on'), `${name} is shown`);
      page.window.dispatch('blur');
      bg.unmount(canvas);
      assert.deepEqual([canvas.width, canvas.height], [1, 1], 'and lets its pixels go');
    }
    assert.equal(bg.stats().canvases, 0);
    assert.equal(bg.mount(page.canvasInLayer(), 'nothing-of-the-kind'), null);
  });

  test('a colour written with color-mix() is read as the colour it is', () => {
    const canvas = page.canvasInLayer();
    bg.mount(canvas, 'stars');
    page.pump(3);
    assert.ok(canvas.getContext().strokes.some((colour) => colour.startsWith('rgba(127,127,127,')), 'the lattice is drawn in --line');
    bg.unmount(canvas);
  });

  /** Lets `frames` pass, then says how many lattice cells the plan has finished in the next frame it draws. */
  const cellsDone = (canvas, frames = 0, ms = 16) => {
    page.pump(frames, ms);
    const drawn = canvas.getContext().calls.clearRect ?? 0;
    page.Path2D.rects = 0;
    for (let i = 0; i < 10 && (canvas.getContext().calls.clearRect ?? 0) === drawn; i += 1) page.pump(1, 16); // at rest it draws about 13 times a second
    assert.ok(canvas.getContext().calls.clearRect > drawn, 'the loop is still drawing');
    return page.Path2D.rects;
  };

  test('with nobody feeding scroll, progress drifts by itself and the loop then rests', () => {
    const canvas = page.canvasInLayer();
    bg.mount(canvas, 'plan');
    const atStart = cellsDone(canvas);
    assert.ok(atStart < 15, `the sheet starts nearly empty (${atStart})`);
    const halfway = cellsDone(canvas, 38, 80);
    assert.ok(halfway > atStart && halfway < 70, `it is being put together (${halfway})`);
    const settled = cellsDone(canvas, 60, 80);
    assert.ok(settled > 75 && settled < 95, `and ends most of the way there (${settled})`);
    assert.equal(cellsDone(canvas, 30, 80), settled, 'then stays');
    assert.equal(bg.stats().loop, 'idle');
    bg.unmount(canvas);
  });

  test('TEN21Bg.scroll feeds progress, and hands back to the drift when called with nothing', () => {
    const canvas = page.canvasInLayer();
    bg.mount(canvas, 'plan');
    const before = cellsDone(canvas, 120, 80);
    bg.scroll(1, 900);
    const all = cellsDone(canvas, 90);
    assert.ok(all > before, `scrolled to the end, every cell is done (${all} after ${before})`);
    bg.scroll(0, 0);
    assert.ok(cellsDone(canvas, 90) < 15, 'scrolled back to the top, the sheet is nearly empty again');
    bg.scroll(7, 'nonsense');
    assert.equal(cellsDone(canvas, 90), all, 'a value out of range is held to the range');
    bg.scroll();
    assert.equal(cellsDone(canvas, 120, 80), before, 'left alone again, it drifts back to where it rests');
    bg.unmount(canvas);

    // a drawing mounted next starts from the beginning, not from where the last one was
    const next = page.canvasInLayer();
    bg.mount(next, 'plan');
    assert.ok(cellsDone(next) < 15);
    bg.unmount(next);
  });

  test('only the canvas that is asked to shows the follower, never a touch, and it fades at a frame', () => {
    const back = page.canvasInLayer();
    const top = page.canvasInLayer('over');
    bg.mount(back, 'stars', { cursor: 'off' });
    bg.mount(top, 'cursor');
    const crosshairs = (canvas) => canvas.getContext().calls.fill ?? 0; // only the crosshair fills; the lattice is all strokes

    page.root.dispatch('pointerleave');
    page.pump(400); // whatever an earlier pointer left behind has faded
    const none = crosshairs(top);
    page.pointer(300, 200, 'touch');
    page.pump(60);
    assert.equal(crosshairs(top), none, 'a finger brings no crosshair');

    page.pointer(300, 200);
    page.pump(60);
    assert.ok(crosshairs(top) > none + 20, 'a mouse does, on the layer above');
    assert.equal(crosshairs(back), 0, 'and never on the layer behind');

    page.document.dispatch('pointerover', { target: { tagName: 'IFRAME' } });
    page.pump(300);
    const faded = crosshairs(top);
    page.pump(60);
    assert.equal(crosshairs(top), faded, 'inside a frame the pointer is gone, and so is the crosshair');

    page.pointer(320, 220);
    page.pump(30);
    assert.ok(crosshairs(top) > faded, 'it comes back with the pointer');

    bg.unmount(back);
    bg.unmount(top);
  });

  test('recolour reads the colour variables again', () => {
    const top = page.canvasInLayer('over');
    bg.mount(top, 'cursor');
    page.pointer(500, 300);
    page.pump(30);
    const ctx = top.getContext();
    assert.ok(ctx.strokes.at(-1).startsWith('rgba(18,165,116,'), 'the crosshair is drawn in --action');
    page.colours['--action'] = '#0a141e';
    page.pump(30);
    assert.ok(ctx.strokes.at(-1).startsWith('rgba(18,165,116,'), 'a changed variable is not seen by itself');
    bg.recolour();
    page.pointer(510, 300);
    page.pump(80);
    assert.ok(ctx.strokes.at(-1).startsWith('rgba(10,20,30,'), `after recolour it is (${ctx.strokes.at(-1)})`);

    page.colours['--action'] = '#12a574';
    page.changed('data-tone');
    page.pump(80);
    assert.ok(ctx.strokes.at(-1).startsWith('rgba(18,165,116,'), 'a change of data-tone still does the same');
    bg.unmount(top);
  });

  test('less motion, from the system or from the app, means one still frame and no loop', () => {
    const back = page.canvasInLayer();
    const top = page.canvasInLayer('over');
    bg.mount(back, 'route');
    bg.mount(top, 'cursor');
    page.pointer(300, 200);
    page.pump(30);
    assert.equal(bg.stats().loop, 'full');

    page.root.dataset.motion = 'reduced';
    page.changed('data-motion');
    page.pump(10);
    assert.equal(bg.stats().loop, 'off');
    const [drawn, crosses] = [back.getContext().calls.clearRect, top.getContext().calls.fill];
    page.pointer(600, 400);
    page.pump(60);
    assert.equal(back.getContext().calls.clearRect, drawn, 'nothing is drawn again');
    assert.equal(top.getContext().calls.fill, crosses, 'and there is no crosshair');
    assert.equal(page.clock.frames.length, 0, 'no frame is even asked for');

    delete page.root.dataset.motion;
    page.changed('data-motion');
    page.pointer(610, 400);
    page.pump(10);
    assert.ok(back.getContext().calls.clearRect > drawn, 'with motion back, it moves again');

    const system = page.media.get('(prefers-reduced-motion: reduce)');
    system.matches = true;
    system.dispatch('change');
    page.pump(10);
    assert.equal(bg.stats().loop, 'off');
    system.matches = false;
    system.dispatch('change');

    bg.unmount(back);
    bg.unmount(top);
    assert.equal(bg.stats().canvases, 0);
    assert.equal(page.window.heard('pointermove'), 0, 'with nothing mounted it listens to nothing');
  });
});

// ---------------------------------------------------------------- backdrop.js

describe('backdrop.js, what is kept', () => {
  test('the defaults: the lattice at about 0.7, the follower on, the photo dimmed by 55 percent', () => {
    assert.deepEqual(cleanPrefs(undefined), { kind: 'stars', strength: 70, cursor: true, dim: { dark: 55, frost: 55 }, rev: 0 });
    assert.deepEqual(cleanPrefs(null), cleanPrefs({}));
    assert.deepEqual(DEFAULTS.dim, { dark: 55, frost: 55 });
    assert.deepEqual(RANGES.dim, [20, 90]);
  });

  test('anything odd falls back to the default, and numbers are held to their range', () => {
    for (const odd of ['x', 7, [], [1, 2], true, { kind: 'jali' }, { kind: 7 }, { kind: '__proto__' }, { strength: '50' }, { cursor: 'yes' }, { dim: 'dark' }, { dim: [80, 80] }, { rev: -1 }, { rev: 1.5 }]) {
      assert.deepEqual(cleanPrefs(odd), cleanPrefs({}), JSON.stringify(odd));
    }
    assert.deepEqual(
      cleanPrefs({ kind: 'photo', strength: 300, cursor: false, dim: { dark: 5, frost: 99.4 }, rev: 3, more: 'ignored' }),
      { kind: 'photo', strength: 100, cursor: false, dim: { dark: 20, frost: 90 }, rev: 3 },
    );
    assert.equal(cleanPrefs({ strength: 0 }).strength, 10);
    assert.equal(cleanPrefs({ strength: NaN }).strength, 70);
    assert.equal(cleanPrefs({ strength: Infinity }).strength, 70);
    for (const kind of ['none', 'stars', 'plan', 'route', 'thread', 'field', 'photo']) assert.equal(cleanPrefs({ kind }).kind, kind);
  });

  test('a photo is kept at 2560 pixels at most on its long edge, and never made larger', () => {
    assert.deepEqual(fitWithin(6000, 4000), [2560, 1707]);
    assert.deepEqual(fitWithin(3000, 8000), [960, 2560]);
    assert.deepEqual(fitWithin(2560, 1440), [2560, 1440]);
    assert.deepEqual(fitWithin(800, 600), [800, 600]);
    assert.deepEqual(fitWithin(30000, 2), [2560, 1]);
  });

  test('a photo covers the window, centred, with nothing left bare', () => {
    assert.deepEqual(coverRect(2000, 1000, 1000, 1000), { x: -500, y: 0, w: 2000, h: 1000 });
    assert.deepEqual(coverRect(1000, 2000, 1000, 1000), { x: 0, y: -500, w: 1000, h: 2000 });
    assert.deepEqual(coverRect(500, 500, 1000, 2000), { x: -500, y: 0, w: 2000, h: 2000 });
    for (const [w, h, bw, bh] of [[2560, 1707, 1200, 800], [640, 480, 3440, 1440], [1080, 1920, 1920, 1080]]) {
      const at = coverRect(w, h, bw, bh);
      assert.ok(at.x <= 0 && at.y <= 0 && at.x + at.w >= bw - 1e-9 && at.y + at.h >= bh - 1e-9, 'covers');
      assert.ok(Math.abs(at.w / at.h - w / h) < 1e-9, 'keeps its shape');
    }
  });
});

describe('backdrop.js, on the page', () => {
  const { bg, body, root, store } = page;
  const saved = () => JSON.parse(store.get('harmonize.backdrop'));
  const mounts = [];
  let back, over, photo, dimLayer, motif, cursor, controls;

  const button = (label) => controls.all((el) => el.tagName === 'BUTTON' && el.textContent === label)[0];
  const input = (type) => controls.all((el) => el.tagName === 'INPUT' && el.getAttribute('type') === type);
  const field = (label) => controls.all((el) => el.tagName === 'LABEL' && el.textContent.startsWith(label))[0];
  const pressed = () => controls.all((el) => el.getAttribute('aria-pressed') === 'true').map((el) => el.textContent);
  const notes = () => controls.all((el) => el.tagName === 'P' && !el.hidden).map((el) => el.textContent).join(' ');
  const slide = (label, value) => {
    const range = field(label).all((el) => el.tagName === 'INPUT')[0];
    range.value = String(value);
    range.dispatch('input');
  };
  const pick = async (file) => {
    const chooser = input('file')[0];
    chooser.files = [file];
    chooser.dispatch('change');
    await settle(() => !notes().includes('Preparing'), 'the photo is dealt with');
  };

  before(() => {
    body.children = [new FakeElement('section'), new FakeElement('div')]; // the sign-in card and the shell
    root.dataset.tone = 'dark';
    store.set('harmonize.backdrop', '{"kind":"stars","strength":"loud","dim":7'); // damaged on purpose
    // a database of that name is already there, made by something else, without our store
    page.indexedDB.dbs.set('harmonize', { version: 3, stores: new Map([['drafts', new Map()]]) });
    const { mount, unmount } = bg;
    bg.mount = (canvas, name, options) => {
      mounts.push({ canvas, name, options });
      return mount(canvas, name, options);
    };
    bg.unmount = (canvas) => {
      mounts.push({ canvas, name: null });
      return unmount(canvas);
    };
  });

  test('initBackdrop builds one layer behind the app and one above it, first in the page', async () => {
    initBackdrop();
    [back, over] = body.children;
    assert.equal(body.children.length, 4);
    assert.equal(back.className, 'backdrop');
    assert.equal(over.className, 'backdrop over');
    for (const layer of [back, over]) assert.equal(layer.getAttribute('aria-hidden'), 'true');

    [photo, dimLayer, motif] = back.children;
    assert.deepEqual(back.children.map((el) => `${el.tagName}.${el.className}`), ['CANVAS.backdrop-photo', 'DIV.backdrop-dim', 'CANVAS.backdrop-motif']);
    page.pump(2);
    assert.ok(motif.classList.contains('bg-on') && cursor === undefined, 'the drawing is shown once it has its size');
    assert.equal(over.children.length, 1);
    [cursor] = over.children;
    assert.equal(`${cursor.tagName}.${cursor.className}`, 'DIV.backdrop-cursor', 'the follower is made of elements, not drawn');
    assert.ok(dimLayer);

    // damaged choices: the defaults, which are the lattice at 0.7 with the follower on the layer above
    assert.deepEqual(mounts.map((m) => [m.canvas, m.name, m.options?.cursor]), [[motif, 'stars', 'off']]);
    assert.equal(motif.dataset.cursor, 'off');
    assert.equal(motif.style.getPropertyValue('--bg-strength'), '0.7');
    assert.equal(back.style.getPropertyValue('--backdrop-dim'), '0.55');
    assert.equal(bg.stats().canvases, 1, 'bg.js draws the lattice and nothing else');
    assert.ok(!back.classList.contains('has-photo'));

    initBackdrop();
    assert.equal(body.children.length, 4, 'a second call builds nothing more');

    // the database gained our store without losing what was there
    await settle(() => page.indexedDB.dbs.get('harmonize').stores.has('backdrop'), 'the photo store is made');
    assert.equal(page.indexedDB.dbs.get('harmonize').version, 4);
    assert.ok(page.indexedDB.dbs.get('harmonize').stores.has('drafts'));
  });

  test('the controls are real buttons, sliders, a switch and a file input in one section', () => {
    controls = backdropControls();
    assert.equal(controls.tagName, 'SECTION');
    assert.equal(controls.className, 'look-part backdrop-controls');
    assert.equal(controls.children[0].tagName, 'H3');
    assert.equal(controls.children[0].textContent, 'Background');

    const kinds = controls.all((el) => el.tagName === 'BUTTON' && 'kind' in el.dataset);
    assert.deepEqual(kinds.map((el) => el.textContent), ['None', 'Lattice', 'Plan', 'Streets', 'Threads', 'Dots', 'Your photo']);
    assert.deepEqual(kinds.map((el) => el.dataset.kind), ['none', 'stars', 'plan', 'route', 'thread', 'field', 'photo']);
    for (const el of controls.all((e) => e.tagName === 'BUTTON')) {
      assert.equal(el.getAttribute('type'), 'button');
      assert.match(el.className, /^btn( mini)?$/);
    }
    assert.deepEqual(pressed(), ['Lattice']);

    assert.equal(input('range').length, 2);
    assert.equal(input('file').length, 1);
    assert.equal(input('file')[0].getAttribute('accept'), 'image/*');
    assert.equal(input('checkbox').length, 1);
    assert.equal(input('checkbox')[0].getAttribute('role'), 'switch');
    assert.equal(input('checkbox')[0].checked, true);
    for (const label of ['Strength', 'Dim', 'Cursor follower']) assert.match(field(label).className, /\bfield\b/, label);
    assert.equal(field('Strength').textContent, 'Strength70%');
    assert.deepEqual(['min', 'max'].map((name) => field('Dim').all((el) => el.tagName === 'INPUT')[0].getAttribute(name)), ['20', '90']);
    assert.ok(field('Dim').parentNode.hidden, 'the photo tools wait until a photo is the background');
    assert.equal(body.children.length, 4, 'asking for the controls builds no second set of layers');
  });

  test('a choice shows at once and is kept', () => {
    mounts.length = 0;
    button('Plan').click();
    assert.deepEqual(pressed(), ['Plan']);
    assert.equal(saved().kind, 'plan');
    assert.deepEqual(mounts.map((m) => [m.canvas, m.name, m.options?.cursor]), [[motif, null, undefined], [motif, 'plan', 'off']]);

    slide('Strength', 40);
    assert.equal(motif.style.getPropertyValue('--bg-strength'), '0.4');
    assert.equal(field('Strength').textContent, 'Strength40%');
    assert.equal(saved().strength, 40);
    assert.equal(mounts.length, 2, 'a change of strength does not start the drawing again');

    button('None').click();
    assert.equal(bg.stats().canvases, 0, 'no drawing, so nothing is drawn');
    assert.equal(field('Strength').all((el) => el.tagName === 'INPUT')[0].disabled, true);
    button('Streets').click();
    assert.equal(mounts.at(-1).name, 'route');
    assert.equal(bg.stats().canvases, 1);
  });

  test('the follower stands under the pointer at once, and can be switched off and on', () => {
    const [, , mark] = cursor.children;
    const move = (x, y, pointerType = 'mouse') => page.window.dispatch('pointermove', { clientX: x, clientY: y, pointerType });
    const shown = () => cursor.classList.contains('on');

    // no easing: one event, and it is there
    move(300, 200);
    assert.ok(shown());
    assert.equal(mark.style.transform, 'translate3d(300px,200px,0)');
    assert.equal(bg.stats().canvases, 1, 'and no canvas is spent on it');
    // a finger is not a pointer to follow
    move(10, 10, 'touch');
    assert.equal(mark.style.transform, 'translate3d(300px,200px,0)');
    // the pointer left the window
    page.window.dispatch('blur', {});
    assert.ok(!shown());

    const toggle = input('checkbox')[0];
    toggle.checked = false;
    toggle.dispatch('change');
    assert.equal(saved().cursor, false);
    move(320, 220);
    assert.ok(!shown());

    toggle.checked = true;
    toggle.dispatch('change');
    assert.equal(saved().cursor, true);
    move(340, 240);
    assert.ok(shown());
    assert.equal(mark.style.transform, 'translate3d(340px,240px,0)');
    assert.ok(mounts.filter((m) => m.canvas === motif && m.name).every((m) => m.options.cursor === 'off'));

    // less motion, asked of the app: it goes
    root.dataset.motion = 'reduced';
    move(350, 250);
    assert.ok(!shown());
    delete root.dataset.motion;

    // a device that turns out to have no mouse loses it without a word
    const hover = page.media.get('(any-hover: hover)');
    hover.matches = false;
    hover.dispatch('change');
    move(360, 260);
    assert.ok(!shown());
    hover.matches = true;
    hover.dispatch('change');
    move(370, 270);
    assert.ok(shown());
  });

  test('your photo: asked for at once, made smaller, kept as a JPEG for this tone, drawn to cover, dimmed', async () => {
    let asked = 0;
    input('file')[0].addEventListener('click', () => { asked += 1; });
    button('Your photo').click();
    assert.equal(asked, 1, 'with no photo yet, the file chooser opens straight away');
    assert.equal(saved().kind, 'photo');
    assert.equal(bg.stats().canvases, 0, 'the drawing steps aside for the photo');
    assert.ok(!field('Dim').parentNode.hidden);
    assert.ok(button('Choose a photo'));
    assert.ok(button('Remove photo').hidden);
    assert.match(notes(), /No photo for the dark tone yet/);

    await pick({ type: 'text/plain', size: 10, name: 'notes.txt' });
    assert.match(notes(), /That file is not a picture\./);
    await pick({ type: 'image/png', size: 80 * 1024 * 1024 });
    assert.match(notes(), /too large/);
    await pick({ type: 'image/heic', size: 4000, broken: true });
    assert.match(notes(), /could not be opened/);
    assert.equal(page.indexedDB.dbs.get('harmonize').stores.get('backdrop').size, 0);
    assert.ok(!back.classList.contains('has-photo'));

    await pick({ type: 'image/png', size: 9_000_000, pixels: [6000, 4000] });
    await settle(() => back.classList.contains('has-photo'), 'the photo shows');
    const kept = page.indexedDB.dbs.get('harmonize').stores.get('backdrop');
    assert.deepEqual([...kept.keys()], ['dark']);
    const record = kept.get('dark');
    assert.deepEqual([record.type, record.width, record.height], ['image/jpeg', 2560, 1707]);
    assert.ok(record.bytes instanceof ArrayBuffer);
    assert.equal(Buffer.from(record.bytes).toString(), 'a picture of 2560 by 1707', 'what is kept came out of the canvas, not out of the file');
    assert.deepEqual([saved().kind, saved().rev], ['photo', 1]);
    assert.doesNotMatch(store.get('harmonize.backdrop'), /picture|bytes/, 'the photo itself is not in the choices');

    const drawn = photo.getContext().args.drawImage;
    assert.deepEqual([photo.width, photo.height], [1200, 800]);
    assert.deepEqual(drawn.slice(1).map((n) => Math.round(n) + 0), [0, 0, 1200, 800]);
    assert.ok(button('Change photo'));
    assert.ok(!button('Remove photo').hidden);
    assert.match(notes(), /kept on this device only/);

    slide('Dim', 80);
    assert.equal(back.style.getPropertyValue('--backdrop-dim'), '0.8');
    assert.deepEqual(saved().dim, { dark: 80, frost: 55 });
  });

  test('the photo covers the window again when its size changes', async () => {
    SIZE.width = 1000;
    SIZE.height = 1000;
    const before = photo.getContext().calls.drawImage;
    for (const watcher of page.resizers) watcher.heard([]);
    page.pump(1);
    assert.equal(photo.getContext().calls.drawImage, before + 1);
    assert.deepEqual([photo.width, photo.height], [1000, 1000]);
    assert.deepEqual(photo.getContext().args.drawImage.slice(1).map((n) => Math.round(n) + 0), [-250, 0, 1500, 1000]);
    SIZE.width = 1200;
    SIZE.height = 800;
  });

  test('each tone has its own photo and its own dim', async () => {
    root.dataset.tone = 'frost';
    page.changed('data-tone');
    await settle(() => !back.classList.contains('has-photo'), 'the light tone has no photo');
    assert.equal(back.style.getPropertyValue('--backdrop-dim'), '0.55');
    assert.match(notes(), /No photo for the light tone yet/);
    assert.ok(button('Choose a photo'));
    assert.equal(field('Dim').textContent, 'Dim55%');

    await pick({ type: 'image/jpeg', size: 5000, pixels: [1000, 1500] });
    await settle(() => back.classList.contains('has-photo'), 'the light photo shows');
    const kept = page.indexedDB.dbs.get('harmonize').stores.get('backdrop');
    assert.deepEqual([...kept.keys()].sort(), ['dark', 'frost']);
    assert.deepEqual([kept.get('frost').width, kept.get('frost').height], [1000, 1500], 'a small picture is not made larger');

    root.dataset.tone = 'dark';
    page.changed('data-tone');
    await settle(() => field('Dim').textContent === 'Dim80%', 'the dark tone is back');
    assert.equal(back.style.getPropertyValue('--backdrop-dim'), '0.8');
    assert.ok(back.classList.contains('has-photo'));
  });

  test('removing the photo removes it for this tone only, and a drawing can come back', async () => {
    button('Remove photo').click();
    await settle(() => !back.classList.contains('has-photo'), 'the photo is gone');
    const kept = page.indexedDB.dbs.get('harmonize').stores.get('backdrop');
    assert.deepEqual([...kept.keys()], ['frost']);
    assert.match(notes(), /Photo removed\./);
    assert.equal(saved().kind, 'photo');
    assert.ok(button('Choose a photo'));

    button('Dots').click();
    assert.equal(mounts.at(-1).name, 'field');
    assert.equal(bg.stats().canvases, 1);
    await settle(() => field('Dim').parentNode.hidden, 'the photo tools step back');
    assert.deepEqual([...kept.keys()], ['frost'], 'the other photo is still kept');
  });

  test('a change made in another tab or pane is taken up', async () => {
    store.set('harmonize.backdrop', JSON.stringify({ ...saved(), kind: 'thread', strength: 55, cursor: false }));
    page.window.dispatch('storage', { key: 'harmonize.backdrop' });
    assert.equal(mounts.at(-1).name, 'thread');
    page.window.dispatch('pointermove', { clientX: 5, clientY: 5, pointerType: 'mouse' });
    assert.ok(!cursor.classList.contains('on'), 'the follower was switched off there');
    assert.equal(motif.style.getPropertyValue('--bg-strength'), '0.55');
    await settle(() => pressed()[0] === 'Threads', 'the open controls follow');
    assert.equal(input('checkbox')[0].checked, false);

    page.window.dispatch('storage', { key: 'something.else' });
    assert.equal(mounts.at(-1).name, 'thread');
  });

  test('setBackdropView marks both layers and takes only the names it knows', () => {
    setBackdropView('messages');
    assert.deepEqual([back.dataset.view, over.dataset.view], ['messages', 'messages']);
    setBackdropView('home');
    assert.equal(back.dataset.view, 'home');
    setBackdropView('"><script>');
    assert.ok(!('view' in back.dataset) && !('view' in over.dataset));
  });

  test('nothing in the controls is written with a long dash, and the layers hold no text', () => {
    const words = controls.textContent;
    assert.doesNotMatch(words, /[\u2012-\u2015]/);
    assert.equal(back.textContent + over.textContent, '');
  });

  after(() => {
    bg.unmount(motif);
  });
});
