import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { HttpError } from './http.js';

// How much of a file is read to tell what it is. Enough for the start tag of an SVG.
const HEAD_BYTES = 4096;

const UNKNOWN = 'application/octet-stream';

const ascii = (buf, start, text) => buf.length >= start + text.length && buf.toString('latin1', start, start + text.length) === text;

/**
 * True for a standalone SVG picture: after the XML prolog its root is <svg> in the SVG
 * namespace. Without that namespace no browser draws it, so it is not a picture.
 */
function isSvg(head) {
  let text = head.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let at = 0;
  for (;;) {
    while (at < text.length && /\s/.test(text[at])) at += 1;
    let close = null;
    if (text.startsWith('<?', at)) close = '?>';
    else if (text.startsWith('<!--', at)) close = '-->';
    else if (/^<!doctype\s/i.test(text.slice(at, at + 10))) close = text.indexOf('[', at) !== -1 && text.indexOf('[', at) < text.indexOf('>', at) ? ']>' : '>';
    if (!close) break;
    const next = text.indexOf(close, at);
    if (next === -1) return false;
    at = next + close.length;
  }
  if (!/^<svg[\s>/]/.test(text.slice(at, at + 5))) return false;
  const tagEnd = text.indexOf('>', at);
  const tag = text.slice(at, tagEnd === -1 ? text.length : tagEnd);
  return /\sxmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1/.test(tag);
}

/** The brands a file in the MP4 family lists: its main one first, then the ones it is compatible with. */
function brands(head) {
  const size = Math.min(head.length, head.length >= 4 ? head.readUInt32BE(0) : 0);
  const list = [];
  if (head.length >= 12) list.push(head.toString('latin1', 8, 12));
  for (let at = 16; at + 4 <= size; at += 4) list.push(head.toString('latin1', at, at + 4));
  return list;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ']);

/**
 * Works out what a file is from its first bytes. The type the uploader claims
 * is only used to tell sound from video where one container holds either.
 * A file that is not recognised is a plain download, whatever it claims to be.
 *
 * The kind says how the rest of the app may treat it: an image, video or audio
 * can be drawn or played by every browser, straight in a message. A PDF, an SVG,
 * a TIFF or HEIC picture and a zip (which is what a Word or Excel file is) keep
 * the kind "file" and a type that names them, so the viewer knows what to open.
 */
export function sniff(head, declared = '') {
  const audio = declared.startsWith('audio/');
  const is = (type) => ({ type, kind: type.slice(0, type.indexOf('/')) });
  const named = (type) => ({ type, kind: 'file' });

  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47 && head.readUInt32BE(4) === 0x0d0a1a0a) return is('image/png');
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return is('image/jpeg');
  if (ascii(head, 0, 'GIF87a') || ascii(head, 0, 'GIF89a')) return is('image/gif');
  if (ascii(head, 0, 'RIFF') && ascii(head, 8, 'WEBP')) return is('image/webp');
  if (ascii(head, 0, 'RIFF') && ascii(head, 8, 'WAVE')) return is('audio/wav');
  if (ascii(head, 0, 'BM') && head.length >= 18 && head.readUInt32LE(6) === 0 && [12, 40, 52, 56, 64, 108, 124].includes(head.readUInt32LE(14))) return is('image/bmp');
  if (head.length >= 22 && head.readUInt32LE(0) === 0x00010000) {
    // An icon: a count of pictures, then for the first one a reserved zero and where its bytes start.
    const count = head.readUInt16LE(4);
    if (count > 0 && count <= 256 && head[9] === 0 && head.readUInt16LE(10) <= 1 && head.readUInt32LE(18) >= 6 + 16 * count) return is('image/x-icon');
  }
  if (ascii(head, 4, 'ftyp')) {
    const all = brands(head);
    const main = all[0] ?? '';
    if (all.includes('avif') || all.includes('avis')) return is('image/avif');
    if (HEIC_BRANDS.has(main)) return named('image/heic');
    if (main === 'qt  ') return is('video/quicktime');
    return is(audio || AUDIO_BRANDS.has(main) ? 'audio/mp4' : 'video/mp4');
  }
  // A QuickTime film from before files said what they were: it starts with one of its atoms.
  if (head.length >= 12 && (ascii(head, 4, 'moov') || ascii(head, 4, 'mdat') || ascii(head, 4, 'wide')) && head.readUInt32BE(0) !== 0 && head.readUInt32BE(0) < 0x80000000) return is('video/quicktime');
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) {
    const matroska = head.subarray(0, 64).includes('matroska', 0, 'latin1');
    if (matroska) return is(audio ? 'audio/x-matroska' : 'video/x-matroska');
    return is(audio ? 'audio/webm' : 'video/webm');
  }
  if (ascii(head, 0, 'OggS')) {
    // Each stream names itself on its first page, and those pages come first.
    // Theora is the only video an Ogg file holds in practice.
    const first = head.subarray(0, 1024);
    const video = first.includes('\x80theora', 0, 'latin1');
    const sound = first.includes('OpusHead', 0, 'latin1') || first.includes('\x01vorbis', 0, 'latin1') || first.includes('\x7fFLAC', 0, 'latin1') || first.includes('Speex   ', 0, 'latin1');
    return is(video || (!sound && declared.startsWith('video/')) ? 'video/ogg' : 'audio/ogg');
  }
  if (ascii(head, 0, 'fLaC')) return is('audio/flac');
  if (ascii(head, 0, 'ID3') || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0 && (head[1] & 0x06) !== 0)) return is('audio/mpeg');
  if (head.length >= 4 && head[0] === 0xff && (head[1] & 0xf6) === 0xf0 && (head[2] & 0x3c) !== 0x3c) return is('audio/aac');

  if (ascii(head, 0, '%PDF-')) return named('application/pdf');
  if (head.length >= 4 && (head.readUInt32BE(0) === 0x49492a00 || head.readUInt32BE(0) === 0x4d4d002a)) return named('image/tiff');
  if (head.length >= 12 && ((head[0] === 0xff && head[1] === 0x0a) || (head.readUInt32BE(0) === 0x0000000c && ascii(head, 4, 'JXL ')))) return named('image/jxl');
  if (head.length >= 4 && head.readUInt32BE(0) === 0x504b0304) return named('application/zip');
  if (isSvg(head)) return named('image/svg+xml');
  return { type: UNKNOWN, kind: 'file' };
}

/** True for the types a browser is handed to show: pictures, sound, video and PDF. All else downloads. */
export const showsInline = (type) => type === 'application/pdf' || /^(image|video|audio)\//.test(type);

/**
 * The policy sent with every stored file. Nothing in it may run script or load
 * anything from elsewhere, and all but a PDF are sandboxed as well: that is what
 * keeps an SVG opened in its own tab from running the script it may carry.
 * A PDF is not a page and has no script of this site's to run, and the PDF viewers
 * built into browsers refuse to load inside a sandbox, so a PDF alone goes without it.
 */
export function filePolicy(type) {
  const base = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";
  return type === 'application/pdf' ? base : `${base}; sandbox`;
}

/** The pixel size of a PNG, GIF, JPEG or WebP picture, read from its header, or null. */
export function imageSize(bytes) {
  try {
    const { type } = sniff(bytes.subarray(0, HEAD_BYTES));
    let size = null;
    if (type === 'image/png' && bytes.length >= 24) {
      size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    } else if (type === 'image/gif' && bytes.length >= 10) {
      size = { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    } else if (type === 'image/webp' && bytes.length >= 30) {
      if (ascii(bytes, 12, 'VP8 ')) size = { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      else if (ascii(bytes, 12, 'VP8L')) {
        const bits = bytes.readUInt32LE(21);
        size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      } else if (ascii(bytes, 12, 'VP8X')) size = { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    } else if (type === 'image/jpeg') {
      // Walk the segments to the first frame header, which carries the size.
      for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff;) {
        const marker = bytes[at + 1];
        if (marker === 0xff) at += 1;
        else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) at += 2;
        else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          size = { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
          break;
        } else at += 2 + bytes.readUInt16BE(at + 2);
      }
    }
    return size && size.width > 0 && size.height > 0 && size.width <= 32768 && size.height <= 32768 ? size : null;
  } catch {
    return null;
  }
}

const COLS = 'token, name, type, kind, size, width, height';

/** The first bytes of a stored file. */
function readHead(file) {
  const head = Buffer.alloc(HEAD_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    return head.subarray(0, fs.readSync(fd, head, 0, HEAD_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Stores uploaded files on disk under random names, and serves them back.
 * A file's address is its token: long, random, and only handed to people who
 * can see the message or profile it belongs to.
 */
export function createFiles({ dir, db, maxBytes }) {
  fs.mkdirSync(dir, { recursive: true });
  const fileOf = (token) => path.join(dir, token);
  const megabytes = Math.max(1, Math.floor(maxBytes / (1024 * 1024)));
  const tooLarge = () => new HttpError(413, 'file_too_large', `Files can be at most ${megabytes} MB on this server.`);

  const view = (row) => ({
    token: row.token, name: row.name, type: row.type, kind: row.kind, size: row.size, width: row.width, height: row.height,
  });

  /** Streams a request body to disk. Nothing is kept unless the whole file arrives. */
  async function save(req, { ownerId, name, width = null, height = null }) {
    if (Number(req.headers['content-length']) > maxBytes) {
      req.resume();
      throw tooLarge();
    }
    const declared = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const token = crypto.randomBytes(16).toString('hex');
    const temp = `${fileOf(token)}.part`;
    const out = fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 });
    out.on('error', () => {}); // failures surface through the awaits below

    let size = 0;
    let head = Buffer.alloc(0);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) throw tooLarge();
        if (head.length < HEAD_BYTES) head = Buffer.concat([head, chunk.subarray(0, HEAD_BYTES - head.length)]);
        if (!out.write(chunk)) await once(out, 'drain');
      }
      if (size === 0) throw new HttpError(400, 'empty_file', 'That file is empty.');
      out.end();
      await once(out, 'finish');
      fs.renameSync(temp, fileOf(token));
    } catch (err) {
      out.destroy();
      fs.rm(temp, { force: true }, () => {});
      throw err instanceof HttpError ? err : new HttpError(400, 'upload_failed', 'The upload did not finish.');
    }

    const { type, kind } = sniff(head, declared);
    const sized = kind === 'image' || kind === 'video';
    const file = { token, name, type, kind, size, width: sized ? width : null, height: sized ? height : null };
    db.run(
      'INSERT INTO files (token, owner_id, name, type, kind, size, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      token, ownerId, name, type, kind, size, file.width, file.height, Date.now(),
    );
    return file;
  }

  /** Stores bytes the server fetched itself, such as the picture of a link preview. */
  function put(bytes, { ownerId, name, width = null, height = null }) {
    const token = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(fileOf(token), bytes, { flag: 'wx', mode: 0o600 });
    const { type, kind } = sniff(bytes.subarray(0, HEAD_BYTES));
    const file = { token, name, type, kind, size: bytes.length, width, height };
    db.run(
      'INSERT INTO files (token, owner_id, name, type, kind, size, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      token, ownerId, name, type, kind, bytes.length, width, height, Date.now(),
    );
    return file;
  }

  /** Sends a file, whole or the byte range asked for (players seek with ranges). */
  function serve(req, res, token) {
    const row = db.get(`SELECT ${COLS} FROM files WHERE token = ?`, token);
    let stat = null;
    try {
      stat = row && fs.statSync(fileOf(token));
    } catch {
      stat = null;
    }
    if (!row || !stat) throw new HttpError(404, 'not_found', 'File not found.');

    // What is sent is decided by the file's own bytes each time, never by its name or by
    // what the uploader said. The stored type only settles sound or video for one container.
    const { type } = sniff(readHead(fileOf(token)), row.type);
    const inline = showsInline(type);
    const quoted = encodeURIComponent(row.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const headers = {
      'Content-Type': inline ? type : UNKNOWN,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${quoted}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      // An uploaded file never runs anything, even when opened in its own tab.
      'Content-Security-Policy': filePolicy(type),
    };

    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else {
        start = Math.max(0, stat.size - Number(range[2]));
      }
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 });
        res.end();
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    const stream = fs.createReadStream(fileOf(token), { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function remove(tokens) {
    for (const token of tokens) {
      db.run('DELETE FROM files WHERE token = ?', token);
      fs.rm(fileOf(token), { force: true }, () => {});
    }
  }

  /** Removes files that were uploaded but never used, or whose message is gone. */
  function sweep(olderThanMs = 60 * 60 * 1000) {
    const rows = db.all(
      `SELECT token FROM files WHERE message_id IS NULL AND created_at < ?
         AND token NOT IN (SELECT avatar FROM users WHERE avatar IS NOT NULL)
         AND token NOT IN (SELECT banner FROM users WHERE banner IS NOT NULL)
         AND token NOT IN (SELECT file FROM emoji)
         AND token NOT IN (SELECT image FROM previews WHERE image IS NOT NULL)`,
      Date.now() - olderThanMs,
    );
    remove(rows.map((row) => row.token));
    return rows.length;
  }

  return { save, put, serve, remove, sweep, view, COLS };
}
