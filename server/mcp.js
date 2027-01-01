// Talking to an MCP server (modelcontextprotocol.io) over its Streamable HTTP
// transport, to list its tools and to call one. Nothing else of MCP is used:
// no prompts, no resources, no sampling, and no question back to the person.
//
// Two eras of the protocol are spoken. Since 2026-07-28 every request stands
// alone and carries its version in headers and in _meta. Before that a session
// opens with an "initialize" handshake. An unknown server is asked the new way
// first, and the old way when its answer shows it does not know the new one.
//
// The server makes these requests, to an address a member typed. So the address
// is held to the rules of server/fetch.js: every address the name resolves to
// must be a public one, the connection goes to exactly the address that was
// checked, and no redirect is followed. Time and size are capped. Whatever
// comes back is someone else's text: it is cut to size and cleaned, never run.

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { isPublicAddress } from './fetch.js';

export const MODERN = '2026-07-28';
const HANDSHAKE_ASK = '2025-06-18';
const HANDSHAKE_KNOWN = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const CLIENT = { name: 'Harmonize', version: '1.0.0' };
const USER_AGENT = 'Harmonize (MCP client)';

// Errors a 2026-07-28 server defines. Getting one of these means the server is of that era.
const UNSUPPORTED_VERSION = -32022;
const MODERN_CODES = new Set([-32020, -32021, -32601, -32602]);

const LIST_BYTES = 2 * 1024 * 1024;
const CALL_BYTES = 1024 * 1024;
const MAX_PAGES = 10;
const MAX_TOOLS = 100;
const SCHEMA_BYTES = 16 * 1024;
const ALL_SCHEMAS_BYTES = 256 * 1024;
export const RESULT_LENGTH = 20_000;

/** A failure with a sentence that can be shown to the person who asked. */
export class McpError extends Error {
  constructor(message, { eraDoubt = false, code = 'failed' } = {}) {
    super(message);
    this.name = 'McpError';
    this.eraDoubt = eraDoubt; // the other era of the protocol may still work
    this.code = code;
  }
}

// Control characters, and the invisible and direction-overriding ones.
const LINE_JUNK = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const TEXT_JUNK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** One line of someone else's text, cut to size. */
function line(value, max) {
  if (typeof value !== 'string') return '';
  const cleaned = value.normalize('NFC').replace(/\s+/g, ' ').replace(LINE_JUNK, '').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}\u2026` : cleaned;
}

/**
 * The address of an MCP server, as a URL, or null. https only, unless the
 * operator allows servers on their own network, where plain http is common.
 */
export function serverUrl(raw, allowLocal = false) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:')) return null;
  if (url.username !== '' || url.password !== '') return null;
  url.hash = '';
  return url.href.length <= 1000 ? url : null;
}

/** A token as it may stand in an Authorization header: visible ASCII, no spaces. */
export const validSecret = (value) => typeof value === 'string' && /^[\x21-\x7e]{1,500}$/.test(value);

const within = (promise, ms, message) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new McpError(message)), Math.max(0, ms));
  promise.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (err) => { clearTimeout(timer); reject(err); },
  );
});

const SLOW = 'The server took too long to answer.';
const NOT_PUBLIC = 'That address is not on the public internet, so this server will not contact it.';

/** Where to connect for a URL: one address, after checking all of them. */
async function resolveTarget(url, allowLocal, deadline) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literal = net.isIP(host);
  let addresses;
  try {
    addresses = literal
      ? [{ address: host, family: literal }]
      : await within(dns.lookup(host, { all: true }), deadline - Date.now(), SLOW);
  } catch (err) {
    if (err instanceof McpError) throw err;
    throw new McpError('That address could not be found.');
  }
  if (addresses.length === 0) throw new McpError('That address could not be found.');
  if (!allowLocal && !addresses.every((entry) => isPublicAddress(entry.address))) throw new McpError(NOT_PUBLIC, { code: 'not_public' });
  return addresses.find((entry) => entry.family === 4) ?? addresses[0];
}

/** Reads a text/event-stream body, handing each event's data to `onData`. */
function eventReader(onData) {
  const decoder = new TextDecoder('utf-8');
  let rest = '';
  let data = [];
  const feed = (text) => {
    rest += text;
    for (;;) {
      const at = rest.search(/\r\n|\n|\r/);
      if (at === -1) break;
      // A lone \r at the very end may be the first half of \r\n: wait for more.
      if (rest[at] === '\r' && at === rest.length - 1) break;
      const row = rest.slice(0, at);
      rest = rest.slice(at + (rest[at] === '\r' && rest[at + 1] === '\n' ? 2 : 1));
      if (row === '') {
        if (data.length) onData(data.join('\n'));
        data = [];
      } else if (row.startsWith('data:')) {
        data.push(row.slice(row[5] === ' ' ? 6 : 5));
      }
      // comments (":"), event names, ids and retry times are not needed here
    }
  };
  return {
    push: (chunk) => feed(decoder.decode(chunk, { stream: true })),
    end: () => {
      feed(`${decoder.decode()}\n\n`);
    },
  };
}

const isReply = (message, id) => message !== null && typeof message === 'object' && !Array.isArray(message)
  && message.id === id && ('result' in message || 'error' in message);

/**
 * One HTTP request to the MCP endpoint. Resolves with { status, headers, reply },
 * where reply is the JSON-RPC answer to request `wantId`, or null if none came.
 */
function exchange(link, { method = 'POST', headers = {}, body = null, wantId = null, maxBytes }) {
  const { url, target, deadline, secret } = link;
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new McpError(SLOW)), Math.max(0, deadline - Date.now()));
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');

    req = (url.protocol === 'https:' ? https : http).request({
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method,
      agent: false,
      headers: {
        Host: url.host,
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/event-stream',
        'Accept-Encoding': 'identity',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...headers,
      },
      // Connect to the address that was checked, whatever the name says now.
      lookup: (hostname, options, callback) => (options?.all
        ? callback(null, [{ address: target.address, family: target.family }])
        : callback(null, target.address, target.family)),
    });

    req.on('error', () => finish(new McpError('The server could not be reached.')));
    req.on('response', (res) => {
      const status = res.statusCode;
      if (status >= 300 && status < 400) {
        finish(new McpError('The server sent a redirect, which is not followed. Use the address it ends at.'));
        return;
      }
      const type = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

      let stream = res;
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      else if (encoding !== '' && encoding !== 'identity') {
        finish(new McpError('The server answered in a form that could not be read.'));
        return;
      }

      const done = (reply) => finish(null, { status, headers: res.headers, reply });
      let size = 0;
      const count = (chunk) => {
        size += chunk.length;
        if (size <= maxBytes) return true;
        finish(new McpError('The answer was too large to take.'));
        return false;
      };
      const broken = () => finish(new McpError('The connection to the server broke off.'));
      stream.on('error', broken);
      if (stream !== res) res.on('error', broken);

      if (type === 'text/event-stream' && status >= 200 && status < 300) {
        // The answer is one of the events; notices about progress may come before it.
        const reader = eventReader((data) => {
          if (settled) return;
          let message;
          try {
            message = JSON.parse(data);
          } catch {
            return;
          }
          const found = Array.isArray(message) ? message.find((item) => isReply(item, wantId)) : (isReply(message, wantId) ? message : null);
          if (found) done(found);
        });
        stream.on('data', (chunk) => {
          if (!settled && count(chunk)) reader.push(chunk);
        });
        stream.on('end', () => {
          if (settled) return;
          reader.end();
          done(null);
        });
        return;
      }

      const chunks = [];
      stream.on('data', (chunk) => {
        if (!settled && count(chunk)) chunks.push(chunk);
      });
      stream.on('end', () => {
        if (settled) return;
        let message = null;
        try {
          message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          message = null;
        }
        if (Array.isArray(message)) message = message.find((item) => isReply(item, wantId)) ?? message.find((item) => item && typeof item === 'object' && 'error' in item) ?? null;
        // An error that answers nothing in particular carries no id, or a null one.
        const usable = message !== null && typeof message === 'object' && !Array.isArray(message)
          && (isReply(message, wantId) || ('error' in message && (message.id === null || message.id === undefined)));
        done(usable ? message : null);
      });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/** Turns what came back into the result, or throws the reason there is none. */
function settle({ status, reply }, { era, first, eraKnown }) {
  const ok = status >= 200 && status < 300;
  if (status === 401) throw new McpError('The server asked for a token, or refused the one it was given.', { code: 'unauthorized' });
  if (status === 403) throw new McpError('The server refused the request.', { code: 'forbidden' });
  if (status === 429) throw new McpError('The server says it is busy. Try again shortly.');
  if (status >= 500) throw new McpError(`The server had a problem of its own (HTTP ${status}).`);
  if (ok && reply && 'result' in reply) {
    if (reply.result === null || typeof reply.result !== 'object' || Array.isArray(reply.result)) {
      throw new McpError('The server answered in a form that could not be read.');
    }
    return reply.result;
  }

  if (reply && reply.error && typeof reply.error === 'object') {
    const code = reply.error.code;
    const said = line(reply.error.message, 200);
    const message = said ? `The server answered with an error: ${said}` : 'The server answered with an error.';
    if (era === 'modern' && first) {
      if (code === UNSUPPORTED_VERSION) {
        const supported = Array.isArray(reply.error.data?.supported) ? reply.error.data.supported : [];
        if (supported.some((version) => HANDSHAKE_KNOWN.has(version))) throw new McpError(message, { eraDoubt: true });
        throw new McpError('The server speaks a version of MCP that Harmonize does not know yet.');
      }
      if (!MODERN_CODES.has(code)) throw new McpError(message, { eraDoubt: !ok || !eraKnown });
    }
    if (era === 'handshake' && first) throw new McpError(message, { eraDoubt: !ok });
    throw new McpError(message);
  }

  if (ok) throw new McpError('The server did not answer the request.', { eraDoubt: first && !eraKnown });
  throw new McpError(`That address did not answer like an MCP server (HTTP ${status}).`, { eraDoubt: first });
}

// A header value may be plain when it is visible ASCII with single spaces or tabs inside.
// Anything else, and anything that looks like the wrapped form, is wrapped as base64 of its UTF-8.
function headerValue(text) {
  const plain = /^[\x21-\x7e]([\x20\x09\x21-\x7e]*[\x21-\x7e])?$/.test(text) && !(text.startsWith('=?base64?') && text.endsWith('?='));
  return plain ? text : `=?base64?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

/** A way of asking one server, in one era of the protocol. */
async function openSession(link, era) {
  let seq = 0;
  let first = true;
  const state = { era, first: true, eraKnown: link.eraKnown };

  if (era === 'modern') {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': CLIENT,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    return {
      era,
      async send(method, params, { name = null, headers = {}, maxBytes }) {
        const id = ++seq;
        const res = await exchange(link, {
          body: { jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } },
          headers: { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method, ...(name === null ? {} : { 'Mcp-Name': headerValue(name) }), ...headers },
          wantId: id,
          maxBytes,
        });
        const result = settle(res, { ...state, first });
        first = false;
        return result;
      },
      close: async () => {},
    };
  }

  // The older way: say hello, be given a session, then ask.
  const helloId = ++seq;
  const hello = await exchange(link, {
    body: { jsonrpc: '2.0', id: helloId, method: 'initialize', params: { protocolVersion: HANDSHAKE_ASK, capabilities: {}, clientInfo: CLIENT } },
    wantId: helloId,
    maxBytes: CALL_BYTES,
  });
  const greeted = settle(hello, state);
  first = false;
  const version = greeted.protocolVersion;
  if (!HANDSHAKE_KNOWN.has(version)) throw new McpError('The server speaks a version of MCP that Harmonize does not know.');
  const given = hello.headers['mcp-session-id'];
  const sessionId = typeof given === 'string' && /^[\x21-\x7e]{1,512}$/.test(given) ? given : null;
  const headers = { 'MCP-Protocol-Version': version, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) };

  const told = await exchange(link, { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers, maxBytes: CALL_BYTES });
  if (told.status >= 400) settle(told, { era, first: false, eraKnown: true });

  return {
    era,
    async send(method, params, { maxBytes }) {
      const id = ++seq;
      const res = await exchange(link, { body: { jsonrpc: '2.0', id, method, params }, headers, wantId: id, maxBytes });
      return settle(res, { era, first: false, eraKnown: true });
    },
    async close() {
      if (!sessionId) return;
      // Ending the session is a courtesy; a server may refuse it, and nothing waits long for it.
      const brief = { ...link, deadline: Math.min(link.deadline, Date.now() + 2000) };
      await exchange(brief, { method: 'DELETE', headers, maxBytes: 64 * 1024 }).catch(() => {});
    },
  };
}

// ------------------------------------------------------------ what a server offers

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function countKey(value, key, depth = 0) {
  if (depth > 40 || value === null || typeof value !== 'object') return 0;
  let total = 0;
  for (const [name, inner] of Object.entries(value)) {
    if (name === key && !Array.isArray(value)) total += 1;
    total += countKey(inner, key, depth + 1);
  }
  return total;
}

/**
 * The arguments a tool wants mirrored into request headers ("x-mcp-header"),
 * or null when the tool declares them in a way the protocol does not allow:
 * such a tool must not be offered.
 */
function mirroredParams(schema) {
  const found = [];
  const seen = new Set();
  const walk = (node, path) => {
    if (!isObject(node.properties) || path.length > 8) return true;
    for (const [key, prop] of Object.entries(node.properties)) {
      if (!isObject(prop)) continue;
      if ('x-mcp-header' in prop) {
        const name = prop['x-mcp-header'];
        if (typeof name !== 'string' || !HEADER_TOKEN.test(name)) return false;
        if (!['string', 'integer', 'boolean'].includes(prop.type)) return false;
        if (seen.has(name.toLowerCase())) return false;
        seen.add(name.toLowerCase());
        found.push({ path: [...path, key], name, type: prop.type });
      }
      if (!walk(prop, [...path, key])) return false;
    }
    return true;
  };
  if (!walk(schema, [])) return null;
  // One that sits anywhere else (under items, anyOf, a $ref...) cannot be honoured.
  return countKey(schema, 'x-mcp-header') === found.length ? found : null;
}

/** What a server says it offers, cut down to what can be shown and called. */
export function cleanTools(raw) {
  const tools = [];
  const names = new Set();
  let left = ALL_SCHEMAS_BYTES;
  let dropped = 0;
  for (const item of Array.isArray(raw) ? raw : []) {
    if (tools.length >= MAX_TOOLS) {
      dropped += 1;
      continue;
    }
    const name = isObject(item) ? item.name : null;
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || names.has(name.toLowerCase())) {
      dropped += 1;
      continue;
    }
    const schema = item.inputSchema === undefined || item.inputSchema === null ? { type: 'object', properties: {} } : item.inputSchema;
    let size = Infinity;
    try {
      size = isObject(schema) ? Buffer.byteLength(JSON.stringify(schema)) : Infinity;
    } catch {
      size = Infinity;
    }
    const mirrored = size <= SCHEMA_BYTES && (schema.type === undefined || schema.type === 'object') ? mirroredParams(schema) : null;
    if (mirrored === null || size > left) {
      dropped += 1;
      continue;
    }
    left -= size;
    names.add(name.toLowerCase());
    tools.push({ name, title: line(item.title, 80), description: line(item.description, 600), schema, mirrored });
  }
  return { tools, dropped };
}

/** The headers that repeat some of a call's arguments, for a server that asked for that. */
function mirrorHeaders(tool, args) {
  const headers = {};
  for (const { path, name, type } of tool.mirrored ?? []) {
    let value = args;
    for (const key of path) value = isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    if (value === undefined || value === null) continue;
    if (type === 'string' && typeof value === 'string') headers[`Mcp-Param-${name}`] = headerValue(value);
    else if (type === 'integer' && Number.isSafeInteger(value)) headers[`Mcp-Param-${name}`] = String(value);
    else if (type === 'boolean' && typeof value === 'boolean') headers[`Mcp-Param-${name}`] = value ? 'true' : 'false';
    else throw new McpError(`"${path.join('.')}" is not the kind of value this command takes.`, { code: 'invalid_arguments' });
  }
  return headers;
}

/** A tool's answer as text. Pictures, sound and files are counted, not kept. */
export function readResult(result) {
  if (result.resultType === 'input_required') {
    throw new McpError('This command asked a question back, which Harmonize cannot answer yet.');
  }
  const parts = [];
  const left = { pictures: 0, sounds: 0, files: 0 };
  for (const item of Array.isArray(result.content) ? result.content.slice(0, 100) : []) {
    if (!isObject(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'image') left.pictures += 1;
    else if (item.type === 'audio') left.sounds += 1;
    else if (item.type === 'resource_link' && typeof item.uri === 'string') parts.push(typeof item.name === 'string' && item.name ? `${item.name}: ${item.uri}` : item.uri);
    else if (item.type === 'resource' && isObject(item.resource) && typeof item.resource.text === 'string') parts.push(item.resource.text);
    else if (item.type === 'resource') left.files += 1;
  }
  let text = parts.join('\n\n');
  if (text.trim() === '' && result.structuredContent !== undefined && result.structuredContent !== null) {
    try {
      text = `\`\`\`json\n${JSON.stringify(result.structuredContent, null, 2)}\n\`\`\``;
    } catch {
      text = '';
    }
  }
  text = text.normalize('NFC').replace(/\r\n?/g, '\n').replace(TEXT_JUNK, '').trim();
  const cut = text.length > RESULT_LENGTH;
  if (cut) text = text.slice(0, RESULT_LENGTH).trimEnd();
  return { text, cut, isError: result.isError === true, left };
}

// --------------------------------------------------------------------- the client

/**
 * options:
 *   allowLocal  lets servers on this machine and its network be reached, over http too
 *   timeoutMs   for one whole operation, handshake included
 */
export function createMcp({ allowLocal = false, timeoutMs = 20_000 } = {}) {
  /** Runs `work` against the server in the era it speaks, finding that out if need be. */
  async function withServer(conn, work) {
    const url = serverUrl(conn.url, allowLocal);
    if (!url) throw new McpError('That is not an address this server can use.', { code: 'invalid_url' });
    const deadline = Date.now() + timeoutMs;
    const target = await resolveTarget(url, allowLocal, deadline);
    const link = { url, target, deadline, secret: conn.secret || null, eraKnown: conn.era === 'modern' || conn.era === 'handshake' };
    const order = conn.era === 'handshake' ? ['handshake', 'modern'] : ['modern', 'handshake'];
    let firstError = null;
    for (const era of order) {
      let session = null;
      try {
        session = await openSession(link, era);
        return { value: await work(session), era };
      } catch (err) {
        const failure = err instanceof McpError ? err : new McpError('The server could not be reached.');
        if (!failure.eraDoubt || era === order[1]) {
          // With the era known, its own answer is the one to report; otherwise the last one tried.
          throw link.eraKnown && firstError ? firstError : failure;
        }
        firstError = failure;
      } finally {
        await session?.close();
      }
    }
    throw firstError;
  }

  return {
    /** Every tool the server offers. Resolves with { tools, dropped, era }. */
    async listTools(conn) {
      const { value, era } = await withServer(conn, async (session) => {
        const raw = [];
        let cursor;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const result = await session.send('tools/list', cursor === undefined ? {} : { cursor }, { maxBytes: LIST_BYTES });
          if (Array.isArray(result.tools)) raw.push(...result.tools.slice(0, 500));
          cursor = typeof result.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : undefined;
          if (cursor === undefined || raw.length >= 500) break;
        }
        return cleanTools(raw);
      });
      return { ...value, era };
    },

    /** Calls one tool. Resolves with { text, cut, isError, left, era }. */
    async callTool(conn, tool, args) {
      const { value, era } = await withServer(conn, async (session) => {
        const headers = session.era === 'modern' ? mirrorHeaders(tool, args) : {};
        const result = await session.send('tools/call', { name: tool.name, arguments: args }, { name: tool.name, headers, maxBytes: CALL_BYTES });
        return readResult(result);
      });
      return { ...value, era };
    },
  };
}
