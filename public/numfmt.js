// Excel's number formats: turning a stored number into the text a sheet shows.
// Pure functions, no page needed.

// The formats Excel knows by number alone. Those that follow the reader's own
// settings in Excel (14 and 22) are shown the one unmistakable way: year first.
const BUILT_IN = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00',
  9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'yyyy-mm-dd', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy',
  18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy-mm-dd h:mm',
  27: 'yyyy-mm-dd', 28: 'yyyy-mm-dd', 29: 'yyyy-mm-dd', 30: 'yyyy-mm-dd', 31: 'yyyy-mm-dd',
  32: 'h:mm', 33: 'h:mm:ss', 34: 'h:mm AM/PM', 35: 'h:mm:ss AM/PM', 36: 'yyyy-mm-dd',
  37: '#,##0;(#,##0)', 38: '#,##0;(#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;(#,##0.00)',
  41: '#,##0;-#,##0', 42: '$#,##0;-$#,##0', 43: '#,##0.00;-#,##0.00', 44: '$#,##0.00;-$#,##0.00',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@',
  50: 'yyyy-mm-dd', 51: 'yyyy-mm-dd', 52: 'yyyy-mm-dd', 53: 'yyyy-mm-dd', 54: 'yyyy-mm-dd',
  55: 'h:mm AM/PM', 56: 'h:mm:ss AM/PM', 57: 'yyyy-mm-dd', 58: 'yyyy-mm-dd',
};

/** The format a built-in number stands for, or null. */
export const builtInFormat = (id) => BUILT_IN[id] ?? null;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A number the way Excel shows it when no format is set. */
export function general(value) {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1e11 || abs < 1e-6)) {
    const [mantissa, exponent] = value.toExponential(5).split('e');
    const power = Number(exponent);
    return `${String(Number(mantissa))}E${power < 0 ? '-' : '+'}${String(Math.abs(power)).padStart(2, '0')}`;
  }
  return String(Number(value.toPrecision(10)));
}

/**
 * The calendar day and time a serial number stands for. Day 1 is 1 January 1900
 * (or 2 January 1904 in the old Mac system); Excel also counts a 29 February 1900
 * that never was, which is kept so later days line up.
 */
export function serialToDate(serial, date1904 = false, digits = 0) {
  if (!Number.isFinite(serial) || serial < 0 || serial >= 2958466) return null;
  const scale = 10 ** digits;
  let seconds = Math.round(serial * 86400 * scale) / scale;
  let day = Math.floor(seconds / 86400);
  seconds -= day * 86400;
  if (seconds >= 86400) {
    seconds -= 86400;
    day += 1;
  }
  let utc;
  let leapBug = false;
  if (date1904) utc = Date.UTC(1904, 0, 1) + day * 86400000;
  else if (day === 60) {
    leapBug = true;
    utc = Date.UTC(1900, 1, 28);
  } else utc = Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * 86400000;
  const date = new Date(utc);
  const whole = Math.floor(seconds);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: leapBug ? 29 : date.getUTCDate(),
    // Excel names the days before its invented one a day early, so that they run on into it.
    weekday: leapBug ? 3 : !date1904 && day < 60 ? (date.getUTCDay() + 6) % 7 : date.getUTCDay(),
    hour: Math.floor(whole / 3600),
    minute: Math.floor(whole / 60) % 60,
    second: whole % 60,
    fraction: seconds - whole,
    total: day * 86400 + seconds,
  };
}

/** Splits a format into its parts at the semicolons that are not inside quotes or brackets. */
function sections(code) {
  const out = [''];
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '"') {
      const close = code.indexOf('"', i + 1);
      const stop = close === -1 ? code.length : close + 1;
      out[out.length - 1] += code.slice(i, stop);
      i = stop - 1;
    } else if (ch === '[') {
      const close = code.indexOf(']', i + 1);
      const stop = close === -1 ? code.length : close + 1;
      out[out.length - 1] += code.slice(i, stop);
      i = stop - 1;
    } else if (ch === '\\' || ch === '_' || ch === '*') {
      out[out.length - 1] += code.slice(i, i + 2);
      i += 1;
    } else if (ch === ';') out.push('');
    else out[out.length - 1] += ch;
  }
  return out;
}

/**
 * One part of a format as a list of pieces: text to copy, places for digits,
 * and the parts of a date.
 */
function tokens(section) {
  const out = [];
  const text = (value) => {
    if (value === '') return;
    const last = out[out.length - 1];
    if (last && last.kind === 'text') last.value += value;
    else out.push({ kind: 'text', value });
  };
  for (let i = 0; i < section.length; i += 1) {
    const ch = section[i];
    const lower = ch.toLowerCase();
    if (ch === '"') {
      const close = section.indexOf('"', i + 1);
      const stop = close === -1 ? section.length : close;
      text(section.slice(i + 1, stop));
      i = stop;
    } else if (ch === '\\') {
      text(section[i + 1] ?? '');
      i += 1;
    } else if (ch === '_') {
      text(' ');
      i += 1;
    } else if (ch === '*') {
      i += 1;
    } else if (ch === '[') {
      const close = section.indexOf(']', i + 1);
      const stop = close === -1 ? section.length : close;
      const inner = section.slice(i + 1, stop);
      if (/^(h+|m+|s+)$/i.test(inner)) out.push({ kind: 'elapsed', unit: inner[0].toLowerCase(), width: inner.length });
      else if (inner.startsWith('$')) text(inner.slice(1).split('-')[0]);
      i = stop;
    } else if (/^general/i.test(section.slice(i, i + 7))) {
      out.push({ kind: 'general' });
      i += 6;
    } else if (/^am\/pm/i.test(section.slice(i, i + 5))) {
      out.push({ kind: 'ampm', short: false });
      i += 4;
    } else if (/^a\/p/i.test(section.slice(i, i + 3))) {
      out.push({ kind: 'ampm', short: true });
      i += 2;
    } else if ('ymdhs'.includes(lower)) {
      let run = 1;
      while (section[i + run] && section[i + run].toLowerCase() === lower) run += 1;
      out.push({ kind: 'date', unit: lower, width: run });
      i += run - 1;
    } else if (ch === '0' || ch === '#' || ch === '?') out.push({ kind: 'digit', mark: ch });
    else if (ch === '.') out.push({ kind: 'point' });
    else if (ch === ',') out.push({ kind: 'comma' });
    else if (ch === '%') out.push({ kind: 'percent' });
    else if (lower === 'e' && (section[i + 1] === '+' || section[i + 1] === '-')) {
      out.push({ kind: 'exp', plus: section[i + 1] === '+' });
      i += 1;
    } else if (ch === '@') out.push({ kind: 'at' });
    else text(ch);
  }
  return out;
}

const isDateTokens = (list) => list.some((token) => token.kind === 'date' || token.kind === 'elapsed' || token.kind === 'ampm');

const compiled = new Map();

function compile(code) {
  let made = compiled.get(code);
  if (!made) {
    if (compiled.size > 500) compiled.clear();
    const parts = sections(code).map(tokens);
    made = { parts, date: isDateTokens(parts[0]) };
    compiled.set(code, made);
  }
  return made;
}

/** True when a format shows its number as a date or a time. */
export const isDateFormat = (code) => Boolean(code) && compile(code).date;

const pad = (value, width) => String(value).padStart(width, '0');

function formatDate(serial, list, date1904) {
  // A point followed by zeros right after the seconds asks for parts of a second.
  let digits = 0;
  list.forEach((token, i) => {
    if (token.kind !== 'point') return;
    let n = 0;
    while (list[i + 1 + n]?.kind === 'digit') n += 1;
    digits = Math.max(digits, Math.min(n, 3));
  });
  const when = serialToDate(serial, date1904, digits);
  if (!when) return null;
  const twelve = list.some((token) => token.kind === 'ampm');
  const dated = list.filter((token) => token.kind === 'date' || token.kind === 'elapsed');
  let out = '';
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (token.kind === 'text') out += token.value;
    else if (token.kind === 'ampm') out += token.short ? (when.hour < 12 ? 'A' : 'P') : (when.hour < 12 ? 'AM' : 'PM');
    else if (token.kind === 'elapsed') {
      const total = Math.floor(when.total);
      out += pad(token.unit === 'h' ? Math.floor(total / 3600) : token.unit === 'm' ? Math.floor(total / 60) : total, token.width);
    } else if (token.kind === 'point') {
      let n = 0;
      while (list[i + 1 + n]?.kind === 'digit') n += 1;
      if (n === 0) out += '.';
      else {
        out += `.${pad(Math.round(when.fraction * 10 ** Math.min(n, 3)), Math.min(n, 3))}`;
        i += n;
      }
    } else if (token.kind === 'date') {
      const { unit, width } = token;
      if (unit === 'y') out += width <= 2 ? pad(when.year % 100, 2) : String(when.year);
      else if (unit === 'd') out += width === 1 ? when.day : width === 2 ? pad(when.day, 2) : width === 3 ? DAYS[when.weekday].slice(0, 3) : DAYS[when.weekday];
      else if (unit === 'h') {
        const hour = twelve ? (when.hour % 12 || 12) : when.hour;
        out += width === 1 ? hour : pad(hour, 2);
      } else if (unit === 's') out += width === 1 ? when.second : pad(when.second, 2);
      else {
        // m is minutes right after hours or right before seconds, and the month otherwise.
        const at = dated.indexOf(token);
        const before = dated[at - 1];
        const after = dated[at + 1];
        const minutes = (before && before.unit === 'h') || (after && after.unit === 's');
        if (minutes) out += width === 1 ? when.minute : pad(when.minute, 2);
        else if (width === 1) out += when.month;
        else if (width === 2) out += pad(when.month, 2);
        else if (width === 3) out += MONTHS[when.month - 1].slice(0, 3);
        else if (width === 4) out += MONTHS[when.month - 1];
        else out += MONTHS[when.month - 1][0];
      }
    } else if (token.kind === 'comma') out += ',';
    else if (token.kind === 'percent') out += '%';
  }
  return out;
}

/** Rounds half away from zero at a number of decimals, the way a sheet does. */
function fixed(value, decimals) {
  if (value >= 1e21) return value.toFixed(decimals);
  const shifted = Number(`${value}e${decimals}`);
  if (!Number.isFinite(shifted)) return value.toFixed(decimals);
  const rounded = Math.round(shifted);
  const back = Number(`${rounded}e-${decimals}`);
  return Number.isFinite(back) ? back.toFixed(decimals) : value.toFixed(decimals);
}

function formatNumber(value, list, signed) {
  const marks = list.filter((token) => token.kind === 'digit' || token.kind === 'point' || token.kind === 'comma' || token.kind === 'exp');
  if (!marks.some((token) => token.kind === 'digit')) {
    // No place for a digit: the part is only text, or stands for "as it is".
    return list.map((token) => (token.kind === 'text' ? token.value : token.kind === 'general' || token.kind === 'at' ? general(signed ? value : Math.abs(value)) : '')).join('');
  }
  // A fraction such as "# ?/?" is shown as a plain number instead.
  if (list.some((token) => token.kind === 'text' && token.value.includes('/')) && list.some((token) => token.kind === 'digit' && token.mark === '?')) return general(value);

  let number = Math.abs(value);
  number *= 100 ** list.filter((token) => token.kind === 'percent').length;

  const pointAt = list.findIndex((token) => token.kind === 'point');
  const expAt = list.findIndex((token) => token.kind === 'exp');
  const digitAt = list.map((token, i) => (token.kind === 'digit' ? i : -1)).filter((i) => i !== -1);
  const whole = digitAt.filter((i) => (pointAt === -1 || i < pointAt) && (expAt === -1 || i < expAt));
  const part = digitAt.filter((i) => pointAt !== -1 && i > pointAt && (expAt === -1 || i < expAt));
  const power = digitAt.filter((i) => expAt !== -1 && i > expAt);

  // A comma between places groups by thousands; commas after the last place each divide by a thousand.
  const lastPlace = whole.length ? whole[whole.length - 1] : -1;
  let grouped = false;
  list.forEach((token, i) => {
    if (token.kind !== 'comma') return;
    if (whole.length && i > whole[0] && i < lastPlace) grouped = true;
    else if (i > lastPlace && (pointAt === -1 || i < pointAt)) number /= 1000;
  });

  let exponent = 0;
  if (expAt !== -1 && number !== 0) {
    exponent = Math.floor(Math.log10(number));
    number /= 10 ** exponent;
    if (Number(fixed(number, part.length)) >= 10) {
      number /= 10;
      exponent += 1;
    }
  }

  const [wholeText, partText = ''] = fixed(number, part.length).split('.');
  let digits = wholeText === '0' ? '' : wholeText;
  // Each place takes one digit from the right; the first place takes all that are left.
  const filled = new Map();
  let position = 0;
  for (let n = whole.length - 1; n >= 0; n -= 1) {
    const mark = list[whole[n]].mark;
    let text;
    if (n === 0 && digits.length > 1) {
      text = '';
      for (let k = digits.length - 1; k >= 0; k -= 1) {
        text = digits[k] + (grouped && position > 0 && position % 3 === 0 ? ',' : '') + text;
        position += 1;
      }
      digits = '';
    } else {
      const digit = digits.slice(-1);
      digits = digits.slice(0, -1);
      const shown = digit || (mark === '0' ? '0' : mark === '?' ? ' ' : '');
      text = shown === '' || shown === ' ' ? shown : shown + (grouped && position > 0 && position % 3 === 0 ? ',' : '');
      if (shown !== '' && shown !== ' ') position += 1;
    }
    filled.set(whole[n], text);
  }
  // Decimals: zeros that the format does not insist on are dropped from the end.
  let keep = partText.length;
  while (keep > 0 && partText[keep - 1] === '0' && list[part[keep - 1]].mark !== '0') keep -= 1;
  part.forEach((at, n) => {
    const mark = list[at].mark;
    filled.set(at, n < keep ? partText[n] : mark === '?' ? ' ' : '');
  });
  const powerText = String(Math.abs(exponent)).padStart(power.filter((i) => list[i].mark === '0').length, '0');
  power.forEach((at, n) => filled.set(at, n === 0 ? powerText : ''));

  let out = '';
  list.forEach((token, i) => {
    if (token.kind === 'text') out += token.value;
    else if (token.kind === 'digit') out += filled.get(i) ?? '';
    else if (token.kind === 'point') out += keep > 0 || part.some((at) => list[at].mark === '?') || part.length === 0 ? '.' : '';
    else if (token.kind === 'percent') out += '%';
    else if (token.kind === 'exp') out += `E${exponent < 0 ? '-' : token.plus ? '+' : ''}`;
  });
  const nothing = !/[1-9]/.test(out);
  return signed && value < 0 && !nothing ? `-${out}` : out;
}

/**
 * A number as a sheet shows it under a format such as "#,##0.00", "0%" or
 * "d mmm yyyy". Anything the format cannot be worked out for falls back to
 * the plain number, so a value is never lost.
 */
export function formatValue(value, code, { date1904 = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  if (!code || /^general$/i.test(code)) return general(value);
  try {
    const { parts } = compile(code);
    // One part serves every number. With two, the second is for negatives; a third is for zero.
    const numeric = parts.slice(0, 3);
    let list = numeric[0];
    let signed = true;
    if (value < 0 && numeric.length >= 2) {
      list = numeric[1];
      signed = false;
    } else if (value === 0 && numeric.length >= 3) list = numeric[2];
    if (list.length === 0) return '';
    if (isDateTokens(list)) return formatDate(value, list, date1904) ?? general(value);
    return formatNumber(value, list, signed);
  } catch {
    return general(value);
  }
}
