import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, signUp, makeSpace, pause } from './helpers.js';

let server;
before(async () => { server = await startServer(); });
after(() => server.close());

const ofType = (type, extra = () => true) => (event) => event.type === type && extra(event);

describe('realtime', () => {
  test('connections need a session and a same-site origin', async () => {
    await assert.rejects(new Client(server).connect(), { status: 401 });
    const client = await signUp(server);
    await assert.rejects(client.connect({ Origin: 'https://evil.example' }), { status: 403 });
    const socket = await client.connect({ Origin: server.base });
    assert.equal(socket.events[0].userId, client.user.id);
    socket.close();
  });

  test('messages reach members live, and nobody else', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const [ownerWs, memberWs, outsiderWs] = await Promise.all([owner.connect(), member.connect(), outsider.connect()]);

    const sent = (await owner.post(`/rooms/${roomId}/messages`, { body: 'hello harmonize' })).body.message;
    const got = await memberWs.waitFor(ofType('message.new'));
    assert.deepEqual(got.message, sent);
    await ownerWs.waitFor(ofType('message.new'), 2000);

    await owner.patch(`/messages/${sent.id}`, { body: 'hello, harmonize' });
    assert.equal((await memberWs.waitFor(ofType('message.edit'))).message.body, 'hello, harmonize');

    await member.put(`/messages/${sent.id}/reactions/${encodeURIComponent('🎉')}`);
    const reacted = await ownerWs.waitFor(ofType('reaction.update'));
    assert.deepEqual(reacted.reactions, [{ emoji: '🎉', userIds: [member.user.id] }]);

    await owner.del(`/messages/${sent.id}`);
    assert.deepEqual(await memberWs.waitFor(ofType('message.delete')), { type: 'message.delete', roomId, id: sent.id });

    await pause(100);
    const leaked = outsiderWs.events.filter((event) => event.type !== 'hello' && event.type !== 'presence');
    assert.deepEqual(leaked, [], 'non-members hear nothing');
    assert.ok(!outsiderWs.events.some((event) => event.type === 'presence' && event.userId !== outsider.user.id));
  });

  test('typing notices go to the room, not back to the typist', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const roomId = space.rooms[0].id;
    const [ownerWs, memberWs, outsiderWs] = await Promise.all([owner.connect(), member.connect(), outsider.connect()]);

    outsiderWs.send({ type: 'typing', roomId }); // not a member: ignored
    memberWs.send({ type: 'typing', roomId });
    memberWs.send('not json at all');
    const typing = await ownerWs.waitFor(ofType('typing'));
    assert.deepEqual(typing, { type: 'typing', roomId, userId: member.user.id, displayName: member.user.displayName });

    await pause(100);
    assert.equal(ownerWs.events.filter(ofType('typing')).length, 1);
    assert.equal(memberWs.events.filter(ofType('typing')).length, 0);
    assert.equal(outsiderWs.events.filter(ofType('typing')).length, 0);
  });

  test('presence follows connections', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner, [member]);
    const ownerWs = await owner.connect();
    const online = (id) => owner.get(`/spaces/${space.id}`).then((res) => res.body.members.find((m) => m.id === id).online);

    assert.equal(await online(member.user.id), false);
    const first = await member.connect();
    const second = await member.connect();
    await ownerWs.waitFor(ofType('presence', (e) => e.userId === member.user.id && e.online === true));
    assert.equal(await online(member.user.id), true);

    first.close();
    await pause(100);
    assert.equal(await online(member.user.id), true, 'still online on the other connection');
    second.close();
    await ownerWs.waitFor(ofType('presence', (e) => e.userId === member.user.id && e.online === false));
    assert.equal(await online(member.user.id), false);
  });

  test('membership, room and space changes are announced', async () => {
    const owner = await signUp(server);
    const member = await signUp(server);
    const space = await makeSpace(owner);
    const ownerWs = await owner.connect();
    const memberWs = await member.connect();

    const { code } = (await owner.post(`/spaces/${space.id}/invites`)).body.invite;
    await member.post(`/invites/${code}/join`);
    const joined = await ownerWs.waitFor(ofType('member.join'));
    assert.deepEqual(joined.member, {
      id: member.user.id, username: member.user.username, displayName: member.user.displayName,
      avatar: null, accent: null, statusText: '', statusEmoji: '', online: true, status: 'online',
      role: 'member', mutedUntil: 0, roles: [],
    });

    const room = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'plans' })).body.room;
    assert.deepEqual((await memberWs.waitFor(ofType('room.new'))).room, room);
    await owner.patch(`/rooms/${room.id}`, { topic: 'the plan' });
    assert.equal((await memberWs.waitFor(ofType('room.update'))).room.topic, 'the plan');
    await owner.del(`/rooms/${room.id}`);
    assert.deepEqual(await memberWs.waitFor(ofType('room.delete')), { type: 'room.delete', spaceId: space.id, roomId: room.id });

    await owner.patch(`/spaces/${space.id}`, { name: 'Renamed' });
    assert.equal((await memberWs.waitFor(ofType('space.update'))).space.name, 'Renamed');

    await owner.patch(`/spaces/${space.id}/members/${member.user.id}`, { role: 'admin' });
    assert.equal((await memberWs.waitFor(ofType('member.update'))).member.role, 'admin');

    await member.patch('/me', { displayName: 'Renamed Member' });
    assert.equal((await ownerWs.waitFor(ofType('user.update'))).user.displayName, 'Renamed Member');

    await owner.del(`/spaces/${space.id}/members/${member.user.id}`);
    const left = { type: 'member.leave', spaceId: space.id, userId: member.user.id };
    assert.deepEqual(await ownerWs.waitFor(ofType('member.leave')), left);
    assert.deepEqual(await memberWs.waitFor(ofType('member.leave')), left, 'the removed member is told too');

    await owner.post(`/rooms/${space.rooms[0].id}/messages`, { body: 'after the removal' });
    await ownerWs.waitFor(ofType('message.new'));
    await pause(100);
    assert.equal(memberWs.events.filter(ofType('message.new')).length, 0, 'removed members stop receiving messages');

    await owner.del(`/spaces/${space.id}`);
    assert.deepEqual(await ownerWs.waitFor(ofType('space.delete')), { type: 'space.delete', spaceId: space.id });
  });

  test('direct messages arrive live', async () => {
    const ana = await signUp(server);
    const ben = await signUp(server);
    await makeSpace(ana, [ben]);
    const benWs = await ben.connect();

    const { dm } = (await ana.post('/dms', { userId: ben.user.id })).body;
    const announced = await benWs.waitFor(ofType('dm.new'));
    assert.equal(announced.dm.roomId, dm.roomId);
    assert.equal(announced.dm.user.id, ana.user.id, 'each side sees the other person');

    await ana.post(`/rooms/${dm.roomId}/messages`, { body: 'just us' });
    assert.equal((await benWs.waitFor(ofType('message.new'))).message.body, 'just us');
  });

  test('signing out closes that session\'s connections', async () => {
    const client = await signUp(server);
    const socket = await client.connect();
    const closed = new Promise((resolve) => socket.ws.once('close', (code) => resolve(code)));
    await client.post('/logout');
    assert.equal(await closed, 4001);
  });
});
