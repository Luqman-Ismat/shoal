// Fetching an address that a member typed into a message. The server makes the
// request, so the address must not be able to reach anything the member could
// not reach themself: this machine, the network it sits in, or a cloud
// provider's metadata service.
//
// The rules: http or https only, the standard port only, no name and password
// in the address, and every address the host name resolves to must be a public
// one. The connection then goes to exactly the address that was checked, so a
// name that changes its answer between the check and the request gains
// nothing. Every redirect is checked the same way. Size and time are capped.

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// IPv4 ranges that are not the public internet: this host, private networks,
// carrier NAT, link-local (cloud metadata lives there), documentation, multicast, reserved.
const V4_SPECIAL = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) V4_SPECIAL.addSubnet(address, prefix, 'ipv4');

// IPv6: only global unicast, less the parts of it that tunnel to or stand for something else.
const V6_GLOBAL = new net.BlockList();
V6_GLOBAL.addSubnet('2000::', 3, 'ipv6');
const V6_SPECIAL = new net.BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  V6_SPECIAL.addSubnet(address, prefix, 'ipv6');
}

/** True for an address on the public internet. Anything odd counts as not public. */
export function isPublicAddress(address) {
  try {
    const family = net.isIP(address);
    if (family === 4) return !V4_SPECIAL.check(address, 'ipv4');
    if (family === 6) {
      const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
      if (mapped) return isPublicAddress(mapped[1]);
      return V6_GLOBAL.check(address, 'ipv6') && !V6_SPECIAL.check(address, 'ipv6');
    }
  } catch {
    // fall through
  }
  return false;
}

/** The address as a URL if it is one the server may fetch, or null. */
export function fetchableUrl(raw, base, unsafeLocal = false) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (!unsafeLocal && url.port !== '') return null;
  url.hash = '';
  return url.href.length <= 2000 ? url : null;
}

const bareHost = (url) => url.hostname.replace(/^\[|\]$/g, '');

const within = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), Math.max(0, ms));
  promise.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (err) => { clearTimeout(timer); reject(err); },
  );
});

/** Where to connect for a URL: one address, after checking all of them. */
async function resolveTarget(url, unsafeLocal, deadline) {
  const host = bareHost(url);
  const literal = net.isIP(host);
  const addresses = literal
    ? [{ address: host, family: literal }]
    : await within(dns.lookup(host, { all: true }), deadline - Date.now());
  if (addresses.length === 0) return null;
  if (!unsafeLocal && !addresses.every((entry) => isPublicAddress(entry.address))) return null;
  return addresses.find((entry) => entry.family === 4) ?? addresses[0];
}

/** One request, no redirects followed. Resolves with what came back, or null. */
function requestOnce(url, target, { maxBytes, truncate, accept, accepts, signal, deadline, userAgent }) {
  return new Promise((resolve) => {
    const host = bareHost(url);
    let settled = false;
    let req = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      req?.destroy();
      resolve(value);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), Math.max(0, deadline - Date.now()));
    if (signal?.aborted) {
      finish(null);
      return;
    }
    signal?.addEventListener('abort', onAbort);

    req = (url.protocol === 'https:' ? https : http).request({
      host,
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      headers: {
        Host: url.host,
        'User-Agent': userAgent,
        Accept: accept,
        'Accept-Encoding': 'identity',
        'Accept-Language': 'en;q=0.8, *;q=0.5',
      },
      // Connect to the address that was checked, whatever the name says now.
      lookup: (hostname, options, callback) => (options?.all
        ? callback(null, [{ address: target.address, family: target.family }])
        : callback(null, target.address, target.family)),
    });

    req.on('error', () => finish(null));
    req.on('response', (res) => {
      const status = res.statusCode;
      if (REDIRECTS.has(status)) {
        finish({ status, location: res.headers.location ?? null });
        return;
      }
      const header = String(res.headers['content-type'] ?? '');
      const type = header.split(';')[0].trim().toLowerCase();
      const charset = /charset\s*=\s*"?([\w-]{1,40})/i.exec(header)?.[1] ?? null;
      if (status !== 200 || !accepts(type) || (!truncate && Number(res.headers['content-length']) > maxBytes)) {
        finish(null);
        return;
      }

      let stream = res;
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      else if (encoding !== '' && encoding !== 'identity') {
        finish(null);
        return;
      }

      const chunks = [];
      let size = 0;
      const done = () => finish({ status, type, charset, body: Buffer.concat(chunks) });
      stream.on('data', (chunk) => {
        if (settled) return;
        if (size + chunk.length > maxBytes) {
          if (!truncate) {
            finish(null);
            return;
          }
          chunks.push(chunk.subarray(0, maxBytes - size));
          size = maxBytes;
          done();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      stream.on('end', done);
      // A page that breaks off part way is still worth reading; a picture is not.
      const broken = () => (truncate && size > 0 ? done() : finish(null));
      stream.on('error', broken);
      if (stream !== res) res.on('error', broken);
    });
    req.end();
  });
}

/**
 * Fetches a public address, following a few redirects. Never throws: resolves
 * with { url, type, charset, body } or null.
 *
 * options:
 *   maxBytes     most bytes to read
 *   truncate     true: stop at maxBytes and keep what was read; false: give up on a larger answer
 *   accept       the Accept header
 *   accepts      (contentType) => whether to read the answer at all
 *   timeoutMs    for the whole fetch, redirects included
 *   signal       an AbortSignal that cancels it
 *   unsafeLocal  lets tests reach a server on this machine; never set it in production
 */
export async function safeFetch(rawUrl, options) {
  const { unsafeLocal = false, timeoutMs = 8000 } = options;
  const settings = { ...options, deadline: Date.now() + timeoutMs };
  try {
    let url = fetchableUrl(rawUrl, undefined, unsafeLocal);
    for (let hop = 0; url && hop <= MAX_REDIRECTS; hop += 1) {
      if (settings.signal?.aborted) return null;
      const target = await resolveTarget(url, unsafeLocal, settings.deadline);
      if (!target) return null;
      const res = await requestOnce(url, target, settings);
      if (!res) return null;
      if (res.status === 200) return { url, type: res.type, charset: res.charset, body: res.body };
      url = res.location ? fetchableUrl(res.location, url, unsafeLocal) : null;
    }
  } catch {
    // an address that does not resolve, a timeout: no preview
  }
  return null;
}

// ---------------------------------------------------------------- reading a page

/** Bytes to text, by the charset the server named, or the page itself, or UTF-8. */
export function decodeText(body, charset) {
  const label = charset
    ?? /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]{1,40})/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1]
    ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

const NAMED = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', middot: '\u00b7', bull: '\u2022',
}));

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, code) => {
    if (code[0] !== '#') return NAMED.get(code.toLowerCase()) ?? whole;
    const point = code[1] === 'x' || code[1] === 'X' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '';
  });
}

// Control characters, and the invisible and direction-overriding ones.
const JUNK = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function tidy(text, max) {
  const cleaned = decodeEntities(String(text ?? '')).replace(/\s+/g, ' ').replace(JUNK, '').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}\u2026` : cleaned;
}

/**
 * What a page says about itself: its title, a description, the site's name and
 * a picture. Reads the meta tags by scanning, never by running anything, and in
 * time that grows in a straight line with the page.
 */
export function readPage(html, pageUrl) {
  const meta = new Map();
  const opener = /<meta[\s/]/gi;
  for (let found = opener.exec(html); found; found = opener.exec(html)) {
    const end = html.indexOf('>', found.index);
    if (end === -1) break;
    opener.lastIndex = end + 1;
    if (end - found.index > 4000) continue;
    const tag = html.slice(found.index, end + 1);
    const attrs = new Map();
    for (const attr of tag.matchAll(/([a-zA-Z:_-]{1,40})\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs.set(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').trim().toLowerCase();
    if (key && attrs.has('content') && !meta.has(key)) meta.set(key, attrs.get('content'));
  }

  let titleTag = '';
  const titleOpen = /<title[\s>]/i.exec(html);
  if (titleOpen) {
    const start = html.indexOf('>', titleOpen.index);
    const closer = /<\/title/gi;
    closer.lastIndex = start === -1 ? html.length : start;
    const close = start === -1 ? null : closer.exec(html);
    if (close) titleTag = html.slice(start + 1, close.index);
  }

  const first = (...keys) => keys.map((key) => meta.get(key)).find((value) => value !== undefined && value.trim() !== '') ?? '';
  const title = tidy(first('og:title', 'twitter:title') || titleTag, 200);
  const description = tidy(first('og:description', 'twitter:description', 'description'), 400);
  const site = tidy(first('og:site_name') || pageUrl.hostname.replace(/^www\./, ''), 80);
  const picture = decodeEntities(first('og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src')).trim();
  const side = (key) => {
    const value = Number(meta.get(key));
    return Number.isInteger(value) && value > 0 && value <= 32768 ? value : null;
  };
  if (title === '' && description === '') return null;
  return { title, description, site, image: picture || null, width: side('og:image:width'), height: side('og:image:height') };
}
