// Sizing sections and the pointer: the parts that can be checked without a browser.
// How two neighbours trade width at a splitter, what the follower says it is over, and that the
// files the page needs for both are sent and stay inside the content security policy.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';
import { trade } from '../public/resize.js';
import { kindOf } from '../public/backdrop.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const read = (name) => fs.readFileSync(path.join(PUBLIC, name), 'utf8');

describe('a splitter between two sections', () => {
  const list = { width: 264, min: 200, max: 560 };
  const pane = { width: 900, min: 280, max: Infinity };

  test('moves the line and keeps the width the two hold together', () => {
    assert.deepEqual(trade(list, pane, 60), { a: 324, b: 840 });
    assert.deepEqual(trade(list, pane, -40), { a: 224, b: 940 });
    for (const dx of [-900, -1, 0, 1, 37.5, 900]) {
      const next = trade(list, pane, dx);
      assert.equal(next.a + next.b, list.width + pane.width);
    }
  });

  test('stops at the limits of either neighbour', () => {
    assert.deepEqual(trade(list, pane, -500), { a: 200, b: 964 }, 'the list is never narrower than its least');
    assert.deepEqual(trade(list, pane, 5000), { a: 560, b: 604 }, 'nor wider than its most');
    const tight = { width: 300, min: 280, max: Infinity };
    assert.deepEqual(trade(list, tight, 200), { a: 284, b: 280 }, 'the other side keeps its least');
  });

  test('leaves both alone when there is no room to move', () => {
    assert.deepEqual(trade({ width: 150, min: 200, max: 560 }, { width: 100, min: 280, max: Infinity }, 30), { a: 150, b: 100 });
  });
});

describe('what the follower says the pointer is over', () => {
  // an element is anything with closest(); the stand-in answers by how each of the four selectors begins
  const STARTS = { off: ':disabled', size: '.splitter', text: 'textarea', press: 'a[href]' };
  const over = (...kinds) => ({ closest: (selector) => (kinds.some((kind) => selector.startsWith(STARTS[kind])) ? {} : null) });

  test('nothing in particular is a point', () => {
    assert.equal(kindOf(null), 'point');
    assert.equal(kindOf({}), 'point');
    assert.equal(kindOf(over()), 'point');
  });

  test('a button or a link is something to press', () => {
    assert.equal(kindOf(over('press')), 'press');
  });

  test('a field to type in is text, and wins over its label', () => {
    assert.equal(kindOf(over('text', 'press')), 'text');
  });

  test('an edge that drags is a size, and wins over being focusable', () => {
    assert.equal(kindOf(over('size', 'press')), 'size');
  });

  test('a control that is off is a point again', () => {
    assert.equal(kindOf(over('off', 'press')), 'point');
  });
});

describe('the files for sizing, the pointer and the pop-ups', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(() => server.close());

  test('resize.js is sent as a script', async () => {
    const res = await fetch(`${server.base}/resize.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
  });

  test('the system pointer is hidden only while the follower stands in for it', () => {
    const css = read('backdrop.css');
    assert.match(css, /html\.own-cursor, html\.own-cursor \* \{ cursor: none !important; \}/);
    const js = read('backdrop.js');
    assert.match(js, /ownPointer\(false\)/, 'and it is given back');
    assert.ok(js.indexOf('if (still())') < js.indexOf('ownPointer(true)'), 'less motion is asked about before the pointer is taken');
  });

  test('every pop-up draws from the same surface, corner and shadow', () => {
    const css = read('style.css');
    for (const token of ['--pop-bg', '--pop-r', '--pop-shadow', '--pop-veil']) assert.match(css, new RegExp(`${token}:`), token);
    const viewer = read('viewer.css');
    assert.match(viewer, /background: var\(--pop-bg\)/);
    assert.match(viewer, /box-shadow: var\(--pop-shadow\)/);
    assert.match(viewer, /border-radius: var\(--pop-r\)/);
  });

  test('status marks move, and stop moving when less motion is asked for', () => {
    const css = read('style.css');
    for (const name of ['status-here', 'status-away', 'status-busy', 'status-hidden']) {
      assert.match(css, new RegExp(`@keyframes ${name}`), name);
    }
    const at = css.indexOf('@keyframes status-here');
    const media = css.lastIndexOf('@media (prefers-reduced-motion: no-preference)', at);
    assert.ok(media > 0 && !css.slice(media, at).includes('\n}\n'), 'the keyframes are inside the block for people who want motion');
    assert.match(css, /:root\[data-motion="reduced"\] \*[^{]*\{\s*transition: none !important;\s*animation: none !important;/);
  });

  test('nothing new is written with a long dash or styled inline', () => {
    for (const name of ['resize.js', 'dock.js']) {
      const text = read(name);
      assert.ok(!/[\u2013\u2014]/.test(text), `${name} has a long dash`);
      assert.ok(!/style\s*=\s*["']/.test(text), `${name} writes a style attribute`);
    }
  });
});
