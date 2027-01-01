import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, signUp, makeSpace, Client } from './helpers.js';
import { startStandIn, TOOLS, DIGEST } from './mcp-standin.js';
import { cleanTools, readResult, serverUrl, validSecret, RESULT_LENGTH } from '../server/mcp.js';
import { P, DEFAULT_EVERYONE } from '../public/perms.js';

// Every MCP server these tests talk to runs on this machine: nothing here reaches the internet.

const roomOf = async (client, spaceId) => (await client.get(`/spaces/${spaceId}`)).body.space.rooms[0];
const connect = (client, spaceId, standIn, extra = {}) => client.post(`/spaces/${spaceId}/connections`, { name: 'Tide tables', url: standIn.url, ...extra });
const run = (client, roomId, connectionId, tool, args = {}) => client.post(`/rooms/${roomId}/commands/run`, { connectionId, tool, arguments: args });

describe('what a server says about itself is cut to what can be used', () => {
  test('tools with unusable names or headers are dropped', () => {
    const { tools, dropped } = cleanTools([
      { name: 'ok', description: '  spaced\n out \u202e ', inputSchema: { type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'A' }, deep: { type: 'object', properties: { b: { type: 'integer', 'x-mcp-header': 'B' } } } } } },
      { name: 'ok' },
      { name: 'OK' },
      { name: 'has space' },
      { name: 'a'.repeat(129) },
      { name: 'bad-type', inputSchema: { type: 'object', properties: { n: { type: 'number', 'x-mcp-header': 'N' } } } },
      { name: 'bad-token', inputSchema: { type: 'object', properties: { n: { type: 'string', 'x-mcp-header': 'two words' } } } },
      { name: 'twice', inputSchema: { type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'Same' }, b: { type: 'string', 'x-mcp-header': 'same' } } } },
      { name: 'in-list', inputSchema: { type: 'object', properties: { a: { type: 'array', items: { type: 'string', 'x-mcp-header': 'X' } } } } },
      { name: 'not-object', inputSchema: { type: 'string' } },
      { name: 'huge', inputSchema: { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(20_000) } } } },
      'nonsense',
      { name: 'plain', title: 'Plain', inputSchema: null },
    ]);
    assert.deepEqual(tools.map((tool) => tool.name), ['ok', 'plain']);
    assert.equal(dropped, 11);
    assert.equal(tools[0].description, 'spaced out');
    assert.deepEqual(tools[0].mirrored, [{ path: ['a'], name: 'A', type: 'string' }, { path: ['deep', 'b'], name: 'B', type: 'integer' }]);
    assert.deepEqual(tools[1].schema, { type: 'object', properties: {} });
  });

  test('an answer becomes text, with what cannot be shown counted', () => {
    const answer = readResult({ content: [
      { type: 'text', text: 'one\r\ntwo\u0000' }, { type: 'image', data: 'AA', mimeType: 'image/png' }, { type: 'audio', data: 'AA', mimeType: 'audio/wav' },
      { type: 'resource_link', uri: 'https://example.org/a', name: 'A page' }, { type: 'resource', resource: { uri: 'file:///x', text: 'inside' } },
      { type: 'resource', resource: { uri: 'file:///y', blob: 'AA' } }, null, 'junk',
    ] });
    assert.equal(answer.text, 'one\ntwo\n\nA page: https://example.org/a\n\ninside');
    assert.deepEqual(answer.left, { pictures: 1, sounds: 1, files: 1 });
    assert.equal(answer.isError, false);

    assert.equal(readResult({ content: [], structuredContent: { a: 1 } }).text, '```json\n{\n  "a": 1\n}\n```');
    assert.equal(readResult({ content: [{ type: 'text', text: 'no' }], isError: true }).isError, true);
    const long = readResult({ content: [{ type: 'text', text: 'x'.repeat(RESULT_LENGTH + 5) }] });
    assert.equal(long.cut, true);
    assert.equal(long.text.length, RESULT_LENGTH);
    assert.throws(() => readResult({ resultType: 'input_required', inputRequests: {} }), /asked a question back/);
  });

  test('addresses and tokens are held to their rules', () => {
    assert.equal(serverUrl('https://example.org/mcp#part').href, 'https://example.org/mcp');
    assert.equal(serverUrl('http://example.org/mcp'), null);
    assert.equal(serverUrl('http://example.org/mcp', true).href, 'http://example.org/mcp');
    assert.equal(serverUrl('https://user:pass@example.org/mcp'), null);
    assert.equal(serverUrl('ftp://example.org/'), null);
    assert.equal(serverUrl('not an address'), null);
    assert.equal(validSecret('abc.DEF-123'), true);
    assert.equal(validSecret('has space'), false);
    assert.equal(validSecret('line\nbreak'), false);
    assert.equal(validSecret(''), false);
  });
});

describe('commands from a connected server', () => {
  let server; let standIn; let owner; let member; let outsider; let space; let room; let connection;

  before(async () => {
    server = await startServer({ mcpAllowLocal: true });
    standIn = await startStandIn({ era: 'modern', token: 'test-token-123' });
    owner = await signUp(server);
    member = await signUp(server);
    outsider = await signUp(server);
    space = await makeSpace(owner, [member]);
    room = await roomOf(owner, space.id);
  });
  after(async () => {
    await server.close();
    await standIn.close();
  });

  test('new spaces let everyone use commands', () => {
    assert.equal(DEFAULT_EVERYONE & P.COMMANDS, P.COMMANDS);
  });

  test('only those who manage the space connect a server, and it has to answer', async () => {
    assert.equal((await connect(member, space.id, standIn)).status, 403);
    assert.equal((await connect(outsider, space.id, standIn)).status, 404);
    assert.equal((await member.get(`/spaces/${space.id}/connections`)).status, 403);

    const noToken = await connect(owner, space.id, standIn);
    assert.equal(noToken.status, 502);
    assert.equal(noToken.body.error.code, 'unauthorized');

    assert.equal((await connect(owner, space.id, standIn, { url: 'ftp://127.0.0.1/' })).body.error.code, 'invalid_url');
    assert.equal((await connect(owner, space.id, standIn, { secret: 'two words' })).body.error.code, 'invalid_secret');
    assert.equal((await connect(owner, space.id, standIn, { name: '' })).body.error.code, 'invalid_name');
    assert.equal((await connect(owner, space.id, standIn, { roles: [424242] })).body.error.code, 'invalid_roles');
    const notMcp = await connect(owner, space.id, standIn, { url: `${standIn.origin}/elsewhere`, secret: 'test-token-123' });
    assert.equal(notMcp.status, 502);
    assert.match(notMcp.body.error.message, /did not answer like an MCP server/);
    const moved = await connect(owner, space.id, standIn, { url: `${standIn.origin}/moved`, secret: 'test-token-123' });
    assert.equal(moved.status, 502);
    assert.match(moved.body.error.message, /redirect/);
    assert.equal((await owner.get(`/spaces/${space.id}/connections`)).body.connections.length, 0);
  });

  test('connecting lists the tools, and the token is never given back', async () => {
    const socket = await member.connect();
    const made = await connect(owner, space.id, standIn, { secret: 'test-token-123' });
    assert.equal(made.status, 201);
    connection = made.body.connection;
    assert.equal(made.body.dropped, 2);
    assert.deepEqual(connection.tools.map((tool) => tool.name), ['tides', 'dice', 'echo', 'gauge', 'chart']);
    assert.equal(connection.hasSecret, true);
    assert.equal(JSON.stringify(made.body).includes('test-token-123'), false);
    assert.equal(JSON.stringify((await owner.get(`/spaces/${space.id}/connections`)).body).includes('test-token-123'), false);
    await socket.waitFor((event) => event.type === 'commands.changed' && event.spaceId === space.id);
    socket.close();

    const asked = standIn.seen.filter((entry) => entry.rpc === 'tools/list').at(-1);
    assert.equal(asked.headers.authorization, 'Bearer test-token-123');
    assert.equal(asked.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(asked.headers['mcp-method'], 'tools/list');
    assert.equal(asked.body.params.cursor, 'second');
    assert.equal(asked.body.params._meta['io.modelcontextprotocol/clientInfo'].name, 'Harmonize');
    assert.equal(standIn.seen.some((entry) => entry.path === '/mcp' && entry.rpc === 'initialize'), false, 'a server of the new era is never sent the old handshake');

    assert.equal((await connect(owner, space.id, standIn, { name: 'tide TABLES', secret: 'test-token-123' })).status, 409);
    const audit = (await owner.get(`/spaces/${space.id}/audit`)).body;
    assert.equal(JSON.stringify(audit).includes('connection.add'), true);
  });

  test('members see the commands, without the address', async () => {
    const seen = await member.get(`/spaces/${space.id}/commands`);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.servers.length, 1);
    assert.deepEqual(Object.keys(seen.body.servers[0]).sort(), ['id', 'name', 'tools']);
    assert.deepEqual(seen.body.servers[0].tools.map((tool) => tool.fills), [{}, {}, {}, {}, {}], 'nothing is sent along until a manager says so');
    assert.deepEqual(seen.body.servers[0].tools.map((tool) => tool.name), ['tides', 'dice', 'echo', 'gauge', 'chart']);
    assert.equal(seen.body.servers[0].tools[0].schema.required[0], 'day');
    assert.equal(JSON.stringify(seen.body).includes('127.0.0.1'), false);
    assert.equal((await outsider.get(`/spaces/${space.id}/commands`)).status, 404);
  });

  test('running a command sends what was typed, and nothing else', async () => {
    const before = standIn.seen.length;
    const ran = await run(member, room.id, connection.id, 'tides', { day: 'Thursday', station: 'Skär \u00f6' });
    assert.equal(ran.status, 200);
    assert.equal(ran.body.run.text, 'High water on Thursday at Skär \u00f6: 07:42, 5.8 m.\nLow water follows about six hours later.');
    assert.equal(ran.body.run.isError, false);
    assert.equal(ran.body.run.server, 'Tide tables');

    const calls = standIn.seen.slice(before);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.headers['mcp-name'], 'tides');
    assert.equal(call.headers['mcp-param-station'], `=?base64?${Buffer.from('Skär \u00f6').toString('base64')}?=`);
    assert.deepEqual(call.body.params.arguments, { day: 'Thursday', station: 'Skär \u00f6' });
    assert.deepEqual(Object.keys(call.body.params).sort(), ['_meta', 'arguments', 'name']);
    const sent = JSON.stringify(call.body) + JSON.stringify(call.headers);
    assert.equal(sent.includes(member.user.username), false, 'the server is not told who ran it');
    assert.equal(call.headers.cookie, undefined);
  });

  test('a tool that fails says so, and pictures are counted', async () => {
    const failed = await run(member, room.id, connection.id, 'gauge');
    assert.equal(failed.status, 200);
    assert.equal(failed.body.run.isError, true);
    assert.equal(failed.body.run.text, 'The gauge is offline.');

    const chart = await run(member, room.id, connection.id, 'chart');
    assert.deepEqual(chart.body.run.left, { pictures: 1, sounds: 0, files: 0 });
    assert.equal(chart.body.run.text, '```json\n{\n  "highWater": 5.8\n}\n```');

    assert.equal((await run(member, room.id, connection.id, 'nope')).status, 404);
    assert.equal((await run(member, room.id, 424242, 'tides')).status, 404);
    assert.equal((await run(member, room.id, connection.id, 'tides', 'not an object')).status, 400);
    assert.equal((await run(member, room.id, connection.id, 'echo', { text: 'x'.repeat(40_000) })).status, 400);
    assert.equal((await run(outsider, room.id, connection.id, 'tides', { day: 'Monday' })).status, 404);
  });

  test('an answer is posted by the person who ran it, marked, and calls on nobody', async () => {
    const socket = await member.connect();
    const ran = await run(owner, room.id, connection.id, 'echo', { text: `@everyone and @${member.user.username}: read ${standIn.origin}/page` });
    const { id } = ran.body.run;

    assert.equal((await member.post(`/rooms/${room.id}/commands/post`, { runId: id })).status, 404, 'an answer belongs to whoever ran the command');
    const posted = await owner.post(`/rooms/${room.id}/commands/post`, { runId: id });
    assert.equal(posted.status, 201);
    const { message } = posted.body;
    assert.deepEqual(message.via, { server: 'Tide tables', tool: 'echo', args: `text: @everyone and @${member.user.username}: read ${standIn.origin}/page`, error: false, read: false, timer: false });
    assert.equal(message.author.id, owner.user.id);
    assert.deepEqual(message.mentions, []);
    assert.equal(message.mentionsAll, false);
    assert.deepEqual(message.previews, []);
    const event = await socket.waitFor((item) => item.type === 'message.new' && item.message.id === message.id);
    assert.equal(event.message.via.tool, 'echo');
    socket.close();

    assert.equal((await owner.post(`/rooms/${room.id}/commands/post`, { runId: id })).status, 404, 'an answer is posted once');
    assert.equal((await owner.post(`/rooms/${room.id}/commands/post`, { runId: 'made-up' })).status, 404);

    const edit = await owner.patch(`/messages/${message.id}`, { body: 'something the command never said' });
    assert.equal(edit.status, 403);
    assert.equal(edit.body.error.code, 'not_editable');
    const listed = (await member.get(`/rooms/${room.id}/messages`)).body.messages.find((item) => item.id === message.id);
    assert.equal(listed.via.server, 'Tide tables');
    assert.equal((await member.get('/me')).body.spaces.find((item) => item.id === space.id).rooms.find((item) => item.id === room.id).mentions, 0);
    assert.equal((await owner.del(`/messages/${message.id}`)).status, 200);
  });

  test('an ordinary message carries no mark', async () => {
    const said = await member.post(`/rooms/${room.id}/messages`, { body: 'hello' });
    assert.equal(said.body.message.via, null);
  });

  test('what was entered is shown in a line, cut when long', async () => {
    const ran = await run(owner, room.id, connection.id, 'echo', { text: `line one\nline two ${'x'.repeat(80)}` });
    const posted = await owner.post(`/rooms/${room.id}/commands/post`, { runId: ran.body.run.id });
    assert.equal(posted.body.message.via.args, `text: ${`line one line two ${'x'.repeat(80)}`.slice(0, 59)}\u2026`);
    assert.equal(posted.body.message.body, `line one\nline two ${'x'.repeat(80)}`);
  });

  test('"Use commands" decides who may run them, per room too', async () => {
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.COMMANDS }] });
    const refused = await run(member, room.id, connection.id, 'dice');
    assert.equal(refused.status, 403);
    assert.equal((await run(owner, room.id, connection.id, 'dice')).status, 200, 'administrators are not held by room permissions');
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [] });
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 200);

    // Someone who may not post can still run a command and read its answer, but not post it.
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.SEND }] });
    const quiet = await run(member, room.id, connection.id, 'dice');
    assert.equal(quiet.status, 200);
    assert.equal((await member.post(`/rooms/${room.id}/commands/post`, { runId: quiet.body.run.id })).status, 403);
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [] });
  });

  test('a connection can be kept to roles, and stays closed when its role is deleted', async () => {
    const role = (await owner.post(`/spaces/${space.id}/roles`, { name: 'Wardens' })).body.role;
    const kept = await owner.patch(`/connections/${connection.id}`, { roles: [role.id] });
    assert.deepEqual(kept.body.connection.roles, [role.id]);
    assert.equal((await member.get(`/spaces/${space.id}/commands`)).body.servers.length, 0);
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 404);
    assert.equal((await run(owner, room.id, connection.id, 'dice')).status, 200);

    await owner.put(`/spaces/${space.id}/members/${member.user.id}/roles`, { roles: [role.id] });
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 200);

    await owner.del(`/roles/${role.id}`);
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 404, 'losing its role must not open a connection to everyone');
    await owner.patch(`/connections/${connection.id}`, { roles: [] });
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 200);
  });

  test('tools and whole connections can be turned off, and changed', async () => {
    const before = standIn.seen.length;
    const off = await owner.patch(`/connections/${connection.id}`, { off: ['gauge', 'never-there'], name: 'Tides' });
    assert.equal(off.status, 200);
    assert.equal(off.body.connection.name, 'Tides');
    assert.deepEqual(off.body.connection.tools.filter((tool) => !tool.on).map((tool) => tool.name), ['gauge']);
    assert.equal(standIn.seen.length, before, 'the server is not asked again when its address and token stay');
    assert.equal((await member.get(`/spaces/${space.id}/commands`)).body.servers[0].tools.some((tool) => tool.name === 'gauge'), false);
    assert.equal((await run(member, room.id, connection.id, 'gauge')).status, 404);

    await owner.patch(`/connections/${connection.id}`, { enabled: false });
    assert.equal((await member.get(`/spaces/${space.id}/commands`)).body.servers.length, 0);
    assert.equal((await run(owner, room.id, connection.id, 'dice')).status, 404);
    await owner.patch(`/connections/${connection.id}`, { enabled: true, off: [] });

    // A wrong token is found out when it is saved, and the old one stays.
    const wrong = await owner.patch(`/connections/${connection.id}`, { secret: 'wrong-token' });
    assert.equal(wrong.status, 502);
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 200);
    assert.equal((await member.patch(`/connections/${connection.id}`, { name: 'Mine' })).status, 403);
    assert.equal((await outsider.patch(`/connections/${connection.id}`, { name: 'Mine' })).status, 404);
    assert.equal((await owner.post(`/connections/${connection.id}/refresh`)).body.connection.tools.length, 5);
  });

  test('commands belong to the rooms of a space', async () => {
    const dm = (await owner.post('/dms', { userId: member.user.id })).body.dm;
    assert.equal((await run(owner, dm.roomId, connection.id, 'dice')).status, 400);
  });

  test('a server that has gone is reported, and disconnecting removes its commands', async () => {
    const gone = await startStandIn();
    const made = await connect(owner, space.id, gone, { name: 'Short lived' });
    assert.equal(made.status, 201);
    await gone.close();
    const ran = await run(member, room.id, made.body.connection.id, 'dice');
    assert.equal(ran.status, 502);
    assert.match(ran.body.error.message, /could not be reached/);

    assert.equal((await member.del(`/connections/${made.body.connection.id}`)).status, 403);
    assert.equal((await owner.del(`/connections/${made.body.connection.id}`)).status, 200);
    assert.equal((await run(member, room.id, made.body.connection.id, 'dice')).status, 404);
    assert.equal((await owner.get(`/spaces/${space.id}/connections`)).body.connections.length, 1);
  });
});

describe('a server of the older era', () => {
  let server; let standIn; let owner; let space; let room;

  before(async () => {
    server = await startServer({ mcpAllowLocal: true });
    standIn = await startStandIn({ era: 'handshake', sse: true });
    owner = await signUp(server);
    space = await makeSpace(owner);
    room = await roomOf(owner, space.id);
  });
  after(async () => {
    await server.close();
    await standIn.close();
  });

  test('is greeted the old way once the new way is turned down, and remembered', async () => {
    const made = await connect(owner, space.id, standIn);
    assert.equal(made.status, 201);
    assert.equal(made.body.connection.tools.length, 5);
    assert.deepEqual(standIn.seen.map((entry) => entry.rpc ?? entry.http), ['tools/list', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE']);
    assert.equal(standIn.sessions.size, 0, 'the session is ended when the work is done');

    const before = standIn.seen.length;
    const ran = await run(owner, room.id, made.body.connection.id, 'tides', { day: 'Friday' });
    assert.equal(ran.status, 200);
    assert.match(ran.body.run.text, /^High water on Friday at Harbour mouth: 08:21/);
    const calls = standIn.seen.slice(before);
    assert.deepEqual(calls.map((entry) => entry.rpc ?? entry.http), ['initialize', 'notifications/initialized', 'tools/call', 'DELETE'], 'the era is remembered, so the new way is not tried again');
    const call = calls[2];
    assert.equal(call.headers['mcp-protocol-version'], '2025-06-18');
    assert.equal(typeof call.headers['mcp-session-id'], 'string');
    assert.equal(call.headers['mcp-name'], undefined);
    assert.equal(call.body.params._meta, undefined);
  });

  test('a protocol error from it is passed on in words', async () => {
    const strange = await startStandIn({ era: 'handshake', tools: [{ name: 'vanishing' }] });
    const made = await connect(owner, space.id, strange, { name: 'Strange' });
    assert.equal(made.status, 201);
    const ran = await run(owner, room.id, made.body.connection.id, 'vanishing');
    assert.equal(ran.status, 502);
    assert.equal(ran.body.error.message, 'The server answered with an error: Unknown tool: vanishing');
    await strange.close();
  });
});

describe('where commands are not allowed', () => {
  test('servers on this machine and its network are refused unless the operator allows them', async () => {
    const server = await startServer();
    const owner = await signUp(server);
    const space = await makeSpace(owner);
    try {
      // Refused by their address alone: nothing is sent to any of them.
      for (const url of ['https://127.0.0.1/mcp', 'https://10.0.0.5/mcp', 'https://169.254.169.254/latest', 'https://[::1]/mcp', 'https://192.168.1.10:8443/mcp']) {
        const res = await owner.post(`/spaces/${space.id}/connections`, { name: 'Inside', url });
        assert.equal(res.status, 400, url);
        assert.equal(res.body.error.code, 'not_public', url);
      }
      const plain = await owner.post(`/spaces/${space.id}/connections`, { name: 'Plain', url: 'http://example.org/mcp' });
      assert.equal(plain.body.error.code, 'invalid_url');
    } finally {
      await server.close();
    }
  });

  test('the operator can turn commands off', async () => {
    const server = await startServer({ mcp: false });
    const owner = await signUp(server);
    const space = await makeSpace(owner);
    const room = await roomOf(owner, space.id);
    try {
      assert.deepEqual((await owner.get(`/spaces/${space.id}/commands`)).body, { servers: [], timers: [], reads: 50 });
      assert.equal((await owner.post(`/rooms/${room.id}/timers`, { connectionId: 1, tool: 'x', every: 600 })).status, 404);
      assert.equal((await owner.get(`/spaces/${space.id}/connections`)).status, 404);
      assert.equal((await owner.post(`/spaces/${space.id}/connections`, { name: 'Any', url: 'https://example.org/mcp' })).status, 404);
      assert.equal((await owner.post(`/rooms/${room.id}/commands/run`, { connectionId: 1, tool: 'x' })).status, 404);
      assert.equal((await owner.get('/me')).body.limits.commands, false);
      assert.equal((await new Client(server).get(`/spaces/${space.id}/commands`)).status, 401);
    } finally {
      await server.close();
    }
  });
});

describe('commands that are sent the room, and timers', () => {
  let server; let standIn; let owner; let member; let outsider; let space; let room; let connection;
  const messagesOf = async (client) => (await client.get(`/rooms/${room.id}/messages`)).body.messages;
  const timersOf = async (client) => (await client.get(`/spaces/${space.id}/commands`)).body.timers;
  const lastCall = () => standIn.seen.filter((entry) => entry.rpc === 'tools/call').at(-1).body.params;

  before(async () => {
    server = await startServer({ mcpAllowLocal: true, mcpTickMs: 0 });
    standIn = await startStandIn({ tools: [...TOOLS, DIGEST] });
    owner = await signUp(server);
    member = await signUp(server);
    outsider = await signUp(server);
    space = await makeSpace(owner, [member]);
    room = await roomOf(owner, space.id);
    connection = (await connect(owner, space.id, standIn)).body.connection;
    await owner.post(`/rooms/${room.id}/messages`, { body: 'The slipway is clear.' });
    await member.post(`/rooms/${room.id}/messages`, { body: 'Thanks.\nI will bring the trailer.' });
    await member.post(`/rooms/${room.id}/messages`, { body: 'Leaving at six.' });
  });
  after(async () => {
    await server.close();
    await standIn.close();
  });

  test('only plain text inputs can be filled in, and only by those who manage the space', async () => {
    assert.deepEqual(connection.tools.find((tool) => tool.name === 'echo').fillable, [{ name: 'text', title: '' }]);
    assert.deepEqual(connection.tools.find((tool) => tool.name === 'tides').fillable, [], 'a choice, and an input repeated in a header, cannot be filled');
    assert.deepEqual(connection.tools.find((tool) => tool.name === 'digest').fillable.map((input) => input.name), ['messages', 'room', 'asker']);

    assert.equal((await member.patch(`/connections/${connection.id}`, { fills: { echo: { text: 'messages' } } })).status, 403);
    for (const fills of [{ tides: { day: 'messages' } }, { tides: { station: 'room' } }, { dice: { count: 'messages' } }, { echo: { text: 'everything' } }, { echo: 'messages' }, 'messages']) {
      const res = await owner.patch(`/connections/${connection.id}`, { fills });
      assert.equal(res.status, 400, JSON.stringify(fills));
      assert.equal(res.body.error.code, 'invalid_fills');
    }

    const set = await owner.patch(`/connections/${connection.id}`, { fills: { echo: { text: 'messages' }, 'no-such-tool': { text: 'messages' } } });
    assert.equal(set.status, 200);
    assert.deepEqual(set.body.connection.tools.find((tool) => tool.name === 'echo').fills, { text: 'messages' });
    const log = JSON.stringify((await owner.get(`/spaces/${space.id}/audit`)).body);
    assert.equal(log.includes('connection.reads'), true, 'letting a command read rooms is written in the log');
  });

  test('everyone can see which commands read the room, and the room is what is sent', async () => {
    const seen = (await member.get(`/spaces/${space.id}/commands`)).body;
    assert.equal(seen.reads, 50);
    assert.deepEqual(seen.servers[0].tools.find((tool) => tool.name === 'echo').fills, { text: 'messages' });

    const ran = await run(member, room.id, connection.id, 'echo', { text: 'typed by hand' });
    assert.equal(ran.status, 200);
    assert.equal(ran.body.run.read, true);
    const lines = ran.body.run.text.split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], new RegExp(`^\\[\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\] ${owner.user.displayName}: The slipway is clear\\.$`));
    assert.equal(lines[1].endsWith(`] ${member.user.displayName}: Thanks. / I will bring the trailer.`), true, 'a message of two lines stays one line');
    assert.equal(ran.body.run.text.includes('typed by hand'), false, 'a filled input is not the person\'s to type');
    assert.deepEqual(Object.keys(lastCall().arguments), ['text']);

    const posted = await member.post(`/rooms/${room.id}/commands/post`, { runId: ran.body.run.id });
    assert.deepEqual(posted.body.message.via, { server: 'Tide tables', tool: 'echo', args: '', error: false, read: true, timer: false });
  });

  test('a room can refuse to be read, and other commands still run there', async () => {
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.COMMANDS_READ }] });
    const before = standIn.seen.length;
    const refused = await run(member, room.id, connection.id, 'echo');
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, 'no_reading');
    assert.equal(standIn.seen.length, before, 'nothing is sent when the room refuses');
    assert.equal((await run(member, room.id, connection.id, 'dice')).status, 200);
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [] });
    assert.equal((await run(member, room.id, connection.id, 'echo')).status, 200);
  });

  test('the room\'s name and the person\'s name can be sent too, and answers are marked in what is read', async () => {
    await owner.patch(`/connections/${connection.id}`, { fills: { digest: { messages: 'messages', room: 'room', asker: 'person' } } });
    const tools = (await owner.get(`/spaces/${space.id}/connections`)).body.connections[0].tools;
    assert.deepEqual(tools.find((tool) => tool.name === 'echo').fills, {}, 'what is not asked for again is taken away');

    const ran = await run(member, room.id, connection.id, 'digest');
    assert.equal(ran.status, 200);
    // Three messages by hand, and the posted answer of /echo, which is the member's message.
    assert.equal(ran.body.run.text, `In ${room.name}, asked by ${member.user.displayName}: 4 messages. ${member.user.displayName} 3, ${owner.user.displayName} 1.`);
    assert.match(lastCall().arguments.messages, new RegExp(`${member.user.displayName} \\(answer of /echo\\): `));
    // Asking the server again keeps what its tools are sent.
    const again = await owner.post(`/connections/${connection.id}/refresh`);
    assert.deepEqual(again.body.connection.tools.find((tool) => tool.name === 'digest').fills, { messages: 'messages', room: 'room', asker: 'person' });
  });

  test('a timer is set by someone who manages the space, within limits', async () => {
    const ask = { connectionId: connection.id, tool: 'tides', arguments: { day: 'Friday' }, every: 600, startAt: Date.now() };
    assert.equal((await member.post(`/rooms/${room.id}/timers`, ask)).status, 403);
    assert.equal((await outsider.post(`/rooms/${room.id}/timers`, ask)).status, 404);
    assert.equal((await owner.post(`/rooms/${room.id}/timers`, { ...ask, every: 60 })).body.error.code, 'invalid_every');
    assert.equal((await owner.post(`/rooms/${room.id}/timers`, { ...ask, every: 86400 * 31 })).body.error.code, 'invalid_every');
    assert.equal((await owner.post(`/rooms/${room.id}/timers`, { ...ask, startAt: Date.now() + 400 * 86400 * 1000 })).body.error.code, 'invalid_start');
    assert.equal((await owner.post(`/rooms/${room.id}/timers`, { ...ask, tool: 'nope' })).status, 404);

    const socket = await member.connect();
    const made = await owner.post(`/rooms/${room.id}/timers`, ask);
    assert.equal(made.status, 201);
    const { timer } = made.body;
    assert.equal(timer.tool, 'tides');
    assert.equal(timer.args, 'day: Friday');
    assert.equal(timer.every, 600);
    assert.equal(timer.enabled, true);
    assert.equal(timer.reads, false);
    assert.equal(timer.roomName, room.name);
    assert.deepEqual(timer.owner, { id: owner.user.id, displayName: owner.user.displayName });
    await socket.waitFor((event) => event.type === 'commands.changed');
    socket.close();

    // Timers are no secret inside the space.
    assert.deepEqual((await timersOf(member)).map((item) => item.id), [timer.id]);
    assert.equal((await outsider.get(`/spaces/${space.id}/commands`)).status, 404);
    assert.equal(JSON.stringify((await owner.get(`/spaces/${space.id}/audit`)).body).includes('timer.add'), true);
  });

  test('a timer runs when its turn comes and posts as the person who set it, marked', async () => {
    const [timer] = await timersOf(owner);
    const before = (await messagesOf(owner)).length;
    const socket = await member.connect();
    assert.equal(await server.app.runTimers(), 1);
    const event = await socket.waitFor((item) => item.type === 'message.new' && item.message.via?.timer);
    socket.close();
    assert.equal(event.message.author.id, owner.user.id);
    assert.deepEqual(event.message.via, { server: 'Tide tables', tool: 'tides', args: 'day: Friday', error: false, read: false, timer: true });
    assert.match(event.message.body, /^High water on Friday/);
    assert.deepEqual(event.message.mentions, []);

    assert.equal(await server.app.runTimers(), 0, 'it does not run again before its next turn');
    assert.equal((await messagesOf(owner)).length, before + 1);
    const after = (await timersOf(owner))[0];
    assert.equal(after.nextAt, timer.nextAt + 600_000);
    assert.equal(after.lastAt > 0, true);

    // Turns missed are not made up: three turns later it runs once.
    assert.equal(await server.app.runTimers(after.nextAt + 3 * 600_000 + 5), 1);
    assert.equal((await messagesOf(owner)).length, before + 2);
    assert.equal((await timersOf(owner))[0].nextAt, after.nextAt + 4 * 600_000);
    assert.equal((await owner.patch(`/messages/${event.message.id}`, { body: 'changed' })).status, 403);
  });

  test('a timer can post only when the answer has changed, and can be run by hand', async () => {
    const [first] = await timersOf(owner);
    assert.equal((await member.patch(`/timers/${first.id}`, { onlyChanges: true })).status, 403);
    assert.equal((await outsider.patch(`/timers/${first.id}`, { onlyChanges: true })).status, 404);
    const changed = await owner.patch(`/timers/${first.id}`, { onlyChanges: true, every: 300 });
    assert.equal(changed.body.timer.onlyChanges, true);
    assert.equal(changed.body.timer.every, 300);

    const before = (await messagesOf(owner)).length;
    const same = await owner.post(`/timers/${first.id}/run`);
    assert.equal(same.status, 200);
    assert.equal(same.body.posted, false);
    assert.match(same.body.note, /has not changed/);
    assert.equal((await messagesOf(owner)).length, before);

    await owner.patch(`/timers/${first.id}`, { onlyChanges: false });
    const again = await owner.post(`/timers/${first.id}/run`);
    assert.equal(again.body.posted, true);
    assert.equal((await messagesOf(owner)).length, before + 1);
    assert.equal((await member.post(`/timers/${first.id}/run`)).status, 403);
    assert.equal((await owner.del(`/timers/${first.id}`)).status, 200);
    assert.deepEqual(await timersOf(owner), []);
  });

  test('a timer that keeps failing stops itself and says why, and posts none of it', async () => {
    const made = await owner.post(`/rooms/${room.id}/timers`, { connectionId: connection.id, tool: 'gauge', every: 300, startAt: Date.now() });
    const { id, nextAt } = made.body.timer;
    const before = (await messagesOf(owner)).length;
    for (let turn = 0; turn < 4; turn += 1) assert.equal(await server.app.runTimers(nextAt + turn * 300_000), 1);
    let [timer] = await timersOf(owner);
    assert.equal(timer.enabled, true);
    assert.equal(timer.note, 'The command reported a problem: The gauge is offline.');
    assert.equal(await server.app.runTimers(nextAt + 4 * 300_000), 1);
    [timer] = await timersOf(owner);
    assert.equal(timer.enabled, false);
    assert.match(timer.note, /^Stopped after 5 failures in a row\. The last one: The command reported a problem/);
    assert.equal(await server.app.runTimers(nextAt + 50 * 300_000), 0, 'a stopped timer does not run');
    assert.equal((await messagesOf(owner)).length, before);
    await owner.del(`/timers/${id}`);
  });

  test('a timer has no rights of its own: it stops when its owner could no longer do this by hand', async () => {
    const role = (await owner.post(`/spaces/${space.id}/roles`, { name: 'Harbour masters', permissions: P.MANAGE_SPACE })).body.role;
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/roles`, { roles: [role.id] });
    const made = await member.post(`/rooms/${room.id}/timers`, { connectionId: connection.id, tool: 'digest', every: 300, startAt: Date.now() });
    assert.equal(made.status, 201);
    assert.equal(made.body.timer.reads, true);
    const { id, nextAt } = made.body.timer;

    assert.equal(await server.app.runTimers(nextAt), 1);
    let last = (await messagesOf(owner)).at(-1);
    assert.equal(last.author.id, member.user.id);
    assert.deepEqual(last.via, { server: 'Tide tables', tool: 'digest', args: '', error: false, read: true, timer: true });
    assert.match(last.body, new RegExp(`^In ${room.name}, asked by ${member.user.displayName}: `));

    // A command that is turned off is left out, and the timer waits.
    await owner.patch(`/connections/${connection.id}`, { off: ['digest'] });
    assert.equal(await server.app.runTimers(nextAt + 300_000), 1);
    let [timer] = await timersOf(owner);
    assert.equal(timer.enabled, true);
    assert.match(timer.note, /turned off/);
    await owner.patch(`/connections/${connection.id}`, { off: [] });

    // The room refuses to be read: the timer stops rather than run without what it was set to read.
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.COMMANDS_READ }] });
    const sent = standIn.seen.length;
    assert.equal(await server.app.runTimers(nextAt + 2 * 300_000), 1);
    [timer] = await timersOf(owner);
    assert.equal(timer.enabled, false);
    assert.equal(timer.note, 'Commands may no longer read the room.');
    assert.equal(standIn.seen.length, sent, 'nothing of the room was sent');
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [] });

    // Started again by its owner, then the owner stops managing the space.
    assert.equal((await member.patch(`/timers/${id}`, { enabled: true })).body.timer.enabled, true);
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/roles`, { roles: [] });
    const before = (await messagesOf(owner)).length;
    assert.equal(await server.app.runTimers(nextAt + 10 * 300_000), 1);
    [timer] = await timersOf(owner);
    assert.equal(timer.enabled, false);
    assert.equal(timer.note, `${member.user.displayName} may no longer set timers.`);
    assert.equal((await messagesOf(owner)).length, before);

    // Whoever starts a stopped timer takes it over, and it posts as them from then on.
    const taken = await owner.patch(`/timers/${id}`, { enabled: true });
    assert.equal(taken.body.timer.owner.id, owner.user.id);
    assert.equal(taken.body.timer.note, '');
    assert.equal(taken.body.timer.nextAt > Date.now(), true);
    assert.equal(await server.app.runTimers(taken.body.timer.nextAt), 1);
    last = (await messagesOf(owner)).at(-1);
    assert.equal(last.author.id, owner.user.id);
    assert.equal(last.via.timer, true);
  });

  test('a space holds ten timers, and they go with their server', async () => {
    const ask = { connectionId: connection.id, tool: 'dice', every: 3600 };
    const have = (await timersOf(owner)).length;
    for (let n = have; n < 10; n += 1) assert.equal((await owner.post(`/rooms/${room.id}/timers`, ask)).status, 201);
    const full = await owner.post(`/rooms/${room.id}/timers`, ask);
    assert.equal(full.status, 409);
    assert.equal(full.body.error.code, 'too_many_timers');
    assert.equal(await server.app.runTimers(), 0, 'left to itself, a timer first runs one turn from when it was set');

    await owner.del(`/connections/${connection.id}`);
    assert.deepEqual(await timersOf(owner), []);
    assert.equal(await server.app.runTimers(Date.now() + 86_400_000), 0);
  });
});
