import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { P, ALL, DEFAULT_EVERYONE, spacePerms, roomPerms, rank } from '../public/perms.js';
import { startServer, signUp, makeSpace } from './helpers.js';

let server;
before(async () => { server = await startServer(); });
after(() => server.close());

const say = async (client, roomId, body, extra = {}) => (await client.post(`/rooms/${roomId}/messages`, { body, ...extra })).body.message;
const spaceOf = async (client, spaceId) => (await client.get(`/spaces/${spaceId}`)).body.space;
const ofType = (type, extra = () => true) => (event) => event.type === type && extra(event);
const makeRole = async (client, spaceId, body) => (await client.post(`/spaces/${spaceId}/roles`, body)).body.role;
const give = (client, spaceId, user, roles) => client.put(`/spaces/${spaceId}/members/${user.user.id}/roles`, { roles });

describe('permission arithmetic', () => {
  const space = { everyone: DEFAULT_EVERYONE, roles: [{ id: 1, permissions: P.PIN, position: 2 }, { id: 2, permissions: P.ADMIN, position: 1 }] };

  test('roles add to what everyone may do; owners, admins and administrators may do everything', () => {
    assert.equal(spacePerms({ role: 'member', roles: [] }, space), DEFAULT_EVERYONE);
    assert.equal(spacePerms({ role: 'member', roles: [1] }, space), DEFAULT_EVERYONE | P.PIN);
    assert.equal(spacePerms({ role: 'member', roles: [2] }, space), ALL);
    assert.equal(spacePerms({ role: 'admin', roles: [] }, space), ALL);
    assert.equal(spacePerms({ role: 'owner', roles: [] }, space), ALL);
  });

  test('a room takes away and grants; among roles an allow wins; unseen means nothing', () => {
    const plain = { role: 'member', roles: [] };
    const pinner = { role: 'member', roles: [1] };
    const hidden = [{ roleId: 0, allow: 0, deny: P.VIEW }, { roleId: 1, allow: P.VIEW, deny: 0 }];
    assert.equal(roomPerms(plain, space, hidden), 0);
    assert.equal(roomPerms(pinner, space, hidden), DEFAULT_EVERYONE | P.PIN);
    assert.equal(roomPerms({ role: 'member', roles: [2] }, space, hidden), ALL, 'a room cannot shut an administrator out');
    const readOnly = [{ roleId: 0, allow: 0, deny: P.SEND }];
    assert.equal(roomPerms(plain, space, readOnly) & P.SEND, 0);
    assert.equal(roomPerms(plain, space, readOnly) & P.VIEW, P.VIEW);
  });

  test('rank is the highest role held', () => {
    assert.equal(rank({ role: 'member', roles: [] }, space), 0);
    assert.equal(rank({ role: 'member', roles: [1, 2] }, space), 2);
    assert.ok(rank({ role: 'owner', roles: [] }, space) > rank({ role: 'admin', roles: [] }, space));
  });
});

describe('roles', () => {
  test('a role grants exactly what it says, and no more', async () => {
    const owner = await signUp(server);
    const helper = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [helper, member]);
    const roomId = space.rooms[0].id;

    const summary = await spaceOf(member, space.id);
    assert.equal(summary.everyone, DEFAULT_EVERYONE);
    assert.equal(summary.permissions, DEFAULT_EVERYONE);
    assert.deepEqual(summary.roles, []);

    // Members cannot make roles.
    assert.equal((await member.post(`/spaces/${space.id}/roles`, { name: 'Sneaky', permissions: P.ADMIN })).status, 403);

    const role = await makeRole(owner, space.id, { name: 'Helper', color: '#2f9e73', permissions: P.PIN | P.MANAGE_MESSAGES | P.TIMEOUT, hoist: true });
    assert.deepEqual(role, { id: role.id, name: 'Helper', color: '#2f9e73', permissions: P.PIN | P.MANAGE_MESSAGES | P.TIMEOUT, position: 1, hoist: true });
    const given = await give(owner, space.id, helper, [role.id]);
    assert.deepEqual(given.body.member.roles, [role.id]);
    assert.equal((await spaceOf(helper, space.id)).permissions, DEFAULT_EVERYONE | role.permissions);
    assert.deepEqual((await spaceOf(helper, space.id)).myRoles, [role.id]);

    // What the role grants works...
    const message = await say(member, roomId, 'pin me');
    assert.equal((await helper.put(`/messages/${message.id}/pin`)).status, 200);
    assert.equal((await member.put(`/messages/${message.id}/pin`)).status, 403);
    assert.equal((await helper.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 60 })).status, 200);
    assert.equal((await helper.del(`/messages/${message.id}`)).status, 200);
    // ...and what it does not grant still fails.
    assert.equal((await helper.del(`/spaces/${space.id}/members/${member.user.id}`)).status, 403);
    assert.equal((await helper.put(`/spaces/${space.id}/bans/${member.user.id}`)).status, 403);
    assert.equal((await helper.post(`/spaces/${space.id}/rooms`, { name: 'nope' })).status, 403);
    assert.equal((await helper.get(`/spaces/${space.id}/audit`)).status, 403);
    assert.equal((await helper.patch(`/spaces/${space.id}`, { name: 'Mine now' })).status, 403);
    // Nobody acts on someone who stands at or above them.
    assert.equal((await helper.put(`/spaces/${space.id}/members/${owner.user.id}/timeout`, { seconds: 60 })).status, 403);

    // Taking the role away takes the powers away.
    await give(owner, space.id, helper, []);
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 0 });
    const again = await say(member, roomId, 'pin me too');
    assert.equal((await helper.put(`/messages/${again.id}/pin`)).status, 403);

    // The audit log says what happened, in names.
    const actions = (await owner.get(`/spaces/${space.id}/audit`)).body.entries.map((entry) => entry.action);
    for (const action of ['role.create', 'member.roles']) assert.ok(actions.includes(action), action);

    // Bad input.
    assert.equal((await owner.post(`/spaces/${space.id}/roles`, { name: '' })).status, 400);
    assert.equal((await owner.post(`/spaces/${space.id}/roles`, { name: 'x', permissions: ALL + 1 })).status, 400);
    assert.equal((await give(owner, space.id, helper, [999999])).status, 400);
    assert.equal((await give(owner, space.id, helper, [role.id, role.id])).status, 400);
  });

  test('role managers work only below themselves and cannot hand out what they lack', async () => {
    const owner = await signUp(server);
    const steward = await signUp(server);
    const member = await signUp(server);
    const stranger = await signUp(server);
    const space = await makeSpace(owner, [steward, member]);

    const low = await makeRole(owner, space.id, { name: 'Low' });
    const stewards = await makeRole(owner, space.id, { name: 'Stewards', permissions: P.MANAGE_ROLES | P.KICK });
    const high = await makeRole(owner, space.id, { name: 'High', permissions: P.BAN });
    // Newest is lowest; put them in the order High, Stewards, Low.
    assert.equal((await owner.put(`/spaces/${space.id}/roles/order`, { roles: [high.id, stewards.id, low.id] })).status, 200);
    const order = (await spaceOf(owner, space.id)).roles.map((role) => [role.name, role.position]);
    assert.deepEqual(order, [['High', 3], ['Stewards', 2], ['Low', 1]]);
    await give(owner, space.id, steward, [stewards.id]);

    // Below: yes.
    assert.equal((await give(steward, space.id, member, [low.id])).status, 200);
    assert.equal((await steward.patch(`/roles/${low.id}`, { name: 'Lower', permissions: P.KICK })).status, 200);
    // Their own role, a higher one, or a permission they do not hold: no.
    assert.equal((await give(steward, space.id, member, [low.id, stewards.id])).status, 403);
    assert.equal((await give(steward, space.id, member, [low.id, high.id])).status, 403);
    assert.equal((await steward.patch(`/roles/${stewards.id}`, { permissions: ALL })).status, 403);
    assert.equal((await steward.patch(`/roles/${high.id}`, { name: 'Mine' })).status, 403);
    assert.equal((await steward.patch(`/roles/${low.id}`, { permissions: P.KICK | P.BAN })).status, 403);
    assert.equal((await steward.post(`/spaces/${space.id}/roles`, { name: 'Boss', permissions: P.ADMIN })).status, 403);
    assert.equal((await steward.put(`/spaces/${space.id}/roles/order`, { roles: [stewards.id, high.id, low.id] })).status, 403);
    assert.equal((await steward.put(`/spaces/${space.id}/everyone`, { permissions: DEFAULT_EVERYONE | P.BAN })).status, 403);
    assert.equal((await steward.del(`/roles/${high.id}`)).status, 403);
    // A new role of theirs lands below them.
    const fresh = await makeRole(steward, space.id, { name: 'Fresh', permissions: P.KICK });
    assert.equal(fresh.position, 1);

    // Kicking follows rank too: a steward cannot remove someone holding High.
    await give(owner, space.id, member, [high.id]);
    assert.equal((await steward.del(`/spaces/${space.id}/members/${member.user.id}`)).status, 403);
    await give(owner, space.id, member, []);
    assert.equal((await steward.del(`/spaces/${space.id}/members/${member.user.id}`)).status, 200);

    // What everyone may do can change, but never to administrator.
    assert.equal((await owner.put(`/spaces/${space.id}/everyone`, { permissions: ALL })).status, 400);
    assert.equal((await owner.put(`/spaces/${space.id}/everyone`, { permissions: DEFAULT_EVERYONE | P.PIN })).status, 200);
    assert.equal((await spaceOf(steward, space.id)).everyone, DEFAULT_EVERYONE | P.PIN);

    // Deleting a role closes the gap and takes it from everyone who held it.
    assert.equal((await owner.del(`/roles/${stewards.id}`)).status, 200);
    assert.deepEqual((await spaceOf(owner, space.id)).roles.map((role) => role.position), [3, 2, 1]);
    assert.equal((await steward.post(`/spaces/${space.id}/roles`, { name: 'After' })).status, 403);

    // Roles of a space you are not in do not exist for you.
    assert.equal((await stranger.patch(`/roles/${high.id}`, { name: 'x' })).status, 404);
    assert.equal((await stranger.post(`/spaces/${space.id}/roles`, { name: 'x' })).status, 404);
  });

  test('taking away a permission from everyone holds in every route', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const message = await say(owner, roomId, 'hello');

    await owner.put(`/spaces/${space.id}/everyone`, { permissions: P.VIEW });
    assert.equal((await member.post(`/rooms/${roomId}/messages`, { body: 'x' })).status, 403);
    assert.equal((await member.put(`/messages/${message.id}/reactions/${encodeURIComponent('👍')}`)).status, 403);
    assert.equal((await member.post(`/messages/${message.id}/thread`)).status, 403);
    assert.equal((await member.post(`/spaces/${space.id}/invites`)).status, 403);
    assert.equal((await member.get(`/rooms/${roomId}/messages`)).status, 200);

    // @everyone needs its own permission.
    await owner.put(`/spaces/${space.id}/everyone`, { permissions: DEFAULT_EVERYONE });
    assert.equal((await say(member, roomId, '@everyone look')).mentionsAll, false);
    await owner.put(`/spaces/${space.id}/everyone`, { permissions: DEFAULT_EVERYONE | P.MENTION_ALL });
    assert.equal((await say(member, roomId, '@everyone look')).mentionsAll, true);
  });
});

describe('room permissions', () => {
  test('a hidden room does not exist for people who cannot see it', async () => {
    const owner = await signUp(server);
    const insider = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner, [insider, outsider]);
    const role = await makeRole(owner, space.id, { name: 'Crew' });
    await give(owner, space.id, insider, [role.id]);
    const room = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'crew-only' })).body.room;
    const secret = await say(owner, room.id, 'the launch is at dawn');

    const outsiderWs = await outsider.connect();
    const insiderWs = await insider.connect();
    const put = await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.VIEW }, { roleId: role.id, allow: P.VIEW }] });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body.overrides, [{ roleId: 0, allow: 0, deny: P.VIEW }, { roleId: role.id, allow: P.VIEW, deny: 0 }]);
    await outsiderWs.waitFor(ofType('space.refresh', (event) => event.spaceId === space.id));

    // Gone from the list, the history, search, pins, reactions and the read marker.
    assert.ok(!(await spaceOf(outsider, space.id)).rooms.some((item) => item.id === room.id));
    assert.ok((await spaceOf(insider, space.id)).rooms.some((item) => item.id === room.id));
    assert.equal((await outsider.get(`/rooms/${room.id}/messages`)).status, 404);
    assert.equal((await outsider.post(`/rooms/${room.id}/messages`, { body: 'x' })).status, 404);
    assert.equal((await outsider.get(`/rooms/${room.id}/pins`)).status, 404);
    assert.equal((await outsider.put(`/messages/${secret.id}/reactions/${encodeURIComponent('👍')}`)).status, 404);
    assert.equal((await outsider.post(`/rooms/${room.id}/read`, { lastReadId: secret.id })).status, 404);
    assert.equal((await outsider.get(`/search?q=dawn&room=${room.id}`)).status, 404);
    assert.deepEqual((await outsider.get(`/search?q=dawn&space=${space.id}`)).body.messages, []);
    assert.deepEqual((await outsider.get('/search?q=dawn')).body.messages, []);
    assert.equal((await insider.get(`/search?q=dawn&space=${space.id}`)).body.messages.length, 1);

    // New messages reach the people who can see the room, and nobody else.
    const spoken = await say(owner, room.id, `hello @${outsider.user.username} and @${insider.user.username}`);
    assert.deepEqual(spoken.mentions, [insider.user.id], 'someone who cannot see the room is not called on');
    await insiderWs.waitFor(ofType('message.new', (event) => event.message.id === spoken.id));
    await say(owner, space.rooms[0].id, 'marker');
    const seen = [];
    await outsiderWs.waitFor((event) => {
      seen.push(event);
      return event.type === 'message.new' && event.message.body === 'marker';
    });
    assert.ok(!seen.some((event) => event.type === 'message.new' && event.message.roomId === room.id));

    // Members cannot set room permissions, and the rules are checked.
    assert.equal((await insider.put(`/rooms/${room.id}/overrides`, { overrides: [] })).status, 403);
    assert.equal((await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, allow: P.VIEW, deny: P.VIEW }] })).status, 400);
    assert.equal((await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 424242, deny: P.VIEW }] })).status, 400);
    // Permissions that belong to the whole space are dropped from a room's rules.
    const trimmed = await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: role.id, allow: P.VIEW | P.BAN }] });
    assert.deepEqual(trimmed.body.overrides, [{ roleId: role.id, allow: P.VIEW, deny: 0 }]);

    // Opening the room again brings it back.
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [] });
    assert.equal((await outsider.get(`/rooms/${room.id}/messages`)).status, 200);
    outsiderWs.close();
    insiderWs.close();
  });

  test('a read-only room: everyone reads, one role writes', async () => {
    const owner = await signUp(server);
    const writer = await signUp(server);
    const reader = await signUp(server);
    const space = await makeSpace(owner, [writer, reader]);
    const role = await makeRole(owner, space.id, { name: 'Writers' });
    await give(owner, space.id, writer, [role.id]);
    const room = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'news' })).body.room;
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.SEND | P.THREADS }, { roleId: role.id, allow: P.SEND }] });

    assert.equal((await reader.post(`/rooms/${room.id}/messages`, { body: 'x' })).status, 403);
    assert.equal((await writer.post(`/rooms/${room.id}/messages`, { body: 'news!' })).status, 201);
    assert.equal((await reader.get(`/rooms/${room.id}/messages`)).body.messages.length, 1);
    // Deleting the role deletes its rules with it.
    await owner.del(`/roles/${role.id}`);
    assert.deepEqual((await spaceOf(owner, space.id)).rooms.find((item) => item.id === room.id).overrides, [{ roleId: 0, allow: 0, deny: P.SEND | P.THREADS }]);
    assert.equal((await writer.post(`/rooms/${room.id}/messages`, { body: 'x' })).status, 403);
  });
});

describe('categories', () => {
  test('rooms are grouped and ordered, by people who may manage rooms', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const general = space.rooms[0];

    assert.equal((await member.post(`/spaces/${space.id}/categories`, { name: 'Nope' })).status, 403);
    const work = (await owner.post(`/spaces/${space.id}/categories`, { name: 'Work' })).body.category;
    const play = (await owner.post(`/spaces/${space.id}/categories`, { name: 'Play' })).body.category;
    const plans = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'plans', categoryId: work.id })).body.room;
    const games = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'games' })).body.room;
    assert.equal(plans.categoryId, work.id);
    assert.equal((await owner.post(`/spaces/${space.id}/rooms`, { name: 'lost', categoryId: 987654 })).status, 400);

    const memberWs = await member.connect();
    const layout = { categories: [play.id, work.id], rooms: [{ id: games.id, categoryId: play.id }, { id: general.id, categoryId: null }, { id: plans.id, categoryId: work.id }] };
    assert.equal((await owner.put(`/spaces/${space.id}/layout`, layout)).status, 200);
    await memberWs.waitFor(ofType('space.refresh'));
    const seen = await spaceOf(member, space.id);
    assert.deepEqual(seen.categories.map((category) => category.name), ['Play', 'Work']);
    assert.deepEqual(seen.rooms.map((room) => [room.name, room.categoryId]), [['games', play.id], ['general', null], ['plans', work.id]]);

    // The whole arrangement, or nothing.
    assert.equal((await member.put(`/spaces/${space.id}/layout`, layout)).status, 403);
    assert.equal((await owner.put(`/spaces/${space.id}/layout`, { ...layout, rooms: layout.rooms.slice(1) })).status, 400);
    assert.equal((await owner.put(`/spaces/${space.id}/layout`, { ...layout, categories: [play.id] })).status, 400);
    assert.equal((await owner.put(`/spaces/${space.id}/layout`, { ...layout, rooms: [...layout.rooms.slice(0, 2), { id: plans.id, categoryId: 987654 }] })).status, 400);

    // Renaming, moving one room, and deleting a category (its rooms stay).
    assert.equal((await owner.patch(`/categories/${work.id}`, { name: 'Projects' })).body.category.name, 'Projects');
    assert.equal((await owner.patch(`/rooms/${general.id}`, { categoryId: play.id })).body.room.categoryId, play.id);
    assert.equal((await owner.del(`/categories/${play.id}`)).status, 200);
    const after = await spaceOf(owner, space.id);
    assert.deepEqual(after.categories.map((category) => category.name), ['Projects']);
    assert.deepEqual(after.rooms.map((room) => room.categoryId), [null, null, work.id]);
    assert.equal((await member.del(`/categories/${work.id}`)).status, 403);
    memberWs.close();
  });
});

describe('threads', () => {
  test('a thread hangs off a message, and only followers hear about it', async () => {
    const owner = await signUp(server);
    const starter = await signUp(server);
    const bystander = await signUp(server);
    const space = await makeSpace(owner, [starter, bystander]);
    const roomId = space.rooms[0].id;
    const root = await say(owner, roomId, 'Which **tide table** do we trust?');
    assert.equal(root.thread, null);

    const bystanderWs = await bystander.connect();
    const made = await starter.post(`/messages/${root.id}/thread`);
    assert.equal(made.status, 201);
    const thread = made.body.thread;
    assert.equal(thread.name, 'Which tide table do we trust?');
    assert.equal(thread.parentId, roomId);
    assert.equal(thread.rootMessageId, root.id);
    assert.equal(thread.following, true);
    assert.equal(thread.closed, false);
    // Asking again gives the same thread.
    assert.equal((await bystander.post(`/messages/${root.id}/thread`)).body.thread.id, thread.id);
    await bystanderWs.waitFor(ofType('thread.new', (event) => event.thread.id === thread.id));

    // Messages in the thread stay out of the room, and the first message shows the thread.
    const reply = await say(starter, thread.id, 'The harbour one.');
    assert.equal(reply.roomId, thread.id);
    const history = (await owner.get(`/rooms/${roomId}/messages`)).body.messages;
    assert.deepEqual(history.map((message) => message.id), [root.id]);
    assert.deepEqual({ ...history[0].thread, lastAt: 0 }, { id: thread.id, name: thread.name, closed: false, count: 1, lastAt: 0, answered: false });
    // A thread fetched by itself brings the message it started from.
    assert.equal((await bystander.get(`/threads/${thread.id}`)).body.root.id, root.id);
    await bystanderWs.waitFor(ofType('thread.update', (event) => event.thread.count === 1));

    // The author of the first message and the starter follow it; the bystander does not.
    const threadsOf = async (client) => (await spaceOf(client, space.id)).threads;
    assert.deepEqual((await threadsOf(owner)).map((item) => [item.id, item.unread]), [[thread.id, 1]]);
    assert.deepEqual((await threadsOf(starter)).map((item) => [item.id, item.unread]), [[thread.id, 0]]);
    assert.deepEqual(await threadsOf(bystander), []);
    // The room itself has nothing unread from the thread.
    assert.equal((await spaceOf(bystander, space.id)).rooms[0].unread, 1, 'only the first message');

    // Speaking in it, being called on in it, or asking, makes you a follower.
    const followed = bystanderWs.waitFor(ofType('thread.follow', (event) => event.thread.id === thread.id));
    await say(owner, thread.id, `@${bystander.user.username} what do you think?`);
    await followed;
    assert.deepEqual((await threadsOf(bystander)).map((item) => [item.id, item.unread, item.mentions]), [[thread.id, 2, 1]]);
    await bystander.post(`/rooms/${thread.id}/read`, { lastReadId: 999999 });
    assert.equal((await threadsOf(bystander))[0].unread, 0);
    assert.equal((await bystander.del(`/threads/${thread.id}/follow`)).body.thread.following, false);
    assert.deepEqual(await threadsOf(bystander), []);
    assert.equal((await bystander.put(`/threads/${thread.id}/follow`)).body.thread.following, true);

    // The room lists its threads; search in the room reaches into them.
    const listed = (await bystander.get(`/rooms/${roomId}/threads`)).body.threads;
    assert.deepEqual(listed.map((item) => [item.id, item.count]), [[thread.id, 2]]);
    const found = await bystander.get(`/search?q=harbour&room=${roomId}`);
    assert.deepEqual(found.body.messages.map((message) => message.id), [reply.id]);
    assert.equal(found.body.rooms[thread.id].parentId, roomId);

    // No threads inside threads, and none in direct conversations.
    assert.equal((await owner.post(`/messages/${reply.id}/thread`)).body.error.code, 'no_thread_here');
    const dm = (await owner.post('/dms', { userId: starter.user.id })).body.dm;
    const direct = await say(owner, dm.roomId, 'psst');
    assert.equal((await owner.post(`/messages/${direct.id}/thread`)).body.error.code, 'no_thread_here');
    assert.equal((await owner.get(`/rooms/${thread.id}/threads`)).status, 400);
    bystanderWs.close();
  });

  test('closing, renaming and deleting a thread', async () => {
    const owner = await signUp(server);
    const starter = await signUp(server);
    const other = await signUp(server);
    const space = await makeSpace(owner, [starter, other]);
    const roomId = space.rooms[0].id;
    const root = await say(other, roomId, 'Boat trailer needs a tyre');
    const thread = (await starter.post(`/messages/${root.id}/thread`, { name: 'Trailer tyre' })).body.thread;
    assert.equal(thread.name, 'Trailer tyre');

    // The starter keeps the thread; other members do not.
    assert.equal((await other.patch(`/threads/${thread.id}`, { name: 'Mine' })).status, 403);
    assert.equal((await starter.patch(`/threads/${thread.id}`, { name: 'Trailer tyre, sorted', closed: true })).body.thread.closed, true);
    assert.equal((await other.post(`/rooms/${thread.id}/messages`, { body: 'late' })).body.error.code, 'thread_closed');
    assert.equal((await owner.get(`/rooms/${roomId}/messages`)).body.messages[0].thread.closed, true);
    // A closed thread stops asking for attention but stays in the room's list.
    assert.deepEqual((await spaceOf(starter, space.id)).threads, []);
    assert.equal((await starter.get(`/rooms/${roomId}/threads`)).body.threads[0].closed, true);
    assert.equal((await owner.patch(`/threads/${thread.id}`, { closed: false })).body.thread.closed, false);

    // Once someone else has spoken, deleting it takes the permission to manage messages.
    await say(other, thread.id, 'done, thanks');
    assert.equal((await starter.del(`/threads/${thread.id}`)).status, 403);
    assert.equal((await owner.del(`/threads/${thread.id}`)).status, 200);
    assert.equal((await owner.get(`/rooms/${thread.id}/messages`)).status, 404);
    assert.equal((await owner.get(`/rooms/${roomId}/messages`)).body.messages[0].thread, null);

    // Deleting the first message leaves the thread standing; deleting the room takes its threads.
    const second = (await starter.post(`/messages/${root.id}/thread`)).body.thread;
    await say(starter, second.id, 'still here');
    await owner.del(`/messages/${root.id}`);
    assert.equal((await starter.get(`/threads/${second.id}`)).body.thread.rootMessageId, null);
    assert.equal((await starter.get(`/threads/${second.id}`)).body.root, null);
    const spare = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'spare' })).body.room;
    const inSpare = await say(owner, spare.id, 'x');
    const doomed = (await owner.post(`/messages/${inSpare.id}/thread`)).body.thread;
    await owner.del(`/rooms/${spare.id}`);
    assert.equal((await owner.get(`/threads/${doomed.id}`)).status, 404);
    // Threads are not rooms: they are left out of the room list and cannot be changed as rooms.
    assert.ok(!(await spaceOf(owner, space.id)).rooms.some((room) => room.id === second.id));
    assert.equal((await owner.patch(`/rooms/${second.id}`, { name: 'x' })).status, 400);
    assert.equal((await owner.del(`/rooms/${second.id}`)).status, 400);
  });

  test('a topic: a titled thread, with one message marked as the answer', async () => {
    const owner = await signUp(server);
    const asker = await signUp(server);
    const helper = await signUp(server);
    const space = await makeSpace(owner, [asker, helper]);
    const roomId = space.rooms[0].id;
    const helperWs = await helper.connect();

    // A topic is a first message and a thread on it with a title of its own.
    const first = await say(asker, roomId, 'The slipway winch slips under load. What should I check first?');
    const topic = (await asker.post(`/messages/${first.id}/thread`, { name: 'Slipway winch slips' })).body.thread;
    assert.equal(topic.name, 'Slipway winch slips');
    assert.equal(topic.answerId, null);
    assert.equal(topic.starterName, asker.user.displayName);
    assert.match(topic.excerpt, /^The slipway winch/);

    const guess = await say(helper, topic.id, 'Could be the brake band.');
    const fix = await say(owner, topic.id, 'It is the pawl spring. Spare is in the red box.');
    const elsewhere = await say(owner, roomId, 'Unrelated.');

    // Only the asker, the first message's author and people who manage messages may mark it.
    assert.equal((await helper.put(`/threads/${topic.id}/answer`, { messageId: fix.id })).status, 403);
    assert.equal((await asker.put(`/threads/${topic.id}/answer`, { messageId: elsewhere.id })).status, 400);
    assert.equal((await asker.put(`/threads/${topic.id}/answer`, { messageId: 'x' })).status, 400);
    const marked = await asker.put(`/threads/${topic.id}/answer`, { messageId: fix.id });
    assert.equal(marked.status, 200);
    assert.equal(marked.body.thread.answerId, fix.id);
    await helperWs.waitFor(ofType('thread.update', (event) => event.thread.id === topic.id && event.thread.answerId === fix.id));

    // The room's list of topics and the first message both show it.
    const listed = (await helper.get(`/rooms/${roomId}/threads`)).body.threads.find((item) => item.id === topic.id);
    assert.equal(listed.answerId, fix.id);
    assert.equal(listed.count, 2);
    const root = (await helper.get(`/rooms/${roomId}/messages`)).body.messages.find((message) => message.id === first.id);
    assert.equal(root.thread.answered, true);

    // An owner may change it, anyone entitled may take it away, and a deleted answer is no answer.
    assert.equal((await owner.put(`/threads/${topic.id}/answer`, { messageId: guess.id })).body.thread.answerId, guess.id);
    assert.equal((await asker.del(`/threads/${topic.id}/answer`)).body.thread.answerId, null);
    await asker.put(`/threads/${topic.id}/answer`, { messageId: fix.id });
    assert.equal((await owner.del(`/messages/${fix.id}`)).status, 200);
    assert.equal((await helper.get(`/threads/${topic.id}`)).body.thread.answerId, null);
  });

  test('catching up: what is new, conversation by conversation, with its latest messages', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const general = space.rooms[0].id;
    const quiet = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'quiet' })).body.room.id;
    const named = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'named' })).body.room.id;
    const fresh = async () => (await member.get('/catchup')).body;
    assert.deepEqual(await fresh(), { items: [], rooms: {}, more: 0 });

    for (const text of ['one', 'two', 'three', 'four']) await say(owner, general, text);
    await say(member, general, 'my own words are not news to me');
    await say(owner, general, 'five');
    await say(owner, quiet, 'nobody hears this');
    await say(owner, named, 'chatter');
    await say(owner, named, `@${member.user.username} this one names you`);
    assert.equal((await member.put(`/rooms/${quiet}/notify`, { level: 'none' })).status, 200);
    assert.equal((await member.put(`/rooms/${named}/notify`, { level: 'mentions' })).status, 200);
    const dm = (await owner.post('/dms', { userId: member.user.id })).body.dm;
    await say(owner, dm.roomId, 'a quiet word');

    // My own message moved my marker, so only what came after it is new in general.
    let caught = await fresh();
    const byRoom = Object.fromEntries(caught.items.map((item) => [item.roomId, item]));
    assert.deepEqual(Object.keys(byRoom).map(Number).sort((a, b) => a - b), [general, named, dm.roomId].sort((a, b) => a - b));
    assert.deepEqual(byRoom[general].messages.map((message) => message.body), ['five']);
    assert.equal(byRoom[general].unread, 1);
    assert.equal(byRoom[general].calls, 0);
    assert.deepEqual(byRoom[named].messages.map((message) => message.body), [`@${member.user.username} this one names you`]);
    assert.equal(byRoom[named].unread, 1);
    assert.equal(byRoom[named].calls, 1);
    assert.equal(byRoom[dm.roomId].calls, 1);
    assert.equal(caught.rooms[general].name, space.rooms[0].name);
    assert.equal(caught.rooms[dm.roomId].spaceId, null);
    // What calls on you comes first.
    assert.equal(caught.items.at(-1).roomId, general);

    // At most the latest three of what is new, oldest first, with the full count.
    for (const text of ['six', 'seven', 'eight']) await say(owner, general, text);
    caught = await fresh();
    const item = caught.items.find((entry) => entry.roomId === general);
    assert.deepEqual(item.messages.map((message) => message.body), ['six', 'seven', 'eight']);
    assert.equal(item.unread, 4);

    // Reading a room takes it off the list; a thread shows only once it is followed.
    const last = (await member.get(`/rooms/${general}/messages`)).body.messages.at(-1);
    await member.post(`/rooms/${general}/read`, { lastReadId: last.id });
    const thread = (await owner.post(`/messages/${last.id}/thread`, { name: 'Side talk' })).body.thread;
    await say(owner, thread.id, 'in the thread');
    assert.equal((await fresh()).items.some((entry) => entry.roomId === general || entry.roomId === thread.id), false);
    await member.put(`/threads/${thread.id}/follow`);
    caught = await fresh();
    assert.deepEqual(caught.items.find((entry) => entry.roomId === thread.id).messages.map((message) => message.body), ['in the thread']);
    assert.equal(caught.rooms[thread.id].parentName, space.rooms[0].name);
  });

  test('a thread is seen by exactly the people who see its room', async () => {
    const owner = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner, [outsider]);
    const room = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'quiet' })).body.room;
    const root = await say(owner, room.id, 'private matter');
    const thread = (await owner.post(`/messages/${root.id}/thread`)).body.thread;
    await say(owner, thread.id, 'the detail');
    await outsider.put(`/threads/${thread.id}/follow`);
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.VIEW }] });

    assert.equal((await outsider.get(`/rooms/${thread.id}/messages`)).status, 404);
    assert.equal((await outsider.get(`/threads/${thread.id}`)).status, 404);
    assert.deepEqual((await spaceOf(outsider, space.id)).threads, []);
    assert.deepEqual((await outsider.get('/search?q=detail')).body.messages, []);
  });
});

describe('attention', () => {
  test('the inbox, marking read in bulk, levels and favourites', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const general = space.rooms[0];
    const other = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'other' })).body.room;
    await say(owner, general.id, 'just chatter');
    const call = await say(owner, other.id, `@${member.user.username} can you bring the ropes?`);
    const dm = (await owner.post('/dms', { userId: member.user.id })).body.dm;
    await say(owner, dm.roomId, 'direct');

    // The inbox holds what calls on you, with where it is.
    const inbox = (await member.get('/inbox')).body;
    assert.deepEqual(inbox.mentions.map((message) => message.id), [call.id]);
    assert.deepEqual({ ...inbox.rooms[other.id] }, { id: other.id, spaceId: space.id, name: 'other', parentId: null, parentName: null });
    assert.deepEqual((await owner.get('/inbox')).body.mentions, []);

    // One space at once.
    assert.equal((await member.post(`/spaces/${space.id}/read`)).status, 200);
    const seen = await spaceOf(member, space.id);
    assert.deepEqual(seen.rooms.map((room) => [room.unread, room.mentions]), [[0, 0], [0, 0]]);
    assert.deepEqual((await member.get('/inbox')).body.mentions, []);
    assert.equal((await member.get('/me')).body.dms[0].unread, 1, 'the conversation is not part of the space');
    // Everything at once.
    await say(owner, general.id, 'more');
    assert.equal((await member.post('/read')).status, 200);
    const me = (await member.get('/me')).body;
    assert.equal(me.dms[0].unread, 0);
    assert.equal(me.spaces[0].rooms[0].unread, 0);

    // Levels: a space has one, a room may have its own or follow the space.
    assert.equal(seen.notify, 'all');
    assert.equal(seen.rooms[0].notify, null);
    assert.equal((await member.put(`/spaces/${space.id}/notify`, { level: 'mentions' })).status, 200);
    assert.equal((await member.put(`/rooms/${other.id}/notify`, { level: 'none' })).status, 200);
    let now = await spaceOf(member, space.id);
    assert.equal(now.notify, 'mentions');
    assert.deepEqual(now.rooms.map((room) => room.notify), [null, 'none']);
    assert.equal((await spaceOf(owner, space.id)).notify, 'all', 'a level belongs to one person');
    await member.put(`/rooms/${other.id}/notify`, { level: null });
    assert.equal((await spaceOf(member, space.id)).rooms[1].notify, null);
    assert.equal((await member.put(`/spaces/${space.id}/notify`, { level: 'loud' })).status, 400);

    // Being called on by name is counted apart from being called on with everyone.
    await owner.put(`/spaces/${space.id}/everyone`, { permissions: 63 });
    await say(owner, general.id, '@everyone tide is in');
    await say(owner, general.id, `@${member.user.username} you too`);
    const counts = (await spaceOf(member, space.id)).rooms[0];
    assert.deepEqual([counts.unread, counts.mentions, counts.direct], [2, 2, 1]);

    // The inbox goes by the level: here the space is on "mentions", so @everyone is left out.
    const named = (await member.get('/inbox')).body.mentions;
    assert.deepEqual(named.map((message) => message.body), [`@${member.user.username} you too`]);
    await member.put(`/rooms/${general.id}/notify`, { level: 'all' });
    assert.equal((await member.get('/inbox')).body.mentions.length, 2);
    // A room set to nothing is quiet even when it names you.
    await member.put(`/rooms/${general.id}/notify`, { level: 'none' });
    assert.deepEqual((await member.get('/inbox')).body.mentions, []);
    await member.put(`/rooms/${general.id}/notify`, { level: null });

    // A room can be taken away as one file, by anyone who can read it.
    const exported = await fetch(`${server.base}/api/rooms/${general.id}/export`, { headers: { Cookie: member.cookie } });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('content-type'), /^text\/markdown/);
    assert.match(exported.headers.get('content-disposition'), /^attachment/);
    const text = await exported.text();
    assert.match(text, /^# general\n/);
    assert.match(text, /just chatter/);
    assert.match(text, /tide is in/);
    const stranger = await signUp(server);
    assert.equal((await stranger.get(`/rooms/${general.id}/export`)).status, 404);

    // Favourites belong to one person too.
    assert.equal((await member.put(`/rooms/${other.id}/favourite`)).body.favourite, true);
    now = await spaceOf(member, space.id);
    assert.deepEqual(now.rooms.map((room) => room.favourite), [false, true]);
    assert.deepEqual((await spaceOf(owner, space.id)).rooms.map((room) => room.favourite), [false, false]);
    assert.equal((await member.del(`/rooms/${other.id}/favourite`)).body.favourite, false);
    assert.equal((await member.put(`/rooms/${dm.roomId}/favourite`)).status, 400);
  });

  test('search narrows by who, by what a message carries, and by when', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const link = await say(owner, roomId, 'chart at https://example.org/tides');
    const plain = await say(member, roomId, 'chart looks right');
    const pinned = await say(member, roomId, 'chart goes on the wall');
    await owner.put(`/messages/${pinned.id}/pin`);
    const call = await say(owner, roomId, `@${member.user.username} thanks`);

    const find = async (query) => (await member.get(`/search?space=${space.id}&${query}`)).body.messages.map((message) => message.id);
    assert.deepEqual(await find('q=chart'), [pinned.id, plain.id, link.id]);
    assert.deepEqual(await find(`q=chart&from=${member.user.id}`), [pinned.id, plain.id]);
    assert.deepEqual(await find('has=link'), [link.id]);
    assert.deepEqual(await find('pinned=1'), [pinned.id]);
    assert.deepEqual(await find('mentions=me'), [call.id]);
    assert.deepEqual(await find(`from=${owner.user.id}&until=${link.createdAt}`), [link.id]);
    assert.deepEqual(await find(`q=chart&since=${Date.now() + 60_000}`), []);
    assert.equal((await member.get(`/search?space=${space.id}&has=magic`)).status, 400);
    assert.equal((await member.get(`/search?space=${space.id}&since=yesterday`)).status, 400);
    assert.equal((await member.get(`/search?space=${space.id}`)).status, 400);
  });
});
