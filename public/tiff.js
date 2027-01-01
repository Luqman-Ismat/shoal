// A small TIFF reader, for the browsers that cannot draw TIFF pictures themselves.
//
// It reads the first picture of a file when it is stored the plain ways: grey,
// palette or RGB, with or without alpha, 1 to 16 bits a sample, in strips or tiles,
// uncompressed or packed with PackBits, LZW or Deflate. Anything else (JPEG or
// fax compression, CMYK, floating point, separate colour planes) is refused with
// a plain message, and the viewer offers the download instead of a wrong picture.

/** An error whose message is plain words that can be shown to the reader. */
export class TiffError extends Error {
  plain = true;
}

const MAX_PIXELS = 25_000_000;
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4 };

const unsupported = (what) => new TiffError(`This TIFF picture uses ${what}, which cannot be shown here.`);
const damaged = () => new TiffError('This TIFF picture is damaged and could not be read.');

/** Reads the tags of the first picture: tag number to a list of numbers. */
function readTags(view, little) {
  const size = view.byteLength;
  const first = view.getUint32(4, little);
  if (first + 2 > size) throw damaged();
  const count = view.getUint16(first, little);
  const tags = new Map();
  for (let i = 0; i < count; i += 1) {
    const at = first + 2 + i * 12;
    if (at + 12 > size) throw damaged();
    const tag = view.getUint16(at, little);
    const type = view.getUint16(at + 2, little);
    const n = view.getUint32(at + 4, little);
    const width = TYPE_SIZE[type];
    if (!width || n > 4_000_000) continue;
    const from = width * n <= 4 ? at + 8 : view.getUint32(at + 8, little);
    if (from + width * n > size) throw damaged();
    const values = new Array(n);
    for (let k = 0; k < n; k += 1) {
      const p = from + k * width;
      values[k] = width === 1 ? view.getUint8(p) : width === 2 ? view.getUint16(p, little) : view.getUint32(p, little);
    }
    tags.set(tag, values);
  }
  return tags;
}

function unpackBits(src, out) {
  let at = 0;
  let to = 0;
  while (at < src.length && to < out.length) {
    const n = src[at] > 127 ? src[at] - 256 : src[at];
    at += 1;
    if (n >= 0) {
      const run = Math.min(n + 1, out.length - to, src.length - at);
      out.set(src.subarray(at, at + run), to);
      at += n + 1;
      to += run;
    } else if (n !== -128) {
      const run = Math.min(1 - n, out.length - to);
      out.fill(src[at] ?? 0, to, to + run);
      at += 1;
      to += run;
    }
  }
}

/** TIFF's LZW: codes are written high bit first and grow a step early. */
function unpackLzw(src, out) {
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const first = new Uint8Array(4096);
  const length = new Uint16Array(4096);
  for (let i = 0; i < 256; i += 1) {
    suffix[i] = i;
    first[i] = i;
    length[i] = 1;
  }
  let next = 258;
  let width = 9;
  let bits = 0;
  let held = 0;
  let at = 0;
  let to = 0;
  let prev = -1;
  const emit = (code) => {
    const len = length[code];
    let p = to + len - 1;
    for (let c = code, n = len; n > 0; n -= 1, p -= 1, c = prefix[c]) if (p < out.length) out[p] = suffix[c];
    to += len;
  };
  while (to < out.length) {
    while (held < width) {
      if (at >= src.length) return;
      bits = (bits << 8) | src[at];
      at += 1;
      held += 8;
    }
    const code = (bits >>> (held - width)) & ((1 << width) - 1);
    held -= width;
    bits &= (1 << held) - 1;
    if (code === 257) return;
    if (code === 256) {
      next = 258;
      width = 9;
      prev = -1;
      continue;
    }
    if (prev === -1) {
      if (code > 255) throw damaged();
      out[to] = code;
      to += 1;
      prev = code;
      continue;
    }
    if (code > next || (code === next && next >= 4096)) throw damaged();
    // The new entry is the last string plus the first byte of this one.
    if (next < 4096) {
      prefix[next] = prev;
      suffix[next] = code === next ? first[prev] : first[code];
      first[next] = first[prev];
      length[next] = length[prev] + 1;
      next += 1;
    }
    emit(code);
    prev = code;
    if (next >= (1 << width) - 1 && width < 12) width += 1;
  }
}

async function unpackDeflate(src, out) {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(src);
      controller.close();
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('deflate')).getReader();
  let to = 0;
  try {
    while (to < out.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, out.length - to);
      out.set(value.subarray(0, take), to);
      to += take;
    }
  } catch {
    throw damaged();
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Undoes "each sample is stored as its difference from the one before" along every row. */
function undoPredictor(data, rowBytes, rows, samples, bits, little) {
  if (bits === 8) {
    for (let r = 0; r < rows; r += 1) {
      const start = r * rowBytes;
      for (let i = start + samples; i < start + rowBytes; i += 1) data[i] = (data[i] + data[i - samples]) & 0xff;
    }
  } else {
    const lo = little ? 0 : 1;
    const hi = little ? 1 : 0;
    const step = samples * 2;
    for (let r = 0; r < rows; r += 1) {
      const start = r * rowBytes;
      for (let i = start + step; i + 1 < start + rowBytes; i += 2) {
        const sum = ((data[i + hi] << 8) | data[i + lo]) + ((data[i - step + hi] << 8) | data[i - step + lo]);
        data[i + lo] = sum & 0xff;
        data[i + hi] = (sum >> 8) & 0xff;
      }
    }
  }
}

/**
 * Decodes a TIFF file into pixels: { width, height, data } with four bytes
 * (red, green, blue, alpha) for each pixel, ready for a canvas.
 */
export async function decodeTiff(input, { maxPixels = MAX_PIXELS } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8) throw damaged();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const order = view.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) throw new TiffError('This file is not a TIFF picture.');
  const little = order === 0x4949;
  const magic = view.getUint16(2, little);
  if (magic === 43) throw unsupported('the BigTIFF layout');
  if (magic !== 42) throw new TiffError('This file is not a TIFF picture.');

  const tags = readTags(view, little);
  const one = (tag, fallback) => (tags.has(tag) && tags.get(tag).length > 0 ? tags.get(tag)[0] : fallback);
  const width = one(256, 0);
  const height = one(257, 0);
  if (!(width > 0) || !(height > 0)) throw damaged();
  if (width * height > maxPixels) throw new TiffError('This TIFF picture is too large to show here.');

  const samples = one(277, 1);
  const bitsList = tags.get(258) ?? [1];
  const bits = bitsList[0];
  if (bitsList.some((b) => b !== bits) || ![1, 2, 4, 8, 16].includes(bits)) throw unsupported('an unusual number of bits');
  if (bits < 8 && samples !== 1) throw unsupported('an unusual number of bits');
  if (samples < 1 || samples > 8) throw unsupported('an unusual number of channels');
  const compression = one(259, 1);
  if (![1, 5, 8, 32946, 32773].includes(compression)) {
    throw unsupported(compression === 6 || compression === 7 ? 'JPEG compression' : compression >= 2 && compression <= 4 ? 'fax compression' : 'a compression');
  }
  const photometric = one(262, bits === 1 ? 0 : samples >= 3 ? 2 : 1);
  if (![0, 1, 2, 3].includes(photometric)) throw unsupported(photometric === 5 ? 'CMYK colour' : photometric === 6 ? 'YCbCr colour' : 'an unusual colour model');
  if (photometric === 2 && samples < 3) throw damaged();
  if (photometric === 3 && (bits > 8 || !tags.has(320) || tags.get(320).length < 3 * (1 << bits))) throw damaged();
  if (one(284, 1) !== 1 && samples > 1) throw unsupported('separate colour planes');
  if (one(266, 1) !== 1) throw unsupported('reversed bit order');
  if ((tags.get(339) ?? [1]).some((format) => format !== 1)) throw unsupported('floating point or signed samples');
  const predictor = one(317, 1);
  if (predictor !== 1 && (predictor !== 2 || bits < 8)) throw unsupported('an unusual predictor');

  const rowBytesOf = (w) => Math.ceil((w * samples * bits) / 8);
  const rowBytes = rowBytesOf(width);
  if (rowBytes * height > 256 * 1024 * 1024) throw new TiffError('This TIFF picture is too large to show here.');
  const raw = new Uint8Array(rowBytes * height);

  const unpack = async (src, out) => {
    if (compression === 1) out.set(src.subarray(0, out.length));
    else if (compression === 32773) unpackBits(src, out);
    else if (compression === 5) unpackLzw(src, out);
    else await unpackDeflate(src, out);
  };
  const chunk = (offsets, counts, i) => {
    const from = offsets[i];
    const size = counts ? counts[i] : bytes.length - from;
    if (from === undefined || size === undefined || from > bytes.length) throw damaged();
    return bytes.subarray(from, Math.min(bytes.length, from + size));
  };

  if (tags.has(324)) {
    // Tiles: equal rectangles, left to right and top to bottom; those at the edges hang over.
    const tileW = one(322, 0);
    const tileH = one(323, 0);
    const offsets = tags.get(324);
    const counts = tags.get(325);
    if (!(tileW > 0) || !(tileH > 0) || tileW > 65536 || tileH > 65536) throw damaged();
    const across = Math.ceil(width / tileW);
    const down = Math.ceil(height / tileH);
    if (offsets.length < across * down) throw damaged();
    const tileRow = rowBytesOf(tileW);
    const tile = new Uint8Array(tileRow * tileH);
    for (let ty = 0; ty < down; ty += 1) {
      for (let tx = 0; tx < across; tx += 1) {
        tile.fill(0);
        await unpack(chunk(offsets, counts, ty * across + tx), tile);
        if (predictor === 2) undoPredictor(tile, tileRow, tileH, samples, bits, little);
        const left = rowBytesOf(tx * tileW);
        const take = Math.min(tileRow, rowBytes - left);
        for (let r = 0; r < tileH && ty * tileH + r < height; r += 1) {
          raw.set(tile.subarray(r * tileRow, r * tileRow + take), (ty * tileH + r) * rowBytes + left);
        }
      }
    }
  } else {
    const offsets = tags.get(273);
    const counts = tags.get(279);
    if (!offsets || offsets.length === 0) throw damaged();
    const perStrip = Math.min(height, Math.max(1, one(278, height)));
    if (offsets.length < Math.ceil(height / perStrip)) throw damaged();
    for (let i = 0, row = 0; row < height; i += 1, row += perStrip) {
      const rows = Math.min(perStrip, height - row);
      const out = raw.subarray(row * rowBytes, (row + rows) * rowBytes);
      await unpack(chunk(offsets, counts, i), out);
      if (predictor === 2) undoPredictor(out, rowBytes, rows, samples, bits, little);
    }
  }

  // Samples to red, green, blue and alpha.
  const data = new Uint8ClampedArray(width * height * 4);
  const colours = photometric === 3 ? tags.get(320) : null;
  const shades = 1 << bits;
  const base = photometric === 2 ? 3 : 1;
  const extra = samples > base ? (tags.get(338) ?? [0])[0] : 0;
  const alphaAt = extra === 1 || extra === 2 ? base : -1;
  const wide = bits === 16;
  const top = wide ? (little ? 1 : 0) : 0; // where the high byte of a sample sits
  const stride = wide ? 2 : 1;
  const scale = bits < 8 ? 255 / (shades - 1) : 1;
  for (let y = 0; y < height; y += 1) {
    const rowAt = y * rowBytes;
    for (let x = 0; x < width; x += 1) {
      const to = (y * width + x) * 4;
      let r;
      let g;
      let b;
      let a = 255;
      if (bits < 8) {
        const bit = x * bits;
        const value = (raw[rowAt + (bit >> 3)] >> (8 - bits - (bit & 7))) & (shades - 1);
        if (colours) {
          r = colours[value] >> 8;
          g = colours[shades + value] >> 8;
          b = colours[2 * shades + value] >> 8;
        } else {
          r = Math.round((photometric === 0 ? shades - 1 - value : value) * scale);
          g = r;
          b = r;
        }
      } else {
        const at = rowAt + x * samples * stride + top;
        if (photometric === 2) {
          r = raw[at];
          g = raw[at + stride];
          b = raw[at + 2 * stride];
        } else if (colours) {
          const value = raw[at];
          r = colours[value] >> 8;
          g = colours[shades + value] >> 8;
          b = colours[2 * shades + value] >> 8;
        } else {
          r = photometric === 0 ? 255 - raw[at] : raw[at];
          g = r;
          b = r;
        }
        if (alphaAt !== -1) {
          a = raw[at + alphaAt * stride];
          if (extra === 1 && a > 0 && a < 255) {
            // Colour stored already multiplied by its alpha is divided back out.
            r = Math.min(255, Math.round((r * 255) / a));
            g = Math.min(255, Math.round((g * 255) / a));
            b = Math.min(255, Math.round((b * 255) / a));
          }
        }
      }
      data[to] = r;
      data[to + 1] = g;
      data[to + 2] = b;
      data[to + 3] = a;
    }
  }

  return turn({ width, height, data }, one(274, 1));
}

/** Applies the orientation a camera or scanner wrote, so the picture stands the right way up. */
function turn(picture, orientation) {
  if (!(orientation >= 2 && orientation <= 8)) return picture;
  const { width: w, height: h, data } = picture;
  const swap = orientation >= 5;
  const outW = swap ? h : w;
  const outH = swap ? w : h;
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let nx;
      let ny;
      switch (orientation) {
        case 2: nx = w - 1 - x; ny = y; break;
        case 3: nx = w - 1 - x; ny = h - 1 - y; break;
        case 4: nx = x; ny = h - 1 - y; break;
        case 5: nx = y; ny = x; break;
        case 6: nx = h - 1 - y; ny = x; break;
        case 7: nx = h - 1 - y; ny = w - 1 - x; break;
        default: nx = y; ny = w - 1 - x;
      }
      const from = (y * w + x) * 4;
      const to = (ny * outW + nx) * 4;
      out[to] = data[from];
      out[to + 1] = data[from + 1];
      out[to + 2] = data[from + 2];
      out[to + 3] = data[from + 3];
    }
  }
  return { width: outW, height: outH, data: out };
}
