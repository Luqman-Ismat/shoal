// Viewing attached files: what the server says a file is and how it sends it,
// and the readers the viewer uses for zip, Excel, CSV, Word and TIFF files.
// The sample files are built by hand here, so nothing is fetched from anywhere.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { startServer, signUp, makeSpace } from './helpers.js';
import { sniff, showsInline, filePolicy, createFiles } from '../server/files.js';
import { openZip, ReadError, resolvePart, relsPath } from '../public/zip.js';
import { formatValue, general, serialToDate, isDateFormat, builtInFormat } from '../public/numfmt.js';
import {
  openWorkbook, openDocument, parseDelimited, sniffDelimiter, sheetFromText, cellAddress, columnName,
  closeCutSheet, hasDoctype, safeLink, listNumber, pictureType, readText,
} from '../public/office.js';
import { decodeTiff } from '../public/tiff.js';
import { describeFile, inGallery, extension } from '../public/filetypes.js';

// ---------------------------------------------------------------- helpers

const crcTable = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Writes a zip. `files` maps a name to text or bytes; `store` lists names kept unpacked. */
function zip(files, { store = [], flags = 0 } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const stored = store.includes(name);
    const packed = stored ? data : zlib.deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(stored ? 0 : 8, 10);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const list = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, list, end]));
}

// Node has no DOMParser. This reads well-formed XML into the few properties the
// readers use (localName, children, attributes, getAttribute, textContent), so the
// real readers run here from the zip to the finished data.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (text) => text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (_, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? ''));
const local = (name) => (name.includes(':') ? name.slice(name.indexOf(':') + 1) : name);
class El {
  constructor(name) {
    this.name = name;
    this.localName = local(name);
    this.attributes = [];
    this.children = [];
    this.parts = [];
  }

  getAttribute(name) {
    const found = this.attributes.find((a) => a.name === name);
    return found ? found.value : null;
  }

  get textContent() {
    return this.parts.map((part) => (typeof part === 'string' ? part : part.textContent)).join('');
  }
}
function parseXml(text) {
  const root = new El('#root');
  const stack = [root];
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([^\s>]+)\s*>|<([^\s>/!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const top = stack[stack.length - 1];
    if (m[1]) {
      assert.equal(top.name, m[1], 'tags close in order');
      stack.pop();
    } else if (m[2]) {
      const el = new El(m[2]);
      for (const a of m[3].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attributes.push({ name: a[1], localName: local(a[1]), value: decodeXml(a[2] ?? a[3]) });
      top.children.push(el);
      top.parts.push(el);
      if (!m[4]) stack.push(el);
    } else if (m[5] !== undefined && stack.length > 1) top.parts.push(decodeXml(m[5]));
  }
  assert.equal(stack.length, 1, 'every tag is closed');
  return root.children[0];
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
const SVG = Buffer.from('<?xml version="1.0"?>\n<!-- a mark -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" onload="alert(1)"><script>alert(2)</script><circle cx="4" cy="4" r="3"/></svg>');

// ---------------------------------------------------------------- the server

describe('what a file is, by its bytes', () => {
  const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part))));
  const ftyp = (brand, ...more) => bytes([0, 0, 0, 16 + 4 * more.length], 'ftyp', brand, [0, 0, 0, 0], ...more);
  const file = (type) => ({ type, kind: 'file' });
  const is = (type) => ({ type, kind: type.split('/')[0] });

  test('pictures every browser draws are pictures', () => {
    const bmp = Buffer.alloc(30);
    bmp.write('BM');
    bmp.writeUInt32LE(40, 14);
    assert.deepEqual(sniff(bmp), is('image/bmp'));
    assert.deepEqual(sniff(Buffer.from('BM, he said, and nothing more.')), { type: 'application/octet-stream', kind: 'file' }, 'two letters are not enough');
    const ico = Buffer.alloc(30);
    ico.writeUInt16LE(1, 2);
    ico.writeUInt16LE(1, 4);
    ico.writeUInt16LE(1, 10);
    ico.writeUInt32LE(22, 18);
    assert.deepEqual(sniff(ico), is('image/x-icon'));
    assert.deepEqual(sniff(Buffer.alloc(30)), { type: 'application/octet-stream', kind: 'file' });
    assert.deepEqual(sniff(ftyp('avif')), is('image/avif'));
    assert.deepEqual(sniff(ftyp('mif1', 'avif')), is('image/avif'), 'an AVIF that leads with the general brand');
    // An animated PNG is a PNG to its first bytes.
    assert.deepEqual(sniff(PNG), is('image/png'));
  });

  test('pictures only some browsers draw keep their name but stay files', () => {
    assert.deepEqual(sniff(bytes('II*\0', [8, 0, 0, 0])), file('image/tiff'));
    assert.deepEqual(sniff(bytes('MM\0*', [0, 0, 0, 8])), file('image/tiff'));
    assert.deepEqual(sniff(ftyp('heic')), file('image/heic'));
    assert.deepEqual(sniff(ftyp('mif1', 'heic')), file('image/heic'));
    assert.deepEqual(sniff(bytes([0xff, 0x0a], 'xxxxxxxxxxxx')), file('image/jxl'));
  });

  test('an SVG is known by its root element and namespace, and is never a picture kind', () => {
    assert.deepEqual(sniff(SVG, 'text/html'), file('image/svg+xml'));
    assert.deepEqual(sniff(Buffer.from('\ufeff<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [ <!ENTITY a "b"> ]>\n<svg width="4" xmlns=\'http://www.w3.org/2000/svg\'/>')), file('image/svg+xml'));
    assert.deepEqual(sniff(Buffer.from('<svg onload=alert(1)>'), 'image/svg+xml'), { type: 'application/octet-stream', kind: 'file' });
    assert.deepEqual(sniff(Buffer.from('<html><svg xmlns="http://www.w3.org/2000/svg"/></html>'), 'image/svg+xml'), { type: 'application/octet-stream', kind: 'file' });
    assert.deepEqual(sniff(Buffer.from('<!-- never closed <svg xmlns="http://www.w3.org/2000/svg">')), { type: 'application/octet-stream', kind: 'file' });
  });

  test('video and sound containers', () => {
    assert.deepEqual(sniff(ftyp('isom')), is('video/mp4'));
    assert.deepEqual(sniff(ftyp('M4V ')), is('video/mp4'));
    assert.deepEqual(sniff(ftyp('qt  ')), is('video/quicktime'));
    assert.deepEqual(sniff(bytes([0, 0, 0, 24], 'moov', [0, 0, 0, 16])), is('video/quicktime'));
    assert.deepEqual(sniff(ftyp('M4A ')), is('audio/mp4'));
    assert.deepEqual(sniff(ftyp('mp42'), 'audio/x-m4a'), is('audio/mp4'));
    const ebml = (doc) => bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 1, 0x42, 0x82, 0x80 | doc.length], doc);
    assert.deepEqual(sniff(ebml('webm')), is('video/webm'));
    assert.deepEqual(sniff(ebml('matroska')), is('video/x-matroska'));
    assert.deepEqual(sniff(ebml('matroska'), 'audio/x-matroska'), is('audio/x-matroska'));
    const ogg = (codec) => bytes('OggS', Buffer.alloc(24), codec);
    assert.deepEqual(sniff(ogg('\x80theora')), is('video/ogg'), 'an Ogg film is told by its bytes');
    assert.deepEqual(sniff(ogg('OpusHead'), 'video/ogg'), is('audio/ogg'), 'Opus is sound, whatever is claimed');
    assert.deepEqual(sniff(ogg('\x01vorbis')), is('audio/ogg'));
    assert.deepEqual(sniff(bytes('ID3', [3, 0, 0, 0, 0, 0, 0])), is('audio/mpeg'));
    assert.deepEqual(sniff(bytes([0xff, 0xfb, 0x90, 0x00])), is('audio/mpeg'));
    assert.deepEqual(sniff(bytes([0xff, 0xf1, 0x50, 0x80])), is('audio/aac'));
    assert.deepEqual(sniff(bytes('RIFF', [0, 0, 0, 0], 'WAVE')), is('audio/wav'));
    assert.deepEqual(sniff(bytes('fLaC', [0, 0, 0, 34])), is('audio/flac'));
    assert.deepEqual(sniff(bytes('RIFF', [0, 0, 0, 0], 'AVI LIST')), { type: 'application/octet-stream', kind: 'file' }, 'no browser plays AVI');
  });

  test('documents are named but stay files', () => {
    assert.deepEqual(sniff(PDF, 'text/html'), file('application/pdf'));
    assert.deepEqual(sniff(Buffer.from(' %PDF-1.4'), 'application/pdf'), { type: 'application/octet-stream', kind: 'file' }, 'the mark must come first');
    assert.deepEqual(sniff(Buffer.from(zip({ 'a.txt': 'a' }))), file('application/zip'));
  });

  test('only pictures, sound, video and PDF are handed over to be shown, and only a PDF goes unsandboxed', () => {
    for (const type of ['image/png', 'image/svg+xml', 'image/tiff', 'video/quicktime', 'audio/flac', 'application/pdf']) assert.equal(showsInline(type), true, type);
    for (const type of ['application/octet-stream', 'application/zip', 'text/html', 'application/xhtml+xml', 'text/plain']) assert.equal(showsInline(type), false, type);
    assert.doesNotMatch(filePolicy('application/pdf'), /sandbox/);
    assert.match(filePolicy('application/pdf'), /^default-src 'none'/);
    for (const type of ['image/svg+xml', 'image/png', 'application/octet-stream', 'video/mp4']) assert.match(filePolicy(type), /^default-src 'none'.*; sandbox$/, type);
    assert.doesNotMatch(filePolicy('image/svg+xml'), /script-src|unsafe-eval|allow-scripts/);
  });
});

describe('serving files to the viewer', () => {
  let server;
  let owner;
  before(async () => {
    server = await startServer();
    owner = await signUp(server);
  });
  after(() => server.close());

  test('a PDF is shown as a PDF, by its bytes, and can be read in ranges', async () => {
    const stored = (await owner.upload(PDF, { name: 'tides.pdf', type: 'text/html' })).body.file;
    assert.deepEqual([stored.type, stored.kind], ['application/pdf', 'file']);
    const shown = await owner.download(stored.token);
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get('content-type'), 'application/pdf');
    assert.equal(shown.headers.get('content-disposition'), "inline; filename*=UTF-8''tides.pdf");
    assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(shown.headers.get('content-security-policy'), "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
    assert.equal(shown.headers.get('x-frame-options'), 'SAMEORIGIN', 'only this site may frame it');
    assert.equal(shown.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(shown.bytes, PDF);

    const start = await owner.download(stored.token, { Range: 'bytes=0-7' });
    assert.deepEqual([start.status, start.headers.get('content-range'), start.bytes.toString()], [206, `bytes 0-7/${PDF.length}`, '%PDF-1.4']);
    assert.equal(start.headers.get('content-type'), 'application/pdf');
    const tail = await owner.download(stored.token, { Range: 'bytes=-6' });
    assert.deepEqual([tail.status, tail.bytes.toString()], [206, '%%EOF\n']);
    assert.equal((await owner.download(stored.token, { Range: `bytes=${PDF.length}-` })).status, 416);
  });

  test('a file that only claims to be a PDF is a plain download', async () => {
    const page = Buffer.from('<html><script>alert(1)</script>%PDF-1.4</html>');
    const stored = (await owner.upload(page, { name: 'invoice.pdf', type: 'application/pdf' })).body.file;
    assert.deepEqual([stored.type, stored.kind], ['application/octet-stream', 'file']);
    const saved = await owner.download(stored.token);
    assert.equal(saved.headers.get('content-type'), 'application/octet-stream');
    assert.match(saved.headers.get('content-disposition'), /^attachment; /);
    assert.match(saved.headers.get('content-security-policy'), /sandbox/);
    assert.equal(saved.headers.get('x-content-type-options'), 'nosniff');
  });

  test('an SVG can be drawn through <img> but can never run its script', async () => {
    const stored = (await owner.upload(SVG, { name: 'mark.svg', type: 'image/svg+xml' })).body.file;
    assert.deepEqual([stored.type, stored.kind], ['image/svg+xml', 'file'], 'it is not an image kind: it is never put in a message or a profile as a picture');
    const shown = await owner.download(stored.token);
    assert.equal(shown.headers.get('content-type'), 'image/svg+xml');
    assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
    // Opened on its own, the sandbox gives it no scripts and no origin, and nothing may load.
    assert.equal(shown.headers.get('content-security-policy'), "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    assert.equal((await owner.patch('/me', { avatar: stored.token })).body.error.code, 'invalid_file', 'an SVG is not a profile picture');
  });

  test('HTML, zips and Office files download; new pictures and films are shown', async () => {
    const docx = Buffer.from(zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document/>' }));
    for (const [bytes, name, claimed] of [
      [Buffer.from('<!doctype html><script>alert(1)</script>'), 'page.html', 'text/html'],
      [Buffer.from('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>'), 'page.xhtml', 'application/xhtml+xml'],
      [docx, 'notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      [Buffer.from('a,b\n1,2\n'), 'table.csv', 'text/csv'],
    ]) {
      const stored = (await owner.upload(bytes, { name, type: claimed })).body.file;
      assert.equal(stored.kind, 'file', name);
      const saved = await owner.download(stored.token);
      assert.equal(saved.headers.get('content-type'), 'application/octet-stream', name);
      assert.match(saved.headers.get('content-disposition'), /^attachment; /, name);
      assert.match(saved.headers.get('content-security-policy'), /sandbox/, name);
      assert.deepEqual(saved.bytes, bytes, name);
    }
    const mov = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(8)]);
    const film = (await owner.upload(mov, { name: 'clip.mov', type: 'video/quicktime' })).body.file;
    assert.deepEqual([film.type, film.kind], ['video/quicktime', 'video']);
    const played = await owner.download(film.token, { Range: 'bytes=4-7' });
    assert.deepEqual([played.status, played.headers.get('content-type'), played.bytes.toString()], [206, 'video/quicktime', 'ftyp']);
    assert.match(played.headers.get('content-disposition'), /^inline; /);
  });

  test('a file stored before the server knew its type is still sent by its bytes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-viewers-'));
    const rows = {
      old: { token: 'old', name: 'old.pdf', type: 'application/octet-stream', kind: 'file', size: PDF.length },
      liar: { token: 'liar', name: 'liar.pdf', type: 'application/pdf', kind: 'file', size: 9 },
    };
    fs.writeFileSync(path.join(dir, 'old'), PDF);
    fs.writeFileSync(path.join(dir, 'liar'), '<script>1');
    const files = createFiles({ dir, db: { get: (_, token) => rows[token], run() {}, all: () => [] }, maxBytes: 1024 });
    const web = http.createServer((req, res) => files.serve(req, res, req.url.slice(1)));
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    try {
      const base = `http://127.0.0.1:${web.address().port}`;
      const old = await fetch(`${base}/old`);
      assert.equal(old.headers.get('content-type'), 'application/pdf');
      assert.match(old.headers.get('content-disposition'), /^inline; /);
      assert.equal(old.headers.get('x-content-type-options'), 'nosniff');
      await old.arrayBuffer();
      // Even a stored type that says PDF does not make a page a PDF.
      const liar = await fetch(`${base}/liar`);
      assert.equal(liar.headers.get('content-type'), 'application/octet-stream');
      assert.match(liar.headers.get('content-disposition'), /^attachment; /);
      assert.match(liar.headers.get('content-security-policy'), /sandbox/);
      await liar.arrayBuffer();
    } finally {
      web.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a message carries the type the viewer needs', async () => {
    const space = await makeSpace(owner);
    const pdf = (await owner.upload(PDF, { name: 'a.pdf' })).body.file;
    const svg = (await owner.upload(SVG, { name: 'b.svg' })).body.file;
    const message = (await owner.post(`/rooms/${space.rooms[0].id}/messages`, { files: [pdf.token, svg.token] })).body.message;
    assert.deepEqual(message.attachments.map((f) => [f.name, f.type, f.kind]), [['a.pdf', 'application/pdf', 'file'], ['b.svg', 'image/svg+xml', 'file']]);
  });
});

// ---------------------------------------------------------------- which viewer

describe('which viewer opens a file', () => {
  const view = (name, type = 'application/octet-stream', kind = 'file') => describeFile({ name, type, kind, size: 1 }).view;

  test('by the type the server found, with the name as a hint only where bytes cannot say', () => {
    assert.equal(view('a.png', 'image/png', 'image'), 'picture');
    assert.equal(view('a.svg', 'image/svg+xml'), 'picture');
    assert.equal(view('scan.tif', 'image/tiff'), 'tiff');
    assert.equal(view('IMG_1.HEIC', 'image/heic'), 'rare');
    assert.equal(view('a.mov', 'video/quicktime', 'video'), 'video');
    assert.equal(view('a.flac', 'audio/flac', 'audio'), 'audio');
    assert.equal(view('a.pdf', 'application/pdf'), 'pdf');
    assert.equal(view('old.pdf'), 'pdf', 'a file from before types were kept goes by its name, and the viewer checks the bytes');
    assert.equal(view('report.docx', 'application/zip'), 'docx');
    assert.equal(view('book.XLSX', 'application/zip'), 'xlsx');
    assert.equal(view('data.csv'), 'csv');
    assert.equal(view('data.tsv'), 'csv');
    assert.equal(view('notes.md'), 'text');
    assert.equal(view('main.rs'), 'text');
    assert.equal(view('archive.zip', 'application/zip'), null);
    assert.equal(view('slides.pptx', 'application/zip'), null);
    assert.equal(view('setup.exe'), null);
    assert.equal(view('noext'), null);
  });

  test('a name never overrides what the bytes are', () => {
    assert.equal(view('fake.pdf', 'application/zip'), null);
    assert.equal(view('fake.docx', 'application/pdf'), 'pdf');
    assert.equal(view('fake.txt', 'application/zip'), null);
    assert.equal(view('fake.csv', 'image/tiff'), 'tiff');
  });

  test('words for a file, and what the lightbox steps through', () => {
    const label = (name, type = 'application/octet-stream', kind = 'file') => describeFile({ name, type, kind, size: 1 }).label;
    assert.equal(label('a.pdf', 'application/pdf'), 'PDF document');
    assert.equal(label('a.docx', 'application/zip'), 'Word document');
    assert.equal(label('a.zip', 'application/zip'), 'Zip archive');
    assert.equal(label('a.pptx', 'application/zip'), 'PowerPoint slides');
    assert.equal(label('a.xyz'), 'XYZ file');
    assert.equal(label('a'), 'File');
    assert.equal(extension('a.b.TXT'), 'txt');
    assert.equal(extension('.env'), '');
    assert.equal(inGallery({ name: 'a.png', type: 'image/png', kind: 'image' }), true);
    assert.equal(inGallery({ name: 'a.mp4', type: 'video/mp4', kind: 'video' }), true);
    assert.equal(inGallery({ name: 'a.pdf', type: 'application/pdf', kind: 'file' }), false);
    assert.equal(inGallery({ name: 'a.mp3', type: 'audio/mpeg', kind: 'audio' }), false);
  });
});

// ---------------------------------------------------------------- zip

describe('reading a zip', () => {
  test('parts that are packed and parts that are not', async () => {
    const book = openZip(zip({ 'a/One.xml': '<one/>', 'two.bin': Buffer.from([1, 2, 3]) }, { store: ['two.bin'] }));
    assert.deepEqual(book.names, ['a/One.xml', 'two.bin']);
    assert.equal((await book.text('a/one.XML')).text, '<one/>', 'names are matched without regard to case');
    assert.deepEqual([...(await book.read('two.bin')).bytes], [1, 2, 3]);
    assert.equal(await book.read('missing'), null);
    assert.equal(book.has('TWO.BIN'), true);
  });

  test('a part that unpacks past its limit is refused, or cut short when asked', async () => {
    // Five megabytes of zeros pack down to a few thousand bytes: a small bomb.
    const bomb = zip({ 'big.xml': Buffer.alloc(5 * 1024 * 1024) });
    assert.ok(bomb.length < 20000);
    await assert.rejects(openZip(bomb).read('big.xml', { max: 1024 * 1024 }), ReadError);
    const cut = await openZip(bomb).read('big.xml', { max: 1000, partial: true });
    assert.deepEqual([cut.bytes.length, cut.cut], [1000, true]);
    const whole = await openZip(bomb).read('big.xml', { max: 8 * 1024 * 1024 });
    assert.deepEqual([whole.bytes.length, whole.cut], [5 * 1024 * 1024, false]);
    // All parts together have a limit too.
    const tight = openZip(bomb, { total: 6 * 1024 * 1024 });
    await tight.read('big.xml');
    await assert.rejects(tight.read('big.xml'), /too large/);
  });

  test('what is not a readable zip says so in plain words', async () => {
    assert.throws(() => openZip(new Uint8Array(Buffer.from('not a zip at all, just some words'))), /not a zip/);
    assert.throws(() => openZip(new Uint8Array(4)), ReadError);
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, 'x']));
    assert.throws(() => openZip(zip(many), { entries: 10 }), /too many parts/);
    await assert.rejects(openZip(zip({ 'a.xml': 'secret' }, { flags: 1 })).read('a.xml'), /password/);
    const broken = zip({ 'a.xml': 'hello hello hello hello hello hello' });
    broken[30 + 5] = 0x07; // the packed bytes now open with a block type that does not exist
    await assert.rejects(openZip(broken).read('a.xml'), ReadError);
    const error = await openZip(zip({ 'a.xml': 'x' }, { flags: 1 })).read('a.xml').catch((err) => err);
    assert.equal(error.plain, true, 'the viewer shows these messages as they are');
  });

  test('relationships never lead out of the file', () => {
    assert.equal(resolvePart('word/document.xml', 'media/image1.png'), 'word/media/image1.png');
    assert.equal(resolvePart('xl/workbook.xml', '/xl/worksheets/sheet1.xml'), 'xl/worksheets/sheet1.xml');
    assert.equal(resolvePart('xl/worksheets/sheet1.xml', '../sharedStrings.xml'), 'xl/sharedStrings.xml');
    assert.equal(resolvePart('word/document.xml', '../../etc/passwd'), null);
    assert.equal(relsPath('word/document.xml'), 'word/_rels/document.xml.rels');
    assert.equal(relsPath(''), '_rels/.rels');
  });
});

// ---------------------------------------------------------------- number formats

describe('number formats', () => {
  test('plain numbers', () => {
    assert.equal(general(42), '42');
    assert.equal(general(0.1 + 0.2), '0.3');
    assert.equal(general(-1234.5), '-1234.5');
    assert.equal(general(123456789012), '1.23457E+11');
    assert.equal(general(0.00000012), '1.2E-07');
    assert.equal(formatValue(3.14159, null), '3.14159');
    assert.equal(formatValue(3.14159, 'General'), '3.14159');
  });

  test('digits, grouping, percent and text', () => {
    assert.equal(formatValue(1234567.891, '#,##0.00'), '1,234,567.89');
    assert.equal(formatValue(1234, '#,##0'), '1,234');
    assert.equal(formatValue(12, '#,##0'), '12');
    assert.equal(formatValue(0, '#,##0'), '0');
    assert.equal(formatValue(5, '0,000'), '0,005');
    assert.equal(formatValue(-1234.5, '#,##0.00'), '-1,234.50');
    assert.equal(formatValue(1.005, '0.00'), '1.01', 'halves round away from zero, as in a sheet');
    assert.equal(formatValue(7, '000'), '007');
    assert.equal(formatValue(3.5, '0.0#'), '3.5');
    assert.equal(formatValue(3.456, '0.0#'), '3.46');
    assert.equal(formatValue(0.256, '0.0%'), '25.6%');
    assert.equal(formatValue(0.5, builtInFormat(9)), '50%');
    assert.equal(formatValue(1234567, '#,##0,'), '1,235', 'a trailing comma counts in thousands');
    assert.equal(formatValue(12.5, '"$"#,##0.00'), '$12.50');
    assert.equal(formatValue(12.5, '[$\u20ac-407] #,##0.00'), '\u20ac 12.50');
    assert.equal(formatValue(12.5, '0.00 "kg"'), '12.50 kg');
    assert.equal(formatValue(5551234, '000-0000'), '555-1234');
    assert.equal(formatValue(12345, '0.00E+00'), '1.23E+04');
    assert.equal(formatValue(0.00012, '0.0E+00'), '1.2E-04');
  });

  test('parts for negatives and zero', () => {
    assert.equal(formatValue(-1234, '#,##0;(#,##0)'), '(1,234)');
    assert.equal(formatValue(1234, '#,##0;(#,##0)'), '1,234');
    assert.equal(formatValue(-5, '0;[Red]-0'), '-5');
    assert.equal(formatValue(0, '0.00;-0.00;"none"'), 'none');
    assert.equal(formatValue(-2.5, builtInFormat(39)), '(2.50)');
    assert.equal(formatValue(1234.5, '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)').trim(), '1,234.50');
  });

  test('dates and times', () => {
    assert.deepEqual(serialToDate(1), { year: 1900, month: 1, day: 1, weekday: 0, hour: 0, minute: 0, second: 0, fraction: 0, total: 86400 });
    assert.equal(formatValue(45292, builtInFormat(14)), '2024-01-01');
    assert.equal(formatValue(45292, 'm/d/yyyy'), '1/1/2024');
    assert.equal(formatValue(45351, 'dd/mm/yyyy'), '29/02/2024');
    assert.equal(formatValue(45351, 'dddd, d mmmm yyyy'), 'Thursday, 29 February 2024');
    assert.equal(formatValue(45351, 'ddd d mmm yy'), 'Thu 29 Feb 24');
    assert.equal(formatValue(45292.75, 'yyyy-mm-dd hh:mm:ss'), '2024-01-01 18:00:00', 'mm is the month by the date and minutes by the time');
    assert.equal(formatValue(45292.5625, 'h:mm AM/PM'), '1:30 PM');
    assert.equal(formatValue(0.5, 'h:mm:ss'), '12:00:00');
    assert.equal(formatValue(0.999994, 'h:mm:ss'), '23:59:59');
    assert.equal(formatValue(0.9999999, 'yyyy-mm-dd h:mm:ss'), '1900-01-01 0:00:00', 'a time a hair short of midnight rounds into the next day');
    assert.equal(formatValue(1.5, '[h]:mm'), '36:00');
    assert.equal(formatValue(0.0007060185, 'mm:ss.0'), '01:01.0');
    assert.equal(formatValue(59, 'yyyy-mm-dd'), '1900-02-28');
    assert.equal(formatValue(60, 'yyyy-mm-dd'), '1900-02-29', 'the day Excel invented is kept');
    assert.equal(formatValue(61, 'yyyy-mm-dd'), '1900-03-01');
    assert.equal(formatValue(0, 'yyyy-mm-dd', { date1904: true }), '1904-01-01');
    assert.equal(formatValue(43830, 'yyyy-mm-dd', { date1904: true }), '2024-01-01');
    assert.equal(formatValue(-1, 'yyyy-mm-dd'), '-1', 'a number that is no date is shown as it is');
    assert.equal(formatValue(45292, '[$-409]d-mmm-yy;@'), '1-Jan-24');
  });

  test('telling a date format from a number format', () => {
    for (const code of ['yyyy-mm-dd', 'd/m/yy', 'h:mm', '[h]:mm:ss', 'mmm-yy', 'dd.mm.yyyy', '[$-F800]dddd, mmmm dd, yyyy']) assert.equal(isDateFormat(code), true, code);
    for (const code of ['0.00', '#,##0', '0%', '"day" 0', '0 "h"', '@', 'General', '[Red]0.0', '0.00E+00', null, '']) assert.equal(isDateFormat(code), false, String(code));
  });
});

// ---------------------------------------------------------------- Excel

const X = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rootRels = (target) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="${target}"/></Relationships>`;

function workbook({ sheets, extra = {}, date1904 = false }) {
  const files = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': rootRels('xl/workbook.xml'),
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook ${X}><workbookPr${date1904 ? ' date1904="1"' : ''}/><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ''} r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${s.type ?? 'worksheet'}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId90" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId91" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId92" Type="${REL}/externalLink" Target="https://elsewhere.example/book.xlsx" TargetMode="External"/></Relationships>`,
    'xl/styles.xml': `<styleSheet ${X}><numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="#,##0.00 &quot;kr&quot;"/></numFmts><fonts count="2"><font><sz val="11"/></font><font><b/><sz val="11"/></font></fonts><cellXfs count="6"><xf numFmtId="0" fontId="0"/><xf numFmtId="14" fontId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0"/><xf numFmtId="165" fontId="0"/><xf numFmtId="0" fontId="1"><alignment horizontal="center"/></xf><xf numFmtId="10" fontId="0"/></cellXfs></styleSheet>`,
    'xl/sharedStrings.xml': `<sst ${X} count="3" uniqueCount="3"><si><t>Port</t></si><si><r><rPr><b/></rPr><t>High </t></r><r><t xml:space="preserve">water</t></r><rPh><t>ignored</t></rPh></si><si><t>Tom &amp; Co_x000A_Ltd</t></si></sst>`,
    ...extra,
  };
  sheets.forEach((s, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = s.xml;
  });
  return zip(files);
}

const SHEET_ONE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet ${X}><dimension ref="A1:F6"/><cols><col min="1" max="1" width="20" customWidth="1"/><col min="3" max="4" width="8"/></cols>
<sheetData>
<row r="1"><c r="A1" t="s" s="4"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Inline</t></is></c><c r="D1" t="s"><v>2</v></c></row>
<row r="2"><c r="A2" t="str"><f>A1&amp;"!"</f><v>Port!</v></c><c r="B2"><v>4.25</v></c><c r="C2" s="1"><v>45292</v></c><c r="D2" s="2"><v>45351</v></c><c r="E2" s="3"><v>1234.5</v></c><c r="F2" s="5"><v>0.125</v></c></row>
<row r="3"><c r="A3" t="b"><v>1</v></c><c r="B3" t="b"><v>0</v></c><c r="C3" t="e"><v>#DIV/0!</v></c><c r="D3"><f>SUM(B2:B2)</f><v>4.25</v></c><c r="E3"><f>NOW()</f></c><c r="F3" t="d"><v>2024-02-29T12:00:00Z</v></c></row>
<row r="5"><c><v>1</v></c><c><v>2</v></c><c r="E5"><v>0.30000000000000004</v></c></row>
<row r="6"><c r="A6" t="s"><v>0</v></c></row>
</sheetData>
<mergeCells count="2"><mergeCell ref="A6:C7"/><mergeCell ref="E5:E5"/></mergeCells></worksheet>`;

describe('reading an Excel workbook', () => {
  test('cells of every kind, formats, merged cells and widths', async () => {
    const book = await openWorkbook(workbook({ sheets: [{ name: 'Tides', xml: SHEET_ONE }, { name: 'Notes &amp; more', hidden: true, xml: `<worksheet ${X}><sheetData/></worksheet>` }, { name: 'Chart', type: 'chartsheet', xml: '<chartsheet/>' }] }), { parseXml });
    assert.deepEqual(book.sheets, [{ name: 'Tides', hidden: false }, { name: 'Notes & more', hidden: true }], 'a chart sheet has no cells and is left out');
    const sheet = await book.sheet(0);
    const text = (row, col) => sheet.rows[row]?.[col]?.text;
    assert.deepEqual([sheet.name, sheet.rowCount, sheet.colCount], ['Tides', 7, 6]);

    assert.deepEqual(sheet.rows[0][0], { text: 'Port', kind: 'text', bold: true, align: 'center' }, 'a shared string, in a bold centred style');
    assert.equal(text(0, 1), 'High water', 'styled runs are joined; phonetic text is left out');
    assert.equal(text(0, 2), 'Inline');
    assert.equal(text(0, 3), 'Tom & Co\nLtd');
    assert.deepEqual(sheet.rows[1][0], { text: 'Port!', kind: 'text', formula: '=A1&"!"' }, 'a formula shows the value Excel last worked out');
    assert.deepEqual(sheet.rows[1][1], { text: '4.25', kind: 'number', value: 4.25 });
    assert.deepEqual([text(1, 2), sheet.rows[1][2].kind], ['2024-01-01', 'date'], 'a built-in date format');
    assert.deepEqual([text(1, 3), sheet.rows[1][3].kind], ['29/02/2024', 'date'], 'a custom date format');
    assert.equal(text(1, 4), '1,234.50 kr');
    assert.equal(text(1, 5), '12.50%');
    assert.deepEqual([text(2, 0), text(2, 1), sheet.rows[2][0].kind], ['TRUE', 'FALSE', 'bool']);
    assert.deepEqual([text(2, 2), sheet.rows[2][2].kind], ['#DIV/0!', 'error']);
    assert.deepEqual([text(2, 3), sheet.rows[2][3].formula], ['4.25', '=SUM(B2:B2)']);
    assert.equal(sheet.rows[2][4], undefined, 'a formula that was never worked out shows nothing');
    assert.equal(text(2, 5), '2024-02-29 12:00:00');
    assert.equal(sheet.rows[3], undefined, 'a row that is not in the file stays empty');
    assert.deepEqual([text(4, 0), text(4, 1), text(4, 4)], ['1', '2', '0.3'], 'cells without an address follow on from the one before');

    assert.deepEqual(sheet.merges, [{ row: 5, col: 0, rows: 2, cols: 3 }], 'a merge of one cell is no merge');
    assert.deepEqual([sheet.widths[0], sheet.widths[1], sheet.widths[2], sheet.widths[3]], [145, undefined, 61, 61]);
    assert.deepEqual(sheet.more, { rows: false, cols: false, cut: false });

    const empty = await book.sheet(1);
    assert.deepEqual([empty.rowCount, empty.colCount], [0, 0]);
  });

  test('the old Mac date system', async () => {
    const xml = `<worksheet ${X}><sheetData><row r="1"><c r="A1" s="1"><v>43830</v></c></row></sheetData></worksheet>`;
    const book = await openWorkbook(workbook({ sheets: [{ name: 'S', xml }], date1904: true }), { parseXml });
    assert.equal((await book.sheet(0)).rows[0][0].text, '2024-01-01');
  });

  test('a large sheet is cut to what is drawn, and says so', async () => {
    let rows = '';
    for (let r = 1; r <= 60; r += 1) {
      rows += `<row r="${r}">`;
      for (let c = 0; c < 12; c += 1) rows += `<c r="${columnName(c)}${r}"><v>${r * 100 + c}</v></c>`;
      rows += '</row>';
    }
    const xml = `<worksheet ${X}><sheetData>${rows}</sheetData><mergeCells><mergeCell ref="A1:Z99"/></mergeCells></worksheet>`;
    const limits = { rows: 25, cols: 8, merges: 10, sheets: 5, sheetBytes: 1024 * 1024, stringsBytes: 1024 * 1024 };
    const sheet = await (await openWorkbook(workbook({ sheets: [{ name: 'Big', xml }] }), { parseXml, limits })).sheet(0);
    assert.deepEqual([sheet.rowCount, sheet.colCount, sheet.rows.length], [25, 8, 25]);
    assert.equal(sheet.rows[24][7].text, '2507');
    assert.equal(sheet.rows[24].length, 8);
    assert.deepEqual(sheet.more, { rows: true, cols: true, cut: false });
    assert.deepEqual(sheet.merges, [{ row: 0, col: 0, rows: 25, cols: 8 }], 'a merge is clipped to what is drawn');

    // A sheet too large to unpack whole is read up to its last whole row.
    const tight = { ...limits, rows: 2000, cols: 100, sheetBytes: 4000 };
    const cut = await (await openWorkbook(workbook({ sheets: [{ name: 'Big', xml }] }), { parseXml, limits: tight })).sheet(0);
    assert.equal(cut.more.cut, true);
    assert.ok(cut.rowCount > 3 && cut.rowCount < 60, `read ${cut.rowCount} whole rows`);
    assert.equal(cut.rows[cut.rowCount - 1].length, 12, 'the last row read is a whole one');
    assert.equal(closeCutSheet('<x:worksheet><x:sheetData><x:row r="1"><x:c/></x:row><x:row r="2"><x:c'), '<x:worksheet><x:sheetData><x:row r="1"><x:c/></x:row></x:sheetData></x:worksheet>');
    assert.throws(() => closeCutSheet('<worksheet><sheetData><row r="1"><c>'), /too large/);
  });

  test('what is not a workbook, and what tries to reach outside it', async () => {
    await assert.rejects(openWorkbook(zip({ 'readme.txt': 'hello' }), { parseXml }), /not an Excel workbook/);
    await assert.rejects(openWorkbook(new Uint8Array(Buffer.from('%PDF-1.4 not a zip, long enough to look at')), { parseXml }), /not a zip/);
    // A document type is the one way XML pulls in entities: a part that declares one is refused.
    const bomb = workbook({ sheets: [{ name: 'S', xml: `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol">]><worksheet ${X}><sheetData/></worksheet>` }] });
    await assert.rejects((await openWorkbook(bomb, { parseXml })).sheet(0), ReadError);
    assert.equal(hasDoctype('<?xml version="1.0"?>\n<!-- c --><!DOCTYPE a><a/>'), true);
    assert.equal(hasDoctype('\ufeff<?xml version="1.0"?><a><!DOCTYPE/></a>'), false);
    // A sheet whose relationship points out of the file is not followed.
    const away = zip({
      '_rels/.rels': rootRels('xl/workbook.xml'),
      'xl/workbook.xml': `<workbook ${X}><sheets><sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${REL}/worksheet" Target="https://elsewhere.example/sheet.xml" TargetMode="External"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="../../../etc/sheet.xml"/></Relationships>`,
    });
    await assert.rejects(openWorkbook(away, { parseXml }), /no sheets/);
  });

  test('addresses', () => {
    assert.deepEqual(cellAddress('A1'), { row: 0, col: 0 });
    assert.deepEqual(cellAddress('$AB$12'), { row: 11, col: 27 });
    assert.equal(cellAddress('12'), null);
    assert.deepEqual([columnName(0), columnName(25), columnName(26), columnName(701), columnName(702)], ['A', 'Z', 'AA', 'ZZ', 'AAA']);
  });
});

// ---------------------------------------------------------------- CSV and text

describe('reading CSV and plain text', () => {
  test('quoted fields, line endings and empty fields', () => {
    const { rows } = parseDelimited('a,b,c\r\n"1,5","say ""hi""","two\nlines"\n,,\nlast,');
    assert.deepEqual(rows, [['a', 'b', 'c'], ['1,5', 'say "hi"', 'two\nlines'], ['', '', ''], ['last', '']]);
    assert.deepEqual(parseDelimited('\ufeffx;y\n1;2\n', { delimiter: ';' }).rows, [['x', 'y'], ['1', '2']]);
    assert.deepEqual(parseDelimited('').rows, []);
    assert.deepEqual(parseDelimited('"never closed, still read').rows, [['never closed, still read']]);
  });

  test('the separator is worked out from the first lines', () => {
    assert.equal(sniffDelimiter('a,b,c\n1,2,3\n'), ',');
    assert.equal(sniffDelimiter('a;b;c\n1,5;2;3\n'), ';');
    assert.equal(sniffDelimiter('a\tb\n1\t2\n'), '\t');
    assert.equal(sniffDelimiter('a|b|c\n1|2|3\n'), '|');
    assert.equal(sniffDelimiter('just one column\nof words\n'), ',');
  });

  test('a CSV becomes a sheet, capped like any other', () => {
    const sheet = sheetFromText('name,amount\nrope,12.50\n"anchor, small",1,extra\n');
    assert.deepEqual([sheet.rowCount, sheet.colCount], [3, 3]);
    assert.deepEqual(sheet.rows[1], [{ text: 'rope', kind: 'text' }, { text: '12.50', kind: 'number' }]);
    assert.equal(sheet.rows[2][0].text, 'anchor, small');
    const big = sheetFromText(Array.from({ length: 50 }, (_, i) => `${i},a,b,c,d`).join('\n'), { limits: { rows: 10, cols: 3 } });
    assert.deepEqual([big.rowCount, big.colCount, big.more.rows, big.more.cols], [10, 3, true, true]);
    assert.equal(sheetFromText('a\tb\n1\t2', { delimiter: '\t' }).rows[1][1].text, '2');
  });

  test('text is told from bytes that are not text', () => {
    assert.equal(readText(new Uint8Array(Buffer.from('caf\u00e9 \u2603\n'))), 'caf\u00e9 \u2603\n');
    assert.equal(readText(new Uint8Array(Buffer.from('caf\u00e9', 'latin1'))), 'caf\u00e9', 'old single-byte text still reads');
    assert.equal(readText(new Uint8Array(Buffer.from('a\u2603').subarray(0, 3)), { cut: true }), 'a', 'a character cut in half by the size limit is dropped');
    assert.equal(readText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2])), null, 'bytes with control characters are not text');
    assert.equal(readText(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])), 'hi');
  });
});

// ---------------------------------------------------------------- Word

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

const STYLES = `<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:color w:val="2F5496"/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Berschrift2"><w:name w:val="heading 2"/><w:basedOn w:val="Heading1"/></w:style>
<w:style w:type="paragraph" w:styleId="MyHead"><w:name w:val="Chapter"/><w:basedOn w:val="Berschrift2"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:rPr><w:b/></w:rPr></w:style></w:styles>`;

const NUMBERING = `<w:numbering ${W}>
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1.%2)"/></w:lvl><w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="(%3)"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="\uf0b7"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="o"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
<w:num w:numId="3"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>
</w:numbering>`;

const p = (inner, pPr = '') => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`;
const r = (text, rPr = '') => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const item = (text, numId, level = 0) => p(r(text), `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`);

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>
${p(r('Tide report'), '<w:pStyle w:val="Title"/>')}
${p(r('Harbour &amp; coast', '<w:color w:val="FF0000"/><w:sz w:val="40"/>'), '<w:pStyle w:val="Heading1"/>')}
${p(r('Named by another style'), '<w:pStyle w:val="MyHead"/>')}
${p(`${r('Plain, ')}${r('bold', '<w:b/>')}${r(', ')}${r('italic', '<w:i/>')}${r(', ')}${r('under', '<w:u w:val="single"/>')}${r(', ')}${r('struck', '<w:strike/>')}${r(', ')}${r('red', '<w:color w:val="C00000"/>')}${r(', ')}${r('marked', '<w:highlight w:val="yellow"/>')}${r(', ')}${r('strong', '<w:rStyle w:val="Strong"/>')}${r(', ')}${r('not bold', '<w:rStyle w:val="Strong"/><w:b w:val="0"/>')}${r(', x')}${r('2', '<w:vertAlign w:val="superscript"/>')}${r(' big', '<w:sz w:val="44"/>')}<w:r><w:tab/><w:t>tabbed</w:t><w:br/><w:t>next line</w:t></w:r>`)}
${p(r('Centred and italic by its style'), '<w:pStyle w:val="Quote"/>')}
${p(r('Right'), '<w:jc w:val="right"/>')}
${p(r('Both'), '<w:jc w:val="both"/><w:ind w:left="720"/>')}
${item('One', 1)}${item('Two', 1)}${item('Two a', 1, 1)}${item('Two b', 1, 1)}${item('Deep', 1, 2)}${item('Three', 1)}
${p(r('By its style'), '<w:pStyle w:val="ListNumber"/>')}
${item('Dot', 2)}${item('Ring', 2, 1)}
${item('Starts at five', 3)}${item('Six', 3)}
${p(`${r('See ')}<w:hyperlink r:id="rId5"><w:r><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr><w:t>the chart</w:t></w:r><w:r><w:t> here</w:t></w:r></w:hyperlink>${r(', ')}<w:hyperlink r:id="rId6"><w:r><w:t>a script</w:t></w:r></w:hyperlink>${r(', ')}<w:hyperlink w:anchor="top"><w:r><w:t>the top</w:t></w:r></w:hyperlink>${r(', ')}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> HYPERLINK "mailto:harbour@example.com" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r('write to us')}<w:r><w:fldChar w:fldCharType="end"/></w:r>${r(', ')}<w:fldSimple w:instr=" HYPERLINK &quot;javascript:alert(1)&quot; ">${r('field script')}</w:fldSimple>${r('.')}`)}
${p(`${r('Kept ')}<w:del><w:r><w:delText>removed</w:delText></w:r></w:del><w:ins>${r('added')}</w:ins><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r(' 7')}<w:r><w:fldChar w:fldCharType="end"/></w:r><w:smartTag><w:sdt><w:sdtContent>${r(' nested')}</w:sdtContent></w:sdt></w:smartTag><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath>`)}
${p(`${r('Before')}<w:r><w:br w:type="page"/></w:r>${r('After')}`)}
${p(r('New page'), '<w:pageBreakBefore/>')}
${p(`${r('End of a section')}${r(' unseen', '<w:vanish/>')}<mc:AlternateContent><mc:Choice Requires="w14">${r(', new')}</mc:Choice><mc:Fallback>${r(', old')}</mc:Fallback></mc:AlternateContent><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><c:chart r:id="rId8"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`, '<w:sectPr><w:type w:val="nextPage"/></w:sectPr>')}
${p(r('Same page'), '<w:sectPr><w:type w:val="continuous"/></w:sectPr>')}
<w:tbl><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/></w:tblGrid>
<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:shd w:val="clear" w:fill="D9E2F3"/></w:tcPr>${p(r('Port'))}</w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${p(r('Water'))}</w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>${p(r('Aber'))}</w:tc><w:tc>${p(r('High'))}</w:tc><w:tc>${p(r('4.2'))}</w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr>${p('')}</w:tc><w:tc>${p(r('Low'))}</w:tc><w:tc><w:tbl><w:tr><w:tc>${p(r('inner'))}</w:tc></w:tr></w:tbl>${p('')}</w:tc></w:tr>
</w:tbl>
${p(`<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="476250"/><wp:docPr id="1" name="Picture 1" descr="A buoy"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId7"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r><w:r><w:drawing><wp:inline><wp:docPr id="2" name="Chart" descr="A chart"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId8"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r><w:r><w:pict><v:shape><v:imagedata r:id="rId7" o:title="old"/></v:shape></w:pict></w:r>`)}
${p(`${r('Boxed: ')}<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>${p(r('In a text box'))}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>${p(r('In a text box, the old way'))}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`)}
${p(`${r('Noted')}<w:r><w:footnoteReference w:id="2"/></w:r>${r(' twice')}<w:r><w:endnoteReference w:id="1"/></w:r>`)}
<w:sdt><w:sdtContent>${p(r('Inside a content control'))}</w:sdtContent></w:sdt>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;

function wordFile(document = DOCUMENT, extra = {}) {
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': rootRels('word/document.xml'),
    'word/document.xml': document,
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/>
<Relationship Id="rId3" Type="${REL}/footnotes" Target="footnotes.xml"/><Relationship Id="rId4" Type="${REL}/endnotes" Target="endnotes.xml"/>
<Relationship Id="rId5" Type="${REL}/hyperlink" Target="https://example.com/chart?a=1&amp;b=2" TargetMode="External"/>
<Relationship Id="rId6" Type="${REL}/hyperlink" Target="javascript:alert(document.cookie)" TargetMode="External"/>
<Relationship Id="rId7" Type="${REL}/image" Target="media/image1.png"/>
<Relationship Id="rId8" Type="${REL}/image" Target="media/chart.emf"/>
<Relationship Id="rId9" Type="${REL}/image" Target="https://elsewhere.example/track.png" TargetMode="External"/></Relationships>`,
    'word/styles.xml': STYLES,
    'word/numbering.xml': NUMBERING,
    'word/footnotes.xml': `<w:footnotes ${W}><w:footnote w:type="separator" w:id="-1">${p('<w:r><w:separator/></w:r>')}</w:footnote><w:footnote w:id="2">${p(`<w:r><w:footnoteRef/></w:r>${r(' Measured at the pier.')}`)}</w:footnote></w:footnotes>`,
    'word/endnotes.xml': `<w:endnotes ${W}><w:endnote w:id="1">${p(r('An endnote.'))}</w:endnote></w:endnotes>`,
    'word/media/image1.png': PNG,
    'word/media/chart.emf': Buffer.from([1, 0, 0, 0, 108, 0, 0, 0, 0, 0, 0, 0]),
    ...extra,
  }, { store: ['word/media/image1.png'] });
}

describe('reading a Word document', () => {
  let doc;
  let texts;
  const textOf = (block) => block.runs.map((run) => run.text ?? (run.br ? '\n' : run.image ? '[img]' : '')).join('');
  const find = (start) => doc.blocks.find((block) => block.type === 'p' && textOf(block).startsWith(start));
  before(async () => {
    doc = await openDocument(wordFile(), { parseXml });
    texts = doc.blocks.map((block) => (block.type === 'p' ? textOf(block) : `<${block.type}>`));
  });

  test('headings, by the name of their style and through the styles they are based on', () => {
    assert.deepEqual(find('Tide report'), { type: 'p', kind: 'title', runs: [{ text: 'Tide report' }] });
    assert.deepEqual(find('Harbour'), { type: 'p', heading: 1, runs: [{ text: 'Harbour & coast' }] }, 'a heading keeps its text; its look is the viewer\'s');
    assert.equal(find('Named by another style').heading, 2);
  });

  test('bold, italic, underline, strike, colour, highlight, size, tabs and line breaks', () => {
    const runs = find('Plain, ').runs;
    const by = (text) => runs.find((run) => run.text === text);
    assert.deepEqual(by('Plain, '), { text: 'Plain, ' });
    assert.deepEqual(by('bold'), { text: 'bold', bold: true });
    assert.deepEqual(by('italic'), { text: 'italic', italic: true });
    assert.deepEqual(by('under'), { text: 'under', underline: true });
    assert.deepEqual(by('struck'), { text: 'struck', strike: true });
    assert.deepEqual(by('red'), { text: 'red', color: '#c00000' });
    assert.deepEqual(by('marked'), { text: 'marked', highlight: '#ffff00' });
    assert.deepEqual(by('strong'), { text: 'strong', bold: true }, 'a character style');
    assert.deepEqual(by('not bold'), { text: 'not bold' }, 'what the run says wins over its style');
    assert.deepEqual(by('2'), { text: '2', sup: true });
    assert.deepEqual(by(' big'), { text: ' big', size: 2 }, 'twice the size of the body text');
    assert.deepEqual(runs.slice(-4), [{ text: '\t' }, { text: 'tabbed' }, { br: true }, { text: 'next line' }]);
  });

  test('alignment and indents', () => {
    assert.deepEqual(find('Centred'), { type: 'p', align: 'center', runs: [{ text: 'Centred and italic by its style', italic: true }] });
    assert.equal(find('Right').align, 'right');
    assert.deepEqual([find('Both').align, find('Both').indent], ['justify', 3]);
  });

  test('numbered and bulleted lists, nested, each with its marker', () => {
    const lists = doc.blocks.filter((block) => block.list).map((block) => [textOf(block), block.list.label, block.list.level, block.list.ordered]);
    assert.deepEqual(lists, [
      ['One', '1.', 0, true],
      ['Two', '2.', 0, true],
      ['Two a', '2.a)', 1, true],
      ['Two b', '2.b)', 1, true],
      ['Deep', '(i)', 2, true],
      ['Three', '3.', 0, true],
      ['By its style', '4.', 0, true],
      ['Dot', '\u2022', 0, false],
      ['Ring', '\u25e6', 1, false],
      ['Starts at five', '5.', 0, true],
      ['Six', '6.', 0, true],
    ]);
    assert.deepEqual([listNumber(4, 'upperRoman'), listNumber(28, 'lowerLetter'), listNumber(3, 'decimalZero'), listNumber(2, 'none'), listNumber(1994, 'lowerRoman')], ['IV', 'bb', '03', '', 'mcmxciv']);
  });

  test('links: web and mail only, never script', () => {
    const runs = find('See ').runs;
    const link = (text) => runs.find((run) => run.text === text)?.href;
    assert.equal(link('the chart'), 'https://example.com/chart?a=1&b=2');
    assert.equal(link(' here'), 'https://example.com/chart?a=1&b=2');
    assert.deepEqual(runs.find((run) => run.text === 'the chart'), { text: 'the chart', href: 'https://example.com/chart?a=1&b=2' }, 'a link is drawn as a link, not in the colour the file gave it');
    assert.equal(link('a script'), undefined);
    assert.equal(link('the top'), undefined);
    assert.equal(link('write to us'), 'mailto:harbour@example.com');
    assert.equal(link('field script'), undefined);
    assert.equal(link('.'), undefined, 'a field ends where it ends');
    assert.equal(runs.some((run) => (run.text ?? '').includes('HYPERLINK')), false, 'the instruction of a field is never shown');
    assert.equal(safeLink('https://example.com/a b'), 'https://example.com/a%20b');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' data:text/html,x', 'file:///etc/passwd', 'vbscript:x', '/relative', 'ftp://example.com/']) assert.equal(safeLink(bad), null, bad);
  });

  test('tracked changes, fields, content controls and maths fall back to their text', () => {
    assert.equal(textOf(find('Kept ')), 'Kept added 7 nestedx=1');
    assert.ok(texts.includes('Inside a content control'));
  });

  test('page breaks become their own block', () => {
    const at = texts.indexOf('Before');
    assert.deepEqual(texts.slice(at, at + 9), ['Before', '<break>', 'After', '<break>', 'New page', 'End of a section, new[Chart]', '<break>', 'Same page', '<table>'],
      'a break in a line, a break before a paragraph, and the end of a section; hidden text stays hidden');
  });

  test('tables: spans across and down, header rows, shading, tables in tables', () => {
    const table = doc.blocks.find((block) => block.type === 'table');
    assert.deepEqual(table.widths, [0.6, 0.2, 0.2]);
    assert.deepEqual(table.rows.map((row) => row.header), [true, false, false]);
    const shape = table.rows.map((row) => row.cells.map((cell) => [cell.colspan, cell.rowspan, cell.blocks.map((b) => (b.type === 'p' ? textOf(b) : `<${b.type}>`)).join('|')]));
    assert.deepEqual(shape, [
      [[1, 1, 'Port'], [2, 1, 'Water']],
      [[1, 2, 'Aber'], [1, 1, 'High'], [1, 1, '4.2']],
      [[1, 1, 'Low'], [1, 1, '<table>|']],
    ]);
    assert.equal(table.rows[0].cells[0].fill, '#d9e2f3');
  });

  test('pictures inside the file are read; anything else is named in words', () => {
    const runs = doc.blocks.find((block) => block.type === 'p' && block.runs.some((run) => run.image)).runs;
    assert.equal(runs.length, 4);
    assert.deepEqual({ ...runs[0].image, data: runs[0].image.data.length }, { data: PNG.length, mime: 'image/png', width: 100, height: 50, alt: 'A buoy' });
    assert.deepEqual(runs[1], { text: '[Picture: A chart]', italic: true }, 'a picture no browser draws');
    assert.deepEqual(runs[2], { text: '[Picture]', italic: true }, 'a picture kept on another server is never fetched');
    assert.equal(runs[3].image.mime, 'image/png', 'a picture drawn the old way');
    assert.equal(pictureType(new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))), null, 'an SVG inside a document is not drawn');
  });

  test('text boxes and notes', () => {
    const at = texts.indexOf('Boxed: ');
    assert.equal(doc.blocks[at + 1].type, 'box');
    assert.deepEqual(doc.blocks[at + 1].blocks.map(textOf), ['In a text box']);
    assert.equal(doc.blocks.filter((block) => block.type === 'box').length, 1, 'the newer drawing is used, not both');
    assert.deepEqual(find('Noted').runs, [{ text: 'Noted' }, { text: '1', sup: true }, { text: ' twice' }, { text: 'i', sup: true }]);
    assert.deepEqual(doc.notes.map((note) => [note.label, note.blocks.map(textOf).join('')]), [['1', ' Measured at the pier.'], ['i', 'An endnote.']]);
    assert.equal(doc.more, false);
  });

  test('a document without styles or numbering still reads', async () => {
    const bare = zip({ 'word/document.xml': `<w:document ${W}><w:body>${p(r('Only this'))}${item('Loose', 9)}</w:body></w:document>` });
    const read = await openDocument(bare, { parseXml });
    assert.deepEqual(read.blocks, [{ type: 'p', runs: [{ text: 'Only this' }] }, { type: 'p', runs: [{ text: 'Loose' }] }]);
  });

  test('a very long document is cut, and says so', async () => {
    const long = `<w:document ${W}><w:body>${Array.from({ length: 40 }, (_, i) => p(r(`Line ${i}`))).join('')}</w:body></w:document>`;
    const read = await openDocument(zip({ 'word/document.xml': long }), { parseXml, limits: { blocks: 10, depth: 4, documentBytes: 1024 * 1024, pictures: 1, pictureBytes: 10, picturesBytes: 10 } });
    assert.deepEqual([read.blocks.length, read.more], [10, true]);
    // Tables nested without end stop at the depth limit instead of running away.
    let nested = p(r('bottom'));
    for (let i = 0; i < 40; i += 1) nested = `<w:tbl><w:tr><w:tc>${nested}</w:tc></w:tr></w:tbl>`;
    const deep = await openDocument(zip({ 'word/document.xml': `<w:document ${W}><w:body>${nested}</w:body></w:document>` }), { parseXml });
    let depth = 0;
    for (let block = deep.blocks[0]; block && block.type === 'table'; block = block.rows[0]?.cells[0]?.blocks[0]) depth += 1;
    assert.ok(depth > 0 && depth <= 12, `stopped at ${depth} tables deep`);
  });

  test('what is not a Word document', async () => {
    await assert.rejects(openDocument(zip({ 'xl/workbook.xml': '<workbook/>' }), { parseXml }), /not a Word document/);
    await assert.rejects(openDocument(zip({ 'word/document.xml': '<html><body/></html>' }), { parseXml }), /not a Word document/);
    await assert.rejects(openDocument(zip({ 'word/document.xml': `<!DOCTYPE w:document [<!ENTITY x "y">]><w:document ${W}><w:body/></w:document>` }), { parseXml }), ReadError);
    await assert.rejects(openDocument(new Uint8Array(Buffer.from('{\\rtf1 this is rich text, not a zip at all}')), { parseXml }), /not a zip/);
  });
});

// ---------------------------------------------------------------- TIFF

/** Writes a little-endian TIFF with one strip. `tags` maps a tag to a number or a list of numbers. */
function tiff(tags, strip, { big = false } = {}) {
  const entries = Object.entries({ ...tags, 273: 0, 279: strip.length }).map(([tag, value]) => [Number(tag), [].concat(value)]).sort((a, b) => a[0] - b[0]);
  const headSize = 8 + 2 + entries.length * 12 + 4;
  let extra = Buffer.alloc(0);
  const dir = Buffer.alloc(2 + entries.length * 12 + 4);
  const u16 = (buf, value, at) => (big ? buf.writeUInt16BE(value, at) : buf.writeUInt16LE(value, at));
  const u32 = (buf, value, at) => (big ? buf.writeUInt32BE(value, at) : buf.writeUInt32LE(value, at));
  u16(dir, entries.length, 0);
  const pending = [];
  entries.forEach(([tag, values], i) => {
    const at = 2 + i * 12;
    const long = tag === 273 || tag === 279 || tag === 256 || tag === 257;
    u16(dir, tag, at);
    u16(dir, long ? 4 : 3, at + 2);
    u32(dir, values.length, at + 4);
    const size = (long ? 4 : 2) * values.length;
    if (size <= 4) {
      values.forEach((value, k) => (long ? u32(dir, value, at + 8 + k * 4) : u16(dir, value, at + 8 + k * 2)));
      if (tag === 273) pending.push(at + 8);
    } else {
      const block = Buffer.alloc(size);
      values.forEach((value, k) => (long ? u32(block, value, k * 4) : u16(block, value, k * 2)));
      u32(dir, headSize + extra.length, at + 8);
      extra = Buffer.concat([extra, block]);
    }
  });
  for (const at of pending) u32(dir, headSize + extra.length, at);
  const head = Buffer.alloc(8);
  head.write(big ? 'MM' : 'II');
  u16(head, 42, 2);
  u32(head, 8, 4);
  return new Uint8Array(Buffer.concat([head, dir, extra, Buffer.from(strip)]));
}

/** TIFF's LZW with no matching at all: every byte goes out as its own nine-bit code. */
function lzwLiteral(data) {
  const codes = [256];
  data.forEach((byte, i) => {
    if (i > 0 && i % 200 === 0) codes.push(256); // start afresh before the codes would grow wider
    codes.push(byte);
  });
  codes.push(257);
  const out = [];
  let bits = 0;
  let held = 0;
  for (const code of codes) {
    bits = (bits << 9) | code;
    held += 9;
    while (held >= 8) {
      out.push((bits >> (held - 8)) & 0xff);
      held -= 8;
    }
    bits &= (1 << held) - 1;
  }
  if (held > 0) out.push((bits << (8 - held)) & 0xff);
  return Buffer.from(out);
}

describe('reading a TIFF picture', () => {
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30, 40, 50, 60, 70, 80, 90]); // 3 by 2
  const want = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255];
  const base = { 256: 3, 257: 2, 258: [8, 8, 8], 259: 1, 262: 2, 277: 3, 278: 2 };

  test('plain RGB, in either byte order', async () => {
    for (const big of [false, true]) {
      const picture = await decodeTiff(tiff(base, rgb, { big }));
      assert.deepEqual([picture.width, picture.height, [...picture.data]], [3, 2, want]);
    }
  });

  test('PackBits, LZW and Deflate, and the horizontal predictor', async () => {
    const packed = Buffer.from([0x11, ...rgb]); // one literal run of 18 bytes
    assert.deepEqual([...(await decodeTiff(tiff({ ...base, 259: 32773 }, packed))).data], want);
    const runs = Buffer.from([0xfe, 7, 0xfe, 7, 0xfe, 7, 0xfb, 9]); // 3 + 3 + 3 sevens... and six nines
    assert.deepEqual([...(await decodeTiff(tiff({ 256: 5, 257: 3, 258: 8, 259: 32773, 262: 1, 277: 1, 278: 3 }, runs))).data].filter((_, i) => i % 4 === 0), [7, 7, 7, 7, 7, 7, 7, 7, 7, 9, 9, 9, 9, 9, 9]);
    assert.deepEqual([...(await decodeTiff(tiff({ ...base, 259: 5 }, lzwLiteral(rgb)))).data], want);
    assert.deepEqual([...(await decodeTiff(tiff({ ...base, 259: 8 }, zlib.deflateSync(rgb)))).data], want);
    // With the predictor each sample is stored as its difference from the pixel before.
    const diff = Buffer.from(rgb);
    for (let row = 0; row < 2; row += 1) for (let i = row * 9 + 8; i >= row * 9 + 3; i -= 1) diff[i] = (diff[i] - diff[i - 3]) & 0xff;
    assert.deepEqual([...(await decodeTiff(tiff({ ...base, 259: 5, 317: 2 }, lzwLiteral(diff)))).data], want);
    const long = Buffer.from(Array.from({ length: 30 * 25 * 3 }, (_, i) => (i * 37) % 251));
    const picture = await decodeTiff(tiff({ ...base, 256: 30, 257: 25, 278: 25, 259: 5 }, lzwLiteral(long)));
    assert.deepEqual([...picture.data].filter((_, i) => i % 4 !== 3), [...long], 'a stream long enough to start its table afresh');
  });

  test('grey, black and white, palette, alpha and 16 bits', async () => {
    const grey = await decodeTiff(tiff({ 256: 2, 257: 1, 258: 8, 259: 1, 262: 1, 277: 1 }, Buffer.from([0, 200])));
    assert.deepEqual([...grey.data], [0, 0, 0, 255, 200, 200, 200, 255]);
    const bits = await decodeTiff(tiff({ 256: 10, 257: 1, 258: 1, 259: 1, 262: 0, 277: 1 }, Buffer.from([0b10100000, 0b01000000])));
    assert.deepEqual([...bits.data].filter((_, i) => i % 4 === 0), [0, 255, 0, 255, 255, 255, 255, 255, 255, 0], 'white is zero here');
    const map = [...[0, 65535, 0, 0], ...[0, 0, 65535, 0], ...[0, 0, 0, 65535]];
    const palette = await decodeTiff(tiff({ 256: 4, 257: 1, 258: 2, 259: 1, 262: 3, 277: 1, 320: map }, Buffer.from([0b00011011])));
    assert.deepEqual([...palette.data], [0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]);
    const alpha = await decodeTiff(tiff({ 256: 2, 257: 1, 258: [8, 8, 8, 8], 259: 1, 262: 2, 277: 4, 338: 2 }, Buffer.from([1, 2, 3, 128, 4, 5, 6, 0])));
    assert.deepEqual([...alpha.data], [1, 2, 3, 128, 4, 5, 6, 0]);
    const deep = await decodeTiff(tiff({ 256: 1, 257: 1, 258: [16, 16, 16], 259: 1, 262: 2, 277: 3 }, Buffer.from([0x34, 0x12, 0xff, 0xff, 0x00, 0x80])));
    assert.deepEqual([...deep.data], [0x12, 0xff, 0x80, 255]);
    const turned = await decodeTiff(tiff({ ...base, 274: 6 }, rgb));
    assert.deepEqual([turned.width, turned.height, [...turned.data.subarray(0, 8)]], [2, 3, [10, 20, 30, 255, 255, 0, 0, 255]], 'a picture stored on its side is stood up');
  });

  test('what cannot be shown is refused in plain words, never drawn wrong', async () => {
    await assert.rejects(decodeTiff(tiff({ ...base, 259: 7 }, rgb)), /JPEG compression/);
    await assert.rejects(decodeTiff(tiff({ ...base, 259: 4, 258: 1, 277: 1 }, rgb)), /fax compression/);
    await assert.rejects(decodeTiff(tiff({ ...base, 262: 5, 258: [8, 8, 8, 8], 277: 4 }, rgb)), /CMYK/);
    await assert.rejects(decodeTiff(tiff({ ...base, 284: 2 }, rgb)), /separate colour planes/);
    await assert.rejects(decodeTiff(tiff({ ...base, 256: 60000, 257: 60000 }, rgb)), /too large/);
    await assert.rejects(decodeTiff(new Uint8Array(Buffer.from('GIF89a, not a TIFF'))), /not a TIFF/);
    await assert.rejects(decodeTiff(tiff({ ...base, 259: 5 }, Buffer.from([0xff, 0xff, 0xff, 0xff]))), /damaged/);
    const error = await decodeTiff(new Uint8Array(3)).catch((err) => err);
    assert.equal(error.plain, true);
    // Short data gives a picture with the missing part blank, not a crash.
    const short = await decodeTiff(tiff(base, rgb.subarray(0, 9)));
    assert.deepEqual([...short.data.subarray(12)], [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  });
});

// ---------------------------------------------------------------- the client's own rules

describe('the viewer keeps to the rules of the page', () => {
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public');
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  const mine = ['viewer.js', 'office.js', 'zip.js', 'numfmt.js', 'tiff.js', 'filetypes.js', 'files.js'];

  test('nothing from a file is ever placed in the page as HTML', () => {
    for (const name of mine) {
      const source = read(name);
      assert.doesNotMatch(source, /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|srcdoc|\beval\(|new Function/, name);
      assert.doesNotMatch(source, /parseFromString\([^)]*text\/html/, name);
      assert.doesNotMatch(source, /setAttribute\(\s*['"]style['"]/, `${name} sets no inline style attribute, which the page's policy forbids`);
    }
    assert.match(read('office.js'), /parseFromString\(text, 'application\/xml'\)/);
    // The one frame the viewer makes is for a PDF the server has vouched for; SVG only ever goes through <img>.
    const viewer = read('viewer.js');
    assert.equal(viewer.match(/h\('iframe'/g).length, 1);
    assert.match(viewer, /start\.type !== 'application\/pdf' \|\| !marked/);
    assert.doesNotMatch(viewer, /h\('(object|embed)'/);
  });

  test('the viewer fetches only from this server', () => {
    for (const name of mine) {
      const source = read(name);
      assert.doesNotMatch(source, /fetch\(\s*['"`]https?:/, name);
      assert.doesNotMatch(source, /XMLHttpRequest|WebSocket|sendBeacon|importScripts/, name);
    }
    assert.match(read('filetypes.js'), /fileUrl = \(token\) => `\/api\/files\/\$\{token\}`/);
  });

  test('links made from a document open safely', () => {
    const viewer = read('viewer.js');
    for (const link of viewer.match(/target: '_blank'[^}]*/g)) assert.match(link, /rel: 'noopener noreferrer'/);
    assert.match(read('office.js'), /\['http:', 'https:', 'mailto:'\]\.includes\(parsed\.protocol\)/);
  });

  test('product text has no long dashes, and the stylesheet no text under 11 pixels', () => {
    for (const name of [...mine, 'viewer.css']) assert.doesNotMatch(read(name), /[\u2013\u2014]/, name);
    const css = read('viewer.css');
    for (const [, size] of css.matchAll(/font(?:-size)?:[^;{}]*?\b(\d+(?:\.\d+)?)px/g)) assert.ok(Number(size) >= 11, `${size}px`);
    assert.match(css, /prefers-reduced-motion: no-preference/);
    assert.doesNotMatch(css.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*$/, ''), /animation:|transition:/, 'all motion sits behind the reduced motion question');
  });
});
