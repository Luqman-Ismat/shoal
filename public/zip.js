// Reading a zip file by hand, for the Word and Excel viewers.
//
// An uploaded file is not trusted. Nothing here believes the sizes a zip claims:
// the list of parts is capped, each part is unpacked only when asked for, and
// unpacking stops the moment a part, or all parts together, grow past their limit.

/** An error whose message is plain words that can be shown to the reader. */
export class ReadError extends Error {
  plain = true;
}

export const ZIP_LIMITS = {
  entries: 5000,                 // parts listed in the zip
  part: 32 * 1024 * 1024,        // unpacked size of one part, unless the caller asks for less
  total: 160 * 1024 * 1024,      // unpacked size of everything read from one zip
};

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const utf8 = new TextDecoder('utf-8');

/** Unpacks raw deflate data, stopping once more than `max` bytes have come out. */
async function inflate(data, max, partial) {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks = [];
  let size = 0;
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > max) {
        cut = true;
        if (partial) chunks.push(value.subarray(0, max - size));
        size = max;
        break;
      }
      chunks.push(value);
      size += value.length;
    }
  } catch {
    throw new ReadError('This file is damaged and could not be read.');
  } finally {
    reader.cancel().catch(() => {});
  }
  if (cut && !partial) throw new ReadError('A part of this file is too large to show here.');
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return { bytes: out, cut };
}

/**
 * Opens a zip held in memory. Returns the names of its parts and a way to read one.
 * Part names are matched without regard to case, as Office does.
 */
export function openZip(input, limits = {}) {
  const max = { ...ZIP_LIMITS, ...limits };
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const notZip = () => new ReadError('This file is not a zip, so it cannot be a Word or Excel file.');
  if (bytes.length < 22 || view.getUint32(0, true) !== LOCAL) throw notZip();

  // The list of parts sits at the end, after a short record that says where it starts.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1) {
    if (view.getUint32(at, true) === EOCD) {
      end = at;
      break;
    }
  }
  if (end === -1) throw notZip();
  const count = view.getUint16(end + 10, true);
  const listSize = view.getUint32(end + 12, true);
  const listStart = view.getUint32(end + 16, true);
  if (count === 0xffff || listStart === 0xffffffff || listSize === 0xffffffff) throw new ReadError('This file is too large to show here.');
  if (count > max.entries) throw new ReadError('This file has too many parts to show here.');
  if (listStart + listSize > bytes.length) throw new ReadError('This file is damaged and could not be read.');

  const entries = new Map();
  let at = listStart;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL) throw new ReadError('This file is damaged and could not be read.');
    const nameLength = view.getUint16(at + 28, true);
    const name = utf8.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const entry = {
      name,
      flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true),
      packed: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
    };
    // The first part of a name wins: a second part with the same name is never read.
    const key = name.toLowerCase();
    if (!entries.has(key)) entries.set(key, entry);
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }

  let spent = 0;

  /**
   * Unpacks one part. `max` caps its size. With `partial`, a part that is too large is
   * returned cut short (`cut` is true) instead of being refused.
   */
  async function read(name, { max: most = max.part, partial = false } = {}) {
    const entry = entries.get(String(name).toLowerCase());
    if (!entry) return null;
    if (entry.flags & 1) throw new ReadError('This file is locked with a password, so it cannot be shown here.');
    if (entry.packed === 0xffffffff || entry.size === 0xffffffff) throw new ReadError('This file is too large to show here.');
    const head = entry.offset;
    if (head + 30 > bytes.length || view.getUint32(head, true) !== LOCAL) throw new ReadError('This file is damaged and could not be read.');
    const start = head + 30 + view.getUint16(head + 26, true) + view.getUint16(head + 28, true);
    if (start + entry.packed > bytes.length) throw new ReadError('This file is damaged and could not be read.');
    const packed = bytes.subarray(start, start + entry.packed);
    const room = Math.min(most, max.total - spent);
    if (room <= 0) throw new ReadError('This file is too large to show here.');

    let result;
    if (entry.method === 0) {
      if (packed.length > room && !partial) throw new ReadError('A part of this file is too large to show here.');
      result = { bytes: packed.subarray(0, room), cut: packed.length > room };
    } else if (entry.method === 8) {
      result = await inflate(packed, room, partial);
    } else {
      throw new ReadError('This file is packed in a way that cannot be read here.');
    }
    spent += result.bytes.length;
    return result;
  }

  /** A part as text, or null when the zip has no such part. */
  async function text(name, options) {
    const part = await read(name, options);
    return part && { text: decodeText(part.bytes), cut: part.cut };
  }

  return {
    names: [...entries.values()].map((entry) => entry.name),
    has: (name) => entries.has(String(name).toLowerCase()),
    read,
    text,
  };
}

/** Bytes as text: UTF-8 unless a byte order mark says UTF-16. */
export function decodeText(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return utf8.decode(bytes);
}

/**
 * Where a relationship points, worked out from the part that holds it. Returns null
 * for anything that would leave the package.
 */
export function resolvePart(from, target) {
  const parts = target.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const piece of target.split('/')) {
    if (piece === '' || piece === '.') continue;
    if (piece === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(piece);
  }
  return parts.join('/');
}

/** The part that lists the relationships of another part. */
export function relsPath(part) {
  const at = part.lastIndexOf('/');
  return `${part.slice(0, at + 1)}_rels/${part.slice(at + 1)}.rels`;
}
