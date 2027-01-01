// The viewer: one dialog that shows an attached file inside the app.
//
// Pictures and videos open in a lightbox, a PDF in the browser's own PDF viewer,
// Word and Excel files and plain text as pages drawn here. Everything a file says
// is placed in the page as text. Nothing from a file is ever parsed as HTML.

import { h, fill, icon, holdPointer } from './dom.js';
import { fileUrl, fileSize, describeFile, extension } from './filetypes.js';

const FETCH_LIMIT = 64 * 1024 * 1024; // the largest Word, Excel or TIFF file that is fetched to be drawn
const TEXT_LIMIT = 1024 * 1024;
const CSV_LIMIT = 8 * 1024 * 1024;
const ROWS_AT_A_TIME = 200;

/** An error whose message is plain words that can be shown to the reader. */
class ShowError extends Error {
  plain = true;
}

const count = (n) => n.toLocaleString('en-US');
const DOT = ' \u00b7 ';

let current = null;

/**
 * Opens a file in the viewer. `group` is the list the arrow keys step through:
 * the pictures and videos of the same message. `opener` is the control that
 * opened it, which gets the focus back when the viewer closes.
 */
export function openViewer(file, { group = [file], opener: from = null } = {}) {
  current?.close();
  // Not every browser gives a clicked button the focus, so the control is named where it is known.
  const opener = from ?? document.activeElement;
  let index = Math.max(0, group.indexOf(file));
  let active = null;
  let abort = null;

  const name = h('h2', { class: 'viewer-name', id: 'viewer-name' });
  const meta = h('p', { class: 'viewer-meta' });
  const badge = h('span', { class: 'viewer-icon' });
  const tools = h('div', { class: 'viewer-tools' });
  const download = h('a', { class: 'icon-btn', title: 'Download' }, icon('download'));
  const tab = h('a', { class: 'icon-btn', target: '_blank', rel: 'noopener noreferrer', title: 'Open in a new tab' }, icon('external'));
  const close = h('button', { class: 'icon-btn', type: 'button', autofocus: true, 'aria-label': 'Close', title: 'Close' }, icon('close'));
  const body = h('div', { class: 'viewer-body' });
  const foot = h('p', { class: 'viewer-foot', hidden: true });
  const before = h('button', { class: 'icon-btn viewer-step back', type: 'button', 'aria-label': 'Previous', title: 'Previous', onclick: () => step(-1) }, icon('back'));
  const after = h('button', { class: 'icon-btn viewer-step forward', type: 'button', 'aria-label': 'Next', title: 'Next', onclick: () => step(1) }, icon('forward'));
  const dialog = h('dialog', { class: 'viewer', 'aria-labelledby': 'viewer-name' },
    h('header', { class: 'viewer-head' },
      badge,
      h('div', { class: 'viewer-title' }, name, meta),
      tools,
      h('div', { class: 'viewer-actions' }, download, tab, close)),
    h('div', { class: 'viewer-main' }, body, before, after),
    foot);
  close.addEventListener('click', () => dialog.close());

  function show(at) {
    abort?.abort();
    active?.destroy?.();
    abort = new AbortController();
    index = at;
    const item = group[index];
    const about = describeFile(item);
    const url = fileUrl(item.token);
    name.textContent = item.name;
    meta.textContent = [about.label, fileSize(item.size), group.length > 1 && `${index + 1} of ${group.length}`].filter(Boolean).join(DOT);
    fill(badge, icon(about.icon));
    download.href = url;
    download.setAttribute('download', item.name);
    download.setAttribute('aria-label', `Download ${item.name}`);
    // Only what the server hands over to be shown opens in a tab; the rest would just download again.
    tab.hidden = !['picture', 'tiff', 'rare', 'video', 'audio', 'pdf'].includes(about.view);
    tab.href = url;
    tab.setAttribute('aria-label', `Open ${item.name} in a new tab`);
    fill(tools);
    fill(body);
    foot.hidden = true;
    dialog.dataset.view = about.view ?? 'none';
    before.hidden = group.length < 2;
    after.hidden = group.length < 2;
    before.disabled = index === 0;
    after.disabled = index === group.length - 1;
    const ctx = {
      file: item, about, url, body, tools, signal: abort.signal,
      note(text) {
        foot.textContent = text;
        foot.hidden = !text;
      },
    };
    const draw = VIEWS[about.view];
    active = draw ? draw(ctx) : fail(ctx, 'This kind of file cannot be shown here.');
  }

  function step(by) {
    const next = index + by;
    if (next < 0 || next >= group.length) return;
    show(next);
  }

  dialog.addEventListener('keydown', (event) => {
    event.stopPropagation(); // the app's own shortcuts stay out of the viewer
    if (active?.key?.(event)) {
      event.preventDefault();
      return;
    }
    if (group.length < 2 || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target.closest('video, audio')) return; // a player uses the arrows itself
    if (event.key === 'ArrowLeft') step(-1);
    else if (event.key === 'ArrowRight') step(1);
    else return;
    event.preventDefault();
  });
  // A click on the dimmed page around the viewer closes it. A drag that began inside
  // (selecting text, moving a picture) and ended out there is not such a click.
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = event.target === dialog;
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && pressedOutside) dialog.close();
    pressedOutside = false;
  });
  dialog.addEventListener('close', () => {
    abort?.abort();
    active?.destroy?.();
    dialog.remove();
    if (current === dialog) current = null;
    if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
  });

  document.body.append(dialog);
  current = dialog;
  show(index);
  dialog.showModal();
  return dialog;
}

// ---------------------------------------------------------------- shared pieces

const toolButton = (name, label, onclick) => h('button', { class: 'icon-btn', type: 'button', 'aria-label': label, title: label, onclick }, icon(name));

/** A line saying what is happening while a file is fetched and read. */
function busy(ctx, text = 'Opening\u2026') {
  fill(ctx.body, h('p', { class: 'viewer-status', role: 'status' }, text));
}

/** What is shown when a file cannot be: why, and the ways that still work. */
function fail(ctx, message) {
  const inline = ['picture', 'tiff', 'rare', 'video', 'audio', 'pdf'].includes(ctx.about.view);
  fill(ctx.tools);
  fill(ctx.body, h('div', { class: 'viewer-fail' },
    h('span', { class: 'viewer-fail-icon' }, icon(ctx.about.icon)),
    h('p', { class: 'viewer-fail-text', role: 'status' }, message),
    h('p', { class: 'viewer-fail-about' }, `${ctx.about.label}${DOT}${fileSize(ctx.file.size)}`),
    h('div', { class: 'viewer-fail-actions' },
      h('a', { class: 'btn primary', href: ctx.url, download: ctx.file.name }, 'Download'),
      inline && h('a', { class: 'btn', href: ctx.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open in a new tab'))));
  return null;
}

/** Runs the slow part of a view. A failure becomes a plain message; a view that was left says nothing. */
function run(ctx, work) {
  work().catch((err) => {
    if (ctx.signal.aborted) return;
    fail(ctx, err && err.plain ? err.message : 'This file could not be shown.');
  });
}

/** Fetches a file's bytes from this server. `first` asks for only that many bytes from the start. */
async function fetchBytes(ctx, { first = 0 } = {}) {
  if (!first && ctx.file.size > FETCH_LIMIT) throw new ShowError(`This file is too large to show here. Files up to ${fileSize(FETCH_LIMIT)} can be shown.`);
  let res;
  try {
    // Part of a file is asked for afresh each time, so a piece is never taken for the whole.
    res = await fetch(ctx.url, { credentials: 'same-origin', signal: ctx.signal, ...(first ? { headers: { Range: `bytes=0-${first - 1}` }, cache: 'no-store' } : {}) });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    throw new ShowError('Could not reach the server.');
  }
  if (!res.ok) throw new ShowError(res.status === 404 ? 'This file is no longer on the server.' : 'The file could not be fetched.');
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { bytes, type: (res.headers.get('content-type') ?? '').split(';')[0].trim(), partial: Boolean(first) && ctx.file.size > bytes.length };
}

// ---------------------------------------------------------------- pictures

/**
 * The lightbox: a picture fitted to the window, zoomed with the wheel, the buttons
 * or the keys, and dragged about when it is larger than the window.
 * A picture is only ever shown through <img> (or, for a TIFF decoded here, a canvas).
 */
function pictureView(ctx) {
  const stage = h('div', { class: 'lightbox' });
  const waiting = h('p', { class: 'viewer-status', role: 'status' }, 'Opening\u2026');
  const vector = ctx.file.type === 'image/svg+xml' || extension(ctx.file.name) === 'svg';
  const view = { el: null, w: 0, h: 0, scale: 1, x: 0, y: 0, fitted: true };
  const level = h('button', { class: 'btn viewer-zoom', type: 'button', title: 'Fit to window', onclick: () => fit() }, '100%');
  const zoomOut = toolButton('zoomOut', 'Zoom out', () => zoomBy(1 / 1.3));
  const zoomIn = toolButton('zoomIn', 'Zoom in', () => zoomBy(1.3));
  fill(ctx.tools, zoomOut, level, zoomIn);
  fill(ctx.body, stage);
  fill(stage, waiting);

  const box = () => stage.getBoundingClientRect();
  const fitScale = () => {
    const { width, height } = box();
    if (!view.w || !view.h || !width || !height) return 1;
    const scale = Math.min(width / view.w, height / view.h);
    return vector ? scale : Math.min(1, scale);
  };
  const most = () => Math.max(8, fitScale() * 4);
  const least = () => Math.min(fitScale(), 1) / 4;

  function place() {
    if (!view.el) return;
    const { width, height } = box();
    const reachX = Math.max(0, (view.w * view.scale - width) / 2);
    const reachY = Math.max(0, (view.h * view.scale - height) / 2);
    view.x = Math.max(-reachX, Math.min(reachX, view.x));
    view.y = Math.max(-reachY, Math.min(reachY, view.y));
    view.el.style.width = `${Math.max(1, view.w * view.scale)}px`;
    view.el.style.height = `${Math.max(1, view.h * view.scale)}px`;
    view.el.style.transform = `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px))`;
    level.textContent = `${Math.round(view.scale * 100)}%`;
    level.setAttribute('aria-label', `Zoom ${Math.round(view.scale * 100)}%. Fit to window`);
    stage.classList.toggle('pannable', reachX > 0 || reachY > 0);
    zoomOut.disabled = view.scale <= least() * 1.001;
    zoomIn.disabled = view.scale >= most() * 0.999;
  }
  function fit() {
    view.scale = fitScale();
    view.x = 0;
    view.y = 0;
    view.fitted = true;
    place();
  }
  /** Zooms to a scale, keeping the point of the picture under (px, py) where it is. Both count from the middle of the stage. */
  function zoomTo(scale, px = 0, py = 0) {
    const next = Math.max(least(), Math.min(most(), scale));
    const ratio = next / view.scale;
    view.x = px - (px - view.x) * ratio;
    view.y = py - (py - view.y) * ratio;
    view.scale = next;
    view.fitted = false;
    place();
  }
  const zoomBy = (factor) => zoomTo(view.scale * factor);
  const fromMiddle = (event) => {
    const { left, top, width, height } = box();
    return [event.clientX - left - width / 2, event.clientY - top - height / 2];
  };

  function ready(el, width, height) {
    view.el = el;
    view.w = width;
    view.h = height;
    el.classList.add('lightbox-picture');
    fill(stage, el);
    fit();
  }

  stage.addEventListener('wheel', (event) => {
    if (!view.el) return;
    event.preventDefault();
    // A pinch on a trackpad arrives as a wheel with the control key held, in small steps.
    const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.012 : event.deltaMode === 1 ? 0.06 : 0.0022));
    zoomTo(view.scale * factor, ...fromMiddle(event));
  }, { passive: false });
  stage.addEventListener('dblclick', (event) => {
    if (!view.el) return;
    if (view.fitted) zoomTo(Math.max(1, fitScale() * 2), ...fromMiddle(event));
    else fit();
  });

  // One finger or the mouse drags; two fingers pinch.
  const held = new Map();
  stage.addEventListener('pointerdown', (event) => {
    if (!view.el || (event.pointerType === 'mouse' && event.button !== 0)) return;
    holdPointer(stage, event.pointerId);
    held.set(event.pointerId, { x: event.clientX, y: event.clientY });
    stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove', (event) => {
    const was = held.get(event.pointerId);
    if (!was) return;
    const now = { x: event.clientX, y: event.clientY };
    held.set(event.pointerId, now);
    if (held.size === 1) {
      view.x += now.x - was.x;
      view.y += now.y - was.y;
      view.fitted = false;
      place();
    } else if (held.size === 2) {
      const other = [...held.entries()].find(([id]) => id !== event.pointerId)[1];
      const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
      const { left, top, width, height } = box();
      if (apart(was, other) > 0) zoomTo(view.scale * (apart(now, other) / apart(was, other)), (now.x + other.x) / 2 - left - width / 2, (now.y + other.y) / 2 - top - height / 2);
    }
  });
  const letGo = (event) => {
    held.delete(event.pointerId);
    if (held.size === 0) stage.classList.remove('dragging');
  };
  stage.addEventListener('pointerup', letGo);
  stage.addEventListener('pointercancel', letGo);

  const resized = new ResizeObserver(() => {
    if (view.fitted) fit();
    else place();
  });
  resized.observe(stage);

  const img = h('img', { alt: ctx.file.name, draggable: 'false', decoding: 'async' });
  img.addEventListener('load', () => {
    // A vector picture that names no size of its own is given a workable one.
    ready(img, img.naturalWidth || 512, img.naturalHeight || 512);
  });
  img.addEventListener('error', () => {
    if (ctx.signal.aborted) return;
    if (ctx.about.view === 'tiff') {
      // This browser does not draw TIFF: read it here instead.
      run(ctx, async () => {
        const { bytes } = await fetchBytes(ctx);
        const { decodeTiff } = await import('./tiff.js');
        const picture = await decodeTiff(bytes);
        if (ctx.signal.aborted) return;
        const canvas = h('canvas', { role: 'img', 'aria-label': ctx.file.name });
        canvas.width = picture.width;
        canvas.height = picture.height;
        canvas.getContext('2d').putImageData(new ImageData(picture.data, picture.width, picture.height), 0, 0);
        ready(canvas, picture.width, picture.height);
      });
    } else if (ctx.about.view === 'rare') {
      fail(ctx, `This browser cannot draw a ${ctx.about.label}.`);
    } else {
      fail(ctx, 'This picture could not be shown.');
    }
  });
  img.src = ctx.url;

  return {
    destroy() {
      resized.disconnect();
      img.removeAttribute('src');
    },
    key(event) {
      if (!view.el || event.altKey || event.ctrlKey || event.metaKey) return false;
      // With Shift held the arrows move a picture that is larger than the window.
      const move = event.shiftKey && stage.classList.contains('pannable') && { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[event.key];
      if (move) {
        view.x += move[0];
        view.y += move[1];
        view.fitted = false;
        place();
      } else if (event.key === '+' || event.key === '=') zoomBy(1.3);
      else if (event.key === '-' || event.key === '_') zoomBy(1 / 1.3);
      else if (event.key === '0') fit();
      else if (event.key === '1') zoomTo(1);
      else return false;
      return true;
    },
  };
}

// ---------------------------------------------------------------- video and sound

function playerView(ctx) {
  const video = ctx.about.view === 'video';
  const player = h(video ? 'video' : 'audio', { class: video ? 'viewer-video' : 'viewer-audio', controls: true, preload: 'metadata', playsinline: true, title: ctx.file.name });
  player.addEventListener('error', () => {
    if (!ctx.signal.aborted) fail(ctx, `This browser cannot play this ${video ? 'video' : 'sound'}.`);
  });
  player.src = ctx.url;
  fill(ctx.body, h('div', { class: 'lightbox player' }, player));
  return {
    destroy() {
      player.pause();
      player.removeAttribute('src');
      player.load();
    },
  };
}

// ---------------------------------------------------------------- PDF

/**
 * A PDF is shown by the browser's own PDF viewer in a frame. The frame is only
 * made once the server has answered that the file is a PDF by its bytes; any
 * other answer, or a browser that does not show PDFs in a page, gets the plain
 * ways to open it instead of an empty box.
 */
function pdfView(ctx) {
  busy(ctx);
  run(ctx, async () => {
    if (navigator.pdfViewerEnabled === false) throw new ShowError('This browser does not show PDF files inside a page.');
    const start = await fetchBytes(ctx, { first: 8 });
    const marked = String.fromCharCode(...start.bytes.subarray(0, 5)) === '%PDF-';
    if (start.type !== 'application/pdf' || !marked) throw new ShowError('This file is not a PDF, so it is not shown here.');
    if (ctx.signal.aborted) return;
    fill(ctx.body, h('iframe', { class: 'viewer-frame', src: ctx.url, title: ctx.file.name, referrerpolicy: 'no-referrer' }));
    ctx.note('Shown by your browser\u2019s PDF viewer. If the page stays empty, open the file in a new tab or download it.');
  });
  return null;
}

// ---------------------------------------------------------------- Word

/** Reads bytes into a data: address, which the page's policy allows for pictures. */
function dataUrl(bytes, type) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([bytes], { type }));
  });
}

/** True for a fill dark enough that text on it has to be light. */
function isDark(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 < 0.45;
}

function runNode(piece) {
  if (piece.br) return h('br');
  if (piece.image) {
    const img = h('img', { class: 'doc-picture', alt: piece.image.alt || 'Picture' });
    if (piece.image.width && piece.image.height) {
      img.width = piece.image.width;
      img.height = piece.image.height;
    }
    dataUrl(piece.image.data, piece.image.mime).then((url) => { img.src = url; }, () => {});
    return img;
  }
  let node = document.createTextNode(piece.text);
  const wrap = (tag) => { node = h(tag, null, node); };
  if (piece.bold) wrap('strong');
  if (piece.italic) wrap('em');
  if (piece.underline) wrap('u');
  if (piece.strike) wrap('s');
  if (piece.sup) wrap('sup');
  if (piece.sub) wrap('sub');
  if (piece.color || piece.highlight || piece.size) {
    wrap('span');
    if (piece.color) node.style.color = piece.color;
    if (piece.highlight) {
      node.style.backgroundColor = piece.highlight;
      if (!piece.color) node.style.color = isDark(piece.highlight) ? '#ffffff' : '#16181a';
    }
    // Small print stays readable: nothing in a document is drawn under 11 pixels.
    if (piece.size) node.style.fontSize = `max(11px, ${piece.size.toFixed(3)}em)`;
  }
  return node;
}

/** The runs of a paragraph as nodes; neighbours that share a link share one <a>. */
function runNodes(runs) {
  const out = [];
  let link = null;
  for (const piece of runs) {
    if (piece.href) {
      if (!link || link.getAttribute('href') !== piece.href) {
        link = h('a', { href: piece.href, target: '_blank', rel: 'noopener noreferrer' });
        out.push(link);
      }
      link.append(runNode(piece));
    } else {
      link = null;
      out.push(runNode(piece));
    }
  }
  return out;
}

const HEADING_TAGS = ['h3', 'h3', 'h4', 'h5', 'h6', 'h6', 'h6'];

function paragraphNode(block, tag = null) {
  const heading = block.heading ?? 0;
  const el = h(tag ?? (heading || block.kind === 'title' ? HEADING_TAGS[heading] : 'p'), null, runNodes(block.runs));
  if (heading) el.classList.add(`doc-h${heading}`);
  if (block.kind) el.classList.add(`doc-${block.kind}`);
  if (block.align) el.classList.add(`doc-${block.align}`);
  if (block.indent) el.style.marginLeft = `${block.indent}em`;
  if (block.runs.length === 0) el.classList.add('doc-empty');
  return el;
}

function tableNode(block) {
  const table = h('table', { class: 'doc-table' });
  if (block.widths.length > 0) {
    table.append(h('colgroup', null, block.widths.map((share) => {
      const col = h('col');
      col.style.width = `${(share * 100).toFixed(2)}%`;
      return col;
    })));
  }
  const body = h('tbody');
  for (const row of block.rows) {
    const tr = h('tr');
    for (const cell of row.cells) {
      const td = h(row.header ? 'th' : 'td', row.header ? { scope: 'col' } : null);
      if (cell.colspan > 1) td.colSpan = cell.colspan;
      if (cell.rowspan > 1) td.rowSpan = cell.rowspan;
      if (cell.fill) {
        td.style.backgroundColor = cell.fill;
        td.style.color = isDark(cell.fill) ? '#ffffff' : '#16181a';
      }
      blocksInto(cell.blocks, td);
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  // A wide table scrolls on its own, so the page keeps its measure.
  return h('div', { class: 'doc-table-box' }, table);
}

/**
 * Draws blocks into an element. Paragraphs that belong to a list are gathered into
 * real lists, nested by their depth, each with the marker Word would show.
 */
function blocksInto(blocks, into) {
  let lists = []; // the open lists, outermost first
  for (const block of blocks) {
    if (block.type === 'p' && block.list) {
      const depth = block.list.level;
      if (lists.length > depth + 1) lists.length = depth + 1;
      if (lists.length === depth + 1 && lists[depth].ordered !== block.list.ordered) lists.length = depth;
      while (lists.length < depth + 1) {
        const ordered = lists.length === depth ? block.list.ordered : false;
        const el = h(ordered ? 'ol' : 'ul', { class: 'doc-list', role: 'list' });
        if (lists.length === 0) into.append(el);
        else {
          const parent = lists[lists.length - 1].el;
          (parent.lastElementChild ?? parent.appendChild(h('li', { class: 'doc-item bare' }))).append(el);
        }
        lists.push({ el, ordered });
      }
      lists[depth].el.append(h('li', { class: 'doc-item' },
        h('span', { class: 'doc-marker' }, block.list.label),
        paragraphNode(block, 'div')));
      continue;
    }
    lists = [];
    if (block.type === 'p') into.append(paragraphNode(block));
    else if (block.type === 'table') into.append(tableNode(block));
    else if (block.type === 'break') into.append(h('div', { class: 'doc-break', role: 'separator', 'aria-label': 'Page break' }, h('span', null, 'Page break')));
    else if (block.type === 'box') {
      const box = h('div', { class: 'doc-box' });
      blocksInto(block.blocks, box);
      into.append(box);
    }
  }
}

function wordView(ctx) {
  busy(ctx);
  run(ctx, async () => {
    const { bytes } = await fetchBytes(ctx);
    const { openDocument } = await import('./office.js');
    const doc = await openDocument(bytes);
    if (ctx.signal.aborted) return;
    const page = h('article', { class: 'doc-page' });
    blocksInto(doc.blocks, page);
    if (doc.notes.length > 0) {
      const notes = h('section', { class: 'doc-notes', 'aria-label': 'Notes' });
      for (const note of doc.notes) {
        const text = h('div', { class: 'doc-note-text' });
        blocksInto(note.blocks, text);
        notes.append(h('div', { class: 'doc-note' }, h('span', { class: 'doc-marker' }, note.label), text));
      }
      page.append(notes);
    }
    if (!page.textContent.trim() && !page.querySelector('img')) page.append(h('p', { class: 'doc-empty-note' }, 'This document has no text.'));
    fill(ctx.body, h('div', { class: 'doc-desk', tabindex: '0', role: 'document', 'aria-label': ctx.file.name }, page));
    if (doc.more) ctx.note('This document is very long. Only its first part is shown.');
  });
  return null;
}

// ---------------------------------------------------------------- sheets

function columnName(index) {
  let text = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) text = String.fromCharCode(65 + ((n - 1) % 26)) + text;
  return text;
}

/** Says what part of a sheet is missing from the grid, or nothing when it is all there. */
function sheetNote(data, limits) {
  if (data.more.cut) return 'This sheet is very large. Only its first part was read, and merged cells are not shown.';
  if (data.more.rows && data.more.cols) return `Showing the first ${count(limits.rows)} rows and ${count(limits.cols)} columns of this sheet.`;
  if (data.more.rows) return `Showing the first ${count(limits.rows)} rows of this sheet.`;
  if (data.more.cols) return `Showing the first ${count(limits.cols)} columns of this sheet.`;
  return '';
}

/**
 * Draws one sheet as a grid with column letters and row numbers that stay in view.
 * Rows are added as the reader scrolls towards them, so a long sheet opens at once.
 */
function drawSheet(data, scroll, bar) {
  const rows = data.rowCount;
  const cols = data.colCount;
  if (rows === 0 || cols === 0) {
    fill(scroll, h('p', { class: 'viewer-status' }, 'This sheet is empty.'));
    fill(bar);
    return { key: () => false };
  }

  // A column is as wide as the sheet says, or else as wide as what its first rows hold.
  const widths = [];
  for (let c = 0; c < cols; c += 1) {
    let width = data.widths[c];
    if (!width) {
      let longest = 3;
      for (let r = 0; r < Math.min(rows, 400); r += 1) {
        const cell = data.rows[r]?.[c];
        if (cell && cell.text.length > longest) longest = cell.text.length;
      }
      width = Math.max(64, Math.min(360, Math.round(longest * 7.6 + 22)));
    }
    widths.push(width);
  }

  // Merged cells: the first one grows, the ones it covers are left out.
  const anchors = new Map();
  const covered = new Map();
  const at = (r, c) => r * 1024 + c;
  for (const merge of data.merges) {
    if (merge.rows * merge.cols > 20000 || covered.size > 200000) continue;
    anchors.set(at(merge.row, merge.col), merge);
    for (let r = merge.row; r < merge.row + merge.rows; r += 1) {
      for (let c = merge.col; c < merge.col + merge.cols; c += 1) if (r !== merge.row || c !== merge.col) covered.set(at(r, c), merge);
    }
  }

  const HEAD_W = 52;
  const table = h('table', { class: 'sheet-grid' });
  const group = h('colgroup');
  const first = h('col');
  first.style.width = `${HEAD_W}px`;
  group.append(first);
  for (const width of widths) {
    const col = h('col');
    col.style.width = `${width}px`;
    group.append(col);
  }
  table.style.width = `${HEAD_W + widths.reduce((sum, w) => sum + w, 0)}px`;
  const head = h('tr', null, h('th', { class: 'sheet-corner' }));
  for (let c = 0; c < cols; c += 1) head.append(h('th', { scope: 'col' }, columnName(c)));
  const body = h('tbody');
  table.append(group, h('thead', null, head), body);

  let drawn = 0;
  function rowNode(r) {
    const tr = h('tr', null, h('th', { scope: 'row' }, String(r + 1)));
    const line = data.rows[r];
    for (let c = 0; c < cols; c += 1) {
      if (covered.has(at(r, c))) continue;
      const td = document.createElement('td');
      td.col = c;
      const cell = line?.[c];
      if (cell) {
        td.textContent = cell.text;
        const align = cell.align ?? (cell.kind === 'number' || cell.kind === 'date' ? 'right' : cell.kind === 'bool' || cell.kind === 'error' ? 'center' : null);
        if (align) td.classList.add(align);
        if (cell.bold) td.classList.add('bold');
      }
      const merge = anchors.get(at(r, c));
      if (merge) {
        td.colSpan = merge.cols;
        td.rowSpan = merge.rows;
        td.classList.add('merged');
      }
      tr.append(td);
    }
    return tr;
  }
  function more(until = drawn + ROWS_AT_A_TIME) {
    const end = Math.min(rows, Math.max(until, drawn + ROWS_AT_A_TIME));
    const piece = document.createDocumentFragment();
    for (let r = drawn; r < end; r += 1) piece.append(rowNode(r));
    body.append(piece);
    drawn = end;
  }
  more();
  fill(scroll, table);
  scroll.scrollTop = 0;
  scroll.scrollLeft = 0;
  scroll.onscroll = () => {
    if (drawn < rows && scroll.scrollTop + scroll.clientHeight > scroll.scrollHeight - 800) more();
  };

  // The picked cell, shown in full above the grid: a cell that is too narrow hides nothing.
  let picked = null;
  let pickedAt = null;
  function pick(r, c) {
    const merge = covered.get(at(r, c));
    const row = merge ? merge.row : r;
    const col = merge ? merge.col : c;
    if (row >= drawn) more(row + 1);
    const td = [...body.rows[row].cells].find((cell) => cell.col === col);
    if (!td) return;
    picked?.classList.remove('picked');
    picked = td;
    pickedAt = { r: row, c: col };
    td.classList.add('picked');
    td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const cell = data.rows[row]?.[col];
    fill(bar,
      h('span', { class: 'sheet-ref' }, `${columnName(col)}${row + 1}`),
      h('span', { class: 'sheet-value' }, cell ? cell.text : ''),
      cell?.formula && h('span', { class: 'sheet-formula', title: 'Formula' }, cell.formula));
  }
  fill(bar, h('span', { class: 'sheet-ref' }, ''), h('span', { class: 'sheet-value sheet-hint' }, 'Pick a cell to read it in full.'));
  body.onclick = (event) => {
    const td = event.target.closest('td');
    if (td && td.col !== undefined) pick(td.parentNode.rowIndex - 1, td.col);
  };

  return {
    key(event) {
      if (event.altKey || event.metaKey) return false;
      const from = pickedAt ?? { r: 0, c: 0 };
      const span = picked ? { rows: picked.rowSpan, cols: picked.colSpan } : { rows: 1, cols: 1 };
      let { r, c } = from;
      if (!pickedAt && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        pick(0, 0);
        return true;
      }
      if (event.key === 'ArrowDown') r += span.rows;
      else if (event.key === 'ArrowUp') r -= 1;
      else if (event.key === 'ArrowRight') c += span.cols;
      else if (event.key === 'ArrowLeft') c -= 1;
      else if (event.key === 'PageDown') r += 20;
      else if (event.key === 'PageUp') r -= 20;
      else if (event.key === 'Home') {
        c = 0;
        if (event.ctrlKey) r = 0;
      } else if (event.key === 'End') {
        c = cols - 1;
        if (event.ctrlKey) r = rows - 1;
      } else return false;
      pick(Math.max(0, Math.min(rows - 1, r)), Math.max(0, Math.min(cols - 1, c)));
      return true;
    },
  };
}

/** The frame around a grid: the line that reads a cell in full, the grid, and the sheet tabs. */
function sheetView(ctx, open) {
  busy(ctx);
  let grid = null;
  let region = null;
  run(ctx, async () => {
    const book = await open();
    if (ctx.signal.aborted) return;
    const bar = h('div', { class: 'sheet-bar', role: 'status' });
    const scroll = h('div', { class: 'sheet-scroll', tabindex: '0', role: 'region' });
    region = scroll;
    const tabs = h('div', { class: 'sheet-tabs', role: 'tablist', 'aria-label': 'Sheets' });
    let shown = -1;
    let turn = 0;

    async function showSheet(index) {
      shown = index;
      turn += 1;
      const mine = turn;
      [...tabs.children].forEach((tab, i) => {
        tab.setAttribute('aria-selected', String(i === index));
        tab.tabIndex = i === index ? 0 : -1;
      });
      scroll.setAttribute('aria-label', book.sheets[index].name ? `Sheet ${book.sheets[index].name}` : 'Table');
      grid = null;
      fill(scroll, h('p', { class: 'viewer-status', role: 'status' }, 'Opening\u2026'));
      try {
        const data = await book.sheet(index);
        if (ctx.signal.aborted || mine !== turn) return;
        grid = drawSheet(data, scroll, bar);
        ctx.note([sheetNote(data, book.limits), book.note].filter(Boolean).join(' '));
      } catch (err) {
        if (ctx.signal.aborted || mine !== turn) return;
        fill(scroll, h('p', { class: 'viewer-status', role: 'status' }, err && err.plain ? err.message : 'This sheet could not be shown.'));
        fill(bar);
        ctx.note('');
      }
    }

    if (book.sheets.length > 1) {
      book.sheets.forEach((sheet, i) => {
        tabs.append(h('button', {
          class: 'sheet-tab', type: 'button', role: 'tab', 'aria-selected': 'false', tabindex: '-1',
          onclick: () => showSheet(i),
        }, sheet.name, sheet.hidden && h('span', { class: 'sheet-tab-note' }, ' (hidden)')));
      });
      tabs.addEventListener('keydown', (event) => {
        const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!by) return;
        event.preventDefault();
        event.stopPropagation();
        const next = (shown + by + book.sheets.length) % book.sheets.length;
        showSheet(next);
        tabs.children[next].focus();
      });
    }
    fill(ctx.body, h('div', { class: 'sheet' }, bar, scroll, book.sheets.length > 1 && tabs));
    await showSheet(0);
  });
  return {
    // The grid answers to the arrow keys while it has the focus.
    key: (event) => Boolean(grid && region && region.contains(event.target) && grid.key(event)),
  };
}

function excelView(ctx) {
  return sheetView(ctx, async () => {
    const { bytes } = await fetchBytes(ctx);
    const { openWorkbook, LIMITS } = await import('./office.js');
    const book = await openWorkbook(bytes);
    return { sheets: book.sheets, sheet: book.sheet, limits: LIMITS, note: '' };
  });
}

function csvView(ctx) {
  return sheetView(ctx, async () => {
    const { bytes, partial } = await fetchBytes(ctx, { first: CSV_LIMIT });
    const { readText, sheetFromText, LIMITS } = await import('./office.js');
    let text = readText(bytes, { cut: partial });
    if (text === null) throw new ShowError('This file does not read as text, so it is not shown here.');
    // A file read only in part ends in the middle of a line: that line is left off.
    if (partial) text = text.slice(0, Math.max(0, text.lastIndexOf('\n')));
    const data = sheetFromText(text, extension(ctx.file.name) === 'tsv' ? { delimiter: '\t' } : {});
    return {
      sheets: [{ name: '', hidden: false }],
      sheet: async () => data,
      limits: LIMITS,
      note: partial ? `Only the first ${fileSize(CSV_LIMIT)} of this file was read.` : '',
    };
  });
}

// ---------------------------------------------------------------- plain text

function textView(ctx) {
  busy(ctx);
  run(ctx, async () => {
    const { bytes, partial } = await fetchBytes(ctx, { first: TEXT_LIMIT });
    const { readText } = await import('./office.js');
    const text = readText(bytes, { cut: partial });
    if (text === null) throw new ShowError('This file does not read as text, so it is not shown here.');
    if (ctx.signal.aborted) return;
    fill(ctx.body, h('pre', { class: ctx.about.prose ? 'text-view prose' : 'text-view', tabindex: '0', 'aria-label': ctx.file.name }, text));
    if (partial) ctx.note(`Showing the first ${fileSize(TEXT_LIMIT)} of this file.`);
  });
  return null;
}

const VIEWS = {
  picture: pictureView,
  tiff: pictureView,
  rare: pictureView,
  video: playerView,
  audio: playerView,
  pdf: pdfView,
  docx: wordView,
  xlsx: excelView,
  csv: csvView,
  text: textView,
};
