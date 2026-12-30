import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { P } from '../public/perms.js';
import { imageSize } from '../server/files.js';
import { isPublicAddress, fetchableUrl, readPage, decodeText } from '../server/fetch.js';
import { linksIn } from '../server/previews.js';
import { startServer, signUp, makeSpace, pause } from './helpers.js';

let server;
before(async () => { server = await startServer(); });
after(() => server.close());

/** A PNG header that says how large the picture is, with filler after it. */
function png(width = 64, height = 32, fill = 1) {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(head);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(40, fill)]);
}

const say = async (client, roomId, body, extra = {}) => (await client.post(`/rooms/${roomId}/messages`, { body, ...extra })).body.message;
const history = async (client, roomId) => (await client.get(`/rooms/${roomId}/messages`)).body.messages;
const one = async (client, roomId, id) => (await history(client, roomId)).find((message) => message.id === id);
const spaceOf = async (client, spaceId) => (await client.get(`/spaces/${spaceId}`)).body.space;
const ofType = (type, extra = () => true) => (event) => event.type === type && extra(event);
const picture = async (client, bytes = png()) => (await client.upload(bytes, { name: 'emoji.png', type: 'image/png' })).body.file.token;
const addEmoji = async (client, spaceId, name, bytes) => client.post(`/spaces/${spaceId}/emoji`, { name, file: await picture(client, bytes) });
const reactWith = (client, messageId, key) => client.put(`/messages/${messageId}/reactions/${encodeURIComponent(key)}`);

async function until(check, what, timeout = 3000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await pause(15);
  }
}

describe('custom emoji', () => {
  test('a space keeps its own emoji, added by people who may manage them', async () => {
    const owner = await signUp(server);
    const helper = await signUp(server);
    const member = await signUp(server);
    const stranger = await signUp(server);
    const space = await makeSpace(owner, [helper, member]);
    const watching = await member.connect();

    // Managing emoji is a permission of its own.
    assert.equal((await addEmoji(member, space.id, 'tide')).status, 403);
    const role = (await owner.post(`/spaces/${space.id}/roles`, { name: 'Painters', permissions: P.MANAGE_EMOJI })).body.role;
    await owner.put(`/spaces/${space.id}/members/${helper.user.id}/roles`, { roles: [role.id] });

    const made = await addEmoji(helper, space.id, ':Tide:');
    assert.equal(made.status, 201);
    const tide = made.body.emoji;
    assert.deepEqual({ ...tide, id: 0, file: '' }, { id: 0, spaceId: space.id, name: 'tide', file: '', createdBy: helper.user.id });
    assert.equal((await watching.waitFor(ofType('emoji.new'))).emoji.id, tide.id);
    assert.deepEqual((await spaceOf(member, space.id)).emoji, [tide]);
    assert.deepEqual((await member.get(`/spaces/${space.id}/emoji`)).body, { emoji: [tide], limit: 500 });
    assert.equal((await stranger.get(`/spaces/${space.id}/emoji`)).status, 404);
    assert.equal((await member.download(tide.file)).status, 200);

    // What is refused.
    assert.equal((await addEmoji(helper, space.id, 'tide')).body.error.code, 'emoji_name_taken');
    for (const name of ['1up', 'a', 'two words', 'x'.repeat(33), 7]) {
      assert.equal((await addEmoji(helper, space.id, name)).body.error.code, 'invalid_emoji_name', String(name));
    }
    const text = (await helper.upload(Buffer.from('not a picture'), { name: 'a.txt' })).body.file.token;
    assert.equal((await helper.post(`/spaces/${space.id}/emoji`, { name: 'text', file: text })).body.error.code, 'invalid_file');
    assert.equal((await helper.post(`/spaces/${space.id}/emoji`, { name: 'theirs', file: await picture(owner) })).body.error.code, 'invalid_file');
    assert.equal((await helper.post(`/spaces/${space.id}/emoji`, { name: 'again', file: tide.file })).body.error.code, 'invalid_file', 'one picture, one emoji');
    assert.equal((await helper.post(`/spaces/${space.id}/emoji`, { name: 'nothing' })).body.error.code, 'invalid_file');
    const heavy = await addEmoji(helper, space.id, 'heavy', Buffer.concat([png(), Buffer.alloc(600 * 1024, 1)]));
    assert.deepEqual([heavy.status, heavy.body.error.code], [413, 'file_too_large']);

    // An emoji's picture is not free for anything else, and is not cleared out as unused.
    assert.equal((await helper.patch('/me', { avatar: tide.file })).body.error.code, 'invalid_file');
    assert.equal((await helper.post(`/rooms/${space.rooms[0].id}/messages`, { files: [tide.file] })).body.error.code, 'invalid_file');
    server.app.sweepFiles(0);
    assert.equal((await member.download(tide.file)).status, 200);

    // Renaming.
    assert.equal((await member.patch(`/emoji/${tide.id}`, { name: 'ebb' })).status, 403);
    assert.equal((await stranger.patch(`/emoji/${tide.id}`, { name: 'ebb' })).status, 404);
    const second = (await addEmoji(helper, space.id, 'flow')).body.emoji;
    assert.equal((await helper.patch(`/emoji/${second.id}`, { name: 'tide' })).body.error.code, 'emoji_name_taken');
    assert.equal((await helper.patch(`/emoji/${tide.id}`, { name: 'ebb' })).body.emoji.name, 'ebb');
    assert.equal((await watching.waitFor(ofType('emoji.update'))).emoji.name, 'ebb');
    assert.deepEqual((await spaceOf(member, space.id)).emoji.map((emoji) => emoji.name), ['ebb', 'flow']);

    const actions = (await owner.get(`/spaces/${space.id}/audit`)).body.entries.map((entry) => entry.action);
    for (const action of ['emoji.create', 'emoji.update']) assert.ok(actions.includes(action), action);
  });

  test('the operator sets how many a space may have', async () => {
    const small = await startServer({ maxEmoji: 1 });
    try {
      const owner = await signUp(small);
      const space = await makeSpace(owner);
      assert.equal((await addEmoji(owner, space.id, 'one')).status, 201);
      assert.equal((await addEmoji(owner, space.id, 'two')).body.error.code, 'too_many_emoji');
      assert.equal((await owner.get('/me')).body.limits.emojiPerSpace, 1);
    } finally {
      await small.close();
    }
  });

  test('written in a message, from this space or from another of yours', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const here = await makeSpace(owner, [member], 'Here');
    const there = await makeSpace(owner, [], 'There');
    const roomId = here.rooms[0].id;
    const wave = (await addEmoji(owner, here.id, 'wave')).body.emoji;
    const otherWave = (await addEmoji(owner, there.id, 'wave')).body.emoji;
    const boat = (await addEmoji(owner, there.id, 'boat')).body.emoji;
    assert.notEqual(wave.file, otherWave.file);

    // The room's own space wins a shared name; another space of the writer's supplies the rest.
    const message = await say(owner, roomId, 'Out at 12:30:45 :wave: :boat: :nope: :Wave:');
    assert.deepEqual(message.emoji, { wave: { id: wave.id, file: wave.file }, boat: { id: boat.id, file: boat.file } });
    assert.equal((await member.download(boat.file)).status, 200, 'readers can see an emoji from a space they are not in');
    // Someone who is not in that space cannot borrow from it.
    assert.deepEqual((await say(member, roomId, ':boat: :wave:')).emoji, { wave: { id: wave.id, file: wave.file } });
    // In a direct conversation, any of the writer's spaces.
    const dm = (await owner.post('/dms', { userId: member.user.id })).body.dm;
    assert.deepEqual(Object.keys((await say(owner, dm.roomId, ':boat:')).emoji), ['boat']);

    // Editing brings the list in line with the text.
    assert.deepEqual((await owner.patch(`/messages/${message.id}`, { body: 'just :boat:' })).body.message.emoji, { boat: { id: boat.id, file: boat.file } });
    assert.deepEqual((await owner.patch(`/messages/${message.id}`, { body: ':wave: :boat:' })).body.message.emoji,
      { wave: { id: wave.id, file: wave.file }, boat: { id: boat.id, file: boat.file } });

    // A renamed emoji still shows where it was written under its old name.
    await owner.patch(`/emoji/${wave.id}`, { name: 'hello' });
    assert.deepEqual(Object.keys((await one(member, roomId, message.id)).emoji).sort(), ['boat', 'wave']);
    // The freed name now reaches the other space's emoji, for someone who is in that space.
    assert.deepEqual((await say(owner, roomId, ':hello: :wave:')).emoji, { hello: { id: wave.id, file: wave.file }, wave: { id: otherWave.id, file: otherWave.file } });
    assert.deepEqual(Object.keys((await say(member, roomId, ':hello: :wave:')).emoji), ['hello']);

    // Deleting it: people in rooms that showed it are told, the picture is gone, the text stays.
    const watching = await member.connect();
    assert.equal((await member.del(`/emoji/${boat.id}`)).status, 404, 'not in that space');
    assert.equal((await owner.del(`/emoji/${boat.id}`)).status, 200);
    assert.deepEqual({ ...(await watching.waitFor(ofType('emoji.delete'))) }, { type: 'emoji.delete', spaceId: there.id, id: boat.id });
    const after = await one(member, roomId, message.id);
    assert.equal(after.body, ':wave: :boat:');
    assert.deepEqual(Object.keys(after.emoji), ['wave']);
    assert.equal((await member.download(boat.file)).status, 404);
  });

  test('as a reaction', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const here = await makeSpace(owner, [member], 'Here');
    const there = await makeSpace(owner, [], 'There');
    const roomId = here.rooms[0].id;
    const local = (await addEmoji(owner, here.id, 'local')).body.emoji;
    const far = (await addEmoji(owner, there.id, 'far')).body.emoji;
    const message = await say(owner, roomId, 'react to me');

    assert.deepEqual((await reactWith(member, message.id, `:${local.id}`)).body.reactions,
      [{ emoji: `:${local.id}`, name: 'local', file: local.file, userIds: [member.user.id] }]);
    // An emoji from a space you are not in: you cannot bring it, but you can join in once it is there.
    assert.equal((await reactWith(member, message.id, `:${far.id}`)).status, 404);
    assert.equal((await reactWith(owner, message.id, `:${far.id}`)).status, 200);
    assert.deepEqual((await reactWith(member, message.id, `:${far.id}`)).body.reactions[1].userIds, [owner.user.id, member.user.id]);
    await reactWith(member, message.id, '👍');

    assert.equal((await reactWith(member, message.id, ':999999')).status, 404);
    for (const key of [':local:', 'local', ':0', ':-1']) assert.equal((await reactWith(member, message.id, key)).body.error.code, 'invalid_emoji', key);

    assert.equal((await member.del(`/messages/${message.id}/reactions/${encodeURIComponent(`:${far.id}`)}`)).body.reactions[1].userIds.length, 1);
    // Reactions made with an emoji go when it does.
    await owner.del(`/emoji/${far.id}`);
    assert.deepEqual((await one(member, roomId, message.id)).reactions.map((reaction) => reaction.emoji), [`:${local.id}`, '👍']);
  });
});

describe('polls', () => {
  test('ask, vote, change your mind, withdraw, close', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const stranger = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const watching = await owner.connect();

    const asked = await member.post(`/rooms/${roomId}/messages`, { poll: { question: '  Where  to? ', options: ['North', 'South', 'Stay in'] } });
    assert.equal(asked.status, 201);
    const message = asked.body.message;
    const [north, south, stay] = message.poll.options.map((option) => option.id);
    assert.equal(message.body, '');
    assert.deepEqual(message.poll, {
      question: 'Where to?', multiple: false, closesAt: null, closedAt: null, closed: false,
      options: [{ id: north, label: 'North', userIds: [] }, { id: south, label: 'South', userIds: [] }, { id: stay, label: 'Stay in', userIds: [] }],
    });
    assert.equal((await watching.waitFor(ofType('message.new', (event) => event.message.id === message.id))).message.poll.question, 'Where to?');

    const ask = (poll) => member.post(`/rooms/${roomId}/messages`, { poll });
    for (const poll of [
      'yes', [], { question: 'One?', options: ['Only'] }, { question: 'Many?', options: Array.from({ length: 11 }, (_, i) => `n${i}`) },
      { question: 'Same?', options: ['Yes', 'yes'] }, { question: '', options: ['a', 'b'] }, { question: 'Blank?', options: ['a', ' '] },
      { question: 'Soon?', options: ['a', 'b'], closesIn: 30 }, { question: 'Odd?', options: ['a', 'b'], multiple: 'yes' },
      { question: 'q'.repeat(301), options: ['a', 'b'] },
    ]) assert.equal((await ask(poll)).body.error.code, 'invalid_poll', JSON.stringify(poll).slice(0, 40));

    const vote = (client, options, id = message.id) => client.put(`/messages/${id}/poll/votes`, { options });
    const votes = (res) => res.body.poll.options.map((option) => option.userIds);
    assert.deepEqual(votes(await vote(owner, [north])), [[owner.user.id], [], []]);
    assert.deepEqual(votes(await vote(member, [north])), [[owner.user.id, member.user.id], [], []]);
    const told = await watching.waitFor(ofType('poll.update', (event) => event.poll.options[0].userIds.length === 2));
    assert.deepEqual([told.roomId, told.messageId], [roomId, message.id]);
    // One answer each; choosing another moves the vote; an empty list withdraws it.
    assert.equal((await vote(member, [north, south])).body.error.code, 'invalid_vote');
    assert.deepEqual(votes(await vote(member, [south])), [[owner.user.id], [member.user.id], []]);
    assert.deepEqual(votes(await vote(member, [])), [[owner.user.id], [], []]);
    assert.deepEqual(votes(await vote(member, [stay, stay])), [[owner.user.id], [], [member.user.id]]);
    for (const options of [[999999], 'north', [0], [1.5], Array(11).fill(north)]) {
      assert.equal((await vote(member, options)).body.error.code, 'invalid_vote', JSON.stringify(options));
    }
    assert.equal((await vote(stranger, [north])).status, 404);
    const plain = await say(owner, roomId, 'no poll here');
    assert.equal((await vote(member, [north], plain.id)).status, 404);

    // A poll is found by its question, travels with an export, and its text can stay empty.
    const found = (await member.get(`/search?q=${encodeURIComponent('where to')}&room=${roomId}`)).body.messages;
    assert.deepEqual(found.map((item) => item.id), [message.id]);
    const exported = await (await fetch(`${server.base}/api/rooms/${roomId}/export`, { headers: { Cookie: member.cookie } })).text();
    assert.match(exported, /Poll: Where to\?\n- North \(1\)\n- South \(0\)\n- Stay in \(1\)\n/);
    assert.equal((await member.patch(`/messages/${message.id}`, { body: '' })).status, 200);
    assert.equal((await member.patch(`/messages/${plain.id}`, { body: '' })).status, 403);

    // Someone who is timed out reads but does not vote.
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 60 });
    assert.equal((await vote(member, [north])).body.error.code, 'timed_out');
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 0 });

    // Whoever asked, or someone who manages messages, closes it. It stays closed.
    const theirs = (await owner.post(`/rooms/${roomId}/messages`, { poll: { question: 'Mine?', options: ['a', 'b'] } })).body.message;
    assert.equal((await member.post(`/messages/${theirs.id}/poll/close`)).status, 403);
    assert.equal((await stranger.post(`/messages/${message.id}/poll/close`)).status, 404);
    assert.equal((await member.post(`/messages/${plain.id}/poll/close`)).status, 404);
    const closed = (await owner.post(`/messages/${message.id}/poll/close`)).body.poll;
    assert.equal(closed.closed, true);
    assert.equal(typeof closed.closedAt, 'number');
    assert.equal((await owner.post(`/messages/${message.id}/poll/close`)).body.poll.closedAt, closed.closedAt);
    assert.equal((await vote(member, [north])).body.error.code, 'poll_closed');
    assert.deepEqual((await one(member, roomId, message.id)).poll.options.map((option) => option.userIds.length), [1, 0, 1]);
    assert.ok((await owner.get(`/spaces/${space.id}/audit`)).body.entries.some((entry) => entry.action === 'poll.close'));
  });

  test('more than one answer, read-only rooms, and a poll that runs out', async (t) => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    // Only the owner posts here; everyone can still vote.
    await owner.put(`/rooms/${roomId}/overrides`, { overrides: [{ roleId: 0, allow: 0, deny: P.SEND }] });
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { poll: { question: 'May I?', options: ['a', 'b'] } })).status, 403);

    const before = Date.now();
    const message = (await owner.post(`/rooms/${roomId}/messages`, {
      body: 'Pick your days', poll: { question: 'Which days?', options: ['Sat', 'Sun', 'Mon'], multiple: true, closesIn: 3600 },
    })).body.message;
    assert.equal(message.body, 'Pick your days');
    assert.equal(message.poll.multiple, true);
    assert.ok(message.poll.closesAt >= before + 3_600_000 && message.poll.closesAt <= Date.now() + 3_600_000);
    const [sat, sun, mon] = message.poll.options.map((option) => option.id);
    const vote = (options) => member.put(`/messages/${message.id}/poll/votes`, { options });
    assert.deepEqual((await vote([sat, mon])).body.poll.options.map((option) => option.userIds.length), [1, 0, 1]);
    assert.deepEqual((await vote([sun])).body.poll.options.map((option) => option.userIds.length), [0, 1, 0]);

    // An hour and a minute later it has closed by itself.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      t.mock.timers.tick(3_660_000);
      assert.equal((await vote([sat])).body.error.code, 'poll_closed');
      assert.equal((await one(member, roomId, message.id)).poll.closed, true);
    } finally {
      t.mock.timers.reset();
    }
  });
});

describe('link previews', () => {
  let site;
  let base;
  let live;
  const hits = new Map();
  const PIC = png(64, 32, 9);
  const pages = {
    '/article': () => `<!doctype html><html><head><meta charset="utf-8"><title>Fallback</title>
      <meta property="og:title" content="Tides &amp; times &#8212; a guide">
      <meta property='og:description' content='When   the water
        comes in.'>
      <META PROPERTY="og:site_name" CONTENT="Harbour Post">
      <meta property="og:image" content="/pic.png"></head><body>hello</body></html>`,
    '/plain': () => '<html><head><title>  Only a title </title></head></html>',
    '/empty': () => '<html><head></head><body>nothing to say</body></html>',
    '/badpic': () => '<html><head><title>Odd picture</title><meta property="og:image" content="/text"></head></html>',
    '/long': () => `<html><head><title>Long page</title></head><body>${'x'.repeat(900 * 1024)}</body></html>`,
    '/guarded': () => '<html><head><title>Should never be read</title></head></html>',
  };

  before(async () => {
    site = http.createServer((req, res) => {
      const path = req.url.split('?')[0];
      hits.set(path, (hits.get(path) ?? 0) + 1);
      if (path === '/pic.png') res.writeHead(200, { 'Content-Type': 'image/png' }).end(PIC);
      else if (path === '/text') res.writeHead(200, { 'Content-Type': 'text/plain' }).end('just text');
      else if (path === '/moved') res.writeHead(302, { Location: '/article' }).end();
      else if (path === '/loop') res.writeHead(302, { Location: '/loop' }).end();
      else if (pages[path]) res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages[path]());
      else res.writeHead(404).end();
    });
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    base = `http://127.0.0.1:${site.address().port}`;
    live = await startServer({ linkPreviews: true, previewsUnsafeLocal: true });
  });
  after(async () => {
    await live.close();
    site.closeAllConnections();
    site.close();
  });

  const count = (path) => hits.get(path) ?? 0;
  const previewed = (socket, id, n = 1) => socket.waitFor(ofType('message.edit', (event) => event.message.id === id && event.message.previews.length === n));

  test('a link gets a title, a description and a picture kept on this server', async () => {
    const owner = await signUp(live);
    const member = await signUp(live);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const watching = await member.connect();

    const message = await say(owner, roomId, `Read ${base}/article. Not \`${base}/plain\` or ||${base}/plain||`);
    assert.deepEqual(message.previews, []);
    const [preview] = (await previewed(watching, message.id)).message.previews;
    assert.deepEqual({ ...preview, image: null }, {
      url: `${base}/article`, title: 'Tides & times \u2014 a guide', description: 'When the water comes in.', site: 'Harbour Post', image: null,
    });
    assert.deepEqual({ width: preview.image.width, height: preview.image.height }, { width: 64, height: 32 });
    assert.deepEqual((await member.download(preview.image.token)).bytes, PIC);
    assert.equal(count('/plain'), 0, 'a link in code or hidden text is not read');

    // The stored picture is not free for anything else, and is not cleared out as unused.
    assert.equal((await owner.patch('/me', { avatar: preview.image.token })).body.error.code, 'invalid_file');
    assert.equal((await owner.post(`/rooms/${roomId}/messages`, { files: [preview.image.token] })).body.error.code, 'invalid_file');
    live.app.sweepFiles(0);
    assert.equal((await member.download(preview.image.token)).status, 200);

    // A redirect is followed; a page is read once and remembered; three links at most.
    const several = await say(owner, roomId, `${base}/moved ${base}/article ${base}/plain ${base}/long`);
    const shown = (await previewed(watching, several.id, 3)).message.previews;
    assert.deepEqual(shown.map((item) => [item.url, item.title, item.site]), [
      [`${base}/moved`, 'Tides & times \u2014 a guide', 'Harbour Post'],
      [`${base}/article`, 'Tides & times \u2014 a guide', 'Harbour Post'],
      [`${base}/plain`, 'Only a title', '127.0.0.1'],
    ]);
    assert.equal(shown[2].image, null);
    assert.equal(count('/long'), 0);
    assert.equal(count('/article'), 2, 'once for itself and once through the redirect');
    assert.equal((await previewed(watching, (await say(owner, roomId, `${base}/long`)).id)).message.previews[0].title, 'Long page');

    // Nothing useful, not a page, a redirect that never ends, a picture that is not one.
    const dull = await say(owner, roomId, `${base}/empty ${base}/text ${base}/loop`);
    const odd = await say(owner, roomId, `${base}/badpic`);
    assert.deepEqual((await previewed(watching, odd.id)).message.previews, [{ url: `${base}/badpic`, title: 'Odd picture', description: '', site: '127.0.0.1', image: null }]);
    await until(() => count('/empty') >= 1 && count('/text') >= 2 && count('/loop') >= 4, 'the dull pages to be tried');
    await pause(60);
    assert.deepEqual((await one(member, roomId, dull.id)).previews, []);

    // Editing a link out removes its preview and the stored picture at once.
    const edited = (await owner.patch(`/messages/${message.id}`, { body: 'Never mind' })).body.message;
    assert.deepEqual(edited.previews, []);
    assert.equal((await member.download(preview.image.token)).status, 404);
    // Editing one in fetches it.
    await owner.patch(`/messages/${message.id}`, { body: `Again: ${base}/article` });
    const again = (await previewed(watching, message.id)).message.previews[0];

    // Removing previews is for the author or someone who manages messages, and it sticks.
    assert.equal((await member.del(`/messages/${message.id}/previews`)).status, 403);
    assert.deepEqual((await owner.del(`/messages/${message.id}/previews`)).body.message.previews, []);
    assert.equal((await member.download(again.image.token)).status, 404);
    assert.deepEqual((await owner.patch(`/messages/${message.id}`, { body: `Once more: ${base}/article ${base}/plain` })).body.message.previews, []);
    await pause(80);
    assert.deepEqual((await one(member, roomId, message.id)).previews, []);

    // Deleting a message deletes its preview pictures.
    const last = await say(member, roomId, `${base}/article`);
    const kept = (await previewed(watching, last.id)).message.previews[0].image.token;
    await member.del(`/messages/${last.id}`);
    assert.equal((await owner.download(kept)).status, 404);
  });

  test('the server does not fetch from its own machine or network', async () => {
    const guarded = await startServer({ linkPreviews: true });
    try {
      const owner = await signUp(guarded);
      const space = await makeSpace(owner);
      const message = await say(owner, space.rooms[0].id, `${base}/guarded http://localhost:${site.address().port}/guarded http://[::1]/guarded`);
      await pause(250);
      assert.equal(count('/guarded'), 0);
      assert.deepEqual((await one(owner, space.rooms[0].id, message.id)).previews, []);
    } finally {
      await guarded.close();
    }
  });

  test('turned off, nothing is fetched', async () => {
    const owner = await signUp(server);
    const space = await makeSpace(owner);
    const before = count('/article');
    const message = await say(owner, space.rooms[0].id, `${base}/article`);
    await pause(100);
    assert.equal(count('/article'), before);
    assert.deepEqual((await one(owner, space.rooms[0].id, message.id)).previews, []);
  });

  test('which addresses count as the public internet', () => {
    for (const address of [
      '127.0.0.1', '127.8.9.10', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '192.0.2.1', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '255.255.255.255', '240.0.0.1',
      '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
      '2001:db8::1', '2002:7f00:1::1', '2001::1', '64:ff9b::7f00:1', 'fe80::1%lo0', 'localhost', '', 'not an address', '1.2.3',
    ]) assert.equal(isPublicAddress(address), false, address);
    for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.0.1', '172.32.0.1', '192.167.1.1', '100.63.0.1', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4001::1']) {
      assert.equal(isPublicAddress(address), true, address);
    }
  });

  test('which links may be fetched at all', () => {
    assert.equal(fetchableUrl('https://example.org/a?b=1#frag').href, 'https://example.org/a?b=1');
    assert.equal(fetchableUrl('/next', new URL('https://example.org/a')).href, 'https://example.org/next');
    // Odd spellings of an address are read the way a browser reads them, so the address check sees through them.
    assert.equal(fetchableUrl('http://2130706433/').hostname, '127.0.0.1');
    assert.equal(fetchableUrl('http://0x7f.1/').hostname, '127.0.0.1');
    for (const link of ['ftp://example.org/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@example.org/', 'https://example.org:8443/',
      'http://example.org:22/', 'not a link', `https://example.org/${'a'.repeat(2100)}`]) {
      assert.equal(fetchableUrl(link), null, link.slice(0, 40));
    }
    assert.equal(fetchableUrl('http://127.0.0.1:8080/x', undefined, true).port, '8080');
  });

  test('reading a page: what it says, and nothing it could do', () => {
    const at = new URL('https://www.example.org/post');
    assert.deepEqual(readPage('<title>Hello &lt;b&gt; &#x1F30A; &bogus; &#0; &#xD800;</title><meta name=description content=short>', at),
      { title: 'Hello <b> \u{1F30A} &bogus;', description: 'short', site: 'example.org', image: null, width: null, height: null });
    assert.deepEqual(readPage(`<meta name="twitter:title" content="T"><meta property="og:image" content="pic.jpg?a=1&amp;b=2">
      <meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:width" content="5">`, at),
    { title: 'T', description: '', site: 'example.org', image: 'pic.jpg?a=1&b=2', width: 1200, height: 630 });
    assert.equal(readPage('<meta property="og:title" content="\u202eevil\u200b  name\n here">', at).title, 'evil name here');
    assert.equal(readPage(`<title>${'long '.repeat(100)}</title>`, at).title.length, 200);
    assert.equal(readPage('<p>no head at all</p>', at), null);
    assert.equal(readPage('<title>never closed', at), null);
    // Hostile pages are read in a straight line: these would take minutes if scanning were quadratic.
    const started = Date.now();
    assert.equal(readPage('<meta '.repeat(80_000), at), null);
    assert.equal(readPage('<title '.repeat(80_000), at), null);
    assert.equal(readPage(`<meta ${'a="b" '.repeat(60_000)}>`, at), null);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.equal(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'iso-8859-1'), 'caf\u00e9');
    assert.equal(decodeText(Buffer.from('<meta charset="windows-1252">caf\u00e9', 'latin1'), null).slice(-4), 'caf\u00e9');
    assert.equal(decodeText(Buffer.from('caf\u00e9'), 'no-such-charset'), 'caf\u00e9');
  });

  test('which links in a message are previewed', () => {
    assert.deepEqual(linksIn('See https://a.example/x, then (https://b.example/y) and https://a.example/x.'), ['https://a.example/x', 'https://b.example/y']);
    assert.deepEqual(linksIn('`https://a.example` ```\nhttps://b.example\n``` ||https://c.example|| https://d.example'), ['https://d.example']);
    assert.deepEqual(linksIn('https://1.example https://2.example https://3.example https://4.example').length, 3);
    assert.deepEqual(linksIn('no links, ftp://x.example, or www.example.org'), []);
  });

  test('the size of a picture is read from its header', () => {
    assert.deepEqual(imageSize(png(640, 480)), { width: 640, height: 480 });
    const gif = Buffer.alloc(16);
    gif.write('GIF89a', 0, 'latin1');
    gif.writeUInt16LE(300, 6);
    gif.writeUInt16LE(200, 8);
    assert.deepEqual(imageSize(gif), { width: 300, height: 200 });
    // JPEG: start, an application segment to skip, then the frame header.
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x06, 1, 2, 3, 4]),
      Buffer.from([0xff, 0xc2, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x58, 3, 0, 0, 0, 0, 0, 0]),
    ]);
    assert.deepEqual(imageSize(jpeg), { width: 600, height: 400 });
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'latin1');
    webp.write('WEBPVP8X', 8, 'latin1');
    webp.writeUIntLE(1023, 24, 3);
    webp.writeUIntLE(767, 27, 3);
    assert.deepEqual(imageSize(webp), { width: 1024, height: 768 });
    assert.equal(imageSize(Buffer.from('not a picture at all')), null);
    assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff])), null);
    assert.equal(imageSize(png(0, 10)), null);
  });
});
