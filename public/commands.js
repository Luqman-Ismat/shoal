// Commands: the tools of the MCP servers a space has connected, run from a room
// by typing "/". Each command gets a form built from what the tool says it
// takes. Everything a server says about its tools is someone else's text: it
// is only ever shown as text.
//
// Two things go beyond what a person types, and both are said in the open:
// an input that a manager set to be filled in (the room's recent messages, its
// name, the person's name), which the form names before anything is run, and
// timers, which everyone in the space can see listed.

import { h, fill, icon, appendAll } from './dom.js';

const MAX_FIELDS = 40;
const UNITS = [['minutes', 60], ['hours', 3600], ['days', 86400]];
const SOURCE_CHOICES = [['', 'Typed by the person'], ['messages', 'The room\'s recent messages'], ['room', 'The room\'s name'], ['person', 'The runner\'s name']];
const whenFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** "every 15 minutes", "every day". */
function everyWords(seconds) {
  const [unit, size] = [...UNITS].reverse().find(([, each]) => seconds % each === 0) ?? UNITS[0];
  const count = Math.round(seconds / size);
  return count === 1 ? `every ${unit.slice(0, -1)}` : `every ${count} ${unit}`;
}

const readsRoom = (fills) => Object.values(fills ?? {}).includes('messages');

/** What a command is sent besides what is typed, in words. */
function sentAlong(fills, reads) {
  const sources = new Set(Object.values(fills ?? {}));
  return [
    sources.has('messages') && `the last ${reads} messages of this room`,
    sources.has('room') && 'the name of this room',
    sources.has('person') && 'your name',
  ].filter(Boolean);
}

const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const typeOf = (prop) => (Array.isArray(prop.type) ? prop.type.find((kind) => kind !== 'null') : prop.type);
const simple = (value) => ['string', 'number', 'boolean'].includes(typeof value);

/** Thrown when a form cannot be turned into what the tool takes; the message is shown under the form. */
class FormError extends Error {}

/**
 * One input of a tool as a form field. Returns { node, read }, where read()
 * gives the value to send, or undefined to leave it out.
 */
function fieldFor(key, prop, needed, index) {
  const label = text(prop.title, 60) || key;
  const hint = text(prop.description, 300);
  const kind = typeOf(prop);
  const id = `cmd-field-${index}`;
  const missing = () => new FormError(`"${label}" is needed.`);
  const wrap = (control, note = null) => h('div', { class: 'cmd-field' },
    h('label', null, h('span', null, label, needed ? h('small', null, ' (needed)') : null), control),
    (hint || note) && h('p', { class: 'cmd-hint' }, [hint, note].filter(Boolean).join(' ')));

  // A fixed set of choices.
  if (Array.isArray(prop.enum) && prop.enum.length > 0 && prop.enum.length <= 60 && prop.enum.every(simple)) {
    const select = h('select', { id },
      h('option', { value: '' }, needed ? 'Choose…' : 'Leave out'),
      prop.enum.map((choice, at) => h('option', { value: String(at) }, String(choice).slice(0, 80))));
    const start = prop.enum.indexOf(prop.default);
    if (start !== -1) select.value = String(start);
    return {
      node: wrap(select),
      read: () => {
        if (select.value === '') {
          if (needed) throw missing();
          return undefined;
        }
        return prop.enum[Number(select.value)];
      },
    };
  }

  if (kind === 'boolean') {
    const box = h('input', { type: 'checkbox', id, checked: prop.default === true });
    return {
      node: h('div', { class: 'cmd-field' },
        h('label', { class: 'check' }, box, h('span', null, label)),
        hint && h('p', { class: 'cmd-hint' }, hint)),
      // Left clear with nothing to say otherwise, it is simply not sent.
      read: () => (box.checked || needed || typeof prop.default === 'boolean' ? box.checked : undefined),
    };
  }

  if (kind === 'integer' || kind === 'number') {
    const whole = kind === 'integer';
    const input = h('input', {
      type: 'number', id, inputmode: whole ? 'numeric' : 'decimal', step: whole ? '1' : 'any',
      min: Number.isFinite(prop.minimum) ? String(prop.minimum) : null,
      max: Number.isFinite(prop.maximum) ? String(prop.maximum) : null,
      value: Number.isFinite(prop.default) ? String(prop.default) : '',
    });
    return {
      node: wrap(input),
      read: () => {
        const typed = input.value.trim();
        if (typed === '') {
          if (needed) throw missing();
          return undefined;
        }
        const value = Number(typed);
        if (!Number.isFinite(value) || (whole && !Number.isSafeInteger(value))) throw new FormError(`"${label}" must be a ${whole ? 'whole ' : ''}number.`);
        return value;
      },
    };
  }

  if (kind === 'string') {
    const max = Number.isInteger(prop.maxLength) && prop.maxLength > 0 ? Math.min(prop.maxLength, 8000) : 8000;
    const long = max > 200 && prop.format !== 'date';
    const input = long
      ? h('textarea', { id, rows: '3', maxlength: String(max) })
      : h('input', { type: prop.format === 'date' ? 'date' : 'text', id, maxlength: String(max), autocomplete: 'off' });
    if (typeof prop.default === 'string') input.value = prop.default;
    return {
      node: wrap(input),
      read: () => {
        const typed = long ? input.value : input.value.trim();
        if (typed.trim() === '') {
          if (needed) throw missing();
          return undefined;
        }
        return typed;
      },
    };
  }

  // A list of words or numbers: one on each line.
  const of = kind === 'array' && isObject(prop.items) ? typeOf(prop.items) : null;
  if (of === 'string' || of === 'integer' || of === 'number') {
    const input = h('textarea', { id, rows: '3' });
    if (Array.isArray(prop.default) && prop.default.every(simple)) input.value = prop.default.join('\n');
    return {
      node: wrap(input, 'One on each line.'),
      read: () => {
        const rows = input.value.split('\n').map((row) => row.trim()).filter(Boolean);
        if (rows.length === 0) {
          if (needed) throw missing();
          return undefined;
        }
        if (of === 'string') return rows;
        return rows.map((row) => {
          const value = Number(row);
          if (!Number.isFinite(value) || (of === 'integer' && !Number.isSafeInteger(value))) throw new FormError(`"${label}" takes one number on each line.`);
          return value;
        });
      },
    };
  }

  // Anything else is written out as JSON.
  const input = h('textarea', { id, rows: '3', spellcheck: 'false', class: 'mono' });
  if (prop.default !== undefined) {
    try {
      input.value = JSON.stringify(prop.default, null, 2);
    } catch {
      input.value = '';
    }
  }
  return {
    node: wrap(input, 'Written as JSON.'),
    read: () => {
      if (input.value.trim() === '') {
        if (needed) throw missing();
        return undefined;
      }
      try {
        return JSON.parse(input.value);
      } catch {
        throw new FormError(`"${label}" is not valid JSON.`);
      }
    },
  };
}

/** The form for a tool's inputs. Returns { nodes, read }, where read() gives the arguments. */
function formFor(schema, filled = {}) {
  // An input that is filled in for the person is not asked for.
  const props = isObject(schema) && isObject(schema.properties) ? Object.entries(schema.properties).filter(([key, prop]) => isObject(prop) && !(key in filled)) : [];
  const needed = new Set(isObject(schema) && Array.isArray(schema.required) ? schema.required : []);
  const shown = props.slice(0, MAX_FIELDS);
  const fields = shown.map(([key, prop], index) => ({ key, ...fieldFor(key, prop, needed.has(key), index) }));
  const skipped = props.slice(MAX_FIELDS).filter(([key]) => needed.has(key)).length;
  return {
    nodes: [
      fields.map((field) => field.node),
      props.length > MAX_FIELDS && h('p', { class: 'muted' }, `This command takes ${props.length} things; only the first ${MAX_FIELDS} are shown.`),
    ],
    blocked: skipped > 0, // something it needs cannot be given here
    first: () => fields[0]?.node.querySelector('input, select, textarea'),
    read() {
      const args = {};
      for (const field of fields) {
        const value = field.read();
        if (value !== undefined) args[field.key] = value;
      }
      return args;
    },
  };
}

const leftOut = (left) => [
  left.pictures > 0 && (left.pictures === 1 ? '1 picture' : `${left.pictures} pictures`),
  left.sounds > 0 && (left.sounds === 1 ? '1 sound' : `${left.sounds} sounds`),
  left.files > 0 && (left.files === 1 ? '1 file' : `${left.files} files`),
].filter(Boolean).join(', ');

/**
 * ctx: { api, state, toast, openDialog, confirmDialog, addMessage, canPost(roomId), roomLabel(roomId), onChange() }
 */
export function createCommands(ctx) {
  const { api, toast, openDialog, confirmDialog } = ctx;
  const cache = new Map(); // spaceId -> { list, timers, reads } once loaded, or { loading } while it is on its way

  /** The commands of a space that you may run, or null while they are not known yet (they are then fetched). */
  function forSpace(spaceId) {
    const held = cache.get(spaceId);
    if (held?.list) return held.list;
    if (!held) {
      const loading = api('GET', `/spaces/${spaceId}/commands`).then(({ servers, builtIn = [], timers = [], reads = 50 }) => {
        const list = servers.flatMap((server) => server.tools.map((tool) => ({ ...tool, connectionId: server.id, server: server.name, spaceId, reads })));
        // The servers that are part of Harmonize itself, such as Music: their commands run inside it, and are sent nowhere.
        for (const server of builtIn) list.push(...server.tools.map((tool) => ({ ...tool, connectionId: server.id, server: server.name, builtIn: true, spaceId, reads })));
        list.sort((a, b) => a.name.localeCompare(b.name));
        if (cache.get(spaceId)?.loading === loading) cache.set(spaceId, { list, timers, reads });
        ctx.onChange();
        return list;
      }, () => {
        if (cache.get(spaceId)?.loading === loading) cache.delete(spaceId);
        return [];
      });
      cache.set(spaceId, { loading });
    }
    return null;
  }

  const loaded = (spaceId) => (forSpace(spaceId) ? Promise.resolve(forSpace(spaceId)) : cache.get(spaceId)?.loading ?? Promise.resolve([]));

  /** What the server says has changed: forget what is held, so it is asked for again. */
  function drop(spaceId) {
    cache.delete(spaceId);
    ctx.onChange();
  }

  /** Commands whose name starts with, or holds, what was typed after the slash. */
  function matching(spaceId, typed) {
    const list = forSpace(spaceId);
    if (!list) return [];
    const want = typed.toLowerCase();
    const starts = list.filter((command) => command.name.toLowerCase().startsWith(want));
    const holds = list.filter((command) => !command.name.toLowerCase().startsWith(want)
      && (command.name.toLowerCase().includes(want) || command.title.toLowerCase().includes(want)));
    return [...starts, ...holds];
  }

  /** The form of one command: fill it in, run it, read the answer, and post it if you want. */
  function openRun(roomId, command) {
    openDialog(`/${command.name}`, (body, close) => {
      const form = formFor(command.schema, command.fills);
      const along = sentAlong(command.fills, command.reads);
      const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
      const run = h('button', { class: 'btn primary', type: 'submit', disabled: form.blocked }, 'Run');
      const answer = h('div', { class: 'cmd-answer', 'aria-live': 'polite' });
      const fail = (message) => {
        error.textContent = message;
        error.hidden = false;
      };

      function show(result) {
        const left = leftOut(result.left);
        const post = h('button', { class: 'btn', type: 'button' }, `Post in ${ctx.roomLabel(roomId)}`);
        post.addEventListener('click', async () => {
          post.disabled = true;
          try {
            const { message } = await api('POST', `/rooms/${roomId}/commands/post`, { runId: result.id });
            ctx.addMessage(message);
            close();
          } catch (err) {
            fail(err.message);
            post.disabled = false;
          }
        });
        fill(answer,
          h('h3', null, result.isError ? 'The command reported a problem' : 'Answer'),
          result.text
            ? h('pre', { class: 'cmd-text', tabindex: '0' }, result.text)
            : h('p', { class: 'muted' }, 'The command gave no text back.'),
          result.cut && h('p', { class: 'muted' }, 'The answer was long and has been cut.'),
          left && h('p', { class: 'muted' }, `Left out, as they cannot be shown yet: ${left}.`),
          h('div', { class: 'row end' },
            h('button', { class: 'btn', type: 'button', onclick: close }, 'Close'),
            result.text && ctx.canPost(roomId) && post));
        answer.querySelector('.cmd-text')?.focus();
      }

      appendAll(body, [h('form', {
        class: 'cmd-form',
        novalidate: true,
        onsubmit: async (event) => {
          event.preventDefault();
          error.hidden = true;
          let args;
          try {
            args = form.read();
          } catch (err) {
            if (!(err instanceof FormError)) throw err;
            fail(err.message);
            return;
          }
          run.disabled = true;
          run.textContent = 'Running…';
          fill(answer);
          try {
            const { run: result } = await api('POST', `/rooms/${roomId}/commands/run`, { connectionId: command.connectionId, tool: command.name, arguments: args });
            show(result);
          } catch (err) {
            fail(err.message);
          } finally {
            run.disabled = false;
            run.textContent = 'Run again';
          }
        },
      },
      (command.title || command.description) && h('p', { class: 'cmd-about' }, command.title && h('strong', null, command.title), command.title && command.description ? '. ' : '', command.description),
      h('p', { class: 'muted cmd-from' }, icon('command'), command.builtIn
        ? `A command of ${command.server}, which is built in to Harmonize. Nothing is sent anywhere else. You see the answer first, and choose whether to post it.`
        : along.length > 0
        ? `A command of ${command.server}. You see the answer first, and choose whether to post it.`
        : `A command of ${command.server}. Only what you enter here is sent to it. You see the answer first, and choose whether to post it.`),
      along.length > 0 && h('p', { class: 'cmd-along' }, icon('eye'), h('span', null,
        h('strong', null, 'Also sent: '), `${along.join(', ')}. Someone who manages this space set that up.`)),
      form.nodes,
      form.blocked && h('p', { class: 'form-error' }, 'This command needs more than can be entered here.'),
      error,
      h('div', { class: 'row end' }, run)),
      answer,
      !command.builtIn && ctx.canManage(command.spaceId) && ctx.canPost(roomId) && timerPart(roomId, command, form, fail, close)]); // appendAll leaves out a part that is not there; append would write the word false
      queueMicrotask(() => (form.first() ?? run).focus());
    });
  }

  /** For those who manage the space: have this command, with what is entered above, run again and again. */
  function timerPart(roomId, command, form, fail, close) {
    const count = h('input', { type: 'number', min: '1', max: '999', step: '1', value: '1', 'aria-label': 'How many' });
    const unit = h('select', { 'aria-label': 'Minutes, hours or days' }, UNITS.map(([name]) => h('option', { value: name }, name)));
    unit.value = 'days';
    const first = h('input', { type: 'datetime-local' });
    const changes = h('input', { type: 'checkbox' });
    const set = h('button', { class: 'btn', type: 'button' }, `Set timer in ${ctx.roomLabel(roomId)}`);
    set.addEventListener('click', async () => {
      let args;
      try {
        args = form.read();
      } catch (err) {
        if (!(err instanceof FormError)) throw err;
        fail(err.message);
        return;
      }
      const every = Number(count.value) * UNITS.find(([name]) => name === unit.value)[1];
      const startAt = first.value ? new Date(first.value).getTime() : undefined;
      if (!Number.isInteger(every) || every <= 0 || (first.value && !Number.isFinite(startAt))) {
        fail('Say how often the timer runs, as a whole number.');
        return;
      }
      set.disabled = true;
      try {
        const { timer } = await api('POST', `/rooms/${roomId}/timers`, {
          connectionId: command.connectionId, tool: command.name, arguments: args, every, startAt, onlyChanges: changes.checked,
        });
        drop(command.spaceId);
        toast(`Timer set: /${timer.tool} runs ${everyWords(timer.every)}, first on ${whenFormat.format(timer.nextAt)}.`);
        close();
      } catch (err) {
        fail(err.message);
        set.disabled = false;
      }
    });
    return h('details', { class: 'cmd-timer' },
      h('summary', null, 'Repeat on a timer'),
      h('div', { class: 'cmd-timer-body' },
      h('p', { class: 'cmd-hint' }, 'Runs this command with what is entered above, again and again, and posts each answer here as a message of yours, marked as a timer. Answers that report a problem are not posted. Everyone in the space can see the timer in the space settings.'),
      h('div', { class: 'row cmd-every' }, h('span', null, 'Every'), count, unit),
      h('label', null, 'First run', first),
      h('p', { class: 'cmd-hint' }, 'Left empty, it first runs one turn from now. It runs every 5 minutes at the least.'),
      h('label', { class: 'check' }, changes, h('span', null, 'Post only when the answer has changed')),
      h('div', { class: 'row end' }, set)));
  }

  // ------------------------------------------------------- connecting servers

  /** The servers a space has connected, for those who manage it. */
  function openManager(spaceId) {
    openDialog('Commands', (body) => {
      let allowLocal = false;
      let connections = [];
      let builtIn = []; // the servers that are part of Harmonize, such as Music: on or off for this space
      let editing = null; // a connection's id, 'new', or null for the list
      const space = () => ctx.state.spaces.get(spaceId);

      async function load() {
        fill(body, h('p', { class: 'muted' }, 'Loading…'));
        try {
          ({ connections, allowLocal, builtIn = [] } = await api('GET', `/spaces/${spaceId}/connections`));
          draw();
        } catch (err) {
          fill(body, h('p', { class: 'form-error', role: 'alert' }, err.message));
        }
      }

      const put = (connection) => {
        connections = connections.some((item) => item.id === connection.id)
          ? connections.map((item) => (item.id === connection.id ? connection : item))
          : [...connections, connection];
      };

      function editor(conn) {
        const roles = (space()?.roles ?? []);
        const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
        const name = h('input', { id: 'conn-name', maxlength: '40', autocomplete: 'off', value: conn?.name ?? '', placeholder: 'Tide tables' });
        const url = h('input', { id: 'conn-url', type: 'url', maxlength: '1000', autocomplete: 'off', spellcheck: 'false', value: conn?.url ?? '', placeholder: 'https://example.org/mcp' });
        const secret = h('input', {
          id: 'conn-secret', type: 'password', maxlength: '500', autocomplete: 'off', spellcheck: 'false',
          placeholder: conn?.hasSecret ? 'Kept. Enter a new one to replace it' : 'Only if the server asks for one',
        });
        const dropSecret = conn?.hasSecret ? h('input', { type: 'checkbox' }) : null;
        const on = h('input', { type: 'checkbox', checked: conn ? conn.enabled : true });
        const roleBoxes = roles.map((role) => ({ role, box: h('input', { type: 'checkbox', checked: conn?.roles.includes(role.id) ?? false }) }));
        const gone = conn ? conn.roles.filter((id) => !roles.some((role) => role.id === id)) : [];
        const toolBoxes = (conn?.tools ?? []).map((tool) => ({
          tool,
          box: h('input', { type: 'checkbox', checked: tool.on }),
          // one choice for each plain text input: typed by the person, or filled in for them
          fills: (tool.fillable ?? []).map((input) => {
            const select = h('select', { 'aria-label': `What "${input.title || input.name}" of ${tool.name} is` },
              SOURCE_CHOICES.map(([value, label]) => h('option', { value }, label)));
            select.value = tool.fills?.[input.name] ?? '';
            return { input, select };
          }),
        }));
        const save = h('button', { class: 'btn primary', type: 'submit' }, conn ? 'Save' : 'Connect');

        return h('form', {
          class: 'conn-form',
          novalidate: true,
          onsubmit: async (event) => {
            event.preventDefault();
            error.hidden = true;
            const payload = { name: name.value, url: url.value.trim(), roles: [...roleBoxes.filter((item) => item.box.checked).map((item) => item.role.id), ...gone] };
            if (secret.value !== '') payload.secret = secret.value;
            else if (dropSecret?.checked) payload.secret = '';
            if (conn) {
              payload.enabled = on.checked;
              payload.off = toolBoxes.filter((item) => !item.box.checked).map((item) => item.tool.name);
              payload.fills = Object.fromEntries(toolBoxes.map((item) => [
                item.tool.name,
                Object.fromEntries(item.fills.filter((fill) => fill.select.value !== '').map((fill) => [fill.input.name, fill.select.value])),
              ]));
            }
            save.disabled = true;
            save.textContent = conn ? 'Saving…' : 'Connecting…';
            try {
              const { connection, dropped } = await api(conn ? 'PATCH' : 'POST', conn ? `/connections/${conn.id}` : `/spaces/${spaceId}/connections`, payload);
              put(connection);
              if (dropped > 0) toast(dropped === 1 ? '1 tool of this server cannot be used here and was left out.' : `${dropped} tools of this server cannot be used here and were left out.`);
              editing = null;
              draw();
            } catch (err) {
              error.textContent = err.message;
              error.hidden = false;
              save.disabled = false;
              save.textContent = conn ? 'Save' : 'Connect';
            }
          },
        },
        h('h3', null, conn ? conn.name : 'Connect a server'),
        h('label', null, 'Name, as people will see it', name),
        h('div', { class: 'cmd-field' },
          h('label', null, 'Address of the MCP server', url),
          h('p', { class: 'cmd-hint' }, allowLocal
            ? 'Starting with https://, or http:// for a server on this network.'
            : 'Starting with https://. It has to be reachable on the public internet.')),
        h('div', { class: 'cmd-field' },
          h('label', null, 'Token', secret),
          h('p', { class: 'cmd-hint' }, 'Sent to that server with every request, and kept on this one. Nobody can read it back, not even here.')),
        dropSecret && h('label', { class: 'check' }, dropSecret, h('span', null, 'Remove the token')),
        conn && h('label', { class: 'check' }, on, h('span', null, 'On: its commands can be run')),
        h('fieldset', { class: 'plain' },
          h('legend', null, 'Who may run its commands'),
          h('p', { class: 'cmd-hint' }, roles.length
            ? 'Tick roles to keep it to them. With none ticked, it is for everyone who may use commands.'
            : 'Everyone who may use commands. Once the space has roles, it can be kept to some of them.'),
          roleBoxes.map((item) => h('label', { class: 'check' }, item.box, h('span', null, item.role.name))),
          gone.length > 0 && h('p', { class: 'cmd-hint' }, 'It is also kept to a role that has since been deleted, so only administrators can run it until you connect it again.')),
        toolBoxes.length > 0 && h('fieldset', { class: 'plain' },
          h('legend', null, 'Its commands'),
          toolBoxes.some((item) => item.fills.length > 0) && h('p', { class: 'cmd-hint' },
            'A plain text input can be filled in for the person. Set to the room\'s recent messages, it sends the latest messages of the room the command is run in to this server. The form says so before anyone runs it, everyone can see which commands read rooms, and a room can refuse under its permissions.'),
          toolBoxes.map((item) => h('div', { class: 'cmd-tool' },
            h('label', { class: 'check' }, item.box,
              h('span', null, h('strong', null, `/${item.tool.name}`), item.tool.description ? ` ${item.tool.description}` : '')),
            item.fills.map((fill) => h('label', { class: 'cmd-fill' }, h('span', null, fill.input.title || fill.input.name), fill.select))))),
        error,
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', onclick: () => { editing = null; draw(); } }, 'Back'),
          save));
      }

      function card(conn) {
        const count = conn.tools.filter((tool) => tool.on).length;
        let host = conn.url;
        try {
          host = new URL(conn.url).host;
        } catch {
          // shown as it is
        }
        const again = h('button', { class: 'btn', type: 'button' }, 'Ask it again');
        again.addEventListener('click', async () => {
          again.disabled = true;
          try {
            const { connection } = await api('POST', `/connections/${conn.id}/refresh`);
            put(connection);
            toast(`${connection.name} offers ${connection.tools.length === 1 ? '1 command' : `${connection.tools.length} commands`}.`);
            draw();
          } catch (err) {
            toast(err.message);
            again.disabled = false;
          }
        });
        return h('li', { class: 'conn' },
          h('div', { class: 'conn-main' },
            h('strong', null, conn.name),
            h('span', { class: 'muted' }, host),
            h('span', { class: 'muted' }, `${conn.enabled ? 'On' : 'Off'}, ${count === 1 ? '1 command' : `${count} commands`}${conn.roles.length ? ', kept to some roles' : ''}${conn.tools.some((tool) => readsRoom(tool.fills)) ? ', some read the room' : ''}`)),
          h('div', { class: 'row wrap' },
            h('button', { class: 'btn', type: 'button', onclick: () => { editing = conn.id; draw(); } }, 'Change'),
            again,
            h('button', {
              class: 'btn danger', type: 'button',
              onclick: async () => {
                // The question takes the place of this dialog, so this one is opened again after it.
                if (await confirmDialog(`Disconnect ${conn.name}?`, 'Its commands go away. Answers already posted stay.', 'Disconnect')) {
                  try {
                    await api('DELETE', `/connections/${conn.id}`);
                  } catch (err) {
                    toast(err.message);
                  }
                }
                openManager(spaceId);
              },
            }, 'Disconnect')));
      }

      /** A server that is part of Harmonize: what it is, its commands, and the switch for this space. */
      function builtInCard(server) {
        const flip = h('button', { class: 'btn mini', type: 'button' }, server.enabled ? 'Switch off' : 'Switch on');
        flip.addEventListener('click', async () => {
          flip.disabled = true;
          try {
            const { builtIn: now } = await api('PUT', `/spaces/${spaceId}/builtins/${server.key}`, { enabled: !server.enabled });
            builtIn = builtIn.map((item) => (item.key === now.key ? now : item));
            cache.delete(spaceId);
            ctx.onChange();
            draw();
            body.querySelector(`[data-builtin="${now.key}"] button`)?.focus();
          } catch (err) {
            flip.disabled = false;
            toast(err.message);
          }
        });
        return h('li', { class: 'conn', dataset: { builtin: server.key } },
          h('div', { class: 'conn-main' },
            h('strong', null, server.name),
            h('span', { class: 'muted' }, `Built in to Harmonize. ${server.enabled ? 'On in this space' : 'Off in this space'}.`),
            h('span', { class: 'muted' }, server.about),
            h('span', { class: 'muted' }, server.tools.map((tool) => `/${tool.name}`).join('  '))),
          h('div', { class: 'row wrap' }, flip));
      }

      function draw() {
        if (editing !== null) {
          const conn = editing === 'new' ? null : connections.find((item) => item.id === editing);
          fill(body, editor(conn ?? null));
          body.querySelector('input')?.focus();
          return;
        }
        fill(body,
          h('p', { class: 'muted' }, 'Connect an MCP server by its address, and each tool it offers becomes a command. People run one by typing / in a room and filling in its form. Nothing from the room is sent along unless you set an input of a command to be filled in from it, and no bot account is needed.'),
          connections.length > 0
            ? h('ul', { class: 'conn-list' }, connections.map(card))
            : h('p', { class: 'muted' }, 'No server is connected yet.'),
          h('div', { class: 'row end' },
            h('button', { class: 'btn primary', type: 'button', onclick: () => { editing = 'new'; draw(); } }, 'Connect a server')),
          builtIn.length > 0 && [
            h('h3', null, 'Built in'),
            h('p', { class: 'muted' }, 'These come with Harmonize and need no address. Switched off, their commands and what they do are gone from every room of this space.'),
            h('ul', { class: 'conn-list' }, builtIn.map(builtInCard)),
          ]);
      }

      load();
    });
  }

  /** One timer, as everyone sees it; those who manage the space can run, stop and remove it. */
  function timerNode(timer, canManage, again) {
    const act = (label, work, cls = 'btn mini') => {
      const button = h('button', { class: cls, type: 'button' }, label);
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await work();
        } catch (err) {
          toast(err.message);
        }
        again();
      });
      return button;
    };
    const mine = timer.owner?.id === ctx.state.me?.id;
    return h('li', { class: `cmd-timer-row${timer.enabled ? '' : ' stopped'}` },
      h('div', { class: 'conn-main' },
        h('span', null, h('strong', null, `/${timer.tool}`), timer.args ? ` ${timer.args}` : ''),
        h('span', { class: 'muted' }, [
          `In ${timer.roomName ? `\u2248 ${timer.roomName}` : 'a room'}`,
          everyWords(timer.every),
          timer.onlyChanges && 'only when the answer has changed',
          `posts as ${timer.owner?.displayName ?? 'someone who has left'}`,
          `from ${timer.server}`,
        ].filter(Boolean).join(', ')),
        timer.reads && h('span', { class: 'cmd-reads' }, icon('eye'), 'Reads the room'),
        timer.enabled
          ? h('span', { class: 'muted' }, `Next run ${whenFormat.format(timer.nextAt)}`)
          : h('span', { class: 'cmd-stopped' }, 'Stopped'),
        timer.note && h('span', { class: 'cmd-note' }, timer.note)),
      canManage && h('div', { class: 'row wrap' },
        act('Run now', async () => {
          const outcome = await api('POST', `/timers/${timer.id}/run`);
          toast(outcome.posted ? 'It ran, and its answer was posted.' : outcome.note || 'It ran, and posted nothing.');
        }),
        timer.enabled
          ? act('Stop', () => api('PATCH', `/timers/${timer.id}`, { enabled: false }))
          : act(mine ? 'Start' : 'Start as me', () => api('PATCH', `/timers/${timer.id}`, { enabled: true })),
        act('Remove', () => api('DELETE', `/timers/${timer.id}`), 'btn mini danger')));
  }

  /** What the settings of a space say about its commands. */
  function settingsNodes(spaceId, canManage) {
    const box = h('div', { class: 'cmd-list' }, h('p', { class: 'muted' }, 'Loading…'));
    const again = () => {
      cache.delete(spaceId);
      draw();
    };
    function draw() {
      loaded(spaceId).then((list) => {
        const timers = cache.get(spaceId)?.timers ?? [];
        fill(box,
          list.length === 0
            ? h('p', { class: 'muted' }, canManage
              ? 'This space has no commands yet. Connect an MCP server and its tools become commands.'
              : 'This space has no commands you can run.')
            : [
              h('p', { class: 'muted' }, 'Type / in a room to run one.'),
              h('ul', { class: 'cmd-names' }, list.map((command) => h('li', null,
                h('strong', null, `/${command.name}`),
                h('span', { class: 'muted' }, ` ${command.server}`),
                readsRoom(command.fills) && h('span', { class: 'cmd-reads' }, icon('eye'), 'Reads the room it is run in'),
                command.description && h('p', { class: 'cmd-hint' }, command.description)))),
            ],
          (timers.length > 0 || canManage) && h('h4', null, 'Timers'),
          timers.length > 0
            ? h('ul', { class: 'conn-list' }, timers.map((timer) => timerNode(timer, canManage, again)))
            : canManage && h('p', { class: 'muted' }, 'No timers. To set one, open a command in a room and choose "Repeat on a timer".'));
      });
    }
    draw();
    return [
      box,
      canManage && h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: () => openManager(spaceId) }, 'Connected servers')),
    ];
  }

  return { forSpace, drop, matching, openRun, openManager, settingsNodes };
}
