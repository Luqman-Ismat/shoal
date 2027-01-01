// Commands: a space connects an MCP server by its address, and the tools that
// server offers become commands its members can run from any room. A command
// is run by a person, with what that person typed into its form; no model is
// involved. The answer comes back to the person who ran it, who may then post
// it in the room.
//
// Connecting is for those who manage the space. Running needs "Use commands"
// in the room, and a connection can be kept to certain roles. The talking to
// the other server is in server/mcp.js.
//
// Nothing of the room is sent along unless someone who manages the space says
// so, input by input ("fills"): the room's recent messages, its name, or the
// name of whoever runs the command. Running a command that is sent the
// messages needs "Let commands read the room" there, and everyone in the space
// can see which commands those are.
//
// A timer runs one command with fixed inputs in one room, again and again, and
// posts each answer as a message of the person who set it, marked as such. It
// holds no rights of its own: every time it runs, that person must still be
// allowed to do by hand what the timer does, or it stops and says why.
//
// Some servers are built in (the music player, server/music.js). They speak the
// same two MCP requests, tools/list and tools/call, but are asked in process,
// never over the network. Each stands beside a space's connections with an id
// below zero, is there in every space until the space switches it off, and its
// tools are run through the same route, with the same forms, as any other.

import crypto from 'node:crypto';
import { createMcp, McpError, serverUrl, validSecret, cleanTools, readResult } from './mcp.js';

const PER_SPACE = 10;
const AT_ONCE = 8;
const RUN_KEEP_MS = 10 * 60 * 1000;
const RUNS_MAX = 500;
const ARGS_BYTES = 32 * 1024;
const ROLES_MAX = 20;
const READ_MESSAGES = 50;        // how much of a room a command may be sent
const READ_CHARS = 12_000;
const SOURCES = new Set(['messages', 'room', 'person']);
const TIMERS_PER_SPACE = 10;
const EVERY_MIN_S = 5 * 60;
const EVERY_MAX_S = 30 * 24 * 60 * 60;
const START_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const FAILS_MAX = 5;             // failures in a row before a timer stops itself

export function registerCommands(kit) {
  const { db, hub, route, v, HttpError, P, ALL, has, allow, limit, hooks, config, spaceAccess, roomAccess, requireVoice, spaceMemberIds, roomAudience, audit, loadMessage, MESSAGE_LENGTH, builtIns = [] } = kit;
  const mcp = createMcp({ allowLocal: config.mcpAllowLocal, timeoutMs: config.mcpTimeoutMs });
  const runs = new Map(); // id -> an answer its person may still post
  let active = 0;

  const COLS = `id, space_id AS spaceId, name, url, secret, enabled, era, roles, tools, off, fills, checked_at AS checkedAt`;
  const list = (text) => {
    try {
      const value = JSON.parse(text);
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };
  const record = (text) => {
    try {
      const value = JSON.parse(text);
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  };
  const read = (row) => row && { ...row, enabled: row.enabled === 1, roles: list(row.roles), tools: list(row.tools), off: list(row.off), fills: record(row.fills) };
  const byId = (id) => read(db.get(`SELECT ${COLS} FROM connections WHERE id = ?`, id));

  // What each built-in server offers, asked once and held to the same rules as any server's answer.
  const builtInTools = new Map(builtIns.map((server) => [
    server.id, cleanTools(server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }).result.tools).tools,
  ]));
  /** A built-in server as a connection of one space, or null. It is open to everyone who may use commands. */
  function builtInConn(id, spaceId) {
    const server = builtIns.find((item) => item.id === id);
    return server
      ? { id, spaceId, name: server.name, builtIn: server, enabled: server.enabledIn(spaceId), roles: [], off: [], fills: {}, tools: builtInTools.get(id), era: '' }
      : null;
  }
  /** The server a command belongs to: a connection by its id, or a built-in one by its id below zero. */
  const connOf = (id, spaceId) => (id < 0 ? builtInConn(id, spaceId) : byId(id));
  const briefTools = (tools) => tools.map((tool) => ({ name: tool.name, title: tool.title, description: tool.description }));

  /** Calls a tool of a built-in server: what a connected one is asked over HTTP, answered in this process. */
  async function askBuiltIn(server, tool, args, context) {
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: args } }, context);
    if (!reply?.result) throw new HttpError(502, 'server_failed', 'The command could not be run.');
    return readResult(reply.result);
  }

  const TIMER_COLS = `id, space_id AS spaceId, connection_id AS connectionId, room_id AS roomId, owner_id AS ownerId, tool, args,
    every_s AS every, next_at AS nextAt, enabled, only_changes AS onlyChanges, last_hash AS lastHash, last_at AS lastAt, fails, note`;
  const timerById = (id) => db.get(`SELECT ${TIMER_COLS} FROM timers WHERE id = ?`, id);
  let ticking = false;
  let stopped = false;

  function feature() {
    if (!config.mcp) throw new HttpError(404, 'not_found', 'Commands are turned off on this server.');
  }

  const bad = (code, message) => new HttpError(400, code, message);
  const changed = (spaceId) => hub.send(spaceMemberIds(spaceId), { type: 'commands.changed', spaceId });

  /** Whether someone may use a connection: it is on, and open to them or to a role they hold. */
  const usable = (conn, actor) => conn.enabled
    && (actor.perms === ALL || conn.roles.length === 0 || conn.roles.some((id) => actor.member.roles.includes(id)));

  /**
   * The inputs of a tool that can be filled in for the person: plain text ones,
   * and not those a tool wants repeated in a request header.
   */
  function fillable(tool) {
    const props = tool.schema?.properties;
    if (props === null || typeof props !== 'object') return [];
    const mirrored = new Set((tool.mirrored ?? []).map((item) => item.path[0]));
    return Object.entries(props)
      .filter(([key, prop]) => prop !== null && typeof prop === 'object' && prop.type === 'string' && !Array.isArray(prop.enum) && !mirrored.has(key))
      .map(([key, prop]) => ({ name: key, title: typeof prop.title === 'string' ? prop.title.replace(/\s+/g, ' ').trim().slice(0, 60) : '' }));
  }

  /** What a tool is sent besides what is typed: { input: source }, cut to what the tool still has. */
  function fillsOf(conn, tool) {
    const wanted = record(JSON.stringify(conn.fills[tool.name] ?? {}));
    const can = new Set(fillable(tool).map((item) => item.name));
    return Object.fromEntries(Object.entries(wanted).filter(([key, source]) => can.has(key) && SOURCES.has(source)));
  }

  const readsRoom = (fills) => Object.values(fills).includes('messages');

  /** A connection as those who manage the space see it. The token never leaves the server. */
  const manageView = (conn) => ({
    id: conn.id, name: conn.name, url: conn.url, hasSecret: conn.secret !== '', enabled: conn.enabled, roles: conn.roles,
    checkedAt: conn.checkedAt,
    tools: conn.tools.map((tool) => ({
      name: tool.name, title: tool.title, description: tool.description, on: !conn.off.includes(tool.name),
      fillable: fillable(tool), fills: fillsOf(conn, tool),
    })),
  });

  /** Checks what a manager asks a connection's tools to be sent, and cuts it to the tools at hand. */
  function connFills(value, tools) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw bad('invalid_fills', 'What a command is sent must be given tool by tool.');
    const out = {};
    for (const tool of tools) {
      const asked = value[tool.name];
      if (asked === undefined) continue;
      if (asked === null || typeof asked !== 'object' || Array.isArray(asked)) throw bad('invalid_fills', 'What a command is sent must be given input by input.');
      const can = new Set(fillable(tool).map((item) => item.name));
      const kept = {};
      for (const [key, source] of Object.entries(asked)) {
        if (source === '' || source === null) continue;
        if (!can.has(key)) throw bad('invalid_fills', `"${key.slice(0, 40)}" of ${tool.name} cannot be filled in: only its plain text inputs can.`);
        if (!SOURCES.has(source)) throw bad('invalid_fills', 'An input can be filled with the room\'s recent messages, the room\'s name or the person\'s name.');
        kept[key] = source;
      }
      if (Object.keys(kept).length > 0) out[tool.name] = kept;
    }
    return out;
  }

  /** The tools of a connection that are sent the room's messages, by name. */
  const readers = (fills) => Object.entries(fills).filter(([, map]) => readsRoom(map)).map(([name]) => name).sort();

  function managing(ctx, spaceId) {
    feature();
    const actor = spaceAccess(ctx.user.id, spaceId);
    allow(actor.perms, P.MANAGE_SPACE);
    return actor;
  }

  /** The connection in the address, for someone who manages its space. */
  function managed(ctx) {
    feature();
    const conn = byId(v.id(ctx.params.id));
    const missing = new HttpError(404, 'not_found', 'Connection not found.');
    if (!conn) throw missing;
    try {
      managing(ctx, conn.spaceId);
    } catch (err) {
      throw err.status === 404 ? missing : err;
    }
    return conn;
  }

  const connName = (value) => {
    if (typeof value !== 'string') throw bad('invalid_name', 'Name must be text.');
    const cleaned = value.normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();
    if (cleaned.length < 1 || cleaned.length > 40) throw bad('invalid_name', 'Name must be 1 to 40 characters.');
    return cleaned;
  };

  function connUrl(value) {
    const url = typeof value === 'string' ? serverUrl(value, config.mcpAllowLocal) : null;
    if (!url) {
      throw bad('invalid_url', config.mcpAllowLocal
        ? 'Give the full address of the MCP server, starting with https:// or http://.'
        : 'Give the full address of the MCP server, starting with https://.');
    }
    return url.href;
  }

  function connSecret(value) {
    if (value === undefined || value === null || value === '') return '';
    if (!validSecret(value)) throw bad('invalid_secret', 'A token is up to 500 letters, digits and signs, with no spaces.');
    return value;
  }

  function connRoles(value, spaceId) {
    if (value === undefined) return [];
    const ids = v.idList(value, ROLES_MAX, 'invalid_roles', 'Roles');
    const known = new Set(db.all('SELECT id FROM roles WHERE space_id = ?', spaceId).map((row) => row.id));
    if (ids.some((id) => !known.has(id))) throw bad('invalid_roles', 'One of those roles is not in this space.');
    return ids;
  }

  function nameFree(spaceId, name, exceptId = 0) {
    const taken = db.all('SELECT id, name FROM connections WHERE space_id = ?', spaceId)
      .some((row) => row.id !== exceptId && row.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new HttpError(409, 'name_taken', 'Another connection in this space has that name.');
  }

  /** One conversation with another server at a time per request, and only so many at once. */
  async function reach(work) {
    if (active >= AT_ONCE) throw new HttpError(429, 'busy', 'Too many commands are running. Try again in a moment.');
    active += 1;
    try {
      return await work();
    } catch (err) {
      if (err instanceof McpError) {
        const status = err.code === 'invalid_arguments' || err.code === 'invalid_url' || err.code === 'not_public' ? 400 : 502;
        throw new HttpError(status, err.code === 'failed' ? 'server_failed' : err.code, err.message);
      }
      throw err;
    } finally {
      active -= 1;
    }
  }

  /** Asks the server what it offers. */
  async function fetchTools(target) {
    const found = await reach(() => mcp.listTools(target));
    if (found.tools.length === 0) {
      throw new HttpError(502, 'no_tools', found.dropped > 0
        ? 'The server offers tools, but none in a form that can be used here.'
        : 'The server answered, but offers no tools.');
    }
    return found;
  }

  // -- for those who manage the space

  route('GET', '/spaces/:id/connections', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    managing(ctx, spaceId);
    return {
      allowLocal: config.mcpAllowLocal,
      connections: db.all(`SELECT ${COLS} FROM connections WHERE space_id = ? ORDER BY id`, spaceId).map((row) => manageView(read(row))),
      // The servers that came with Harmonize: nothing to connect or remove, only on or off for this space.
      builtIn: builtIns.map((server) => ({
        id: server.id, key: server.key, name: server.name, about: server.about, enabled: server.enabledIn(spaceId), tools: briefTools(builtInTools.get(server.id)),
      })),
    };
  });

  // Switches a built-in server on or off for one space.
  route('PUT', '/spaces/:id/builtins/:key', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    managing(ctx, spaceId);
    limit(`connect:${ctx.user.id}`, 30, 60_000);
    const server = builtIns.find((item) => item.key === ctx.params.key);
    if (!server) throw new HttpError(404, 'not_found', 'There is no built-in server of that name.');
    const body = await ctx.json();
    if (typeof body.enabled !== 'boolean') throw bad('invalid_enabled', 'enabled must be true or false.');
    if (server.enabledIn(spaceId) !== body.enabled) {
      server.setEnabled(spaceId, body.enabled);
      audit(spaceId, ctx.user.id, 'builtin.switch', null, { name: server.name, enabled: body.enabled });
      changed(spaceId);
    }
    return { builtIn: { id: server.id, key: server.key, name: server.name, about: server.about, enabled: body.enabled, tools: briefTools(builtInTools.get(server.id)) } };
  });

  route('POST', '/spaces/:id/connections', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    managing(ctx, spaceId);
    limit(`connect:${ctx.user.id}`, 10, 60_000);
    const body = await ctx.json();
    const name = connName(body.name);
    const url = connUrl(body.url);
    const secret = connSecret(body.secret);
    const roles = connRoles(body.roles, spaceId);
    nameFree(spaceId, name);
    if (db.get('SELECT COUNT(*) AS n FROM connections WHERE space_id = ?', spaceId).n >= PER_SPACE) {
      throw new HttpError(409, 'too_many_connections', `A space can connect up to ${PER_SPACE} servers.`);
    }
    const found = await fetchTools({ url, secret, era: '' });
    // The space may have changed while the other server was answering.
    managing(ctx, spaceId);
    nameFree(spaceId, name);
    const now = Date.now();
    const id = db.run(
      `INSERT INTO connections (space_id, name, url, secret, enabled, era, roles, tools, off, checked_at, created_by, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, '[]', ?, ?, ?)`,
      spaceId, name, url, secret, found.era, JSON.stringify(roles), JSON.stringify(found.tools), now, ctx.user.id, now,
    ).lastInsertRowid;
    audit(spaceId, ctx.user.id, 'connection.add', null, { name, host: new URL(url).host });
    changed(spaceId);
    ctx.status = 201;
    return { connection: manageView(byId(id)), dropped: found.dropped };
  });

  route('PATCH', '/connections/:id', async (ctx) => {
    const conn = managed(ctx);
    limit(`connect:${ctx.user.id}`, 30, 60_000);
    const body = await ctx.json();
    const name = body.name === undefined ? conn.name : connName(body.name);
    const url = body.url === undefined ? conn.url : connUrl(body.url);
    const secret = body.secret === undefined ? conn.secret : connSecret(body.secret);
    const roles = body.roles === undefined ? conn.roles : connRoles(body.roles, conn.spaceId);
    const enabled = body.enabled === undefined ? conn.enabled : body.enabled === true;
    let off = conn.off;
    if (body.off !== undefined) {
      if (!Array.isArray(body.off) || body.off.length > 500 || body.off.some((item) => typeof item !== 'string' || item.length > 128)) {
        throw bad('invalid_tools', 'The tools to turn off must be a list of names.');
      }
      off = [...new Set(body.off)];
    }
    if (name !== conn.name) nameFree(conn.spaceId, name, conn.id);
    if (body.fills !== undefined) connFills(body.fills, conn.tools); // refused before the other server is troubled

    // A new address or token is a different server as far as anyone can tell: ask it again.
    let { tools, era, checkedAt } = conn;
    let dropped = 0;
    if (url !== conn.url || secret !== conn.secret) {
      const found = await fetchTools({ url, secret, era: '' });
      if (!byId(conn.id)) throw new HttpError(404, 'not_found', 'Connection not found.');
      managing(ctx, conn.spaceId);
      ({ tools, era, dropped } = found);
      checkedAt = Date.now();
    }
    off = off.filter((toolName) => tools.some((tool) => tool.name === toolName));
    // What is sent along stays with a tool only while the tool still has that input.
    const fills = connFills(body.fills === undefined ? conn.fills : body.fills, tools);
    db.run('UPDATE connections SET name = ?, url = ?, secret = ?, enabled = ?, era = ?, roles = ?, tools = ?, off = ?, fills = ?, checked_at = ? WHERE id = ?',
      name, url, secret, enabled ? 1 : 0, era, JSON.stringify(roles), JSON.stringify(tools), JSON.stringify(off), JSON.stringify(fills), checkedAt, conn.id);
    audit(conn.spaceId, ctx.user.id, 'connection.update', null, { name });
    // Letting a command read rooms, or stopping it, is said on its own line of the log.
    const [was, now] = [readers(connFills(conn.fills, conn.tools)), readers(fills)];
    if (was.join('\n') !== now.join('\n')) audit(conn.spaceId, ctx.user.id, 'connection.reads', null, { name, tools: now.slice(0, 20) });
    changed(conn.spaceId);
    return { connection: manageView(byId(conn.id)), dropped };
  });

  // Ask the server again what it offers.
  route('POST', '/connections/:id/refresh', async (ctx) => {
    const conn = managed(ctx);
    limit(`connect:${ctx.user.id}`, 10, 60_000);
    const found = await fetchTools(conn);
    if (!byId(conn.id)) throw new HttpError(404, 'not_found', 'Connection not found.');
    const off = conn.off.filter((toolName) => found.tools.some((tool) => tool.name === toolName));
    db.run('UPDATE connections SET era = ?, tools = ?, off = ?, fills = ?, checked_at = ? WHERE id = ?',
      found.era, JSON.stringify(found.tools), JSON.stringify(off), JSON.stringify(connFills(conn.fills, found.tools)), Date.now(), conn.id);
    changed(conn.spaceId);
    return { connection: manageView(byId(conn.id)), dropped: found.dropped };
  });

  route('DELETE', '/connections/:id', (ctx) => {
    const conn = managed(ctx);
    db.run('DELETE FROM connections WHERE id = ?', conn.id);
    audit(conn.spaceId, ctx.user.id, 'connection.remove', null, { name: conn.name });
    changed(conn.spaceId);
    return { ok: true };
  });

  // -- for everyone in the space

  // The commands someone may run. Whether they may run them in a given room is that room's "Use commands".
  route('GET', '/spaces/:id/commands', (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const actor = spaceAccess(ctx.user.id, spaceId);
    if (!config.mcp) return { servers: [], timers: [], reads: READ_MESSAGES };
    const servers = db.all(`SELECT ${COLS} FROM connections WHERE space_id = ? ORDER BY id`, spaceId)
      .map(read)
      .filter((conn) => usable(conn, actor))
      .map((conn) => ({
        id: conn.id,
        name: conn.name,
        tools: conn.tools.filter((tool) => !conn.off.includes(tool.name))
          .map((tool) => ({ name: tool.name, title: tool.title, description: tool.description, schema: tool.schema, fills: fillsOf(conn, tool) })),
      }))
      .filter((server) => server.tools.length > 0);
    // The built-in servers are listed apart: they are there without anyone connecting them.
    const builtIn = builtIns
      .filter((server) => server.enabledIn(spaceId))
      .map((server) => ({
        id: server.id, name: server.name,
        tools: builtInTools.get(server.id).map((tool) => ({ name: tool.name, title: tool.title, description: tool.description, schema: tool.schema, fills: {} })),
      }));
    // Timers are no secret: everyone sees the ones of the rooms they can see.
    const timers = db.all(`SELECT ${TIMER_COLS} FROM timers WHERE space_id = ? ORDER BY id`, spaceId)
      .filter((timer) => {
        try {
          roomAccess(ctx.user.id, timer.roomId);
          return true;
        } catch {
          return false;
        }
      })
      .map(timerView);
    return { servers, builtIn, timers, reads: READ_MESSAGES };
  });

  const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  /** What was typed into a command's form, in a line. */
  function inWords(args) {
    const parts = [];
    for (const [key, value] of Object.entries(args)) {
      let shown = typeof value === 'string' ? value : JSON.stringify(value);
      shown = String(shown).replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim();
      if (shown.length > 60) shown = `${shown.slice(0, 59)}\u2026`;
      parts.push(`${key.slice(0, 40)}: ${shown}`);
    }
    const joined = parts.join(', ');
    return joined.length > 240 ? `${joined.slice(0, 239)}\u2026` : joined;
  }

  function sweepRuns(now) {
    for (const [id, run] of runs) {
      if (run.at + RUN_KEEP_MS <= now || runs.size > RUNS_MAX) runs.delete(id);
      else break; // a Map keeps the order things were added in
    }
  }

  /** The room's latest messages as plain lines, oldest first: what a command that reads the room is sent. */
  function transcript(roomId) {
    const rows = db.all(
      `SELECT m.body, m.created_at AS at, m.via, u.display_name AS name,
              (SELECT COUNT(*) FROM files f WHERE f.message_id = m.id) AS files
       FROM messages m JOIN users u ON u.id = m.author_id WHERE m.room_id = ? ORDER BY m.id DESC LIMIT ?`,
      roomId, READ_MESSAGES,
    );
    const lines = [];
    let size = 0;
    for (const row of rows) {
      const when = new Date(row.at).toISOString().slice(0, 16).replace('T', ' ');
      // One message is one line, so that nobody can write a line that reads as someone else's message.
      const parts = [row.body.trim().replace(/\s*\n\s*/g, ' / ')];
      if (row.files > 0) parts.push(row.files === 1 ? '(1 file)' : `(${row.files} files)`);
      const tool = row.via ? record(row.via).tool : null;
      const line = `[${when} UTC] ${row.name}${typeof tool === 'string' ? ` (answer of /${tool})` : ''}: ${parts.filter(Boolean).join(' ')}`;
      if (size + line.length + 1 > READ_CHARS) break;
      lines.push(line);
      size += line.length + 1;
    }
    return lines.reverse().join('\n');
  }

  /**
   * What a tool is really sent: what was typed, with the inputs a manager set
   * to be filled in put in their place. Whoever runs it must be allowed to let
   * commands read the room if its messages go along.
   */
  function compose(conn, tool, typed, access, userId) {
    const fills = fillsOf(conn, tool);
    const reads = readsRoom(fills);
    if (reads && !has(access.perms, P.COMMANDS_READ)) {
      throw new HttpError(403, 'no_reading', 'This command is sent the recent messages of the room, and commands may not read this room.');
    }
    const kept = Object.fromEntries(Object.entries(typed).filter(([key]) => !(key in fills)));
    const sent = { ...kept };
    for (const [key, source] of Object.entries(fills)) {
      if (source === 'messages') sent[key] = transcript(access.room.id);
      else if (source === 'room') sent[key] = access.room.name;
      else sent[key] = db.get('SELECT display_name AS name FROM users WHERE id = ?', userId)?.name ?? '';
    }
    return { sent, kept, reads };
  }

  /** The tool of a connection, if this person may run it in this space. */
  function toolFor(conn, name, access, spaceId) {
    return conn && conn.spaceId === spaceId && usable(conn, access) && !conn.off.includes(name)
      ? conn.tools.find((item) => item.name === name) ?? null
      : null;
  }

  const plainArgs = (value) => {
    const args = value === undefined ? {} : value;
    if (!isPlain(args) || Buffer.byteLength(JSON.stringify(args)) > ARGS_BYTES) {
      throw bad('invalid_arguments', 'What you typed is too much for one command.');
    }
    return args;
  };

  /** Puts a command's answer in a room as a message of one person, marked with where it came from. */
  function postAnswer(room, userId, answerText, via, now) {
    const text = answerText.length > MESSAGE_LENGTH ? `${answerText.slice(0, MESSAGE_LENGTH - 1).trimEnd()}\u2026` : answerText;
    // Someone else's text calls on nobody, and its links are not followed.
    const id = db.tx(() => {
      const messageId = db.run('INSERT INTO messages (room_id, author_id, body, created_at, no_previews, via) VALUES (?, ?, ?, ?, 1, ?)',
        room.id, userId, text, now, JSON.stringify(via)).lastInsertRowid;
      db.run(
        `INSERT INTO read_state (user_id, room_id, last_read_id) VALUES (?, ?, ?)
         ON CONFLICT (user_id, room_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        userId, room.id, messageId,
      );
      return messageId;
    });
    const message = loadMessage(id);
    const audience = roomAudience(room);
    hub.send(audience, { type: 'message.new', message });
    hooks.afterMessage(room, message, [], audience);
    return message;
  }

  /** The room, for someone who may run commands in it. */
  function commandRoom(ctx) {
    feature();
    const access = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!access.room.spaceId) throw bad('no_commands', 'Commands work in the rooms of a space.');
    allow(access.perms, P.COMMANDS);
    requireVoice(access);
    return access;
  }

  route('POST', '/rooms/:id/commands/run', async (ctx) => {
    const access = commandRoom(ctx);
    const { room } = access;
    limit(`command:${ctx.user.id}`, 10, 60_000);
    const body = await ctx.json(ARGS_BYTES * 2);
    const conn = Number.isInteger(body.connectionId) ? connOf(body.connectionId, room.spaceId) : null;
    const tool = toolFor(conn, body.tool, access, room.spaceId);
    if (!tool) throw new HttpError(404, 'command_not_found', 'That command is not available any more.');
    const { sent, kept, reads } = compose(conn, tool, plainArgs(body.arguments), access, ctx.user.id);

    // A built-in server is told who runs its tool and where: it is this server, and checks both itself.
    const answer = conn.builtIn
      ? await askBuiltIn(conn.builtIn, tool, sent, { userId: ctx.user.id, roomId: room.id })
      : await reach(() => mcp.callTool(conn, tool, sent));
    if (!conn.builtIn && answer.era !== conn.era) db.run('UPDATE connections SET era = ? WHERE id = ?', answer.era, conn.id);

    const now = Date.now();
    sweepRuns(now);
    const id = crypto.randomBytes(16).toString('hex');
    runs.set(id, {
      at: now, userId: ctx.user.id, spaceId: room.spaceId, text: answer.text, isError: answer.isError,
      via: { server: conn.name, tool: tool.name, args: inWords(kept), read: reads },
    });
    return { run: { id, server: conn.name, tool: tool.name, text: answer.text, cut: answer.cut, isError: answer.isError, left: answer.left, read: reads } };
  });

  // Puts an answer in the room, as a message of the person who ran the command, marked with where it came from.
  route('POST', '/rooms/:id/commands/post', async (ctx) => {
    const access = commandRoom(ctx);
    const { room, perms } = access;
    const userId = ctx.user.id;
    allow(perms, P.SEND);
    if (room.closed) throw new HttpError(403, 'thread_closed', 'This thread is closed. Reopen it to post here.');
    limit(`message:${userId}`, 15, 10_000);
    const body = await ctx.json();
    const now = Date.now();
    sweepRuns(now);
    const run = typeof body.runId === 'string' ? runs.get(body.runId) : undefined;
    if (!run || run.userId !== userId || run.spaceId !== room.spaceId || run.at + RUN_KEEP_MS <= now) {
      throw new HttpError(404, 'run_not_found', 'That answer is no longer kept. Run the command again.');
    }
    if (run.text === '') throw bad('nothing_to_post', 'The command gave no text to post.');
    if (room.slowSeconds > 0 && !has(perms, P.MANAGE_MESSAGES)) {
      const last = db.get('SELECT created_at AS at FROM messages WHERE room_id = ? AND author_id = ? ORDER BY id DESC LIMIT 1', room.id, userId);
      const wait = last ? Math.ceil((last.at + room.slowSeconds * 1000 - now) / 1000) : 0;
      if (wait > 0) throw new HttpError(429, 'slow_mode', `Slow mode is on. You can post here again in ${wait} seconds.`);
    }
    runs.delete(body.runId);
    const message = postAnswer(room, userId, run.text, { ...run.via, error: run.isError }, now);
    ctx.status = 201;
    return { message };
  });

  // ------------------------------------------------------------------ timers

  function timerView(timer) {
    const conn = byId(timer.connectionId);
    const tool = conn?.tools.find((item) => item.name === timer.tool);
    return {
      id: timer.id, spaceId: timer.spaceId, roomId: timer.roomId, connectionId: timer.connectionId,
      roomName: db.get('SELECT name FROM rooms WHERE id = ?', timer.roomId)?.name ?? '',
      server: conn?.name ?? '', tool: timer.tool, args: inWords(record(timer.args)),
      every: timer.every, nextAt: timer.nextAt, enabled: timer.enabled === 1, onlyChanges: timer.onlyChanges === 1,
      lastAt: timer.lastAt, note: timer.note,
      owner: db.get('SELECT id, display_name AS displayName FROM users WHERE id = ?', timer.ownerId) ?? null,
      reads: Boolean(conn && tool && readsRoom(fillsOf(conn, tool))),
    };
  }

  function timerEvery(value) {
    if (!Number.isInteger(value) || value < EVERY_MIN_S || value > EVERY_MAX_S) {
      throw bad('invalid_every', 'A timer runs every 5 minutes at the least, and every 30 days at the most.');
    }
    return value;
  }

  function timerStart(value, every, now) {
    if (value === undefined || value === null) return now + every * 1000;
    if (!Number.isInteger(value) || value > now + START_AHEAD_MS) throw bad('invalid_start', 'The first run must be within a year from now.');
    return Math.max(value, now);
  }

  /** The first turn after `now` that keeps a timer's rhythm. Turns missed in between are not made up. */
  const nextSlot = (nextAt, every, now) => (nextAt > now ? nextAt : nextAt + (Math.floor((now - nextAt) / (every * 1000)) + 1) * every * 1000);

  /** The timer in the address, for someone who manages its space and can see its room. */
  function managedTimer(ctx) {
    feature();
    const timer = timerById(v.id(ctx.params.id));
    const missing = new HttpError(404, 'not_found', 'Timer not found.');
    if (!timer) throw missing;
    try {
      roomAccess(ctx.user.id, timer.roomId);
      managing(ctx, timer.spaceId);
    } catch (err) {
      throw err.status === 404 ? missing : err;
    }
    return timer;
  }

  // Sets a command to run in this room again and again. Whoever sets it must be able to run it here and post its answer by hand.
  route('POST', '/rooms/:id/timers', async (ctx) => {
    const access = commandRoom(ctx);
    const { room } = access;
    managing(ctx, room.spaceId);
    allow(access.perms, P.SEND);
    if (room.closed) throw new HttpError(403, 'thread_closed', 'This thread is closed. Reopen it to set a timer here.');
    limit(`connect:${ctx.user.id}`, 10, 60_000);
    const body = await ctx.json(ARGS_BYTES * 2);
    const conn = Number.isInteger(body.connectionId) ? byId(body.connectionId) : null;
    const tool = toolFor(conn, body.tool, access, room.spaceId);
    if (!tool) throw new HttpError(404, 'command_not_found', 'That command is not available any more.');
    const every = timerEvery(body.every);
    const now = Date.now();
    const nextAt = timerStart(body.startAt, every, now);
    const { kept } = compose(conn, tool, plainArgs(body.arguments), access, ctx.user.id);
    if (db.get('SELECT COUNT(*) AS n FROM timers WHERE space_id = ?', room.spaceId).n >= TIMERS_PER_SPACE) {
      throw new HttpError(409, 'too_many_timers', `A space can have up to ${TIMERS_PER_SPACE} timers.`);
    }
    const id = db.run(
      `INSERT INTO timers (space_id, connection_id, room_id, owner_id, tool, args, every_s, next_at, only_changes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      room.spaceId, conn.id, room.id, ctx.user.id, tool.name, JSON.stringify(kept), every, nextAt, body.onlyChanges === true ? 1 : 0, now,
    ).lastInsertRowid;
    audit(room.spaceId, ctx.user.id, 'timer.add', null, { server: conn.name, tool: tool.name, room: room.name, every });
    changed(room.spaceId);
    ctx.status = 201;
    return { timer: timerView(timerById(id)) };
  });

  route('PATCH', '/timers/:id', async (ctx) => {
    const timer = managedTimer(ctx);
    limit(`connect:${ctx.user.id}`, 30, 60_000);
    const body = await ctx.json();
    const now = Date.now();
    const every = body.every === undefined ? timer.every : timerEvery(body.every);
    let nextAt = body.startAt === undefined ? timer.nextAt : timerStart(body.startAt, every, now);
    const onlyChanges = body.onlyChanges === undefined ? timer.onlyChanges === 1 : body.onlyChanges === true;
    const enabled = body.enabled === undefined ? timer.enabled === 1 : body.enabled === true;
    let { ownerId, fails, note } = timer;
    if (enabled && timer.enabled !== 1) {
      // Starting a stopped timer makes it yours: it posts as you, and stands on what you may do.
      ownerId = ctx.user.id;
      fails = 0;
      note = '';
    }
    if (enabled) nextAt = nextSlot(nextAt, every, now);
    db.run('UPDATE timers SET every_s = ?, next_at = ?, only_changes = ?, enabled = ?, owner_id = ?, fails = ?, note = ? WHERE id = ?',
      every, nextAt, onlyChanges ? 1 : 0, enabled ? 1 : 0, ownerId, fails, note, timer.id);
    audit(timer.spaceId, ctx.user.id, 'timer.update', null, { tool: timer.tool, enabled });
    changed(timer.spaceId);
    return { timer: timerView(timerById(timer.id)) };
  });

  route('DELETE', '/timers/:id', (ctx) => {
    const timer = managedTimer(ctx);
    db.run('DELETE FROM timers WHERE id = ?', timer.id);
    audit(timer.spaceId, ctx.user.id, 'timer.remove', null, { tool: timer.tool });
    changed(timer.spaceId);
    return { ok: true };
  });

  // One run right now, outside its rhythm: to see that a timer does what was meant.
  route('POST', '/timers/:id/run', async (ctx) => {
    const timer = managedTimer(ctx);
    limit(`command:${ctx.user.id}`, 10, 60_000);
    const outcome = await fire(timer, Date.now());
    const after = timerById(timer.id);
    return { timer: after ? timerView(after) : null, ...outcome };
  });

  /**
   * Runs one timer once and posts what it answers. A timer has no rights of
   * its own: each time, its owner must still be allowed to do this by hand.
   * Where that is no longer so the timer stops and says why; where the other
   * server fails, it tries again next turn, and stops after a few in a row.
   * Returns { posted, note }.
   */
  async function fire(timer, now) {
    const stop = (why) => {
      db.run('UPDATE timers SET enabled = 0, note = ? WHERE id = ?', why, timer.id);
      changed(timer.spaceId);
      return { posted: false, note: why };
    };
    const skip = (why) => {
      db.run('UPDATE timers SET note = ? WHERE id = ?', why, timer.id);
      return { posted: false, note: why };
    };
    const fail = (why) => {
      const fails = timer.fails + 1;
      db.run('UPDATE timers SET fails = ?, note = ? WHERE id = ?', fails, why, timer.id);
      return fails >= FAILS_MAX ? stop(`Stopped after ${FAILS_MAX} failures in a row. The last one: ${why}`) : { posted: false, note: why };
    };

    const owner = db.get('SELECT display_name AS name FROM users WHERE id = ?', timer.ownerId)?.name ?? 'Its owner';
    const standing = () => {
      try {
        return { actor: spaceAccess(timer.ownerId, timer.spaceId), access: roomAccess(timer.ownerId, timer.roomId) };
      } catch {
        return null;
      }
    };
    let held = standing();
    if (!held) return stop(`${owner} can no longer see the room.`);
    const { actor, access } = held;
    if (!has(actor.perms, P.MANAGE_SPACE)) return stop(`${owner} may no longer set timers.`);
    if (!has(access.perms, P.COMMANDS) || !has(access.perms, P.SEND)) return stop(`${owner} may no longer run commands and post in the room.`);
    if (access.room.closed) return stop('The topic is closed.');
    if (access.mutedUntil > now) return skip(`${owner} is timed out, so this run was left out.`);

    const conn = byId(timer.connectionId);
    if (!conn?.tools.some((item) => item.name === timer.tool)) return stop('The server no longer offers this command.');
    if (!conn.enabled || conn.off.includes(timer.tool)) return skip('The command is turned off, so this run was left out.');
    const tool = toolFor(conn, timer.tool, access, timer.spaceId);
    if (!tool) return stop(`${owner} may no longer run this command.`);

    let composed;
    try {
      composed = compose(conn, tool, record(timer.args), access, timer.ownerId);
    } catch (err) {
      if (err instanceof HttpError) return stop('Commands may no longer read the room.');
      throw err;
    }
    let answer;
    try {
      answer = await reach(() => mcp.callTool(conn, tool, composed.sent));
    } catch (err) {
      if (stopped) return { posted: false, note: '' };
      if (err instanceof HttpError) return fail(err.message);
      throw err;
    }
    // Things may have changed while the other server was answering.
    if (stopped || !timerById(timer.id)) return { posted: false, note: '' };
    held = standing();
    if (!held || !has(held.access.perms, P.SEND) || held.access.room.closed) return stop(`${owner} may no longer post in the room.`);
    if (answer.era !== conn.era) db.run('UPDATE connections SET era = ? WHERE id = ?', answer.era, conn.id);
    if (answer.isError) return fail(`The command reported a problem: ${answer.text.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
    if (answer.text === '') return fail('The command gave no text to post.');

    const hash = crypto.createHash('sha256').update(answer.text).digest('hex');
    if (timer.onlyChanges === 1 && hash === timer.lastHash) {
      db.run("UPDATE timers SET fails = 0, note = '' WHERE id = ?", timer.id);
      return { posted: false, note: 'The answer has not changed, so nothing was posted.' };
    }
    const posted = Date.now();
    postAnswer(held.access.room, timer.ownerId, answer.text,
      { server: conn.name, tool: tool.name, args: inWords(composed.kept), error: false, read: composed.reads, timer: true }, posted);
    db.run("UPDATE timers SET fails = 0, note = '', last_hash = ?, last_at = ? WHERE id = ?", hash, posted, timer.id);
    return { posted: true, note: '' };
  }

  /** Runs every timer whose turn has come. Returns how many ran. */
  async function tick(now = Date.now()) {
    if (!config.mcp || ticking || stopped) return 0;
    ticking = true;
    let ran = 0;
    try {
      const due = db.all(`SELECT ${TIMER_COLS} FROM timers WHERE enabled = 1 AND next_at <= ? ORDER BY next_at LIMIT 20`, now);
      for (const timer of due) {
        if (stopped) break;
        // Its next turn is set before it runs, so that nothing runs twice.
        db.run('UPDATE timers SET next_at = ? WHERE id = ?', nextSlot(timer.nextAt, timer.every, now), timer.id);
        try {
          await fire(timer, now);
        } catch (err) {
          if (!stopped) config.log.error(err);
        }
        ran += 1;
      }
    } finally {
      ticking = false;
    }
    return ran;
  }

  const ticker = config.mcp && config.mcpTickMs > 0
    ? setInterval(() => { tick().catch((err) => config.log.error(err)); }, config.mcpTickMs)
    : null;
  ticker?.unref();

  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(ticker);
    },
  };
}
