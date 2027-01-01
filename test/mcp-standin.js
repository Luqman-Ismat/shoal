// A small MCP server on this machine, for the tests and for trying commands
// out. It speaks one era of the protocol at a time, and is strict about it,
// so that the client's handling of each is really exercised.
//
//   era 'modern'     2026-07-28: every request stands alone, with its version in headers and _meta
//   era 'handshake'  2025-06-18: "initialize" first, then a session id on every request

import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';

export const TOOLS = [
  {
    name: 'tides',
    title: 'Tide times',
    description: 'High and low water for a day of this week.',
    inputSchema: {
      type: 'object',
      properties: {
        day: { type: 'string', title: 'Day', enum: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], description: 'Which day.' },
        station: { type: 'string', title: 'Station', description: 'The gauge to read.', default: 'Harbour mouth', maxLength: 60, 'x-mcp-header': 'Station' },
        metres: { type: 'boolean', title: 'Heights in metres', default: true },
      },
      required: ['day'],
    },
  },
  {
    name: 'dice',
    title: 'Roll dice',
    description: 'Rolls some dice and adds them up.',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'integer', title: 'How many', minimum: 1, maximum: 20, default: 2 },
        sides: { type: 'integer', title: 'Sides', minimum: 2, maximum: 100, default: 6 },
      },
    },
  },
  { name: 'echo', description: 'Says back what it is given.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'gauge', description: 'Reads the gauge, which is offline.', inputSchema: { type: 'object', properties: {} } },
  { name: 'chart', description: 'Draws a chart.' },
  // Two that must never be offered: a name that is no command, and a header asked for where it cannot be honoured.
  { name: 'not a name', description: 'Has spaces in its name.', inputSchema: { type: 'object', properties: {} } },
  { name: 'hidden-header', inputSchema: { type: 'object', properties: { list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'Item' } } } } },
];

/** A tool for trying out what a command can be sent besides what is typed. Not among TOOLS: pass it in `tools`. */
export const DIGEST = {
  name: 'digest',
  title: 'Who said what',
  description: 'Counts the lines each person wrote in the messages it is given.',
  inputSchema: {
    type: 'object',
    properties: {
      messages: { type: 'string', title: 'Messages', description: 'Lines of the form "[time] Name: text".' },
      room: { type: 'string', title: 'Room' },
      asker: { type: 'string', title: 'Asked by' },
    },
    required: ['messages'],
  },
};

const DAYS = { Monday: '05:58', Tuesday: '06:31', Wednesday: '07:06', Thursday: '07:42', Friday: '08:21', Saturday: '09:04', Sunday: '09:53' };

function callTool(name, args) {
  if (name === 'tides') {
    const at = DAYS[args.day];
    if (!at) return { content: [{ type: 'text', text: 'That is not a day of the week.' }], isError: true };
    const height = args.metres === false ? '19.0 ft' : '5.8 m';
    return { content: [{ type: 'text', text: `High water on ${args.day} at ${args.station ?? 'Harbour mouth'}: ${at}, ${height}.\nLow water follows about six hours later.` }] };
  }
  if (name === 'dice') {
    const count = args.count ?? 2;
    const sides = args.sides ?? 6;
    const rolls = Array.from({ length: count }, () => 1 + crypto.randomInt(sides));
    return { content: [{ type: 'text', text: `${rolls.join(' + ')} = ${rolls.reduce((sum, roll) => sum + roll, 0)}` }] };
  }
  if (name === 'digest') {
    const counts = new Map();
    for (const line of String(args.messages ?? '').split('\n')) {
      const who = /^\[[^\]]*\] (.+?)(?: \(answer of \/[^)]*\))?: /.exec(line)?.[1];
      if (who) counts.set(who, (counts.get(who) ?? 0) + 1);
    }
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    const people = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([who, count]) => `${who} ${count}`).join(', ');
    const head = [args.room && `In ${args.room}`, args.asker && `asked by ${args.asker}`].filter(Boolean).join(', ');
    return { content: [{ type: 'text', text: `${head ? `${head}: ` : ''}${total} ${total === 1 ? 'message' : 'messages'}.${people ? ` ${people}.` : ''}` }] };
  }
  if (name === 'echo') return { content: [{ type: 'text', text: String(args.text) }] };
  if (name === 'gauge') return { content: [{ type: 'text', text: 'The gauge is offline.' }], isError: true };
  if (name === 'chart') return { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }], structuredContent: { highWater: 5.8 } };
  return null;
}

const decode = (value) => {
  const wrapped = /^=\?base64\?(.*)\?=$/.exec(value ?? '');
  return wrapped ? Buffer.from(wrapped[1], 'base64').toString('utf8') : value;
};

/**
 * options:
 *   era     'modern' (default) or 'handshake'
 *   token   when set, requests must carry it as a bearer token
 *   sse     answer requests as an event stream, with a notice before the answer
 *   port    0 (default) picks a free one
 */
export async function startStandIn({ era = 'modern', token = null, sse = false, port = 0, tools = TOOLS } = {}) {
  const seen = []; // every request: { http, rpc, headers, body }
  const sessions = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = null;
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      } catch {
        body = null;
      }
      const entry = { http: req.method, path: req.url, rpc: body?.method ?? null, headers: req.headers, body };
      seen.push(entry);

      const json = (status, value, headers = {}) => res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value));
      const fail = (status, code, message, data) => json(status, { jsonrpc: '2.0', id: body?.id ?? null, error: { code, message, ...(data ? { data } : {}) } });

      if (req.url === '/moved') return res.writeHead(302, { Location: '/mcp' }).end();
      if (req.url !== '/mcp') return res.writeHead(404, { 'Content-Type': 'text/html' }).end('<h1>Not found</h1>');
      if (token && req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();

      if (req.method === 'DELETE' && era === 'handshake') {
        sessions.delete(req.headers['mcp-session-id']);
        return res.writeHead(200).end();
      }
      if (req.method !== 'POST' || !body) return res.writeHead(405).end();

      let version = '2025-06-18';
      if (era === 'modern') {
        if (body.method === 'initialize') return fail(400, -32601, 'Method not found');
        version = req.headers['mcp-protocol-version'];
        if (version !== '2026-07-28') return fail(400, -32022, 'Unsupported protocol version', { supported: ['2026-07-28'], requested: version ?? null });
        if (req.headers['mcp-method'] !== body.method) return fail(400, -32020, 'Header mismatch: Mcp-Method');
        if (body.params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== version || !body.params._meta['io.modelcontextprotocol/clientCapabilities']) {
          return fail(400, -32602, 'Missing _meta');
        }
        if (body.method === 'tools/call') {
          if (decode(req.headers['mcp-name']) !== body.params.name) return fail(400, -32020, 'Header mismatch: Mcp-Name');
          const station = body.params.arguments?.station;
          if (body.params.name === 'tides' && decode(req.headers['mcp-param-station']) !== station) return fail(400, -32020, 'Header mismatch: Mcp-Param-Station');
        }
      } else {
        if (body.method === 'initialize') {
          const id = crypto.randomUUID();
          sessions.add(id);
          return json(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '1' } } }, { 'Mcp-Session-Id': id });
        }
        // What servers of this era say to a request that did not open a session first.
        if (!sessions.has(req.headers['mcp-session-id'])) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } });
        if (body.method === 'notifications/initialized') return res.writeHead(202).end();
      }

      let result = null;
      if (body.method === 'tools/list') {
        // Two pages, so that paging is exercised.
        const half = Math.ceil(tools.length / 2);
        result = body.params?.cursor === 'second' ? { tools: tools.slice(half) } : { tools: tools.slice(0, half), nextCursor: 'second' };
      } else if (body.method === 'tools/call') {
        result = callTool(body.params?.name, body.params?.arguments ?? {});
        if (!result) return fail(era === 'modern' ? 400 : 200, -32602, `Unknown tool: ${body.params?.name}`);
      } else {
        return fail(era === 'modern' ? 404 : 200, -32601, 'Method not found');
      }
      if (era === 'modern') result.resultType = 'complete';

      const answer = { jsonrpc: '2.0', id: body.id, result };
      if (!sse) return json(200, answer);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': working\n\n');
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1, total: 2 } })}\n\n`);
      // The answer arrives in two pieces, as it may on a real connection.
      const text = `event: message\r\ndata: ${JSON.stringify(answer)}\r\n\r\n`;
      res.write(text.slice(0, 20));
      return setTimeout(() => res.end(text.slice(20)), 10);
    });
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const at = server.address().port;
  return {
    url: `http://127.0.0.1:${at}/mcp`,
    origin: `http://127.0.0.1:${at}`,
    seen,
    sessions,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
