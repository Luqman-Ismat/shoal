// Reading Word (.docx) and Excel (.xlsx) files, and CSV, into plain data that the
// viewer draws. Nothing here touches the page: the only thing borrowed from the
// browser is its XML parser, handed in so the rest can be tested without one.
//
// These files come from strangers. Only the parts that are needed are unpacked,
// each under a size limit; anything that points outside the file is ignored; and
// the result is plain text and numbers that the viewer places as text, never as markup.

import { openZip, ReadError, resolvePart, relsPath, decodeText } from './zip.js';
import { builtInFormat, formatValue, isDateFormat, general } from './numfmt.js';

export { ReadError };

export const LIMITS = {
  rows: 2000,                       // rows of a sheet that are drawn
  cols: 100,                        // columns of a sheet that are drawn
  sheetBytes: 24 * 1024 * 1024,     // unpacked size of a sheet that is read; a larger sheet is read up to here
  stringsBytes: 32 * 1024 * 1024,   // unpacked size of a workbook's shared text
  merges: 5000,
  sheets: 200,
  documentBytes: 32 * 1024 * 1024,  // unpacked size of a document's text
  blocks: 20000,                    // paragraphs and tables of a document that are drawn
  depth: 12,                        // tables inside tables
  pictures: 200,
  pictureBytes: 12 * 1024 * 1024,   // one picture inside a document
  picturesBytes: 48 * 1024 * 1024,  // all pictures inside a document
  textBytes: 1024 * 1024,           // a plain text file
  csvBytes: 8 * 1024 * 1024,        // a CSV file
};

// ---------------------------------------------------------------- XML

/**
 * Parses XML with the browser's own parser, as XML and never as HTML. A part
 * that declares a document type is refused: Office never writes one, and it is
 * the only way an XML file can pull in entities.
 */
export function domXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) throw new ReadError('This file is damaged and could not be read.');
  return doc.documentElement;
}

/** True when XML text declares a document type before its first element. */
export function hasDoctype(text) {
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    while (at < text.length && text.charCodeAt(at) <= 32) at += 1;
    let close = null;
    if (text.startsWith('<?', at)) close = '?>';
    else if (text.startsWith('<!--', at)) close = '-->';
    else return text.startsWith('<!', at);
    const next = text.indexOf(close, at);
    if (next === -1) return true;
    at = next + close.length;
  }
}

function parsePart(text, parseXml) {
  if (hasDoctype(text)) throw new ReadError('This file is damaged and could not be read.');
  return parseXml(text);
}

// Elements are found by their local name, so a file that picks other prefixes still reads.
const kids = (el, name) => {
  const out = [];
  if (!el) return out;
  const list = el.children;
  for (let i = 0; i < list.length; i += 1) if (list[i].localName === name) out.push(list[i]);
  return out;
};
const kid = (el, name) => {
  if (!el) return null;
  const list = el.children;
  for (let i = 0; i < list.length; i += 1) if (list[i].localName === name) return list[i];
  return null;
};
/** An attribute by its local name, whatever its prefix. */
const attr = (el, name) => {
  if (!el) return null;
  const direct = el.getAttribute(name);
  if (direct !== null && direct !== undefined) return direct;
  const list = el.attributes;
  for (let i = 0; i < list.length; i += 1) if (list[i].localName === name) return list[i].value;
  return null;
};
/** The first element with a local name anywhere below, looking no deeper than `depth`. */
function find(el, name, depth = 12) {
  const list = el.children;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].localName === name) return list[i];
    if (depth > 0) {
      const found = find(list[i], name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

/** The relationships of a part: what each id points at, inside the file or outside it. */
async function relations(zip, part, parseXml) {
  const map = new Map();
  const source = await zip.text(relsPath(part), { max: 4 * 1024 * 1024 });
  if (!source) return map;
  for (const rel of kids(parsePart(source.text, parseXml), 'Relationship')) {
    const id = attr(rel, 'Id');
    const target = attr(rel, 'Target') ?? '';
    const type = (attr(rel, 'Type') ?? '').split('/').pop();
    if (attr(rel, 'TargetMode') === 'External') map.set(id, { type, external: true, url: target });
    else {
      const path = resolvePart(part, target);
      if (path !== null) map.set(id, { type, external: false, path });
    }
  }
  return map;
}

/** A link a document may carry: web and mail addresses only. */
export function safeLink(url) {
  try {
    const parsed = new URL(String(url).trim());
    return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Office writes characters XML cannot hold as _xHHHH_. */
const unescape = (text) => (text.includes('_x') ? text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))) : text);

// ---------------------------------------------------------------- Excel

/** "BC12" as a row and a column counted from zero, or null. */
export function cellAddress(ref) {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref ?? '');
  if (!match) return null;
  let col = 0;
  for (const ch of match[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(match[2]) - 1, col: col - 1 };
}

/** The letters over a column: 0 is A, 26 is AA. */
export function columnName(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** The text of a shared or inline string: its plain text, or its styled runs joined. */
function stringText(si) {
  let text = '';
  const list = si.children;
  for (let i = 0; i < list.length; i += 1) {
    const name = list[i].localName;
    if (name === 't') text += list[i].textContent;
    else if (name === 'r') text += kids(list[i], 't').map((t) => t.textContent).join('');
  }
  return unescape(text);
}

function readStyles(root) {
  const custom = new Map();
  for (const fmt of kids(kid(root, 'numFmts'), 'numFmt')) custom.set(Number(attr(fmt, 'numFmtId')), attr(fmt, 'formatCode') ?? '');
  const bold = kids(kid(root, 'fonts'), 'font').map((font) => {
    const b = kid(font, 'b');
    return Boolean(b) && !['0', 'false'].includes(attr(b, 'val') ?? '1');
  });
  return kids(kid(root, 'cellXfs'), 'xf').map((xf) => {
    const id = Number(attr(xf, 'numFmtId') ?? 0);
    const code = custom.get(id) ?? builtInFormat(id);
    const align = attr(kid(xf, 'alignment'), 'horizontal');
    return {
      code: code && !/^general$/i.test(code) ? code : null,
      date: isDateFormat(code),
      bold: bold[Number(attr(xf, 'fontId') ?? 0)] === true,
      align: ['left', 'center', 'right'].includes(align) ? align : null,
    };
  });
}

/** Cuts the text of a sheet that was read only in part back to its last whole row, and closes it. */
export function closeCutSheet(text) {
  let end = -1;
  let prefix = '';
  const pattern = /<\/([A-Za-z_][\w.-]*:)?row\s*>/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    end = match.index + match[0].length;
    prefix = match[1] ?? '';
  }
  if (end === -1) throw new ReadError('This sheet is too large to show here.');
  return `${text.slice(0, end)}</${prefix}sheetData></${prefix}worksheet>`;
}

function readSheet(root, { strings, styles, date1904, limits }) {
  const rows = [];
  let rowCount = 0;
  let colCount = 0;
  let moreRows = false;
  let moreCols = false;
  let rowAt = -1;
  // The rows are walked in place and left as soon as the limit is reached, however many follow.
  const rowList = kid(root, 'sheetData')?.children ?? [];
  for (let n = 0; n < rowList.length; n += 1) {
    const rowEl = rowList[n];
    if (rowEl.localName !== 'row') continue;
    const r = Number(rowEl.getAttribute('r'));
    rowAt = Number.isInteger(r) && r > 0 ? r - 1 : rowAt + 1;
    if (rowAt >= limits.rows) {
      moreRows = true;
      break;
    }
    let colAt = -1;
    let row = null;
    const cells = rowEl.children;
    for (let i = 0; i < cells.length; i += 1) {
      const c = cells[i];
      if (c.localName !== 'c') continue;
      const where = cellAddress(c.getAttribute('r'));
      colAt = where ? where.col : colAt + 1;
      if (colAt >= limits.cols) {
        moreCols = true;
        continue;
      }
      const type = c.getAttribute('t') ?? 'n';
      const style = styles[Number(c.getAttribute('s') ?? 0)] ?? null;
      const v = kid(c, 'v');
      const f = kid(c, 'f');
      const raw = v ? v.textContent : null;
      let cell = null;
      if (type === 's') {
        const text = strings[Number(raw)];
        if (text !== undefined && text !== '') cell = { text, kind: 'text' };
      } else if (type === 'inlineStr') {
        const is = kid(c, 'is');
        const text = is ? stringText(is) : '';
        if (text !== '') cell = { text, kind: 'text' };
      } else if (type === 'str') {
        if (raw) cell = { text: unescape(raw), kind: 'text' };
      } else if (type === 'b') {
        if (raw !== null) cell = { text: raw === '1' || raw === 'true' ? 'TRUE' : 'FALSE', kind: 'bool' };
      } else if (type === 'e') {
        if (raw) cell = { text: raw, kind: 'error' };
      } else if (type === 'd') {
        if (raw) cell = { text: raw.replace('T', ' ').replace(/Z$/, ''), kind: 'date' };
      } else if (raw !== null && raw !== '') {
        const number = Number(raw);
        if (Number.isFinite(number)) {
          cell = { text: (style?.code ? formatValue(number, style.code, { date1904 }) : general(number)).trim(), kind: style?.date ? 'date' : 'number', value: number };
        } else cell = { text: raw, kind: 'text' };
      }
      // A formula shared down a column is written out once; the cells after it only point back at it.
      if (f && cell && f.textContent) cell.formula = `=${f.textContent}`;
      if (cell) {
        if (style?.bold) cell.bold = true;
        if (style?.align) cell.align = style.align;
        (row ??= [])[colAt] = cell;
        if (colAt + 1 > colCount) colCount = colAt + 1;
      }
    }
    if (row) {
      rows[rowAt] = row;
      rowCount = rowAt + 1;
    }
  }

  const merges = [];
  for (const merge of kids(kid(root, 'mergeCells'), 'mergeCell').slice(0, limits.merges)) {
    const [a, b] = (attr(merge, 'ref') ?? '').split(':').map(cellAddress);
    if (!a || !b) continue;
    const top = Math.min(a.row, b.row);
    const left = Math.min(a.col, b.col);
    const height = Math.min(Math.max(a.row, b.row), limits.rows - 1) - top + 1;
    const width = Math.min(Math.max(a.col, b.col), limits.cols - 1) - left + 1;
    if (height < 1 || width < 1 || (height === 1 && width === 1)) continue;
    merges.push({ row: top, col: left, rows: height, cols: width });
    rowCount = Math.max(rowCount, Math.min(top + height, limits.rows));
    colCount = Math.max(colCount, Math.min(left + width, limits.cols));
  }

  // A column's width is given in characters of the sheet's own font.
  const widths = [];
  for (const col of kids(kid(root, 'cols'), 'col')) {
    const width = Number(attr(col, 'width'));
    const from = Number(attr(col, 'min'));
    const to = Math.min(Number(attr(col, 'max')), limits.cols);
    if (!Number.isFinite(width) || !(from >= 1) || !(to >= from)) continue;
    for (let n = from; n <= to; n += 1) widths[n - 1] = Math.max(28, Math.min(640, Math.round(width * 7 + 5)));
  }

  return { rows, rowCount, colCount, merges, widths, more: { rows: moreRows, cols: moreCols, cut: false } };
}

/**
 * Opens a workbook. Its sheets are listed at once; each sheet is unpacked and
 * read only when it is asked for, and at most `LIMITS.rows` by `LIMITS.cols` of it is kept.
 */
export async function openWorkbook(bytes, { parseXml = domXml, limits = LIMITS } = {}) {
  const zip = openZip(bytes);
  const xml = async (path, max) => {
    const part = await zip.text(path, { max });
    return part ? parsePart(part.text, parseXml) : null;
  };

  const top = await relations(zip, '', parseXml);
  const main = [...top.values()].find((rel) => rel.type === 'officeDocument' && !rel.external)?.path ?? 'xl/workbook.xml';
  const book = await xml(main, 8 * 1024 * 1024);
  if (!book || book.localName !== 'workbook') throw new ReadError('This file is not an Excel workbook.');
  const rels = await relations(zip, main, parseXml);
  const byType = (type) => [...rels.values()].find((rel) => rel.type === type && !rel.external)?.path;

  const date1904 = ['1', 'true'].includes(attr(kid(book, 'workbookPr'), 'date1904') ?? '');
  const sheets = [];
  for (const sheet of kids(kid(book, 'sheets'), 'sheet').slice(0, limits.sheets)) {
    const rel = rels.get(attr(sheet, 'id'));
    // Only sheets of cells are shown: a chart sheet has nothing to put in a grid.
    if (!rel || rel.external || rel.type !== 'worksheet') continue;
    sheets.push({ name: attr(sheet, 'name') ?? `Sheet ${sheets.length + 1}`, hidden: (attr(sheet, 'state') ?? 'visible') !== 'visible', path: rel.path });
  }
  if (sheets.length === 0) throw new ReadError('This workbook has no sheets to show.');

  let shared = null;
  async function load() {
    if (shared) return shared;
    const stylesRoot = await xml(byType('styles') ?? 'xl/styles.xml', 16 * 1024 * 1024);
    const stringsRoot = await xml(byType('sharedStrings') ?? 'xl/sharedStrings.xml', limits.stringsBytes);
    shared = {
      styles: stylesRoot ? readStyles(stylesRoot) : [],
      strings: stringsRoot ? kids(stringsRoot, 'si').map(stringText) : [],
    };
    return shared;
  }

  const cache = new Map();
  async function sheet(index) {
    if (cache.has(index)) return cache.get(index);
    const { styles, strings } = await load();
    const part = await zip.text(sheets[index].path, { max: limits.sheetBytes, partial: true });
    if (!part) throw new ReadError('This sheet is missing from the file.');
    const root = parsePart(part.cut ? closeCutSheet(part.text) : part.text, parseXml);
    const data = readSheet(root, { strings, styles, date1904, limits });
    data.more.cut = part.cut;
    data.name = sheets[index].name;
    cache.set(index, data);
    return data;
  }

  return { sheets: sheets.map(({ name, hidden }) => ({ name, hidden })), date1904, sheet };
}

// ---------------------------------------------------------------- CSV

/** Picks the character that separates the fields of a CSV by trying each on its first lines. */
export function sniffDelimiter(text) {
  const sample = text.slice(0, 64 * 1024);
  let best = ',';
  let bestScore = 0;
  for (const delimiter of [',', ';', '\t', '|']) {
    const { rows } = parseDelimited(sample, { delimiter, maxRows: 12, maxCols: 1000 });
    const full = sample.length < text.length ? rows.slice(0, -1) : rows;
    const counts = full.map((row) => row.length).filter((n) => n > 0);
    if (counts.length === 0) continue;
    const width = counts[0];
    // A real separator gives every line the same number of fields, and more than one.
    const score = width > 1 && counts.every((n) => n === width) ? width * 1000 : Math.min(...counts) > 1 ? Math.min(...counts) : 0;
    if (score > bestScore) {
      best = delimiter;
      bestScore = score;
    }
  }
  return best;
}

/** Reads separated text into rows of fields. Quoted fields may hold the separator, quotes and line breaks. */
export function parseDelimited(text, { delimiter = ',', maxRows = LIMITS.rows, maxCols = LIMITS.cols } = {}) {
  const rows = [];
  let row = [];
  let moreRows = false;
  let moreCols = false;
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const size = text.length;
  const push = (field) => {
    if (row.length < maxCols) row.push(field);
    else moreCols = true;
  };
  while (at < size) {
    if (rows.length >= maxRows) {
      moreRows = true;
      break;
    }
    let field = '';
    if (text[at] === '"') {
      at += 1;
      for (;;) {
        const quote = text.indexOf('"', at);
        if (quote === -1) {
          field += text.slice(at);
          at = size;
          break;
        }
        field += text.slice(at, quote);
        if (text[quote + 1] === '"') {
          field += '"';
          at = quote + 2;
        } else {
          at = quote + 1;
          break;
        }
      }
      // Whatever trails a closing quote up to the next separator belongs to the field.
      const stop = nextStop(text, at, delimiter);
      field += text.slice(at, stop);
      at = stop;
    } else {
      const stop = nextStop(text, at, delimiter);
      field = text.slice(at, stop);
      at = stop;
    }
    push(field);
    if (at >= size) break;
    if (text[at] === delimiter) {
      at += 1;
      if (at >= size) push('');
      continue;
    }
    at += text[at] === '\r' && text[at + 1] === '\n' ? 2 : 1;
    rows.push(row);
    row = [];
  }
  if (row.length > 0 && !moreRows) rows.push(row);
  return { rows, more: { rows: moreRows, cols: moreCols } };
}

function nextStop(text, from, delimiter) {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === delimiter || ch === '\n' || ch === '\r') return i;
  }
  return text.length;
}

const NUMBER_LIKE = /^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?(e[-+]?\d+)?%?$/i;

/** A CSV as the same kind of sheet a workbook gives, so one grid draws both. */
export function sheetFromText(text, { delimiter = sniffDelimiter(text), limits = LIMITS } = {}) {
  const parsed = parseDelimited(text, { delimiter, maxRows: limits.rows, maxCols: limits.cols });
  let colCount = 0;
  const rows = parsed.rows.map((fields) => {
    colCount = Math.max(colCount, fields.length);
    return fields.map((field) => (field === '' ? undefined : { text: field, kind: /\d/.test(field) && NUMBER_LIKE.test(field.trim()) ? 'number' : 'text' }));
  });
  return { name: '', rows, rowCount: rows.length, colCount, merges: [], widths: [], more: { ...parsed.more, cut: false } };
}

// ---------------------------------------------------------------- Word

const HIGHLIGHTS = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#0000ff', red: '#ff0000',
  darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080', darkRed: '#800000',
  darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000000', white: '#ffffff',
};

const PICTURE_TYPES = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/gif', [0x47, 0x49, 0x46, 0x38]],
  ['image/bmp', [0x42, 0x4d]],
];

/** The type of a picture a browser can draw, told from its bytes, or null. */
export function pictureType(bytes) {
  for (const [type, magic] of PICTURE_TYPES) if (magic.every((byte, i) => bytes[i] === byte)) return type;
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

const on = (el) => Boolean(el) && !['0', 'false', 'none', 'off'].includes(attr(el, 'val') ?? '1');

/** What a run of text looks like, from one <w:rPr>. Only what is said there is set. */
function runLook(rPr) {
  const look = {};
  if (!rPr) return look;
  const list = rPr.children;
  for (let i = 0; i < list.length; i += 1) {
    const el = list[i];
    switch (el.localName) {
      case 'b': look.bold = on(el); break;
      case 'i': look.italic = on(el); break;
      case 'u': look.underline = on(el); break;
      case 'strike': case 'dstrike': look.strike = on(el); break;
      case 'vanish': look.hidden = on(el); break;
      case 'vertAlign': {
        const value = attr(el, 'val');
        look.sup = value === 'superscript';
        look.sub = value === 'subscript';
        break;
      }
      case 'color': {
        const value = attr(el, 'val') ?? '';
        look.color = /^[0-9a-fA-F]{6}$/.test(value) ? `#${value.toLowerCase()}` : null;
        break;
      }
      case 'highlight': look.highlight = HIGHLIGHTS[attr(el, 'val')] ?? null; break;
      case 'sz': {
        const half = Number(attr(el, 'val'));
        if (half > 0) look.size = half;
        break;
      }
      case 'rStyle': look.style = attr(el, 'val'); break;
      default:
    }
  }
  return look;
}

const ALIGN = { left: null, start: null, center: 'center', right: 'right', end: 'right', both: 'justify', distribute: 'justify' };

/** What a paragraph says about itself in one <w:pPr>. */
function paragraphLook(pPr) {
  const look = {};
  if (!pPr) return look;
  const list = pPr.children;
  for (let i = 0; i < list.length; i += 1) {
    const el = list[i];
    switch (el.localName) {
      case 'pStyle': look.style = attr(el, 'val'); break;
      case 'jc': look.align = ALIGN[attr(el, 'val')] ?? null; break;
      case 'outlineLvl': {
        const level = Number(attr(el, 'val'));
        if (level >= 0 && level < 9) look.outline = level;
        break;
      }
      case 'numPr': {
        const id = attr(kid(el, 'numId'), 'val');
        look.list = id === null ? undefined : { id, level: Math.min(8, Math.max(0, Number(attr(kid(el, 'ilvl'), 'val') ?? 0) || 0)) };
        break;
      }
      case 'ind': {
        const left = Number(attr(el, 'left') ?? attr(el, 'start') ?? 0);
        if (left > 0) look.indent = left;
        break;
      }
      case 'pageBreakBefore': look.breakBefore = on(el); break;
      // The last paragraph of a section carries the section's settings: a new section starts a new page unless it says otherwise.
      case 'sectPr': look.breakAfter = (attr(kid(el, 'type'), 'val') ?? 'nextPage') !== 'continuous'; break;
      default:
    }
  }
  return look;
}

function readStyleSheet(root) {
  const raw = new Map();
  let baseSize = 22;
  if (root) {
    const defaults = kid(root, 'docDefaults');
    const size = defaults ? runLook(find(defaults, 'rPr', 3)).size : null;
    if (size) baseSize = size;
    for (const style of kids(root, 'style')) {
      raw.set(attr(style, 'styleId'), {
        name: (attr(kid(style, 'name'), 'val') ?? '').toLowerCase(),
        parent: attr(kid(style, 'basedOn'), 'val'),
        paragraph: paragraphLook(kid(style, 'pPr')),
        run: runLook(kid(style, 'rPr')),
      });
    }
  }
  const done = new Map();
  /** A style with everything it inherits folded in. */
  function resolve(id, depth = 0) {
    if (done.has(id)) return done.get(id);
    const style = raw.get(id);
    // A file with no style sheet still names its headings by the usual ids.
    if (!style || depth > 12) return { name: '', paragraph: {}, run: {}, heading: Number(/^heading\s?([1-9])$/i.exec(String(id))?.[1] ?? 0) };
    const parent = style.parent ? resolve(style.parent, depth + 1) : { paragraph: {}, run: {}, heading: 0, kind: null };
    const heading = /^heading ([1-9])$/.exec(style.name);
    const merged = {
      name: style.name,
      paragraph: { ...parent.paragraph, ...style.paragraph },
      run: { ...parent.run, ...style.run },
      heading: heading ? Number(heading[1]) : parent.heading,
      kind: style.name === 'title' ? 'title' : style.name === 'subtitle' ? 'subtitle' : parent.kind ?? null,
    };
    done.set(id, merged);
    return merged;
  }
  return { resolve, baseSize };
}

const ROMAN = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

/** A list number in one of Word's numbering styles. */
export function listNumber(n, format) {
  if (format === 'none') return '';
  if (n < 1 || n > 100000) return String(n);
  if (format === 'lowerLetter' || format === 'upperLetter') {
    // a to z, then aa, bb, cc, as Word counts.
    const text = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1).slice(0, 12);
    return format === 'upperLetter' ? text.toUpperCase() : text;
  }
  if (format === 'lowerRoman' || format === 'upperRoman') {
    if (n > 3999) return String(n);
    let rest = n;
    let text = '';
    for (const [value, mark] of ROMAN) {
      while (rest >= value) {
        text += mark;
        rest -= value;
      }
    }
    return format === 'upperRoman' ? text.toUpperCase() : text;
  }
  if (format === 'decimalZero') return String(n).padStart(2, '0');
  return String(n);
}

const BULLETS = ['\u2022', '\u25e6', '\u25aa'];

function readNumbering(root) {
  const abstracts = new Map();
  const nums = new Map();
  if (root) {
    const levelsOf = (el) => {
      const levels = new Map();
      for (const lvl of kids(el, 'lvl')) {
        const start = Number(attr(kid(lvl, 'start'), 'val') ?? 1);
        levels.set(Number(attr(lvl, 'ilvl') ?? 0), {
          format: attr(kid(lvl, 'numFmt'), 'val') ?? 'decimal',
          text: attr(kid(lvl, 'lvlText'), 'val') ?? '',
          start: Number.isFinite(start) ? start : 1,
        });
      }
      return levels;
    };
    for (const abstract of kids(root, 'abstractNum')) abstracts.set(attr(abstract, 'abstractNumId'), levelsOf(abstract));
    for (const num of kids(root, 'num')) {
      const levels = new Map(abstracts.get(attr(kid(num, 'abstractNumId'), 'val')) ?? []);
      for (const override of kids(num, 'lvlOverride')) {
        const level = Number(attr(override, 'ilvl') ?? 0);
        for (const [key, value] of levelsOf(override)) levels.set(key, value);
        const start = Number(attr(kid(override, 'startOverride'), 'val'));
        if (Number.isFinite(start) && attr(kid(override, 'startOverride'), 'val') !== null) levels.set(level, { ...(levels.get(level) ?? { format: 'decimal', text: `%${level + 1}.` }), start });
      }
      nums.set(attr(num, 'numId'), levels);
    }
  }
  const counters = new Map();
  /** The marker of the next paragraph in a list, counting on from the ones before it. */
  return function next(id, level) {
    const levels = nums.get(id);
    if (!levels || id === '0') return null;
    const info = levels.get(level) ?? { format: 'decimal', text: `%${level + 1}.`, start: 1 };
    let counts = counters.get(id);
    if (!counts) counters.set(id, counts = []);
    counts[level] = (counts[level] ?? info.start - 1) + 1;
    counts.length = level + 1;
    if (info.format === 'bullet') {
      // Word's bullets are glyphs of symbol fonts; a plain mark per depth stands in for them.
      const mark = info.text.length === 1 && /[-\u2013\u2014*+>\u00bb\u00b7\u2022\u25cb\u25e6\u25a0\u25aa\u25a1\u25cf\u25c6]/.test(info.text) ? info.text.replace(/[\u2013\u2014]/, '-') : BULLETS[level % BULLETS.length];
      return { ordered: false, label: mark, level };
    }
    const label = info.text.replace(/%([1-9])/g, (_, digit) => {
      const at = Number(digit) - 1;
      const other = levels.get(at) ?? { format: 'decimal', start: 1 };
      return listNumber(counts[at] ?? other.start, other.format === 'bullet' ? 'decimal' : other.format);
    });
    return { ordered: true, label, level };
  };
}

/**
 * Opens a Word document and returns what it says as plain data:
 *   { blocks, notes, more }
 * A block is a paragraph { type: 'p', runs, heading, kind, align, indent, list },
 * a table { type: 'table', widths, rows }, a page break { type: 'break' }
 * or the text of a text box { type: 'box', blocks }.
 */
export async function openDocument(bytes, { parseXml = domXml, limits = LIMITS } = {}) {
  const zip = openZip(bytes);
  const xml = async (path, max = 8 * 1024 * 1024) => {
    const part = path && await zip.text(path, { max });
    return part ? parsePart(part.text, parseXml) : null;
  };

  const top = await relations(zip, '', parseXml);
  const main = [...top.values()].find((rel) => rel.type === 'officeDocument' && !rel.external)?.path ?? 'word/document.xml';
  const root = await xml(main, limits.documentBytes);
  const body = root && root.localName === 'document' ? kid(root, 'body') : null;
  if (!body) throw new ReadError('This file is not a Word document.');
  const mainRels = await relations(zip, main, parseXml);
  const byType = (type) => [...mainRels.values()].find((rel) => rel.type === type && !rel.external)?.path;

  const styles = readStyleSheet(await xml(byType('styles') ?? 'word/styles.xml'));
  const nextMarker = readNumbering(await xml(byType('numbering') ?? 'word/numbering.xml'));

  const state = { blocks: 0, pictures: 0, pictureBytes: 0, more: false, fields: [], noteRefs: { footnote: [], endnote: [] }, sizes: new Map(), sized: [] };
  const pictureCache = new Map();

  async function picture(rel, size, alt) {
    const missing = { text: alt ? `[Picture: ${alt}]` : '[Picture]', italic: true };
    if (!rel || rel.external) return missing;
    if (!pictureCache.has(rel.path)) {
      let found = null;
      if (state.pictures < limits.pictures && state.pictureBytes < limits.picturesBytes) {
        const part = await zip.read(rel.path, { max: Math.min(limits.pictureBytes, limits.picturesBytes - state.pictureBytes) }).catch(() => null);
        const type = part && pictureType(part.bytes);
        if (type) {
          state.pictures += 1;
          state.pictureBytes += part.bytes.length;
          found = { data: part.bytes, mime: type };
        }
      }
      pictureCache.set(rel.path, found);
    }
    const stored = pictureCache.get(rel.path);
    return stored ? { image: { ...stored, ...size, alt: alt ?? '' } } : missing;
  }

  /** Reads everything inside a paragraph, or inside a link or a field within one. */
  async function inline(parent, ctx, depth = 0) {
    if (depth > 40) return;
    const list = parent.children;
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i];
      switch (el.localName) {
        case 'r': await run(el, ctx); break;
        case 'hyperlink': {
          const rel = ctx.rels.get(attr(el, 'id'));
          const href = rel && rel.external ? safeLink(rel.url) : null;
          await inline(el, { ...ctx, href: href ?? ctx.href }, depth + 1);
          break;
        }
        case 'fldSimple': {
          const link = /^\s*HYPERLINK\s+"([^"]+)"/.exec(attr(el, 'instr') ?? '');
          await inline(el, { ...ctx, href: (link && safeLink(link[1])) ?? ctx.href }, depth + 1);
          break;
        }
        // Text that was struck out or moved away while changes were tracked is not part of the document.
        case 'del': case 'moveFrom': case 'pPr': case 'rPr': break;
        case 'oMath': case 'oMathPara': ctx.out.push({ text: mathText(el) }); break;
        case 'AlternateContent': {
          // Two drawings of the same thing: the newer one, or the older when there is no newer.
          const choice = kid(el, 'Choice') ?? kid(el, 'Fallback');
          if (choice) await inline(choice, ctx, depth + 1);
          break;
        }
        default: await inline(el, ctx, depth + 1);
      }
    }
  }

  const mathText = (el) => {
    let text = '';
    const walk = (node, depth) => {
      const list = node.children;
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].localName === 't') text += list[i].textContent;
        else if (depth < 60) walk(list[i], depth + 1);
      }
    };
    walk(el, 0);
    return text;
  };

  async function run(el, ctx) {
    const direct = runLook(kid(el, 'rPr'));
    const styled = direct.style ? styles.resolve(direct.style).run : {};
    const look = { ...ctx.look, ...styled, ...direct };
    // A field is an instruction (never shown) followed by its result (shown).
    const inCode = () => state.fields.some((f) => f.phase === 'code');
    const text = (value) => {
      if (value === '' || look.hidden || inCode()) return;
      const href = ctx.href ?? state.fields.findLast((f) => f.href)?.href ?? null;
      const piece = { text: value };
      if (look.bold) piece.bold = true;
      if (look.italic) piece.italic = true;
      if (look.underline && !href) piece.underline = true;
      if (look.strike) piece.strike = true;
      if (look.sup) piece.sup = true;
      if (look.sub) piece.sub = true;
      if (look.color && !href && !ctx.heading) piece.color = look.color;
      if (look.highlight) piece.highlight = look.highlight;
      if (!ctx.heading) {
        // Sizes are kept as written for now, and weighed, so the body text can be found afterwards.
        const size = look.size ?? styles.baseSize;
        state.sizes.set(size, (state.sizes.get(size) ?? 0) + value.length);
        if (look.size) {
          piece.size = look.size;
          state.sized.push(piece);
        }
      }
      if (href) piece.href = href;
      ctx.out.push(piece);
    };
    const list = el.children;
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i];
      switch (node.localName) {
        case 't': text(node.textContent); break;
        case 'tab': text('\t'); break;
        case 'noBreakHyphen': text('\u2011'); break;
        case 'cr': if (!inCode()) ctx.out.push({ br: true }); break;
        case 'br': {
          const type = attr(node, 'type');
          if (inCode()) break;
          if (type === 'page') ctx.out.push({ pageBreak: true });
          else ctx.out.push({ br: true });
          break;
        }
        case 'fldChar': {
          const type = attr(node, 'fldCharType');
          const field = state.fields[state.fields.length - 1];
          if (type === 'begin') state.fields.push({ phase: 'code', code: '', href: null });
          else if (type === 'separate' && field) {
            field.phase = 'result';
            const link = /^\s*HYPERLINK\s+"([^"]+)"/.exec(field.code);
            field.href = link ? safeLink(link[1]) : null;
          } else if (type === 'end') state.fields.pop();
          if (state.fields.length > 20) state.fields.length = 20;
          break;
        }
        case 'instrText': {
          const field = state.fields[state.fields.length - 1];
          if (field && field.phase === 'code' && field.code.length < 4096) field.code += node.textContent;
          break;
        }
        case 'footnoteReference': case 'endnoteReference': {
          const kind = node.localName === 'footnoteReference' ? 'footnote' : 'endnote';
          const id = attr(node, 'id');
          if (id === null || inCode()) break;
          const refs = state.noteRefs[kind];
          if (!refs.includes(id)) refs.push(id);
          const number = refs.indexOf(id) + 1;
          ctx.out.push({ text: kind === 'footnote' ? String(number) : listNumber(number, 'lowerRoman'), sup: true });
          break;
        }
        case 'drawing': case 'pict': case 'object': if (!inCode()) await graphic(node, ctx); break;
        case 'AlternateContent': {
          // The newer drawing first; the older one only when the newer gave nothing we can show.
          if (inCode()) break;
          const before = ctx.out.length + ctx.after.length;
          for (const choice of [...kids(node, 'Choice'), ...kids(node, 'Fallback')]) {
            const inner = find(choice, 'drawing', 2) ?? find(choice, 'pict', 2);
            if (inner) await graphic(inner, ctx);
            if (ctx.out.length + ctx.after.length > before) break;
          }
          break;
        }
        default:
      }
    }
  }

  /** A drawing: its picture when it has one we can draw, and the text of its text boxes. */
  async function graphic(el, ctx) {
    const blip = find(el, 'blip');
    const vml = blip ? null : find(el, 'imagedata');
    if (blip || vml) {
      const rel = ctx.rels.get(attr(blip ?? vml, blip ? 'embed' : 'id'));
      const extent = find(el, 'extent');
      const cx = Number(attr(extent, 'cx'));
      const cy = Number(attr(extent, 'cy'));
      // Sizes are in English Metric Units: 9525 to a pixel.
      const size = cx > 0 && cy > 0 ? { width: Math.round(cx / 9525), height: Math.round(cy / 9525) } : {};
      const described = find(el, 'docPr');
      ctx.out.push(await picture(rel, size, attr(described, 'descr') || attr(vml, 'title') || null));
    }
    const box = find(el, 'txbxContent', 16);
    if (box && ctx.depth < limits.depth) {
      const inner = await blocks(box, { rels: ctx.rels, depth: ctx.depth + 1 });
      if (inner.length > 0) ctx.after.push({ type: 'box', blocks: inner });
    }
    // A chart is drawn by Word from numbers kept elsewhere in the file: it is named, not drawn.
    if (!blip && !vml && !box && find(el, 'chart')) ctx.out.push({ text: '[Chart]', italic: true });
  }

  async function paragraph(el, ctx) {
    const direct = paragraphLook(kid(el, 'pPr'));
    const style = direct.style ? styles.resolve(direct.style) : { paragraph: {}, run: {}, heading: 0, kind: null };
    const look = { ...style.paragraph, ...direct };
    const heading = Math.min(6, style.heading || (look.outline !== undefined ? look.outline + 1 : 0));
    const base = { type: 'p' };
    if (heading) base.heading = heading;
    if (style.kind) base.kind = style.kind;
    if (look.align) base.align = look.align;
    const marker = look.list ? nextMarker(look.list.id, look.list.level) : null;
    if (marker && !heading) base.list = marker;
    else if (look.indent) base.indent = Math.min(12, Math.round((look.indent / 240) * 10) / 10);

    const out = [];
    const after = [];
    const quiet = heading || style.kind;
    await inline(el, { rels: ctx.rels, depth: ctx.depth, out, after, href: null, heading: Boolean(quiet), look: quiet ? {} : style.run });

    // A page break in the middle of a paragraph splits it in two with a rule between.
    const made = [];
    if (look.breakBefore) made.push({ type: 'break' });
    let runs = [];
    let first = true;
    const flush = () => {
      if (runs.length > 0 || first) made.push({ ...base, runs, ...(first ? {} : { list: undefined, continued: true }) });
      first = false;
      runs = [];
    };
    for (const piece of out) {
      if (piece.pageBreak) {
        if (runs.length > 0) flush();
        first = false;
        made.push({ type: 'break' });
      } else runs.push(piece);
    }
    if (runs.length > 0 || first) flush();
    if (look.breakAfter) after.push({ type: 'break' });
    return [...made, ...after];
  }

  async function table(el, ctx) {
    const grid = kids(kid(el, 'tblGrid'), 'gridCol').map((col) => Number(attr(col, 'w')) || 0);
    const total = grid.reduce((sum, w) => sum + w, 0);
    const out = { type: 'table', widths: total > 0 ? grid.map((w) => w / total) : [], rows: [] };
    const open = new Map(); // a cell that is still growing downwards, by the column it starts at
    const rowEls = [];
    const gather = (parent, depth) => {
      for (const child of [...parent.children]) {
        if (child.localName === 'tr') rowEls.push(child);
        else if (depth < 4 && ['sdt', 'sdtContent', 'ins', 'customXml', 'smartTag'].includes(child.localName)) gather(child, depth + 1);
      }
    };
    gather(el, 0);
    for (const tr of rowEls) {
      if (state.more) break;
      const trPr = kid(tr, 'trPr');
      const row = { header: on(kid(trPr, 'tblHeader')), cells: [] };
      let at = Number(attr(kid(trPr, 'gridBefore'), 'val')) || 0;
      if (at > 0) row.cells.push({ colspan: at, rowspan: 1, blocks: [] });
      const cellEls = [];
      const gatherCells = (parent, depth) => {
        for (const child of [...parent.children]) {
          if (child.localName === 'tc') cellEls.push(child);
          else if (depth < 4 && ['sdt', 'sdtContent', 'ins', 'customXml', 'smartTag'].includes(child.localName)) gatherCells(child, depth + 1);
        }
      };
      gatherCells(tr, 0);
      for (const tc of cellEls) {
        const tcPr = kid(tc, 'tcPr');
        const span = Math.max(1, Math.min(63, Number(attr(kid(tcPr, 'gridSpan'), 'val')) || 1));
        const merge = kid(tcPr, 'vMerge');
        const continues = merge && (attr(merge, 'val') ?? 'continue') !== 'restart';
        if (continues && open.has(at)) {
          open.get(at).rowspan += 1;
        } else {
          const fill = attr(kid(tcPr, 'shd'), 'fill') ?? '';
          const cell = { colspan: span, rowspan: 1, blocks: await blocks(tc, { rels: ctx.rels, depth: ctx.depth + 1 }) };
          if (/^[0-9a-fA-F]{6}$/.test(fill)) cell.fill = `#${fill.toLowerCase()}`;
          row.cells.push(cell);
          if (merge) open.set(at, cell);
          else open.delete(at);
        }
        at += span;
      }
      out.rows.push(row);
    }
    return out;
  }

  /** The paragraphs and tables inside a body, a table cell, a text box or a note. */
  async function blocks(parent, ctx) {
    const out = [];
    const list = parent.children;
    for (let i = 0; i < list.length; i += 1) {
      if (state.blocks >= limits.blocks) {
        state.more = true;
        break;
      }
      const el = list[i];
      const name = el.localName;
      if (name === 'p') {
        state.blocks += 1;
        out.push(...await paragraph(el, ctx));
      } else if (name === 'tbl') {
        state.blocks += 1;
        if (ctx.depth < limits.depth) out.push(await table(el, ctx));
      } else if (['sdt', 'sdtContent', 'customXml', 'smartTag', 'ins', 'moveTo'].includes(name)) {
        if (ctx.depth < limits.depth) out.push(...await blocks(el, { ...ctx, depth: ctx.depth + 1 }));
      } else if (name === 'AlternateContent') {
        const choice = kid(el, 'Choice') ?? kid(el, 'Fallback');
        if (choice && ctx.depth < limits.depth) out.push(...await blocks(choice, { ...ctx, depth: ctx.depth + 1 }));
      }
    }
    return out;
  }

  const result = { blocks: await blocks(body, { rels: mainRels, depth: 0 }), notes: [], more: false };

  // Footnotes and endnotes that the text points at, in the order it points at them.
  for (const kind of ['footnote', 'endnote']) {
    const refs = state.noteRefs[kind];
    if (refs.length === 0) continue;
    const path = byType(`${kind}s`) ?? `word/${kind}s.xml`;
    const notesRoot = await xml(path, limits.documentBytes).catch(() => null);
    if (!notesRoot) continue;
    const rels = await relations(zip, path, parseXml);
    const byId = new Map(kids(notesRoot, kind).map((note) => [attr(note, 'id'), note]));
    const wanted = [...refs]; // a note may point at further notes; those are not followed
    for (let n = 0; n < wanted.length; n += 1) {
      const note = byId.get(wanted[n]);
      if (!note) continue;
      result.notes.push({ label: kind === 'footnote' ? String(n + 1) : listNumber(n + 1, 'lowerRoman'), blocks: await blocks(note, { rels, depth: 1 }) });
    }
  }
  result.more = state.more;

  // Type sizes become a share of the size most of the text is set in, which is drawn at the page's own size.
  let usual = styles.baseSize;
  let most = 0;
  for (const [size, weight] of state.sizes) {
    if (weight > most) {
      most = weight;
      usual = size;
    }
  }
  for (const piece of state.sized) {
    const share = piece.size / usual;
    if (Math.abs(share - 1) < 0.04) delete piece.size;
    else piece.size = Math.max(0.75, Math.min(4, share));
  }
  return result;
}

// ---------------------------------------------------------------- plain text

/**
 * Bytes as text, or null when they are not text: UTF-8, UTF-16 with its mark, or
 * failing those the Western single-byte set. Control bytes mean it is not text.
 * `cut` says the bytes are only the start of a longer file.
 */
export function readText(bytes, { cut = false } = {}) {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return decodeText(bytes);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte < 9 || (byte > 13 && byte < 27) || (byte > 27 && byte < 32)) return null;
  }
  const strict = new TextDecoder('utf-8', { fatal: true });
  // Where only the start of a file was fetched, its last character may be cut in half: that is still UTF-8.
  for (let drop = 0; drop <= (cut ? 3 : 0) && drop <= bytes.length; drop += 1) {
    try {
      return strict.decode(bytes.subarray(0, bytes.length - drop));
    } catch {
      // try again without the broken tail
    }
  }
  return new TextDecoder('windows-1252').decode(bytes);
}
