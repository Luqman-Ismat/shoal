import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, signUp, makeSpace } from './helpers.js';

let server;
before(async () => { server = await startServer(); });
after(() => server.close());

describe('accounts', () => {
  test('register, read profile, sign out, sign back in', async () => {
    const client = new Client(server);
    const created = await client.post('/register', { username: 'Marina', password: 'correct horse', displayName: 'Marina R' });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.user, {
      id: created.body.user.id, username: 'marina', displayName: 'Marina R',
      avatar: null, accent: null, banner: null, bio: '', pronouns: '', look: null,
      status: 'online', statusText: '', statusEmoji: '', online: false, createdAt: created.body.user.createdAt,
    });
    assert.match(client.lastSetCookie, /HttpOnly/);
    assert.match(client.lastSetCookie, /SameSite=Lax/);

    const me = await client.get('/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.user.username, 'marina');
    assert.deepEqual(me.body.spaces, []);
    assert.deepEqual(me.body.dms, []);

    const oldCookie = client.cookie;
    assert.equal((await client.post('/logout')).status, 200);
    assert.equal(client.cookie, '');
    client.cookie = oldCookie;
    assert.equal((await client.get('/me')).status, 401, 'the old session must be dead');

    client.cookie = '';
    const login = await client.post('/login', { username: 'MARINA', password: 'correct horse' });
    assert.equal(login.status, 200);
    assert.equal((await client.get('/me')).status, 200);
  });

  test('rejects bad sign-ups and wrong passwords', async () => {
    const client = new Client(server);
    await signUp(server, 'taken');
    assert.equal((await client.post('/register', { username: 'Taken', password: 'long enough pw' })).status, 409);
    assert.equal((await client.post('/register', { username: 'x', password: 'long enough pw' })).body.error.code, 'invalid_username');
    assert.equal((await client.post('/register', { username: 'has space', password: 'long enough pw' })).status, 400);
    assert.equal((await client.post('/register', { username: 'shorty', password: 'short' })).body.error.code, 'invalid_password');
    assert.equal((await client.post('/register', { username: 'named', password: 'long enough pw', displayName: 'x'.repeat(33) })).status, 400);
    assert.equal(client.cookie, '', 'failed sign-ups must not start a session');

    const wrong = await client.post('/login', { username: 'taken', password: 'not the password' });
    const missing = await client.post('/login', { username: 'nobody-here', password: 'not the password' });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, missing.body, 'wrong password and unknown user must look the same');
  });

  test('passwords are not stored or returned', async () => {
    const client = new Client(server);
    const res = await client.post('/register', { username: 'secretive', password: 'do-not-leak-me' });
    assert.ok(!JSON.stringify(res.body).includes('do-not-leak-me'));
    assert.ok(!('password' in res.body.user) && !('hash' in res.body.user));
  });

  test('everything else requires a session', async () => {
    const anon = new Client(server);
    for (const [method, path] of [['GET', '/me'], ['POST', '/spaces'], ['GET', '/spaces/1'], ['GET', '/rooms/1/messages'], ['POST', '/logout']]) {
      assert.equal((await anon.request(method, path, method === 'POST' ? {} : undefined)).status, 401, `${method} ${path}`);
    }
  });

  test('changing the display name', async () => {
    const client = await signUp(server);
    const res = await client.patch('/me', { displayName: '  New   Name  ' });
    assert.equal(res.body.user.displayName, 'New Name');
    assert.equal((await client.get('/me')).body.user.displayName, 'New Name');
    assert.equal((await client.patch('/me', { displayName: '' })).status, 400);
    assert.equal((await client.patch('/me', { displayName: 42 })).status, 400);
  });

  test('closed registration refuses new accounts', async () => {
    const closed = await startServer({ registration: 'closed' });
    try {
      const res = await new Client(closed).post('/register', { username: 'late', password: 'long enough pw' });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'registration_closed');
    } finally {
      await closed.close();
    }
  });
});

describe('spaces and membership', () => {
  test('a new space has its owner and a general room', async () => {
    const owner = await signUp(server);
    const res = await owner.post('/spaces', { name: '  Tide   Watchers ' });
    assert.equal(res.status, 201);
    const { space } = res.body;
    assert.equal(space.name, 'Tide Watchers');
    assert.equal(space.role, 'owner');
    assert.equal(space.ownerId, owner.user.id);
    assert.deepEqual(space.rooms.map((room) => room.name), ['general']);

    const detail = await owner.get(`/spaces/${space.id}`);
    assert.deepEqual(detail.body.members.map((m) => [m.id, m.role]), [[owner.user.id, 'owner']]);
    assert.equal((await owner.get('/me')).body.spaces[0].id, space.id);
    assert.equal((await owner.post('/spaces', { name: '' })).status, 400);
  });

  test('outsiders cannot see a space or its rooms', async () => {
    const owner = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner);
    const roomId = space.rooms[0].id;
    await owner.post(`/rooms/${roomId}/messages`, { body: 'private' });

    assert.equal((await outsider.get(`/spaces/${space.id}`)).status, 404);
    assert.equal((await outsider.get(`/rooms/${roomId}/messages`)).status, 404);
    assert.equal((await outsider.post(`/rooms/${roomId}/messages`, { body: 'hi' })).status, 404);
    assert.equal((await outsider.post(`/spaces/${space.id}/invites`)).status, 404);
    assert.equal((await outsider.post(`/spaces/${space.id}/rooms`, { name: 'sneak' })).status, 404);
    assert.equal((await outsider.patch(`/spaces/${space.id}`, { name: 'Mine now' })).status, 404);
    assert.equal((await outsider.del(`/spaces/${space.id}`)).status, 404);
    assert.equal((await outsider.get('/spaces/abc')).status, 404);
  });

  test('joining through an invite', async () => {
    const owner = await signUp(server);
    const guest = await signUp(server);
    const space = await makeSpace(owner);
    await owner.post(`/rooms/${space.rooms[0].id}/messages`, { body: 'before you came' });

    const invite = (await owner.post(`/spaces/${space.id}/invites`)).body.invite;
    assert.match(invite.code, /^[a-z2-9]{10}$/);

    const preview = await guest.get(`/invites/${invite.code}`);
    assert.equal(preview.body.invite.space.name, 'Test space');
    assert.equal(preview.body.invite.space.memberCount, 1);
    assert.equal(preview.body.invite.alreadyMember, false);

    const joined = await guest.post(`/invites/${invite.code}/join`);
    assert.equal(joined.status, 200);
    assert.equal(joined.body.space.role, 'member');
    assert.equal(joined.body.space.rooms[0].unread, 0, 'history from before joining is not unread');

    const again = await guest.post(`/invites/${invite.code}/join`);
    assert.equal(again.status, 200, 'joining twice is harmless');
    assert.equal((await owner.get(`/spaces/${space.id}`)).body.members.length, 2);

    assert.equal((await guest.get('/invites/zzzzzzzzzz')).status, 404);
    assert.equal((await guest.post('/invites/not-a-code/join')).status, 404);
  });

  test('roles: only admins manage, only the owner promotes', async () => {
    const owner = await signUp(server);
    const admin = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [admin, member]);
    const members = `/spaces/${space.id}/members`;

    assert.equal((await member.patch(`/spaces/${space.id}`, { name: 'Nope' })).status, 403);
    assert.equal((await member.patch(`${members}/${admin.user.id}`, { role: 'member' })).status, 403);
    assert.equal((await member.del(`${members}/${admin.user.id}`)).status, 403);

    const promoted = await owner.patch(`${members}/${admin.user.id}`, { role: 'admin' });
    assert.equal(promoted.body.member.role, 'admin');
    assert.equal((await admin.patch(`${members}/${member.user.id}`, { role: 'admin' })).status, 403, 'admins cannot promote');
    assert.equal((await owner.patch(`${members}/${owner.user.id}`, { role: 'member' })).status, 400);
    assert.equal((await owner.patch(`${members}/${member.user.id}`, { role: 'king' })).status, 400);
    assert.equal((await owner.patch(`${members}/999999`, { role: 'admin' })).status, 404);

    assert.equal((await admin.patch(`/spaces/${space.id}`, { name: 'Renamed' })).body.space.name, 'Renamed');
    assert.equal((await admin.del(`${members}/${owner.user.id}`)).status, 403, 'admins cannot remove the owner');
    assert.equal((await admin.del(`${members}/${admin.user.id}`)).status, 400);
    assert.equal((await admin.del(`${members}/${member.user.id}`)).status, 200);
    assert.equal((await member.get(`/spaces/${space.id}`)).status, 404, 'a removed member loses access');
    assert.equal((await member.get(`/rooms/${space.rooms[0].id}/messages`)).status, 404);
    assert.equal((await admin.del(`/spaces/${space.id}`)).status, 403, 'only the owner deletes a space');
  });

  test('leaving, transferring ownership and deleting', async () => {
    const owner = await signUp(server);
    const heir = await signUp(server);
    const space = await makeSpace(owner, [heir]);
    const roomId = space.rooms[0].id;
    await owner.post(`/rooms/${roomId}/messages`, { body: 'to be deleted with the space' });

    assert.equal((await owner.post(`/spaces/${space.id}/leave`)).status, 409, 'owners cannot just leave');

    const transfer = await owner.patch(`/spaces/${space.id}/members/${heir.user.id}`, { role: 'owner' });
    assert.equal(transfer.body.member.role, 'owner');
    const detail = (await heir.get(`/spaces/${space.id}`)).body;
    assert.equal(detail.space.ownerId, heir.user.id);
    assert.equal(detail.space.role, 'owner');
    assert.equal(detail.members.find((m) => m.id === owner.user.id).role, 'admin');

    assert.equal((await owner.post(`/spaces/${space.id}/leave`)).status, 200);
    assert.equal((await owner.get(`/spaces/${space.id}`)).status, 404);
    assert.equal((await owner.del(`/spaces/${space.id}`)).status, 404);

    assert.equal((await heir.del(`/spaces/${space.id}`)).status, 200);
    assert.equal((await heir.get(`/spaces/${space.id}`)).status, 404);
    assert.equal((await heir.get(`/rooms/${roomId}/messages`)).status, 404, 'rooms go with the space');
    assert.deepEqual((await heir.get('/me')).body.spaces, []);
  });
});

describe('rooms', () => {
  test('admins create, rename and delete rooms', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);

    assert.equal((await member.post(`/spaces/${space.id}/rooms`, { name: 'mine' })).status, 403);
    const created = await owner.post(`/spaces/${space.id}/rooms`, { name: 'Field Notes', topic: ' what we saw ' });
    assert.equal(created.status, 201);
    assert.equal(created.body.room.name, 'field-notes');
    assert.equal(created.body.room.topic, 'what we saw');
    const roomId = created.body.room.id;

    assert.equal((await owner.post(`/spaces/${space.id}/rooms`, { name: 'field notes' })).status, 409, 'names are unique in a space');
    assert.equal((await owner.post(`/spaces/${space.id}/rooms`, { name: '#bad!' })).status, 400);
    assert.equal((await owner.post(`/spaces/${space.id}/rooms`, { name: 'x'.repeat(33) })).status, 400);

    assert.equal((await member.patch(`/rooms/${roomId}`, { name: 'hijack' })).status, 403);
    assert.equal((await owner.patch(`/rooms/${roomId}`, { name: 'general' })).status, 409);
    const renamed = await owner.patch(`/rooms/${roomId}`, { topic: 'new topic' });
    assert.deepEqual([renamed.body.room.name, renamed.body.room.topic], ['field-notes', 'new topic']);

    const names = (await member.get('/me')).body.spaces[0].rooms.map((room) => room.name);
    assert.deepEqual(names, ['general', 'field-notes']);

    assert.equal((await member.del(`/rooms/${roomId}`)).status, 403);
    assert.equal((await owner.del(`/rooms/${roomId}`)).status, 200);
    assert.equal((await owner.get(`/rooms/${roomId}/messages`)).status, 404);
    assert.equal((await owner.del(`/rooms/${space.rooms[0].id}`)).status, 409, 'the last room stays');
  });
});

describe('messages', () => {
  test('send, page through history, edit and delete', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const room = `/rooms/${space.rooms[0].id}`;

    const sent = [];
    for (let i = 1; i <= 7; i++) sent.push((await member.post(`${room}/messages`, { body: `message ${i}` })).body.message);
    assert.equal(sent[0].author.id, member.user.id);
    assert.equal(sent[0].editedAt, null);
    assert.deepEqual(sent[0].reactions, []);

    const latest = (await owner.get(`${room}/messages?limit=3`)).body;
    assert.deepEqual(latest.messages.map((m) => m.body), ['message 5', 'message 6', 'message 7']);
    assert.equal(latest.hasMore, true);
    const older = (await owner.get(`${room}/messages?limit=5&before=${latest.messages[0].id}`)).body;
    assert.deepEqual(older.messages.map((m) => m.body), ['message 1', 'message 2', 'message 3', 'message 4']);
    assert.equal(older.hasMore, false);

    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'before=0', 'before=x']) {
      assert.equal((await owner.get(`${room}/messages?${query}`)).status, 400, query);
    }

    assert.equal((await owner.patch(`/messages/${sent[0].id}`, { body: 'not mine' })).status, 403);
    const edited = await member.patch(`/messages/${sent[0].id}`, { body: 'message one' });
    assert.equal(edited.body.message.body, 'message one');
    assert.ok(edited.body.message.editedAt >= sent[0].createdAt);

    assert.equal((await owner.del(`/messages/${sent[1].id}`)).status, 200, 'the owner moderates');
    assert.equal((await member.del(`/messages/${sent[2].id}`)).status, 200, 'authors delete their own');
    assert.equal((await member.del(`/messages/${sent[2].id}`)).status, 404);
    const ownerMessage = (await owner.post(`${room}/messages`, { body: 'from the owner' })).body.message;
    assert.equal((await member.del(`/messages/${ownerMessage.id}`)).status, 403);

    const all = (await owner.get(`${room}/messages`)).body.messages.map((m) => m.body);
    assert.deepEqual(all, ['message one', 'message 4', 'message 5', 'message 6', 'message 7', 'from the owner']);
  });

  test('message bodies are validated and cleaned', async () => {
    const owner = await signUp(server);
    const space = await makeSpace(owner);
    const room = `/rooms/${space.rooms[0].id}/messages`;

    assert.equal((await owner.post(room, { body: '   \n ' })).status, 400);
    assert.equal((await owner.post(room, { body: 'x'.repeat(4001) })).status, 400);
    assert.equal((await owner.post(room, { body: 12 })).status, 400);
    assert.equal((await owner.post(room, {})).status, 400);
    assert.equal((await owner.post(room, { body: 'x'.repeat(4000) })).status, 201);

    const cleaned = await owner.post(room, { body: '  line one\r\nline two\u0000  ' });
    assert.equal(cleaned.body.message.body, 'line one\nline two');
    const html = await owner.post(room, { body: '<script>alert(1)</script>' });
    assert.equal(html.body.message.body, '<script>alert(1)</script>', 'stored as text; the client never renders it as HTML');
  });

  test('reactions', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const message = (await owner.post(`/rooms/${space.rooms[0].id}/messages`, { body: 'react to me' })).body.message;
    const reaction = (emoji) => `/messages/${message.id}/reactions/${encodeURIComponent(emoji)}`;

    await owner.put(reaction('👍'));
    await owner.put(reaction('👍'));
    const both = await member.put(reaction('👍'));
    assert.deepEqual(both.body.reactions, [{ emoji: '👍', userIds: [owner.user.id, member.user.id] }]);
    await member.put(reaction('❤️'));

    const removed = await owner.del(reaction('👍'));
    assert.deepEqual(removed.body.reactions, [
      { emoji: '👍', userIds: [member.user.id] },
      { emoji: '❤️', userIds: [member.user.id] },
    ]);
    const fetched = (await owner.get(`/rooms/${space.rooms[0].id}/messages`)).body.messages[0];
    assert.deepEqual(fetched.reactions, removed.body.reactions);

    assert.equal((await owner.put(reaction('lol'))).status, 400);
    assert.equal((await owner.put(reaction('👍👍'))).status, 400);
    assert.equal((await owner.put(reaction('<b>'))).status, 400);
    assert.equal((await outsider.put(reaction('👍'))).status, 404);
  });

  test('unread counts follow the read marker', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const unread = async (client) => (await client.get('/me')).body.spaces[0].rooms[0].unread;

    const first = (await owner.post(`/rooms/${roomId}/messages`, { body: 'one' })).body.message;
    await owner.post(`/rooms/${roomId}/messages`, { body: 'two' });
    assert.equal(await unread(member), 2);
    assert.equal(await unread(owner), 0, 'your own messages are never unread');

    await member.post(`/rooms/${roomId}/read`, { lastReadId: first.id });
    assert.equal(await unread(member), 1);
    await member.post(`/rooms/${roomId}/read`, { lastReadId: 999_999_999 });
    assert.equal(await unread(member), 0);
    await member.post(`/rooms/${roomId}/read`, { lastReadId: 0 });
    assert.equal(await unread(member), 0, 'the marker never moves backwards');

    await owner.post(`/rooms/${roomId}/messages`, { body: 'three' });
    assert.equal(await unread(member), 1);
    await member.post(`/rooms/${roomId}/messages`, { body: 'replying marks it read' });
    assert.equal(await unread(member), 0);
    assert.equal((await member.post(`/rooms/${roomId}/read`, { lastReadId: 'x' })).status, 400);
  });
});

describe('direct messages', () => {
  test('only between people who share a space', async () => {
    const ana = await signUp(server);
    const ben = await signUp(server);
    const stranger = await signUp(server);
    await makeSpace(ana, [ben]);

    assert.equal((await ana.post('/dms', { userId: stranger.user.id })).status, 404);
    assert.equal((await ana.post('/dms', { userId: 999_999 })).status, 404);
    assert.equal((await ana.post('/dms', { userId: ana.user.id })).status, 400);
    assert.equal((await ana.post('/dms', { userId: 'ben' })).status, 400);

    const opened = await ana.post('/dms', { userId: ben.user.id });
    assert.equal(opened.status, 201);
    assert.equal(opened.body.dm.user.id, ben.user.id);
    assert.equal(opened.body.dm.last, null, 'nothing said yet');
    const roomId = opened.body.dm.roomId;
    assert.equal((await ben.post('/dms', { userId: ana.user.id })).body.dm.roomId, roomId, 'one room per pair');

    await ana.post(`/rooms/${roomId}/messages`, { body: 'psst' });
    const benDms = (await ben.get('/me')).body.dms;
    assert.equal(benDms.length, 1);
    assert.equal(benDms[0].user.id, ana.user.id);
    assert.equal(benDms[0].unread, 1);
    assert.equal(benDms[0].last.body, 'psst', 'the list shows the last thing said');
    assert.equal(benDms[0].last.authorId, ana.user.id);
    assert.ok(benDms[0].last.at);
    assert.deepEqual((await ben.get(`/rooms/${roomId}/messages`)).body.messages.map((m) => m.body), ['psst']);

    assert.equal((await stranger.get(`/rooms/${roomId}/messages`)).status, 404);
    assert.equal((await stranger.post(`/rooms/${roomId}/messages`, { body: 'let me in' })).status, 404);
    assert.equal((await ana.patch(`/rooms/${roomId}`, { name: 'renamed' })).status, 400);
    assert.equal((await ana.del(`/rooms/${roomId}`)).status, 400);

    const benMessage = (await ben.post(`/rooms/${roomId}/messages`, { body: 'mine' })).body.message;
    assert.equal((await ana.del(`/messages/${benMessage.id}`)).status, 403, 'no moderators in a DM');
  });
});

describe('http hardening', () => {
  test('cross-site requests are refused', async () => {
    const client = await signUp(server);
    const evil = await client.request('POST', '/spaces', { name: 'From elsewhere' }, { Origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal(evil.body.error.code, 'bad_origin');
    const same = await client.request('POST', '/spaces', { name: 'From here' }, { Origin: server.base });
    assert.equal(same.status, 201);
  });

  test('bodies must be JSON objects of a sane size', async () => {
    const client = await signUp(server);
    const asForm = await client.request('POST', '/spaces', 'name=x', { 'Content-Type': 'application/x-www-form-urlencoded' });
    assert.equal(asForm.status, 415);
    assert.equal((await client.request('POST', '/spaces', '{not json')).status, 400);
    assert.equal((await client.request('POST', '/spaces', '[1,2]')).status, 400);
    assert.equal((await client.request('POST', '/spaces', 'null')).status, 400);
    const huge = await client.request('POST', '/spaces', JSON.stringify({ name: 'x'.repeat(200_000) }));
    assert.equal(huge.status, 413);
    assert.equal((await client.get('/me')).status, 200, 'the server keeps working afterwards');
  });

  test('unknown routes and wrong methods', async () => {
    const client = await signUp(server);
    assert.equal((await client.get('/nope')).status, 404);
    assert.equal((await client.del('/me')).status, 405);
    assert.equal((await client.get('/rooms/1e3/messages')).status, 404);
    assert.equal((await client.put('/messages/1/reactions/%E0%A4%A')).status, 400);
  });

  test('static files are served safely', async () => {
    const page = await fetch(`${server.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await page.text(), /<title>Harmonize<\/title>/);

    for (const path of ['/app.js', '/style.css', '/theme.js', '/favicon.svg']) {
      assert.equal((await fetch(server.base + path)).status, 200, path);
    }
    for (const path of ['/fonts/big-shoulders-latin.woff2', '/fonts/plex-sans-latin.woff2', '/fonts/plex-mono-latin-500.woff2']) {
      const font = await fetch(server.base + path);
      assert.equal(font.status, 200, path);
      assert.equal(font.headers.get('content-type'), 'font/woff2', path);
    }
    for (const path of ['/..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/..%2f..%2fserver/app.js', '/missing.txt', '/%00']) {
      const res = await fetch(server.base + path);
      assert.ok([400, 404].includes(res.status), `${path} -> ${res.status}`);
    }
    assert.equal((await fetch(`${server.base}/app.js`, { method: 'POST' })).status, 405);
  });

  test('rate limits kick in when enabled', async () => {
    const limited = await startServer({ rateLimit: true });
    try {
      const client = new Client(limited);
      const statuses = [];
      for (let i = 0; i < 12; i++) {
        statuses.push((await client.post('/login', { username: 'nobody', password: 'wrong-password' })).status);
      }
      assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
      assert.deepEqual(statuses.slice(10), [429, 429]);
    } finally {
      await limited.close();
    }
  });

  test('secure cookies when configured', async () => {
    const secure = await startServer({ secureCookies: true });
    try {
      const client = await signUp(secure, 'tls_user');
      assert.match(client.lastSetCookie, /; Secure/);
    } finally {
      await secure.close();
    }
  });
});
