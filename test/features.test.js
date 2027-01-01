import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA } from '../server/db.js';
import { sniff } from '../server/files.js';
import { startServer, Client, signUp, makeSpace } from './helpers.js';

let server;
before(async () => { server = await startServer(); });
after(() => server.close());

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const say = async (client, roomId, body, extra = {}) => (await client.post(`/rooms/${roomId}/messages`, { body, ...extra })).body.message;
const roomOf = async (client, spaceId) => (await client.get(`/spaces/${spaceId}`)).body.space.rooms[0];
const ofType = (type, extra = () => true) => (event) => event.type === type && extra(event);

describe('conversation', () => {
  test('a reply points at its parent and calls on its author', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;

    const first = await say(owner, roomId, 'Where do we meet?');
    const reply = await say(member, roomId, 'At the slipway.', { replyTo: first.id });
    assert.deepEqual(reply.replyTo, { id: first.id, body: 'Where do we meet?', author: { id: owner.user.id, username: owner.user.username, displayName: owner.user.displayName } });
    assert.deepEqual(reply.mentions, [owner.user.id]);
    assert.equal((await roomOf(owner, space.id)).mentions, 1);

    // A reply must be to a message in the same room.
    const other = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'elsewhere' })).body.room;
    assert.equal((await member.post(`/rooms/${other.id}/messages`, { body: 'x', replyTo: first.id })).body.error.code, 'invalid_reply');
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'x', replyTo: 'nope' })).body.error.code, 'invalid_reply');

    // When the parent goes, the reply stays and simply has no parent.
    await owner.del(`/messages/${first.id}`);
    const history = (await member.get(`/rooms/${roomId}/messages`)).body.messages;
    assert.equal(history.find((m) => m.id === reply.id).replyTo, null);
  });

  test('mentions: by name, the whole room from admins only, counted until read', async () => {
    const owner = await signUp(server, 'm_owner');
    const ben = await signUp(server, 'm_ben');
    const cy = await signUp(server, 'm_cy');
    const space = await makeSpace(owner, [ben, cy]);
    const roomId = space.rooms[0].id;

    const byName = await say(cy, roomId, 'Thanks @m_ben. And hello @everyone, mail me at cy@m_owner');
    assert.deepEqual(byName.mentions, [ben.user.id]);
    assert.equal(byName.mentionsAll, false, 'a member cannot call on everyone');

    const inCode = await say(cy, roomId, 'run `@m_ben` or\n```\n@m_owner\n```');
    assert.deepEqual(inCode.mentions, []);

    const toAll = await say(owner, roomId, '@here tide tables are up');
    assert.equal(toAll.mentionsAll, true);

    const benRoom = await roomOf(ben, space.id);
    assert.deepEqual([benRoom.unread, benRoom.mentions], [3, 2]);
    const cyRoom = await roomOf(cy, space.id);
    assert.deepEqual([cyRoom.unread, cyRoom.mentions], [1, 1]);

    await ben.post(`/rooms/${roomId}/read`, { lastReadId: toAll.id });
    assert.equal((await roomOf(ben, space.id)).mentions, 0);

    // Editing a message changes who it calls on.
    const edited = (await cy.patch(`/messages/${byName.id}`, { body: 'Thanks @m_owner' })).body.message;
    assert.deepEqual(edited.mentions, [owner.user.id]);

    assert.equal((await new Client(server).post('/register', { username: 'everyone', password: 'a-test-password' })).body.error.code, 'invalid_username');
  });

  test('pins: admins in a space, either person in a direct conversation', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const message = await say(member, roomId, 'Meet at six.');

    assert.equal((await member.put(`/messages/${message.id}/pin`)).status, 403);
    const pinned = await owner.put(`/messages/${message.id}/pin`);
    assert.equal(pinned.body.message.pinned, true);
    assert.deepEqual((await member.get(`/rooms/${roomId}/pins`)).body.messages.map((m) => m.id), [message.id]);
    assert.equal((await owner.del(`/messages/${message.id}/pin`)).body.message.pinned, false);
    assert.deepEqual((await member.get(`/rooms/${roomId}/pins`)).body.messages, []);

    const dm = (await member.post('/dms', { userId: owner.user.id })).body.dm;
    const direct = await say(owner, dm.roomId, 'remember this');
    assert.equal((await member.put(`/messages/${direct.id}/pin`)).body.message.pinned, true);

    const stranger = await signUp(server);
    assert.equal((await stranger.put(`/messages/${message.id}/pin`)).status, 404);
    assert.equal((await stranger.get(`/rooms/${roomId}/pins`)).status, 404);
  });

  test('search finds text in a room or a space, and nowhere you cannot see', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const general = space.rooms[0].id;
    const notes = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'notes' })).body.room.id;
    await say(owner, general, 'Spring tide on Thursday');
    await say(member, notes, 'the TIDE gauge reads 100% low_water');
    await say(member, notes, 'nothing to see');

    const inSpace = (await member.get(`/search?q=tide&space=${space.id}`)).body;
    assert.deepEqual(inSpace.messages.map((m) => m.roomId), [notes, general]);
    assert.equal(inSpace.hasMore, false);
    assert.equal((await member.get(`/search?q=tide&room=${general}`)).body.messages.length, 1);
    // % and _ are text to look for, not wildcards.
    assert.equal((await member.get(`/search?q=${encodeURIComponent('100%')}&space=${space.id}`)).body.messages.length, 1);
    assert.equal((await member.get(`/search?q=${encodeURIComponent('low_w')}&space=${space.id}`)).body.messages.length, 1);
    assert.equal((await member.get(`/search?q=${encodeURIComponent('l_w')}&space=${space.id}`)).body.messages.length, 0);

    assert.equal((await member.get(`/search?q=t&space=${space.id}`)).status, 400);
    assert.equal((await member.get('/search')).status, 400, 'nothing to search for');
    // With no room or space named, everything you can read is searched, and nothing else.
    assert.ok((await member.get('/search?q=tide')).body.messages.length >= 1);
    const stranger = await signUp(server);
    assert.equal((await stranger.get(`/search?q=tide&space=${space.id}`)).status, 404);
    assert.equal((await stranger.get(`/search?q=tide&room=${general}`)).status, 404);
  });

  test('slow mode holds members, not admins', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;

    assert.equal((await member.patch(`/rooms/${roomId}`, { slowSeconds: 60 })).status, 403);
    assert.equal((await owner.patch(`/rooms/${roomId}`, { slowSeconds: 99999 })).body.error.code, 'invalid_slow_mode');
    assert.equal((await owner.patch(`/rooms/${roomId}`, { slowSeconds: 60 })).body.room.slowSeconds, 60);

    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'one' })).status, 201);
    const held = await member.post(`/rooms/${roomId}/messages`, { body: 'two' });
    assert.deepEqual([held.status, held.body.error.code], [429, 'slow_mode']);
    assert.equal((await owner.post(`/rooms/${roomId}/messages`, { body: 'one' })).status, 201);
    assert.equal((await owner.post(`/rooms/${roomId}/messages`, { body: 'two' })).status, 201);

    await owner.patch(`/rooms/${roomId}`, { slowSeconds: 0 });
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'two' })).status, 201);
  });
});

describe('profiles', () => {
  test('profile, status, and being invisible', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const ownerWs = await owner.connect();
    const seen = async () => (await owner.get(`/spaces/${space.id}`)).body.members.find((m) => m.id === member.user.id);

    const changed = await member.patch('/me', { bio: 'Counts waders.\nBadly.', pronouns: 'they/them', accent: '#12A574', status: 'dnd', statusText: 'On the flats', statusEmoji: '🌊' });
    assert.equal(changed.status, 200);
    assert.deepEqual(
      [changed.body.user.bio, changed.body.user.pronouns, changed.body.user.accent, changed.body.user.status],
      ['Counts waders.\nBadly.', 'they/them', '#12a574', 'dnd'],
    );
    assert.deepEqual([(await seen()).status, (await seen()).statusText, (await seen()).statusEmoji], ['offline', 'On the flats', '🌊']);

    const memberWs = await member.connect();
    await ownerWs.waitFor(ofType('presence', (e) => e.userId === member.user.id && e.online && e.status === 'dnd'));
    assert.deepEqual([(await seen()).online, (await seen()).status], [true, 'dnd']);

    // Invisible: still connected, but everyone else sees someone offline.
    await member.patch('/me', { status: 'invisible' });
    const update = await ownerWs.waitFor(ofType('user.update', (e) => e.user.id === member.user.id && e.user.status === 'offline'));
    assert.equal(update.user.online, false);
    assert.deepEqual([(await seen()).online, (await seen()).status], [false, 'offline']);
    assert.equal((await member.get('/me')).body.user.status, 'invisible');
    memberWs.close();

    const profile = (await owner.get(`/users/${member.user.id}`)).body.user;
    assert.deepEqual([profile.bio, profile.pronouns, profile.status], ['Counts waders.\nBadly.', 'they/them', 'offline']);
    assert.equal((await (await signUp(server)).get(`/users/${member.user.id}`)).status, 404, 'strangers cannot read a profile');

    for (const bad of [{ accent: 'red' }, { status: 'busy' }, { statusEmoji: 'x' }, { bio: 'x'.repeat(301) }, {}]) {
      assert.equal((await member.patch('/me', bad)).status, 400, JSON.stringify(bad));
    }
    ownerWs.close();
  });

  test('a look is saved with the account', async () => {
    const user = await signUp(server);
    const look = { accent: '#ff8800', round: 20, css: '.msg { color: red; }' };
    assert.deepEqual((await user.patch('/me', { look })).body.user.look, look);
    assert.deepEqual((await user.get('/me')).body.user.look, look);
    assert.equal((await user.patch('/me', { look: null })).body.user.look, null);
    assert.equal((await user.patch('/me', { look: { css: 'x'.repeat(30000) } })).body.error.code, 'invalid_look');
    assert.equal((await user.patch('/me', { look: 'dark' })).body.error.code, 'invalid_look');
  });
});

describe('files', () => {
  test('what a file is comes from its bytes, not from what it claims', () => {
    assert.deepEqual(sniff(PNG, 'text/html'), { type: 'image/png', kind: 'image' });
    assert.deepEqual(sniff(Buffer.from('GIF89a......'), ''), { type: 'image/gif', kind: 'image' });
    assert.deepEqual(sniff(Buffer.from('RIFF....WEBPVP8 '), ''), { type: 'image/webp', kind: 'image' });
    assert.deepEqual(sniff(Buffer.from('....ftypisom....'), ''), { type: 'video/mp4', kind: 'video' });
    assert.deepEqual(sniff(Buffer.from('....ftypisom....'), 'audio/mp4'), { type: 'audio/mp4', kind: 'audio' });
    assert.deepEqual(sniff(Buffer.from('OggS............'), ''), { type: 'audio/ogg', kind: 'audio' });
    assert.deepEqual(sniff(Buffer.from('<svg onload=alert(1)>'), 'image/svg+xml'), { type: 'application/octet-stream', kind: 'file' });
    assert.deepEqual(sniff(Buffer.from('<script>alert(1)</script>'), 'image/png'), { type: 'application/octet-stream', kind: 'file' });
  });

  test('upload, attach, fetch and delete', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;

    const picture = await member.upload(PNG, { name: '../../tide chart.html', type: 'text/html', query: '&w=640&h=480' });
    assert.equal(picture.status, 201);
    assert.deepEqual(picture.body.file, { token: picture.body.file.token, name: '.._.._tide chart.html', type: 'image/png', kind: 'image', size: PNG.length, width: 640, height: 480 });
    const page = (await member.upload(Buffer.from('<script>alert(1)</script>'), { name: 'notes.html', type: 'text/html' })).body.file;
    assert.equal(page.kind, 'file');

    // Someone else's upload cannot be attached, and a message with files needs no text.
    assert.equal((await owner.post(`/rooms/${roomId}/messages`, { body: 'mine', files: [picture.body.file.token] })).body.error.code, 'invalid_file');
    const message = await say(member, roomId, undefined, { files: [picture.body.file.token, page.token] });
    assert.equal(message.body, '');
    assert.deepEqual(message.attachments.map((file) => file.name), ['.._.._tide chart.html', 'notes.html']);
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'again', files: [page.token] })).body.error.code, 'invalid_file', 'a file belongs to one message');
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { files: [] })).body.error.code, 'invalid_message');
    assert.equal((await member.patch(`/messages/${message.id}`, { body: '' })).status, 200, 'the text of a message with files can be removed');

    const shown = await owner.download(picture.body.file.token);
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get('content-type'), 'image/png');
    assert.match(shown.headers.get('content-disposition'), /^inline; filename\*=UTF-8''/);
    assert.match(shown.headers.get('content-security-policy'), /sandbox/);
    assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(shown.bytes, PNG);

    // A page is never shown as a page: it downloads, as plain bytes.
    const saved = await owner.download(page.token);
    assert.equal(saved.headers.get('content-type'), 'application/octet-stream');
    assert.match(saved.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''notes\.html$/);

    const part = await owner.download(picture.body.file.token, { Range: 'bytes=2-5' });
    assert.deepEqual([part.status, part.headers.get('content-range'), part.bytes.length], [206, `bytes 2-5/${PNG.length}`, 4]);
    assert.equal((await owner.download(picture.body.file.token, { Range: 'bytes=9999-' })).status, 416);

    assert.equal((await new Client(server).download(picture.body.file.token)).status, 401);
    assert.equal((await owner.download('0'.repeat(32))).status, 404);
    assert.equal((await owner.download('../../etc/passwd')).status, 404);

    await member.del(`/messages/${message.id}`);
    assert.equal((await owner.download(picture.body.file.token)).status, 404, 'deleting a message deletes its files');
  });

  test('profile pictures, limits, and clearing out unused uploads', async () => {
    const small = await startServer({ maxUploadBytes: 1024 });
    try {
      const user = await signUp(small);
      const tooBig = await user.upload(Buffer.alloc(2000, 1));
      assert.deepEqual([tooBig.status, tooBig.body.error.code], [413, 'file_too_large']);
      assert.equal((await user.upload(Buffer.alloc(0))).body.error.code, 'empty_file');
      assert.equal((await new Client(small).upload(PNG)).status, 401);
      const foreign = await fetch(`${small.base}/api/files?name=x.png`, {
        method: 'POST', headers: { Cookie: user.cookie, Origin: 'https://elsewhere.example', 'Content-Type': 'image/png' }, body: PNG,
      });
      assert.equal(foreign.status, 403, 'an upload from another site is refused');

      const picture = (await user.upload(PNG, { name: 'me.png', type: 'image/png' })).body.file;
      const text = (await user.upload(Buffer.from('hello'), { name: 'me.txt' })).body.file;
      assert.equal((await user.patch('/me', { avatar: text.token })).body.error.code, 'invalid_file');
      assert.equal((await user.patch('/me', { avatar: picture.token })).body.user.avatar, picture.token);
      const space = await makeSpace(user);
      assert.equal((await user.post(`/rooms/${space.rooms[0].id}/messages`, { files: [picture.token] })).body.error.code, 'invalid_file', 'a profile picture is not an attachment');

      // The unused text file is cleared out; the picture in use stays.
      assert.equal(small.app.sweepFiles(0), 1);
      assert.equal((await user.download(text.token)).status, 404);
      assert.equal((await user.download(picture.token)).status, 200);
      assert.equal((await user.patch('/me', { avatar: null })).body.user.avatar, null);
    } finally {
      await small.close();
    }
  });
});

describe('moderation', () => {
  test('a ban removes the member and shuts the door', async () => {
    const owner = await signUp(server);
    const admin = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [admin, member]);
    await owner.patch(`/spaces/${space.id}/members/${admin.user.id}`, { role: 'admin' });
    const { code } = (await owner.post(`/spaces/${space.id}/invites`)).body.invite;

    assert.equal((await member.put(`/spaces/${space.id}/bans/${admin.user.id}`)).status, 403);
    assert.equal((await admin.put(`/spaces/${space.id}/bans/${owner.user.id}`)).status, 403, 'an admin cannot ban the owner');
    assert.equal((await admin.put(`/spaces/${space.id}/bans/${admin.user.id}`)).status, 400);

    assert.equal((await admin.put(`/spaces/${space.id}/bans/${member.user.id}`, { reason: 'Spam' })).status, 200);
    assert.equal((await member.get(`/spaces/${space.id}`)).status, 404);
    assert.equal((await member.post(`/invites/${code}/join`)).body.error.code, 'banned');
    const bans = (await owner.get(`/spaces/${space.id}/bans`)).body.bans;
    assert.deepEqual(bans.map((ban) => [ban.user.id, ban.reason]), [[member.user.id, 'Spam']]);
    assert.equal((await member.get(`/spaces/${space.id}/bans`)).status, 404);

    assert.equal((await owner.del(`/spaces/${space.id}/bans/${member.user.id}`)).status, 200);
    assert.equal((await member.post(`/invites/${code}/join`)).status, 200);
  });

  test('a timeout silences without removing', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const message = await say(owner, roomId, 'hello');
    const own = await say(member, roomId, 'mine');

    assert.equal((await member.put(`/spaces/${space.id}/members/${owner.user.id}/timeout`, { seconds: 60 })).status, 403);
    assert.equal((await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: -1 })).status, 400);
    const timed = await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 600 });
    assert.ok(timed.body.member.mutedUntil > Date.now());

    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'let me speak' })).body.error.code, 'timed_out');
    assert.equal((await member.patch(`/messages/${own.id}`, { body: 'edited' })).body.error.code, 'timed_out');
    assert.equal((await member.put(`/messages/${message.id}/reactions/${encodeURIComponent('👍')}`)).body.error.code, 'timed_out');
    assert.equal((await member.get(`/rooms/${roomId}/messages`)).status, 200, 'reading still works');
    assert.ok((await member.get('/me')).body.spaces[0].mutedUntil > Date.now());

    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 0 });
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'back' })).status, 201);
  });

  test('the audit log records what admins did, for admins', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const message = await say(member, roomId, 'rude');

    await owner.del(`/messages/${message.id}`);
    await owner.post(`/spaces/${space.id}/rooms`, { name: 'quiet' });
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 60 });
    await owner.put(`/spaces/${space.id}/bans/${member.user.id}`, { reason: 'Enough' });

    const { entries, hasMore } = (await owner.get(`/spaces/${space.id}/audit`)).body;
    assert.deepEqual(entries.map((entry) => entry.action), ['member.ban', 'member.timeout', 'room.create', 'message.delete']);
    assert.deepEqual(entries[0].detail, { reason: 'Enough' });
    assert.equal(entries[0].actor.id, owner.user.id);
    assert.equal(entries[0].target.id, member.user.id);
    assert.equal(hasMore, false);
    assert.deepEqual((await owner.get(`/spaces/${space.id}/audit?before=${entries[2].id}`)).body.entries.map((entry) => entry.action), ['message.delete']);

    const other = await signUp(server);
    await owner.post(`/invites/${(await owner.post(`/spaces/${space.id}/invites`)).body.invite.code}/join`);
    await other.post(`/invites/${(await owner.post(`/spaces/${space.id}/invites`)).body.invite.code}/join`);
    assert.equal((await other.get(`/spaces/${space.id}/audit`)).status, 403);
  });

  test('invites can run out by count, never expire, and be revoked', async () => {
    const owner = await signUp(server);
    const space = await makeSpace(owner);

    const once = (await owner.post(`/spaces/${space.id}/invites`, { maxUses: 1, expiresIn: 0 })).body.invite;
    assert.deepEqual([once.maxUses, once.expiresAt], [1, null]);
    assert.equal((await (await signUp(server)).post(`/invites/${once.code}/join`)).status, 200);
    assert.equal((await (await signUp(server)).post(`/invites/${once.code}/join`)).body.error.code, 'invite_not_found');

    assert.equal((await owner.post(`/spaces/${space.id}/invites`, { maxUses: 101 })).status, 400);
    const open = (await owner.post(`/spaces/${space.id}/invites`, { expiresIn: 1800 })).body.invite;
    const listed = (await owner.get(`/spaces/${space.id}/invites`)).body.invites;
    assert.deepEqual(listed.map((invite) => invite.code).sort(), [once.code, open.code].sort());
    assert.equal(listed.find((invite) => invite.code === once.code).uses, 1);

    const outsider = await signUp(server);
    assert.equal((await outsider.del(`/invites/${open.code}`)).status, 404);
    assert.equal((await owner.del(`/invites/${open.code}`)).status, 200);
    assert.equal((await outsider.post(`/invites/${open.code}/join`)).status, 404);
  });
});

describe('upgrades', () => {
  test('a version 1 database is brought up to date in place', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-test-'));
    const file = path.join(dir, 'old.db');
    try {
      const raw = new DatabaseSync(file);
      raw.exec(SCHEMA);
      raw.exec('PRAGMA user_version = 1');
      raw.exec("INSERT INTO users (username, display_name, pass_hash, pass_salt, created_at) VALUES ('old', 'Old Hand', 'h', 's', 1)");
      raw.exec("INSERT INTO spaces (name, owner_id, created_at) VALUES ('Old space', 1, 1)");
      raw.exec("INSERT INTO rooms (space_id, name, created_at) VALUES (1, 'general', 1)");
      raw.exec("INSERT INTO messages (room_id, author_id, body, created_at) VALUES (1, 1, 'from before', 1)");
      raw.close();

      const fresh = openDb(':memory:');
      const latest = fresh.get('PRAGMA user_version').user_version;
      fresh.close();
      for (let pass = 0; pass < 2; pass += 1) { // the second open must change nothing
        const db = openDb(file);
        assert.equal(db.get('PRAGMA user_version').user_version, latest);
        assert.equal(db.get('SELECT everyone_perms FROM spaces').everyone_perms, 63 | 393216 | 1048576 | 2097152, 'old spaces gain voice and commands');
        assert.deepEqual({ ...db.get('SELECT parent_id, category_id, closed FROM rooms') }, { parent_id: null, category_id: null, closed: 0 });
        assert.deepEqual({ ...db.get('SELECT body, reply_to, pinned_at, mentions_all FROM messages') }, { body: 'from before', reply_to: null, pinned_at: null, mentions_all: 0 });
        assert.deepEqual({ ...db.get('SELECT display_name, status, bio, avatar FROM users') }, { display_name: 'Old Hand', status: 'online', bio: '', avatar: null });
        assert.equal(db.get('SELECT slow_seconds FROM rooms').slow_seconds, 0);
        assert.equal(db.get('SELECT no_previews FROM messages').no_previews, 0);
        assert.equal(db.get('SELECT via FROM messages').via, null);
        assert.equal(db.get('SELECT COUNT(*) AS n FROM connections').n, 0);
        assert.deepEqual([db.get('SELECT COUNT(*) AS n FROM emoji').n, db.get('SELECT COUNT(*) AS n FROM polls').n, db.get('SELECT COUNT(*) AS n FROM previews').n], [0, 0, 0]);
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
