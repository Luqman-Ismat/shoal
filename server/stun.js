// A very small STUN server (RFC 8489, binding requests only). A browser asks it
// "what address do you see me at?" and uses the answer to offer other browsers a
// way to reach it directly. Nothing else is answered, and nothing is relayed.

import dgram from 'node:dgram';

const COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const XOR_MAPPED_ADDRESS = 0x0020;
const PER_SECOND = 30; // answers to one address each second

/** The answer to one packet, or null when it is not a binding request. */
export function bindingResponse(message, address, port) {
  if (!Buffer.isBuffer(message) || message.length < 20 || message.length > 1280) return null;
  if ((message[0] & 0xc0) !== 0) return null; // the first two bits of a STUN message are zero
  if (message.readUInt16BE(0) !== BINDING_REQUEST) return null;
  if (message.readUInt32BE(4) !== COOKIE) return null;
  const length = message.readUInt16BE(2);
  if (length % 4 !== 0 || length !== message.length - 20) return null;

  const key = Buffer.concat([message.subarray(4, 8), message.subarray(8, 20)]); // cookie, then the transaction id
  let bytes;
  if (address.includes(':')) {
    bytes = ip6Bytes(address);
    if (!bytes) return null;
  } else {
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    bytes = Buffer.from(parts);
  }
  const value = Buffer.alloc(4 + bytes.length);
  value[1] = bytes.length === 4 ? 0x01 : 0x02;
  value.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  for (let i = 0; i < bytes.length; i += 1) value[4 + i] = bytes[i] ^ key[i];

  const out = Buffer.alloc(20 + 4 + value.length);
  out.writeUInt16BE(BINDING_SUCCESS, 0);
  out.writeUInt16BE(4 + value.length, 2);
  message.copy(out, 4, 4, 20); // the cookie and the transaction id, as sent
  out.writeUInt16BE(XOR_MAPPED_ADDRESS, 20);
  out.writeUInt16BE(value.length, 22);
  value.copy(out, 24);
  return out;
}

function ip6Bytes(address) {
  const plain = address.split('%')[0];
  const mapped = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(plain);
  const text = mapped
    ? `${mapped[1]}${((Number(mapped[2]) << 8) | Number(mapped[3])).toString(16)}:${((Number(mapped[4]) << 8) | Number(mapped[5])).toString(16)}`
    : plain;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const gap = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (gap < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(gap).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  const out = Buffer.alloc(16);
  groups.forEach((group, index) => out.writeUInt16BE(parseInt(group, 16), index * 2));
  return out;
}

/**
 * Starts answering binding requests. Resolves with { port, close }, or with
 * null when the port cannot be used: voice then works without it wherever
 * browsers can already reach each other.
 */
export function startStun({ port, host = '0.0.0.0', log = console, allow = null }) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: host.includes(':') ? 'udp6' : 'udp4', reuseAddr: false });
    const seen = new Map();
    const tick = setInterval(() => seen.clear(), 1000);
    tick.unref();
    let settled = false;
    socket.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearInterval(tick);
      try { socket.close(); } catch { /* never opened */ }
      log.error(`The built in STUN server could not use UDP port ${port} (${err.code ?? err.message}). Voice still works on one network; across networks, free the port or set ICE_SERVERS.`);
      resolve(null);
    });
    socket.on('message', (message, from) => {
      if (allow && !allow(from.address)) return; // not someone who may connect: no answer at all
      const count = (seen.get(from.address) ?? 0) + 1;
      if (count > PER_SECOND || seen.size > 20000) return;
      seen.set(from.address, count);
      const answer = bindingResponse(message, from.address, from.port);
      if (answer) socket.send(answer, from.port, from.address);
    });
    socket.bind(port, host, () => {
      settled = true;
      socket.unref();
      resolve({
        port: socket.address().port,
        close: () => new Promise((done) => {
          clearInterval(tick);
          socket.close(done);
        }),
      });
    });
  });
}
