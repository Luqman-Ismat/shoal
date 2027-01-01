// Your look. Runs before first paint so a saved look never flashes, and gives
// the app (window.HarmonizeLook) what it needs to edit, share and reset it.
//
// A look is a small plain object. Everything in it is checked before use, so a
// look pasted from someone else can only set known options to valid values.
(() => {
  const KEY = 'harmonize.look';
  const root = document.documentElement;

  const DEFAULTS = Object.freeze({
    tone: 'dark', // dark, light (shown as Frost) or auto, which follows the system
    accent: null, // the colour of things you can act on
    attention: null, // the colour of things waiting for you
    danger: null,
    ground: Object.freeze({ light: null, dark: null }), // page colour, per tone
    ink: Object.freeze({ light: null, dark: null }), // text colour, per tone
    round: 100, // corner roundness: 0 square, 100 as drawn, more is rounder
    textSize: 15,
    density: 'cozy', // compact, cozy or roomy
    display: 'shoulders', // font for names and figures
    text: 'plex', // font for reading
    avatar: 'circle', // circle, round or cut
    motion: 'system', // system or reduced
    css: '', // your own rules, applied last
  });

  const RANGES = { round: [0, 160], textSize: [12, 20] };
  const CHOICES = {
    tone: ['dark', 'light', 'auto'],
    density: ['compact', 'cozy', 'roomy'],
    display: ['shoulders', 'sans', 'serif', 'mono', 'system'],
    text: ['plex', 'system', 'serif', 'mono'],
    avatar: ['circle', 'round', 'cut'],
    motion: ['system', 'reduced'],
  };
  const FONTS = {
    shoulders: '"Big Shoulders", "DIN Condensed", "Arial Narrow", sans-serif',
    plex: '"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    sans: '"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    system: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    serif: '"Iowan Old Style", Charter, Palatino, Georgia, serif',
    mono: '"IBM Plex Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  };
  const DENSITY = { compact: 0.45, cozy: 1, roomy: 1.7 };
  const MAX_CSS = 20000;

  // The built in colours, needed to judge contrast when you change only some.
  const BASE = {
    light: { bg: '#f3f6f7', text: '#10201a', accent: '#0b5d43', attention: '#7c6a3c', danger: '#8e1230', line: '#c4c6d4' },
    dark: { bg: '#080c0a', text: '#f2f0e6', accent: '#12a574', attention: '#b2bc4f', danger: '#e5677c', line: '#374c30' },
  };

  const PRESETS = [
    { name: 'TEN21', note: 'The built in look', look: {} },
    { name: 'Sheet', note: 'Square corners, hairlines', look: { round: 0, avatar: 'round' } },
    {
      name: 'Mono',
      note: 'No colour, system type',
      look: {
        accent: '#e4e4de', attention: '#b9b9b1', display: 'system', text: 'system',
        ground: { light: '#f4f4f2', dark: '#141416' }, ink: { light: '#161618', dark: '#f1f1ee' },
      },
    },
    {
      name: 'Plum',
      note: 'Night plum, cream and gold',
      look: {
        accent: '#f4c13d', attention: '#ff9a4d', danger: '#e2454a', round: 60,
        ground: { light: '#fff3d9', dark: '#1f1428' }, ink: { light: '#15121a', dark: '#fff3d9' },
      },
    },
    {
      name: 'Harbour',
      note: 'Deep navy with teal and brass',
      look: {
        accent: '#0ac8b9', attention: '#c8aa6e', danger: '#e84057', display: 'serif', avatar: 'round',
        ground: { light: '#f3efe6', dark: '#010a13' }, ink: { light: '#0b1a26', dark: '#f0e6d2' },
      },
    },
    {
      name: 'Terminal',
      note: 'Amber on black, all mono',
      look: {
        accent: '#70e08a', attention: '#ffe070', danger: '#ff6262', round: 0, avatar: 'cut',
        display: 'mono', text: 'mono', textSize: 14, density: 'compact',
        ground: { light: '#ffe7b8', dark: '#120e14' }, ink: { light: '#2a1c0e', dark: '#ffc46b' },
      },
    },
  ];

  // ----------------------------------------------------------------- colour

  const HEX = /^#[0-9a-f]{6}$/i;
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const toHex = (parts) => `#${parts.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;

  function luminance(hex) {
    const [r, g, b] = rgb(hex).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  /** Contrast ratio between two colours, from 1 to 21. */
  function contrast(a, b) {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }

  const mix = (a, b, amount) => toHex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * amount));

  /** Nudges a colour toward white or black until it can be read on the page. */
  function readable(hex, bg, min = 4.5) {
    const toward = luminance(bg) < 0.4 ? '#ffffff' : '#000000';
    let out = hex;
    for (let step = 1; step <= 20 && contrast(out, bg) < min; step += 1) out = mix(hex, toward, step / 20);
    return out;
  }

  const inkOn = (hex) => (contrast('#06110c', hex) >= contrast('#f7faf9', hex) ? '#06110c' : '#f7faf9');

  // ---------------------------------------------------------------- the look

  const colour = (value) => (typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : null);
  const pair = (value) => ({ light: colour(value?.light), dark: colour(value?.dark) });

  /** Returns a complete, valid look from anything: saved, pasted or partial. */
  function clean(raw) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const look = { ...DEFAULTS };
    for (const [key, options] of Object.entries(CHOICES)) if (options.includes(input[key])) look[key] = input[key];
    for (const [key, [low, high]] of Object.entries(RANGES)) {
      const value = Number(input[key]);
      if (input[key] !== undefined && input[key] !== null && Number.isFinite(value)) look[key] = Math.round(Math.min(high, Math.max(low, value)));
    }
    for (const key of ['accent', 'attention', 'danger']) look[key] = colour(input[key]);
    look.ground = pair(input.ground);
    look.ink = pair(input.ink);
    look.css = typeof input.css === 'string' ? input.css.slice(0, MAX_CSS) : '';
    return look;
  }

  function load() {
    try {
      return clean(JSON.parse(localStorage.getItem(KEY) ?? '{}'));
    } catch {
      return clean({}); // storage unavailable or damaged: the built in look
    }
  }

  function save(look) {
    try {
      localStorage.setItem(KEY, JSON.stringify(trim(look)));
    } catch {
      // The look still applies for this visit; it just is not kept.
    }
  }

  /** A look with only the options that differ from the built in one. */
  function trim(look) {
    const full = clean(look);
    const out = {};
    for (const key of Object.keys(DEFAULTS)) {
      if (JSON.stringify(full[key]) !== JSON.stringify(DEFAULTS[key])) out[key] = full[key];
    }
    return out;
  }

  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  const toneOf = (look) => (look.tone === 'auto' ? (scheme.matches ? 'dark' : 'light') : look.tone);

  let sheet = null;
  function applyCss(css) {
    try {
      if (!sheet) {
        sheet = new CSSStyleSheet();
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      }
      sheet.replaceSync(css);
    } catch {
      // A browser without constructable stylesheets ignores custom rules.
    }
  }

  let current = clean({});

  /** Puts a look on the page. Colours are adjusted so they can always be read. */
  function apply(raw) {
    const look = clean(raw);
    current = look;
    const tone = toneOf(look);
    const base = BASE[tone];
    const set = (name, value) => (value === null ? root.style.removeProperty(name) : root.style.setProperty(name, String(value)));

    // The page is always told its tone: dark, or frost for the light one.
    root.dataset.tone = tone === 'dark' ? 'dark' : 'frost';

    const bg = look.ground[tone];
    const text = look.ink[tone] && readable(look.ink[tone], bg ?? base.bg, 4.5);
    set('--bg', bg);
    const ink = text || (bg ? readable(base.text, bg, 7) : null);
    set('--text', ink);
    // The hairline of a page you coloured yourself is worked out from that page and its text.
    set('--line', bg || ink ? mix(bg ?? base.bg, ink ?? base.text, tone === 'dark' ? 0.24 : 0.2) : null);

    for (const [key, name] of [['accent', 'action'], ['attention', 'gold'], ['danger', 'danger']]) {
      // A built in colour is re-checked only when you changed the page under it.
      const wanted = look[key] ?? (bg ? base[key] : null);
      const shown = wanted && readable(wanted, bg ?? base.bg, 4.5);
      set(`--${name}`, shown || null);
      set(`--on-${name}`, shown ? inkOn(shown) : null);
    }

    set('--round', look.round === DEFAULTS.round ? null : look.round / 100);
    set('--density', look.density === DEFAULTS.density ? null : DENSITY[look.density]);
    set('--display', look.display === DEFAULTS.display ? null : FONTS[look.display]);
    set('--sans', look.text === DEFAULTS.text ? null : FONTS[look.text]);
    root.style.fontSize = look.textSize === DEFAULTS.textSize ? '' : `${look.textSize}px`;

    if (look.avatar === DEFAULTS.avatar) delete root.dataset.avatar;
    else root.dataset.avatar = look.avatar;
    if (look.motion === DEFAULTS.motion) delete root.dataset.motion;
    else root.dataset.motion = look.motion;

    applyCss(look.css);
    // What is drawn behind the page takes its colours from the page, so it is told when they change.
    window.TEN21Bg?.recolour?.();
    return look;
  }

  // Follow the system when it changes between light and dark.
  scheme.addEventListener?.('change', () => apply(current));

  apply(load());

  window.HarmonizeLook = {
    DEFAULTS, RANGES, CHOICES, PRESETS, BASE,
    load, save, apply, clean, trim, toneOf, contrast, readable,
    get current() { return current; },
  };
})();
