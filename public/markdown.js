// Message text to DOM nodes. Text only ever becomes text nodes: nothing a
// person writes is parsed as HTML.
//
// Inline: `code`, links, **bold**, *italic*, __underline__, ~~strike~~,
// ||spoiler||, @mentions and :custom_emoji:. Blocks: ``` fences, > quotes, # headings, lists.

import { h } from './dom.js';

const MENTION = /(?<![\p{L}\p{N}_.@/])@([a-z0-9_.]{2,32})/iu;

function spoiler(children) {
  const el = h('span', { class: 'spoiler', role: 'button', tabindex: '0', 'aria-label': 'Hidden text. Activate to show.' }, children);
  const show = () => {
    el.classList.add('shown');
    el.removeAttribute('role');
    el.removeAttribute('tabindex');
    el.removeAttribute('aria-label');
  };
  el.addEventListener('click', show);
  el.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      show();
    }
  });
  return el;
}

/** "@ben." at the end of a sentence still means ben: try the name, then without trailing dots. */
function mention(name, ctx) {
  const whole = ctx.mention?.(name.toLowerCase());
  if (whole) return whole;
  const trimmed = name.replace(/\.+$/, '');
  const node = trimmed !== name && trimmed.length >= 2 ? ctx.mention?.(trimmed.toLowerCase()) : null;
  return node ? [node, name.slice(trimmed.length)] : null;
}

const INLINE_RULES = [
  { pattern: /`([^`\n]+)`/, build: (m) => h('code', null, m[1]) },
  {
    pattern: /https?:\/\/[^\s<>]*[^\s<>.,;:!?)\]}'"]/,
    build: (m) => h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]),
  },
  { pattern: /\|\|([^|\n]+)\|\|/, build: (m, ctx) => spoiler(inline(m[1], ctx)) },
  { pattern: /\*\*([^*\n]+)\*\*/, build: (m, ctx) => h('strong', null, inline(m[1], ctx)) },
  { pattern: /__([^_\n]+)__/, build: (m, ctx) => h('u', null, inline(m[1], ctx)) },
  { pattern: /\*([^*\s][^*\n]*)\*/, build: (m, ctx) => h('em', null, inline(m[1], ctx)) },
  { pattern: /~~([^~\n]+)~~/, build: (m, ctx) => h('s', null, inline(m[1], ctx)) },
  { pattern: MENTION, build: (m, ctx) => mention(m[1], ctx) },
  // A custom emoji, when the message carries one by that name. Otherwise the text stays as written.
  { pattern: /:([a-z][a-z0-9_]{1,31}):/, build: (m, ctx) => ctx.emoji?.(m[1]) ?? null },
];

/** Turns one run of text into nodes. A rule that declines leaves its text as it was. */
export function inline(text, ctx = {}) {
  const nodes = [];
  let rest = text;
  let from = 0;
  while (from < rest.length) {
    let best = null;
    for (const rule of INLINE_RULES) {
      const pattern = new RegExp(rule.pattern.source, `${rule.pattern.flags.replace('g', '')}g`);
      pattern.lastIndex = from;
      const match = pattern.exec(rest);
      if (match && (!best || match.index < best.match.index)) best = { rule, match };
    }
    if (!best) break;
    const built = best.rule.build(best.match, ctx);
    const end = best.match.index + best.match[0].length;
    if (built === null) {
      from = end; // not a real mention: keep it as text and look further on
      continue;
    }
    if (best.match.index > 0) nodes.push(rest.slice(0, best.match.index));
    nodes.push(built);
    rest = rest.slice(end);
    from = 0;
  }
  if (rest) nodes.push(rest);
  return nodes;
}

/** Lines outside code fences: quotes, headings and lists, with plain text between them. */
function blocks(text, ctx) {
  const out = [];
  const lines = text.split('\n');
  let plain = [];
  const flush = () => {
    if (plain.length) out.push(inline(plain.join('\n'), ctx));
    plain = [];
  };
  /** Collects the run of lines that match, with the marker removed. */
  const run = (start, marker) => {
    const items = [];
    let i = start;
    for (; i < lines.length && marker.test(lines[i]); i += 1) items.push(lines[i].replace(marker, ''));
    return { items, next: i };
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = /^(#{1,3}) +(\S.*)$/.exec(line);
    if (heading) {
      flush();
      out.push(h(`h${heading[1].length + 2}`, { class: 'md-h' }, inline(heading[2], ctx)));
    } else if (line.startsWith('>')) {
      flush();
      const { items, next } = run(i, /^> ?/);
      out.push(h('blockquote', null, inline(items.join('\n'), ctx)));
      i = next - 1;
    } else if (/^[-*] +\S/.test(line)) {
      flush();
      const { items, next } = run(i, /^[-*] +(?=\S)/);
      out.push(h('ul', null, items.map((item) => h('li', null, inline(item, ctx)))));
      i = next - 1;
    } else if (/^\d{1,3}\. +\S/.test(line)) {
      flush();
      const { items, next } = run(i, /^\d{1,3}\. +(?=\S)/);
      out.push(h('ol', { start: String(Number.parseInt(line, 10)) }, items.map((item) => h('li', null, inline(item, ctx)))));
      i = next - 1;
    } else {
      plain.push(line);
    }
  }
  flush();
  return out;
}

/**
 * Message text to nodes. `ctx.mention(name)` and `ctx.emoji(name)` return the
 * node for a name they know, or null to leave the text as written.
 */
export function format(body, ctx = {}) {
  const nodes = [];
  const parts = body.split(/```/);
  // An odd-numbered part is inside a fence, as long as the fence was closed.
  const isFenced = (index) => index % 2 === 1 && index < parts.length - 1;
  parts.forEach((part, index) => {
    if (isFenced(index)) {
      nodes.push(h('pre', null, h('code', null, part.replace(/^\n|\n$/g, ''))));
      return;
    }
    let text = index % 2 === 1 ? `\`\`\`${part}` : part;
    // The block already breaks the line, so drop the newline next to it.
    if (index > 0 && isFenced(index - 1)) text = text.replace(/^\n/, '');
    if (isFenced(index + 1)) text = text.replace(/\n$/, '');
    if (text) nodes.push(blocks(text, ctx));
  });
  return nodes;
}

const ONLY_EMOJI = /^(?:\p{Extended_Pictographic}(?:\u200d\p{Extended_Pictographic}|\ufe0f|[\u{1F3FB}-\u{1F3FF}])*\s*){1,6}$/u;

/** True for a message that is nothing but a few emoji, custom ones included, which is shown larger. */
export function isOnlyEmoji(body, custom = {}) {
  const plain = body.replace(/:([a-z][a-z0-9_]{1,31}):/g, (whole, name) => (Object.hasOwn(custom ?? {}, name) ? '\u{1F642}' : whole));
  return ONLY_EMOJI.test(plain);
}

/** One line of plain text for a preview: no marks, and hidden text stays hidden. */
export function excerpt(body) {
  return body
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\|\|[^|\n]+\|\|/g, '[hidden]')
    .replace(/^(?:> ?|#{1,3} +|[-*] +)/gm, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
