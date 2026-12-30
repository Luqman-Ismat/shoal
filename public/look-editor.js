// The look editor: every part of how Harmonize looks, changed live.
// The look itself (what is allowed, how it is applied) lives in theme.js.

import { h, fill } from './dom.js';

const Look = window.HarmonizeLook;

const LABELS = {
  tone: { auto: 'Auto', light: 'Light', dark: 'Dark' },
  density: { compact: 'Compact', cozy: 'Cozy', roomy: 'Roomy' },
  avatar: { cut: 'Cut corner', round: 'Rounded', circle: 'Circle' },
  motion: { system: 'Follow system', reduced: 'Reduced' },
  display: { shoulders: 'Big Shoulders', sans: 'IBM Plex Sans', serif: 'Serif', mono: 'IBM Plex Mono', system: 'System' },
  text: { plex: 'IBM Plex Sans', system: 'System', serif: 'Serif', mono: 'IBM Plex Mono' },
};

/**
 * Opens the editor. `openDialog` and `toast` come from the app; `onChange` is
 * called with the trimmed look after every change, so the app can keep it.
 */
export function openLookEditor({ openDialog, toast, onChange }) {
  let look = Look.load();
  let resetArmed = false;

  const commit = (next) => {
    look = Look.apply(next);
    Look.save(look);
    onChange?.(Look.trim(look));
  };
  const set = (key, value) => commit({ ...look, [key]: value });

  openDialog('Look', (body) => {
    const render = () => fill(body, presets(), tone(), colours(), glass(), shape(), backdrop(), type(), motion(), custom(), share());

    const group = (title, ...children) => h('section', { class: 'group' }, h('h3', null, title), children);

    /** A few named choices, one of which is pressed. */
    const segmented = (key, redraw = false) => h('div', { class: 'seg', role: 'group', 'aria-label': key },
      Look.CHOICES[key].map((option) => h('button', {
        type: 'button',
        'aria-pressed': String(look[key] === option),
        onclick: (event) => {
          set(key, option);
          if (redraw) return render();
          for (const button of event.currentTarget.parentElement.children) button.setAttribute('aria-pressed', String(button === event.currentTarget));
        },
      }, LABELS[key][option])));

    const slider = (key, label, unit = '') => {
      const [min, max] = Look.RANGES[key];
      const out = h('output', null, `${look[key]}${unit}`);
      return h('label', { class: 'slider' },
        h('span', null, label, out),
        h('input', {
          type: 'range', min, max, step: 1, value: look[key],
          oninput: (event) => {
            set(key, Number(event.target.value));
            out.textContent = `${look[key]}${unit}`;
          },
        }));
    };

    const select = (key, label) => h('label', { class: 'line' }, label,
      h('select', { onchange: (event) => set(key, event.target.value) },
        Look.CHOICES[key].map((option) => h('option', { value: option, selected: look[key] === option }, LABELS[key][option]))));

    /** A colour with a way back to the built in one. `read` and `write` reach into the look. */
    const colour = (label, read, write, builtIn) => {
      const chosen = read();
      const reset = h('button', {
        class: 'btn mini', type: 'button', hidden: !chosen,
        onclick: () => { write(null); render(); },
      }, 'Reset');
      return h('label', { class: 'line' }, label, reset,
        h('input', {
          type: 'color', value: chosen ?? builtIn,
          oninput: (event) => { write(event.target.value); reset.hidden = false; },
        }));
    };

    function presets() {
      const toneNow = Look.toneOf(look);
      const base = Look.BASE[toneNow];
      return h('div', { class: 'presets' }, Look.PRESETS.map((preset) => {
        const chips = [preset.look.ground?.[toneNow] ?? base.bg, preset.look.accent ?? base.accent, preset.look.attention ?? base.attention];
        const swatch = h('span', { class: 'swatch', 'aria-hidden': 'true' }, chips.map((value) => {
          const chip = h('i');
          chip.style.background = value;
          return chip;
        }));
        return h('button', {
          class: 'preset', type: 'button',
          onclick: () => {
            // A preset replaces the look but keeps your tone, motion and own rules.
            commit({ ...preset.look, tone: look.tone, motion: look.motion, css: look.css });
            render();
          },
        }, swatch, h('span', null, preset.name, h('small', null, preset.note)));
      }));
    }

    function tone() {
      return group('Tone', segmented('tone', true));
    }

    function colours() {
      const toneNow = Look.toneOf(look);
      const base = Look.BASE[toneNow];
      const perTone = (key) => [
        () => look[key][toneNow],
        (value) => set(key, { ...look[key], [toneNow]: value }),
      ];
      return group('Colours',
        colour('Accent', () => look.accent, (value) => set('accent', value), base.accent),
        colour('Attention', () => look.attention, (value) => set('attention', value), base.attention),
        colour('Danger', () => look.danger, (value) => set('danger', value), base.danger),
        colour(`Page, ${toneNow}`, ...perTone('ground'), base.bg),
        colour(`Text, ${toneNow}`, ...perTone('ink'), base.text),
        h('p', { class: 'note' }, 'Page and text are set for each tone. A colour that would be hard to read on your page is shown lighter or darker.'));
    }

    function glass() {
      return group('Panels and glass',
        slider('glass', 'Solid', '%'),
        slider('frost', 'Frost', '%'),
        slider('rim', 'Rim light', '%'));
    }

    function shape() {
      return group('Shape',
        slider('round', 'Corners', '%'),
        segmented('avatar'));
    }

    function backdrop() {
      return group('Backdrop',
        slider('field', 'Glow', '%'),
        h('label', { class: 'line' }, 'Drafting grid',
          h('input', { type: 'checkbox', checked: look.grid, onchange: (event) => set('grid', event.target.checked) })));
    }

    function type() {
      return group('Type',
        select('display', 'Names and titles'),
        select('text', 'Reading text'),
        slider('textSize', 'Size', 'px'),
        segmented('density'));
    }

    function motion() {
      return group('Motion', segmented('motion'));
    }

    function custom() {
      let timer = null;
      return group('Your own rules',
        h('textarea', {
          class: 'code', spellcheck: 'false', maxlength: 20000, 'aria-label': 'Your own CSS rules',
          placeholder: '.msg-body { font-size: 1.05rem; }', value: look.css,
          oninput: (event) => {
            clearTimeout(timer);
            timer = setTimeout(() => set('css', event.target.value), 250);
          },
        }),
        h('p', { class: 'note' }, 'Plain CSS, applied after everything else. It can restyle the page but cannot load anything from another site.'));
    }

    function share() {
      const paste = h('textarea', { class: 'code', spellcheck: 'false', 'aria-label': 'A look to apply', placeholder: 'Paste a look here' });
      const keepRules = h('input', { type: 'checkbox' });
      const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
      const reset = h('button', {
        class: 'btn danger', type: 'button',
        onclick: () => {
          if (!resetArmed) {
            resetArmed = true;
            reset.textContent = 'Reset everything?';
            return;
          }
          resetArmed = false;
          commit({});
          render();
          toast('Look reset');
        },
      }, 'Reset');

      return group('Share',
        h('div', { class: 'row' },
          h('button', {
            class: 'btn', type: 'button',
            onclick: async () => {
              const text = JSON.stringify(Look.trim(look));
              try {
                await navigator.clipboard.writeText(text);
                toast('Look copied');
              } catch {
                paste.value = text; // no clipboard access: leave it where it can be copied by hand
                paste.select();
              }
            },
          }, 'Copy look'),
          reset),
        paste,
        h('label', { class: 'line' }, 'Keep its own rules', keepRules),
        error,
        h('div', { class: 'row' },
          h('button', {
            class: 'btn', type: 'button',
            onclick: () => {
              error.hidden = true;
              let incoming;
              try {
                incoming = JSON.parse(paste.value);
              } catch {
                incoming = null;
              }
              if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
                error.textContent = 'That is not a look. Paste the text that Copy look gives.';
                error.hidden = false;
                return;
              }
              // Someone else's CSS only comes along when you ask for it.
              commit({ ...incoming, css: keepRules.checked ? incoming.css : look.css });
              render();
              toast('Look applied');
            },
          }, 'Apply look')));
    }

    render();
  }, { side: true });
}
