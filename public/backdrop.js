// The page behind Harmonize and the crosshair above it.
//
// Behind the app: your own photo, or a quiet line drawing. Above the app: a crosshair that follows the
// pointer. The drawing is done by bg.js (window.TEN21Bg); this module places the canvases, moves the
// crosshair, keeps your choices, keeps your photo, and builds the controls for the settings sheet.
//
// Your photo never leaves this device. It is made smaller on the way in, written again as a JPEG
// (which also drops what the camera wrote into the file), and kept in this browser's own database,
// one photo for each tone. The page's security policy allows no blob: or remote pictures, so the
// photo is drawn on a canvas and never given an address.

import { h } from './dom.js';

const KEY = 'harmonize.backdrop';
const DB_NAME = 'harmonize';
const STORE = 'backdrop';

const TONES = ['dark', 'frost'];
const VIEWS = ['home', 'room', 'messages'];
/** What can stand behind the app: the name kept, and the name shown. */
const KINDS = [
  ['none', 'None'],
  ['stars', 'Lattice'],
  ['plan', 'Plan'],
  ['route', 'Streets'],
  ['thread', 'Threads'],
  ['field', 'Dots'],
  ['photo', 'Your photo'],
];
const KIND_NAMES = KINDS.map(([kind]) => kind);
const isDrawing = (kind) => kind !== 'none' && kind !== 'photo';

export const RANGES = Object.freeze({ strength: Object.freeze([10, 100]), dim: Object.freeze([20, 90]) });
export const DEFAULTS = Object.freeze({
  kind: 'stars', // none, a drawing, or photo
  strength: 70, // how strongly the drawing shows, percent
  cursor: true, // the crosshair that follows the pointer
  dim: Object.freeze({ dark: 55, frost: 55 }), // how much page colour lies over the photo, percent, per tone
  rev: 0, // counts changes to the photos, so other tabs and panes know to look again
});

const MAX_EDGE = 2560; // the long edge of a kept photo, in pixels
const MAX_FILE = 60 * 1024 * 1024; // larger files are not opened at all
const MAX_PIXELS = 8e6; // the photo canvas never holds more than this
const JPEG_QUALITY = 0.88;

// ------------------------------------------------------------ what is kept

/** Returns complete, valid choices from anything: saved, damaged or missing. */
export function cleanPrefs(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const whole = (value, [low, high], fallback) =>
    (typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(high, Math.max(low, value))) : fallback);
  const dim = input.dim && typeof input.dim === 'object' ? input.dim : {};
  return {
    kind: KIND_NAMES.includes(input.kind) ? input.kind : DEFAULTS.kind,
    strength: whole(input.strength, RANGES.strength, DEFAULTS.strength),
    cursor: typeof input.cursor === 'boolean' ? input.cursor : DEFAULTS.cursor,
    dim: { dark: whole(dim.dark, RANGES.dim, DEFAULTS.dim.dark), frost: whole(dim.frost, RANGES.dim, DEFAULTS.dim.frost) },
    rev: Number.isSafeInteger(input.rev) && input.rev >= 0 ? input.rev : DEFAULTS.rev,
  };
}

function loadPrefs() {
  try {
    return cleanPrefs(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
  } catch {
    return cleanPrefs(null);
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // storage is full or switched off: the choice still holds until the page is closed
  }
}

// ------------------------------------------------------------ sizes

/** The size a picture is kept at: no edge longer than `max`, never made larger. */
export function fitWithin(width, height, max = MAX_EDGE) {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

/** Where a picture goes so that it covers a box, centred, with nothing left bare. */
export function coverRect(width, height, boxWidth, boxHeight) {
  const scale = Math.max(boxWidth / Math.max(width, 1), boxHeight / Math.max(height, 1));
  const w = width * scale;
  const h2 = height * scale;
  return { x: (boxWidth - w) / 2, y: (boxHeight - h2) / 2, w, h: h2 };
}

// ------------------------------------------------------------ the photo store

let opening = null;

/** Opens the database, adding our store if a database of that name is already there without it. */
function database() {
  if (opening) return opening;
  const attempt = new Promise((resolve, reject) => {
    const open = (version) => {
      const request = version ? indexedDB.open(DB_NAME, version) : indexedDB.open(DB_NAME);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const next = db.version + 1;
          db.close();
          open(next);
          return;
        }
        // another tab wants to change the database: let go, and open again when next needed
        db.onversionchange = () => {
          db.close();
          if (opening === attempt) opening = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('The database could not be opened.'));
      request.onblocked = () => reject(new Error('The database is held by another tab.'));
    };
    open();
  });
  opening = attempt;
  attempt.catch(() => {
    if (opening === attempt) opening = null;
  });
  return attempt;
}

async function inStore(mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = work(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error ?? request.error);
    tx.onabort = () => reject(tx.error ?? request.error ?? new Error('The change was not kept.'));
  });
}

const readPhoto = (tone) => inStore('readonly', (store) => store.get(tone));
const writePhoto = (tone, record) => inStore('readwrite', (store) => store.put(record, tone));
const dropPhoto = (tone) => inStore('readwrite', (store) => store.delete(tone));
const photoKeys = () => inStore('readonly', (store) => store.getAllKeys());

/** A reason the person can do something about. Anything else is reported in general words. */
class PhotoError extends Error {}

/** Makes the picked file small enough, writes it again as a JPEG and keeps it for one tone. */
async function importPhoto(file, tone) {
  if (!file || typeof file.type !== 'string' || !file.type.startsWith('image/')) throw new PhotoError('That file is not a picture.');
  if (file.size > MAX_FILE) throw new PhotoError('That picture is too large. Pick one under 60 MB.');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new PhotoError('That picture could not be opened. Try a JPEG or a PNG.');
  }
  const [width, height] = fitWithin(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  // a JPEG has no see-through parts, so a picture that has them gets a plain ground
  ctx.fillStyle = tone === 'dark' ? '#000000' : '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  canvas.width = canvas.height = 1; // lets the pixels go
  if (!blob) throw new PhotoError('That picture could not be prepared. Try a smaller one.');
  await writePhoto(tone, { type: 'image/jpeg', bytes: await blob.arrayBuffer(), width, height, savedAt: Date.now() });
}

// ------------------------------------------------------------ the page

let parts = null; // the layers and canvases, once built
let prefs = null;
let view = '';
let bitmap = null; // the decoded photo of the tone in use
let loading = 0;
let live = null; // redraws the open controls when something changed elsewhere
const photos = { dark: false, frost: false }; // which tones have a photo kept
const mounted = { motif: null, cursor: false };

/** The tone in use. The app sets data-tone; until it does, data-theme or the system decides. */
function toneNow() {
  const { tone, theme } = document.documentElement.dataset;
  if (TONES.includes(tone)) return tone;
  if (theme === 'dark') return 'dark';
  if (theme === 'light') return 'frost';
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'frost';
}

const toneName = (tone) => (tone === 'dark' ? 'dark' : 'light');
const canHover = () => window.matchMedia?.('(any-hover: hover)').matches ?? true;

function applyMotif() {
  const bg = window.TEN21Bg;
  const canvas = parts?.motif;
  if (!canvas) return;
  canvas.style.setProperty('--bg-strength', String(prefs.strength / 100));
  if (!bg) return;
  const want = isDrawing(prefs.kind) ? prefs.kind : null;
  if (want === mounted.motif) return;
  if (mounted.motif) bg.unmount(canvas);
  // the crosshair belongs to the layer above the app, never to this one
  mounted.motif = want && bg.mount(canvas, want, { cursor: 'off' }) ? want : null;
}

// ---------- the follower
//
// The crosshair of the TEN21 site: two hairlines across the window, a diamond with ticks at the
// pointer and three small pointers at the edges. It is made of elements that are only ever moved,
// and it is moved by the pointer event itself, so it stands under the pointer with no easing and
// costs no drawing. (bg.js can draw the same crosshair on a canvas; that one trails behind.)

const cross = { x: 0, y: 0, w: 0, h: 0, shown: false };
const still = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) || document.documentElement.dataset.motion === 'reduced';

/** The ticks grow a little with the window, as on the site. */
const tickUnit = (w, hgt) => 76 * Math.min(1.5, Math.max(0.82, ((w * hgt) / 1296000) ** 0.35));

function buildCross() {
  const piece = (name) => h('i', { class: `cf ${name}` });
  // the diamond and its ticks are one group, built once and then only moved
  const mark = h('div', { class: 'cf-mark' }, h('i', { class: 'cf-diamond' }));
  const ticks = [];
  for (let i = 1; i < 13; i += 1) {
    for (const side of ['w', 'e', 'n', 's']) {
      const tick = h('i', { class: `cf-tick ${side === 'w' || side === 'e' ? 'upright' : 'level'}` });
      ticks.push({ el: tick, i, side });
      mark.append(tick);
    }
  }
  return { box: h('div', { class: 'backdrop-cursor' }), across: piece('cf-across'), down: piece('cf-down'), mark, ticks, foot: piece('cf-foot'), west: piece('cf-west'), east: piece('cf-east') };
}

function sizeCross() {
  const c = parts.cursor;
  cross.w = window.innerWidth;
  cross.h = window.innerHeight;
  const unit = tickUnit(cross.w, cross.h);
  for (const { el, i, side } of c.ticks) {
    const l = (i % 4 ? 3 : 6) * (1 - i / 16);
    const z = 7 + (i * unit) / 8;
    const along = side === 'w' || side === 'n' ? -z : z;
    if (side === 'w' || side === 'e') {
      el.style.height = `${(l * 2).toFixed(2)}px`;
      el.style.transform = `translate(${along.toFixed(2)}px,${(-l).toFixed(2)}px)`;
    } else {
      el.style.width = `${(l * 2).toFixed(2)}px`;
      el.style.transform = `translate(${(-l).toFixed(2)}px,${along.toFixed(2)}px)`;
    }
  }
  c.across.style.width = `${cross.w * 2}px`;
  c.down.style.height = `${cross.h * 2}px`;
  placeCross();
}

function placeCross() {
  const c = parts.cursor;
  const { x, y, w, h: hgt } = cross;
  c.across.style.transform = `translate3d(${x - w}px,${y}px,0)`;
  c.down.style.transform = `translate3d(${x}px,${y - hgt}px,0)`;
  c.mark.style.transform = `translate3d(${x}px,${y}px,0)`;
  c.foot.style.transform = `translate3d(${x - 4}px,${hgt - 22}px,0)`;
  c.west.style.transform = `translate3d(15px,${y - 4}px,0)`;
  c.east.style.transform = `translate3d(${w - 22}px,${y - 4}px,0)`;
}

function showCross(on) {
  if (on === cross.shown) return;
  cross.shown = on;
  parts.cursor.box.classList.toggle('on', on);
}

// The follower is the pointer: the system's own is hidden while it shows, so it has to say what the
// system's would. Over something to press its diamond fills, over text it is a bar, over an edge
// that drags it is a double point, and it dips while a button is held.
const TEXT = 'textarea, [contenteditable=""], [contenteditable="true"], input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="button"], [type="submit"], [type="reset"])';
const SIZE = '.splitter, .grip, [data-cursor="size"]';
const PRESS = 'a[href], button, summary, label, select, input, [role="button"], [role="tab"], [role="switch"], [role="option"], [role="menuitem"], [tabindex="0"], [data-cursor="press"]';
let under = null;
let kind = 'point';

/** What the pointer would be over this element: 'point', 'press', 'text' or 'size'. */
export function kindOf(el) {
  if (!el?.closest) return 'point';
  if (el.closest(':disabled, [aria-disabled="true"]')) return 'point';
  if (el.closest(SIZE)) return 'size';
  if (el.closest(TEXT)) return 'text';
  return el.closest(PRESS) ? 'press' : 'point';
}

/** Hides the system's pointer while ours stands in for it, and never otherwise. */
function ownPointer(on) {
  document.documentElement.classList?.toggle('own-cursor', on);
}

function crossMove(event) {
  if (event.pointerType === 'touch') return;
  if (still()) {
    ownPointer(false);
    return showCross(false);
  }
  cross.x = Math.round(event.clientX);
  cross.y = Math.round(event.clientY);
  placeCross();
  if (event.target !== under) {
    under = event.target;
    const next = kindOf(under);
    if (next !== kind) {
      kind = next;
      parts.cursor.box.dataset.kind = kind;
    }
  }
  ownPointer(true);
  showCross(true);
}
const crossPress = (event) => parts.cursor.box.classList.toggle('down', event.type === 'pointerdown');
const crossLeave = () => showCross(false);

// A dialog opened as a modal, and anything shown full screen, is drawn above the whole page. The
// follower is put back on top of those each time one opens, so the pointer is never lost under it.
function raiseCross() {
  const { over } = parts;
  if (typeof over.showPopover !== 'function' || !mounted.cursor) return;
  try {
    if (over.matches(':popover-open')) over.hidePopover();
    over.showPopover();
  } catch { /* not in the page yet, or popovers are not allowed here: it stays where it was */ }
}
// a pane beside is a frame: a pointer inside it sends nothing here, and that pane has a crosshair of its own
const crossOver = (event) => { if (event.target?.tagName === 'IFRAME') showCross(false); };

function applyCursor() {
  if (!parts?.cursor) return;
  const want = prefs.cursor && canHover();
  if (want === mounted.cursor) return;
  mounted.cursor = want;
  const listen = want ? 'addEventListener' : 'removeEventListener';
  window[listen]('pointermove', crossMove, { passive: true });
  window[listen]('pointerdown', crossMove, { passive: true });
  window[listen]('pointerdown', crossPress, { passive: true });
  window[listen]('pointerup', crossPress, { passive: true });
  window[listen]('pointercancel', crossPress, { passive: true });
  window[listen]('blur', crossLeave);
  document[listen]('fullscreenchange', raiseCross);
  window[listen]('resize', sizeCross);
  document[listen]('pointerover', crossOver, { passive: true });
  document.documentElement[listen]('pointerleave', crossLeave);
  if (want) {
    sizeCross();
    raiseCross();
    // a dialog that opens goes above the follower: watch for one, and step over it
    if (!watching && typeof MutationObserver === 'function' && typeof parts.over.showPopover === 'function') {
      watching = new MutationObserver((changes) => {
        if (changes.some((change) => change.target.tagName === 'DIALOG' && change.target.open)) raiseCross();
      });
      watching.observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
    }
  } else {
    watching?.disconnect();
    watching = null;
    ownPointer(false);
    showCross(false);
    try {
      if (parts.over.matches?.(':popover-open')) parts.over.hidePopover();
    } catch { /* it was not shown */ }
  }
}
let watching = null;

function applyDim() {
  parts?.back?.style.setProperty('--backdrop-dim', String(prefs.dim[toneNow()] / 100));
}

/** Draws the photo so that it covers the window. Called again whenever the window changes size. */
function drawPhoto() {
  const canvas = parts?.photo;
  if (!canvas) return;
  const show = prefs.kind === 'photo' && Boolean(bitmap);
  parts.back.classList.toggle('has-photo', show);
  if (!show) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(MAX_PIXELS / (width * height)));
  const w = Math.max(1, Math.round(width * ratio));
  const h2 = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== w || canvas.height !== h2) {
    canvas.width = w;
    canvas.height = h2;
  }
  const ctx = canvas.getContext('2d');
  const at = coverRect(bitmap.width, bitmap.height, w, h2);
  ctx.clearRect(0, 0, w, h2);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, at.x, at.y, at.w, at.h);
}

/** Finds out which tones have a photo, and brings the one for the tone in use into memory if it is wanted. */
async function loadPhoto() {
  const turn = ++loading;
  const tone = toneNow();
  let next = null;
  const kept = { dark: false, frost: false };
  try {
    for (const key of await photoKeys()) if (TONES.includes(key)) kept[key] = true;
    if (parts?.photo && prefs.kind === 'photo' && kept[tone]) {
      const record = await readPhoto(tone);
      if (record?.bytes) next = await createImageBitmap(new Blob([record.bytes], { type: 'image/jpeg' }));
      else kept[tone] = false;
    }
  } catch {
    next = null; // no database here, or a photo that no longer opens: the page stays plain
  }
  if (turn !== loading) {
    next?.close?.();
    return;
  }
  Object.assign(photos, kept);
  const old = bitmap;
  bitmap = next;
  drawPhoto();
  old?.close?.();
  if (!next && parts?.photo) {
    // once it has faded out, let its pixels go
    const canvas = parts.photo;
    setTimeout(() => {
      if (!bitmap) canvas.width = canvas.height = 1;
    }, 900);
  }
  live?.();
}

/** Takes a change to the choices, keeps it and shows it. */
function update(patch) {
  const before = prefs;
  prefs = cleanPrefs({ ...prefs, ...patch });
  savePrefs(prefs);
  applyMotif();
  applyCursor();
  applyDim();
  if (before.kind !== prefs.kind || before.rev !== prefs.rev) return loadPhoto();
  return Promise.resolve();
}

function showView() {
  for (const layer of [parts?.back, parts?.over]) {
    if (!layer) continue;
    if (view) layer.dataset.view = view;
    else delete layer.dataset.view;
  }
}

/**
 * Builds the layers, once. Call it at start, after the page's stylesheets are in place.
 * In a pane that shows the app inside the app, `{ back: false }` gives the crosshair alone,
 * so the pane does not draw a second photo and drawing of its own.
 */
export function initBackdrop({ back = true } = {}) {
  if (parts) return;
  prefs = loadPrefs();

  const cursor = buildCross();
  cursor.box.append(cursor.across, cursor.down, cursor.mark, cursor.foot, cursor.west, cursor.east);
  const over = h('div', { class: 'backdrop over', 'aria-hidden': 'true', popover: 'manual' }, cursor.box);
  parts = { back: null, over, photo: null, motif: null, cursor };
  if (back) {
    parts.photo = h('canvas', { class: 'backdrop-photo' });
    parts.motif = h('canvas', { class: 'backdrop-motif', dataset: { cursor: 'off' } });
    parts.back = h('div', { class: 'backdrop', 'aria-hidden': 'true' }, parts.photo, h('div', { class: 'backdrop-dim' }), parts.motif);
    document.body.prepend(parts.back, over);
  } else {
    document.body.prepend(over);
  }
  showView();

  if (!window.TEN21Bg) console.warn('Harmonize: bg.js is not loaded, so there is no drawing behind the page.');
  applyMotif();
  applyCursor();
  applyDim();
  loadPhoto();

  // the window changed size: the photo covers it again
  if (parts.photo && typeof ResizeObserver === 'function') {
    let waiting = false;
    new ResizeObserver(() => {
      if (waiting) return;
      waiting = true;
      requestAnimationFrame(() => {
        waiting = false;
        drawPhoto();
      });
    }).observe(parts.photo);
  }

  // the tone changed: each tone has its own photo and its own dim
  const toneChanged = () => {
    applyDim();
    loadPhoto();
  };
  new MutationObserver((changes) => {
    // bg.js watches data-tone itself; a change of data-theme alone it would not see
    if (!changes.some((change) => change.attributeName === 'data-tone')) window.TEN21Bg?.recolour();
    toneChanged();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-tone', 'data-theme'] });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', toneChanged);
  window.matchMedia?.('(any-hover: hover)').addEventListener?.('change', applyCursor);

  // another tab, or a pane beside this one, changed the choices or the photo
  window.addEventListener('storage', (event) => {
    if (event.key !== KEY && event.key !== null) return;
    const before = prefs;
    prefs = loadPrefs();
    applyMotif();
    applyCursor();
    applyDim();
    if (before.kind !== prefs.kind || before.rev !== prefs.rev) loadPhoto();
    else live?.();
  });
}

/** A hint from the app about what is on screen: 'home', 'room' or 'messages'. */
export function setBackdropView(name) {
  // No drawing is tied to a view. The name is put on both layers as data-view, so the stylesheet
  // can treat a view differently (say, a quieter drawing behind messages) without a change here.
  view = VIEWS.includes(name) ? name : '';
  showView();
}

// ------------------------------------------------------------ the controls

/** The controls for the settings sheet. Every change shows at once and is kept. */
export function backdropControls() {
  initBackdrop();

  const note = h('p', { class: 'muted backdrop-note', role: 'status' });
  const say = (text) => {
    note.textContent = text;
  };

  /** A labelled slider that shows its value in percent. */
  const slider = (label, [min, max], write) => {
    const out = h('output', null, '');
    const input = h('input', {
      type: 'range', min, max, step: 1,
      oninput: () => {
        out.textContent = `${input.value}%`;
        write(Number(input.value));
      },
    });
    return {
      input,
      field: h('label', { class: 'field' }, h('span', null, label, out), input),
      show(value) {
        input.value = String(value);
        out.textContent = `${value}%`;
      },
    };
  };

  const kinds = h('div', { class: 'backdrop-kinds', role: 'group', 'aria-label': 'Background' },
    KINDS.map(([kind, label]) => h('button', {
      class: 'btn mini', type: 'button', 'aria-pressed': 'false', dataset: { kind },
      onclick: () => choose(kind),
    }, label)));

  const strength = slider('Strength', RANGES.strength, (value) => update({ strength: value }));
  const strengthNote = h('p', { class: 'muted backdrop-note' }, 'Strength is for the drawings.');

  const file = h('input', { type: 'file', accept: 'image/*', hidden: true, 'aria-label': 'Choose a photo' });
  const pick = h('button', { class: 'btn mini', type: 'button', onclick: () => file.click() }, 'Choose a photo');
  const remove = h('button', { class: 'btn mini', type: 'button', onclick: () => removePhoto() }, 'Remove photo');
  const dim = slider('Dim', RANGES.dim, (value) => update({ dim: { ...prefs.dim, [toneNow()]: value } }));
  const about = h('p', { class: 'muted backdrop-note' });
  const photoTools = h('div', { class: 'backdrop-photo-tools' }, h('div', { class: 'backdrop-row' }, pick, remove, file), dim.field, about);

  const follower = h('input', { type: 'checkbox', role: 'switch', onchange: () => update({ cursor: follower.checked }) });
  const followerField = h('label', { class: 'field backdrop-switch' }, h('span', null, 'Cursor follower'), follower);
  const followerNote = h('p', { class: 'muted backdrop-note' }, 'A crosshair that follows a mouse or trackpad. It is not shown on touch screens or with less motion.');

  function refresh() {
    const tone = toneNow();
    for (const button of kinds.children) button.setAttribute('aria-pressed', String(button.dataset.kind === prefs.kind));
    strength.show(prefs.strength);
    strength.input.disabled = !isDrawing(prefs.kind);
    strengthNote.hidden = isDrawing(prefs.kind);
    photoTools.hidden = prefs.kind !== 'photo';
    pick.textContent = photos[tone] ? 'Change photo' : 'Choose a photo';
    remove.hidden = !photos[tone];
    dim.show(prefs.dim[tone]);
    dim.input.disabled = !photos[tone];
    about.textContent = photos[tone]
      ? `This photo is for the ${toneName(tone)} tone. It is kept on this device only and dimmed so text stays readable.`
      : `No photo for the ${toneName(tone)} tone yet. Each tone has its own, kept on this device only.`;
    follower.checked = prefs.cursor;
  }

  function choose(kind) {
    say('');
    update({ kind });
    refresh();
    // nothing to show yet: ask for a photo straight away, while the click still counts as yours
    if (kind === 'photo' && !photos[toneNow()]) file.click();
  }

  async function removePhoto() {
    const tone = toneNow();
    try {
      await dropPhoto(tone);
      photos[tone] = false;
      await update({ rev: prefs.rev + 1 });
      say('Photo removed.');
    } catch {
      say('The photo could not be removed.');
    }
    refresh();
  }

  file.addEventListener('change', async () => {
    const picked = file.files?.[0];
    file.value = '';
    if (!picked) return;
    const tone = toneNow();
    say('Preparing your photo.');
    try {
      await importPhoto(picked, tone);
      photos[tone] = true;
      await update({ kind: 'photo', rev: prefs.rev + 1 });
      say('');
    } catch (error) {
      say(error instanceof PhotoError ? error.message : 'The photo could not be kept on this device.');
    }
    refresh();
  });

  live = refresh;
  refresh();
  return h('section', { class: 'look-part backdrop-controls' },
    h('h3', null, 'Background'),
    kinds, strength.field, strengthNote, photoTools, followerField, followerNote, note);
}
