// Small DOM helpers shared by the client's modules.
// User-written text is only ever placed in the page as text nodes, never as HTML.

import { SET } from './icons.js';

export const $ = (id) => document.getElementById(id);

/** Builds an element. Children that are strings become text nodes. */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  appendAll(el, children);
  return el;
}

/** Appends children, flattening arrays and skipping null, undefined and false. */
export function appendAll(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Replaces an element's content. Unlike replaceChildren, accepts arrays and false. */
export function fill(el, ...children) {
  el.replaceChildren();
  appendAll(el, children);
}

// Marks the icon set has nothing for, drawn as lines on a 24 unit grid: the pings
// that are put on a shared screen, and a face for the emoji picker.
export const ICONS = {
  pingDanger: 'M12 3 22.5 21h-21zM12 10v5M12 18v.1',
  pingOmw: 'M4 12h15M13 5l7 7-7 7',
  pingAssist: 'M6 22V3M6 4h13l-4 4.5 4 4.5H6',
  pingMissing: 'M7.5 8.5a4.5 4.5 0 1 1 6.5 4c-1.5.8-2 1.5-2 3M12 20v.1',
  pingPush: 'M5 12l7-7 7 7M5 19.5l7-7 7 7',
  pingAllin: 'M4 4l11.5 11.5M13 18l5-5M16.5 16.5L20 20M20 4L8.5 15.5M6 13l5 5M7.5 16.5L4 20',
  pingNeedvision: 'M3 15s3.3-5 9-5 9 5 9 5-3.3 5-9 5-9-5-9-5zM12 13a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM12 2v5M9.5 4.5h5',
  pingEnemyvision: 'M3 15s3.3-5 9-5 9 5 9 5-3.3 5-9 5-9-5-9-5zM12 13a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM12 2v3.4M12 7.6v.1',
  emoji: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14.5c.9 1.2 2.1 1.8 3.5 1.8s2.6-.6 3.5-1.8M9 10h.01M15 10h.01',
};

const NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs) => {
  const el = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
};
let masks = 0;

/**
 * An icon from the set in icons.js, in the colour of whatever holds it. A name the
 * set does not have falls back to the line marks above.
 */
export function icon(name) {
  const def = SET[name];
  if (!def) {
    const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', class: 'ic line' });
    svg.append(svgEl('path', { d: ICONS[name] ?? '' }));
    return svg;
  }
  const [x, y, size] = def.box;
  const svg = svgEl('svg', { viewBox: `${x} ${y} ${size} ${size}`, 'aria-hidden': 'true', class: 'ic', fill: 'none' });
  let host = svg;
  if (def.flip) host = svg.appendChild(svgEl('g', { transform: `translate(${2 * x + size} 0) scale(-1 1)` }));
  if (def.turn) host = svg.appendChild(svgEl('g', { transform: `rotate(${def.turn} ${x + size / 2} ${y + size / 2})` }));
  if (def.slash) {
    // a line across it, with a little room cut round the line so it reads on any ground
    const from = [x + size * 0.14, y + size * 0.14];
    const to = [x + size * 0.86, y + size * 0.86];
    const line = { x1: from[0], y1: from[1], x2: to[0], y2: to[1], 'stroke-linecap': 'round' };
    const id = `ic-cut-${(masks += 1)}`;
    const mask = svgEl('mask', { id, maskUnits: 'userSpaceOnUse', x, y, width: size, height: size });
    mask.append(svgEl('rect', { x, y, width: size, height: size, fill: '#fff' }), svgEl('line', { ...line, stroke: '#000', 'stroke-width': size * 0.17 }));
    svg.append(mask, svgEl('line', { ...line, stroke: 'currentColor', 'stroke-width': size / 20 }));
    host = svg.appendChild(svgEl('g', { mask: `url(#${id})` }));
  }
  for (const [tag, attrs] of def.parts) host.append(svgEl(tag, attrs));
  return svg;
}

/** Keeps a pointer's moves coming to one element until it is let go, wherever it travels. */
export function holdPointer(el, pointerId) {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // a pointer that is already gone: the drag simply ends where it is
  }
}

/**
 * Lets the children of a list be put in a new order by dragging. The caller wires the pointer:
 * `begin(item)` starts a drag and returns `move(position)` and `end()`. Positions run along
 * `axis` in window coordinates. The item being held is never moved in the document, so it keeps
 * the pointer and the focus; its neighbours step around it. `onMove` hears each new order.
 */
export function dragSort(list, { axis = 'y', onMove } = {}) {
  const middle = (el) => {
    const box = el.getBoundingClientRect();
    return axis === 'x' ? box.left + box.width / 2 : box.top + box.height / 2;
  };
  return {
    begin(item) {
      item.classList.add('dragging');
      return {
        move(position) {
          const items = [...list.children];
          const at = items.indexOf(item);
          const before = items[at - 1];
          const after = items[at + 1];
          if (before && position < middle(before)) list.insertBefore(before, item.nextSibling);
          else if (after && position > middle(after)) list.insertBefore(after, item);
          else return;
          onMove?.([...list.children]);
        },
        end() {
          item.classList.remove('dragging');
        },
      };
    },
    /** One step with the keyboard or a button: -1 towards the start, 1 towards the end. */
    step(item, by) {
      const items = [...list.children];
      const other = items[items.indexOf(item) + by];
      if (!other) return false;
      if (by < 0) list.insertBefore(other, item.nextSibling);
      else list.insertBefore(other, item);
      onMove?.([...list.children]);
      return true;
    },
  };
}
