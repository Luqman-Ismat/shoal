// Network addresses: reading them, and deciding who may connect.
//
// Nothing here touches the network or the machine. Every address is turned
// into the same sixteen bytes, an IPv4 address as its IPv4-mapped IPv6 form
// (::ffff:a.b.c.d), so one rule about an IPv4 range also holds for a client
// that arrives as its mapped IPv6 address.

const V4_PREFIX = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];

function v4Bytes(text) {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return null;
  return parts.map(Number);
}

/**
 * An address as sixteen bytes, or null when the text is not an address. Takes IPv4, IPv6 in
 * any of its spellings, IPv6 with a zone ("fe80::1%en0") and IPv6 in brackets.
 */
export function addressBytes(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100) return null;
  let text = value.trim();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (!text.includes(':')) {
    const v4 = v4Bytes(text);
    return v4 ? Uint8Array.from([...V4_PREFIX, ...v4]) : null;
  }
  const zone = text.indexOf('%');
  if (zone === 0) return null;
  if (zone > 0) text = text.slice(0, zone);
  // The last part may be written as an IPv4 address: ::ffff:192.168.1.5
  let tail = [];
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const v4 = v4Bytes(text.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    // what is left ends in the colon that stood before it, or in the "::" that stands for empty groups
    text = text.slice(0, lastColon + 1);
    if (!text.endsWith('::')) text = text.slice(0, -1);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (part) => (part === '' ? [] : part.split(':'));
  const head = groupsOf(halves[0]);
  const rest = halves.length === 2 ? groupsOf(halves[1]) : [];
  const written = [...head, ...rest];
  if (written.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  const wanted = 8 - tail.length;
  const gap = wanted - written.length;
  if (halves.length === 2 ? gap < 1 : gap !== 0) return null;
  const groups = [...head.map((g) => parseInt(g, 16)), ...Array(halves.length === 2 ? gap : 0).fill(0), ...rest.map((g) => parseInt(g, 16)), ...tail];
  const out = new Uint8Array(16);
  groups.forEach((group, index) => {
    out[index * 2] = group >> 8;
    out[index * 2 + 1] = group & 0xff;
  });
  return out;
}

const isMapped = (bytes) => V4_PREFIX.every((byte, index) => bytes[index] === byte);

/** An address written the usual way: 192.168.1.5, or fd7a:115c:a1e0::1. Null when it is not an address. */
export function addressText(value) {
  const bytes = value instanceof Uint8Array ? value : addressBytes(value);
  if (!bytes) return null;
  if (isMapped(bytes)) return [...bytes.subarray(12)].join('.');
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  // the longest run of two or more empty groups is written as ::
  let best = { at: -1, length: 0 };
  for (let i = 0; i < 8; i += 1) {
    let length = 0;
    while (i + length < 8 && groups[i + length] === 0) length += 1;
    if (length > best.length) best = { at: i, length };
    i += length;
  }
  const hex = (list) => list.map((group) => group.toString(16)).join(':');
  if (best.length < 2) return hex(groups);
  return `${hex(groups.slice(0, best.at))}::${hex(groups.slice(best.at + best.length))}`;
}

function inside(bytes, rule) {
  const whole = rule.bits >> 3;
  for (let i = 0; i < whole; i += 1) if (bytes[i] !== rule.bytes[i]) return false;
  const left = rule.bits & 7;
  if (left === 0) return true;
  const mask = (0xff << (8 - left)) & 0xff;
  return (bytes[whole] & mask) === (rule.bytes[whole] & mask);
}

/** One range: "192.168.1.0/24", "fd00::/8", or a single address. Throws on anything else. */
function range(text) {
  const slash = text.indexOf('/');
  const address = slash < 0 ? text : text.slice(0, slash);
  const bytes = addressBytes(address);
  if (!bytes || address.includes('%')) throw new Error(`"${text}" is not an address or a range of addresses.`);
  const v4 = !address.includes(':');
  const most = v4 ? 32 : 128;
  let length = most;
  if (slash >= 0) {
    const written = text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(written) || Number(written) > most) {
      throw new Error(`"${text}" has a bad length after the slash. It must be a whole number from 0 to ${most}.`);
    }
    length = Number(written);
  }
  const bits = v4 ? 96 + length : length;
  // what lies past the length does not count: 192.168.1.7/24 means 192.168.1.0/24
  const kept = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    const from = i * 8;
    kept[i] = from + 8 <= bits ? bytes[i] : from >= bits ? 0 : bytes[i] & ((0xff << (8 - (bits - from))) & 0xff);
  }
  const written = !v4 && isMapped(kept) ? `::ffff:${addressText(kept)}` : addressText(kept);
  return { bytes: kept, bits, text: `${written}/${length}` };
}

const ranges = (...list) => list.map(range);
const LOOPBACK = ranges('127.0.0.0/8', '::1/128');
const TAILNET = ranges('100.64.0.0/10', 'fd7a:115c:a1e0::/48');
const LINK_LOCAL = ranges('169.254.0.0/16', 'fe80::/10');
const PRIVATE = ranges('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7');

/** The words ALLOW_FROM understands, and the ranges each one stands for. */
export const WORDS = {
  local: LOOPBACK,
  lan: [...LOOPBACK, ...PRIVATE, ...LINK_LOCAL],
  tailnet: [...LOOPBACK, ...TAILNET],
};
const PLACES = { lan: 'your local network', tailnet: 'your tailnet' };
const ANYONE = 'anyone who can reach it';

/** A setting in plain words: "this machine and your local network". */
function inWords(names) {
  const words = names.filter((name) => Object.hasOwn(WORDS, name));
  const places = [
    ...(words.length ? ['this machine'] : []),
    ...words.filter((name) => PLACES[name]).map((name) => PLACES[name]),
    ...names.filter((name) => !Object.hasOwn(WORDS, name)),
  ];
  return places.length === 1 ? `${places[0]} only` : `${places.slice(0, -1).join(', ')} and ${places.at(-1)}`;
}

/**
 * Reads an ALLOW_FROM setting: `local`, `lan`, `tailnet`, `any`, or a comma list of those words
 * and of ranges such as 192.168.1.0/24. Nothing set means `any`. Returns
 * { any, rules, text, said }: `text` is the setting tidied up, `said` is it in plain words.
 * Throws an Error whose message says what is wrong.
 */
export function parseAllowFrom(setting) {
  if (setting === undefined || setting === null) return { any: true, rules: [], text: 'any', said: ANYONE };
  if (typeof setting !== 'string') throw new Error('ALLOW_FROM must be text: local, lan, tailnet, any, or a list of address ranges such as 192.168.1.0/24.');
  const parts = setting.split(',').map((part) => part.trim());
  if (parts.every((part) => part === '')) {
    throw new Error('ALLOW_FROM is empty. Use local, lan, tailnet, any, or a list of address ranges such as 192.168.1.0/24.');
  }
  if (parts.includes('')) throw new Error(`ALLOW_FROM has an empty entry in "${setting}". Remove the extra comma.`);
  if (parts.length > 64) throw new Error('ALLOW_FROM has more than 64 entries.');
  const rules = [];
  const names = [];
  let any = false;
  for (const part of parts) {
    const word = part.toLowerCase();
    if (word === 'any') any = true;
    else if (Object.hasOwn(WORDS, word)) rules.push(...WORDS[word]);
    else {
      try {
        const one = range(part);
        rules.push(one);
        names.push(one.text);
        continue;
      } catch (err) {
        throw new Error(`ALLOW_FROM: ${err.message} Use local, lan, tailnet, any, or ranges such as 192.168.1.0/24 or fd00::/8, with commas between them.`);
      }
    }
    names.push(word);
  }
  const unique = [...new Set(names)];
  return { any, rules: any ? [] : rules, text: any ? 'any' : unique.join(','), said: any ? ANYONE : inWords(unique) };
}

/** Whether an address may connect under a setting read by parseAllowFrom. Text that is not an address may not. */
export function allows(allowFrom, address) {
  if (allowFrom.any) return true;
  const bytes = addressBytes(address);
  return bytes !== null && allowFrom.rules.some((rule) => inside(bytes, rule));
}

/** True when the setting lets in nothing but this machine. */
export const onlyLocal = (allowFrom) => !allowFrom.any
  && allowFrom.rules.every((rule) => LOOPBACK.some((loop) => rule.bits >= loop.bits && inside(rule.bytes, loop)));

const within = (list) => (address) => {
  const bytes = addressBytes(address);
  return bytes !== null && list.some((rule) => inside(bytes, rule));
};
export const isLoopback = within(LOOPBACK);
export const isTailnet = within(TAILNET);
export const isLinkLocal = within(LINK_LOCAL);
const isPrivate = within(PRIVATE);

/** What sort of address this is: 'loopback', 'tailnet', 'lan', 'public', or null when it is not an address. */
export function addressKind(address) {
  if (addressBytes(address) === null) return null;
  if (isLoopback(address)) return 'loopback';
  if (isTailnet(address)) return 'tailnet';
  if (isPrivate(address) || isLinkLocal(address)) return 'lan';
  return 'public';
}

/**
 * This machine's own addresses, from os.networkInterfaces(), without loopback and without
 * link-local IPv6 (which cannot be typed into a browser without naming the interface):
 * [{ address, family: 4 | 6, kind, name }], IPv4 first.
 */
export function ownAddresses(interfaces = {}) {
  const found = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const entry of list ?? []) {
      const kind = addressKind(entry.address);
      if (!kind || kind === 'loopback' || entry.internal) continue;
      const family = entry.family === 'IPv6' || entry.family === 6 ? 6 : 4;
      if (family === 6 && isLinkLocal(entry.address)) continue;
      found.push({ address: addressText(entry.address), family, kind, name });
    }
  }
  return found.sort((a, b) => a.family - b.family);
}

/**
 * This machine's Tailscale address, or null when it has none. Tailscale gives a machine one
 * address in 100.64.0.0/10 and one in fd7a:115c:a1e0::/48. Some internet providers also hand
 * out 100.64.0.0/10, so an interface that carries both, or that is named after Tailscale, is
 * believed first.
 */
export function tailscaleAddress(interfaces = {}) {
  const mine = ownAddresses(interfaces).filter((entry) => entry.kind === 'tailnet');
  if (mine.length === 0) return null;
  const sure = (entry) => /tailscale/i.test(entry.name) || mine.some((other) => other.name === entry.name && other.family !== entry.family);
  return (mine.find((entry) => entry.family === 4 && sure(entry))
    ?? mine.find((entry) => entry.family === 6 && sure(entry))
    ?? mine.find((entry) => entry.family === 4)
    ?? mine[0]).address;
}
