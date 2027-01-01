import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { P } from '../public/perms.js';
import { bindingResponse, startStun } from '../server/stun.js';
import { startServer, signUp, makeSpace } from './helpers.js';

let server;
before(async () => { server = await startServer({ maxVoice: 3, voiceRecheckMs: 60 }); });
after(() => server.close());

const ofType = (type, extra = () => true) => (event) => event.type === type && extra(event);
const ids = (participants) => participants.map((p) => p.userId).sort((a, b) => a - b);
const voiceRoom = async (owner, spaceId, name = 'deck') => (await owner.post(`/spaces/${spaceId}/rooms`, { name, kind: 'voice' })).body.room;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Joins and resolves with the list of people the server answers with. */
async function join(socket, roomId, extra = {}) {
  const from = socket.events.length;
  socket.send({ type: 'voice.join', roomId, ...extra });
  const event = await socket.waitFor((e) => socket.events.indexOf(e) >= from && (e.type === 'voice.joined' || e.type === 'voice.error'));
  return event;
}

describe('voice rooms', () => {
  test('a room is made for text or voice, and old clients still get text', async () => {
    const owner = await signUp(server);
    const space = await makeSpace(owner);
    assert.equal(space.rooms[0].kind, 'text');
    const room = await voiceRoom(owner, space.id);
    assert.equal(room.kind, 'voice');
    assert.equal((await owner.post(`/spaces/${space.id}/rooms`, { name: 'odd', kind: 'video' })).status, 400);
    assert.equal((await owner.post(`/spaces/${space.id}/rooms`, { name: 'plain' })).body.room.kind, 'text');
    const again = (await owner.get(`/spaces/${space.id}`)).body.space.rooms.find((r) => r.id === room.id);
    assert.equal(again.kind, 'voice');
    // a voice room keeps its own text chat
    assert.equal((await owner.post(`/rooms/${room.id}/messages`, { body: 'who is on deck?' })).status, 201);
  });

  test('joining, who is told, state, and leaving', async () => {
    const owner = await signUp(server);
    const guest = await signUp(server);
    const watcher = await signUp(server);
    const space = await makeSpace(owner, [guest, watcher]);
    const room = await voiceRoom(owner, space.id);
    const [a, b, w] = await Promise.all([owner.connect(), guest.connect(), watcher.connect()]);

    const first = await join(a, room.id);
    assert.equal(first.type, 'voice.joined');
    assert.deepEqual(ids(first.participants), [owner.user.id]);
    // someone who is only looking at the space sees who is in the room
    await w.waitFor(ofType('voice.update', (e) => e.roomId === room.id && e.participants.length === 1));

    const second = await join(b, room.id, { muted: true });
    assert.deepEqual(ids(second.participants), ids([{ userId: owner.user.id }, { userId: guest.user.id }]));
    assert.equal(second.participants.find((p) => p.userId === guest.user.id).muted, true);
    await a.waitFor(ofType('voice.update', (e) => e.participants.length === 2));

    // /me carries the same picture for someone who signs in later
    const me = (await watcher.get('/me')).body;
    assert.deepEqual(ids(me.voice[room.id]), ids(second.participants));
    assert.deepEqual(me.rtc, { stunPort: null, iceServers: [], relayOnly: false });
    assert.equal(me.limits.voicePeople, 3);

    b.send({ type: 'voice.state', muted: false, deafened: true, video: true, screen: 'yes' });
    const state = await w.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === guest.user.id && p.video)));
    const mine = state.participants.find((p) => p.userId === guest.user.id);
    assert.deepEqual({ muted: mine.muted, deafened: mine.deafened, video: mine.video, screen: mine.screen }, { muted: false, deafened: true, video: true, screen: false });

    b.send({ type: 'voice.leave' });
    await b.waitFor(ofType('voice.left', (e) => e.reason === 'left'));
    await w.waitFor(ofType('voice.update', (e) => e.participants.length === 1 && e.participants[0].userId === owner.user.id));

    // closing the connection is leaving
    a.close();
    await w.waitFor(ofType('voice.update', (e) => e.roomId === room.id && e.participants.length === 0));
    assert.deepEqual((await watcher.get('/me')).body.voice, {});
  });

  test('offers pass only between people in the same room', async () => {
    const owner = await signUp(server);
    const guest = await signUp(server);
    const outsider = await signUp(server);
    const space = await makeSpace(owner, [guest, outsider]);
    const room = await voiceRoom(owner, space.id);
    const [a, b, c] = await Promise.all([owner.connect(), guest.connect(), outsider.connect()]);
    await join(a, room.id);
    await join(b, room.id);

    a.send({ type: 'voice.signal', to: guest.user.id, data: { description: { type: 'offer', sdp: 'v=0' } } });
    const got = await b.waitFor(ofType('voice.signal'));
    assert.deepEqual(got, { type: 'voice.signal', roomId: room.id, from: owner.user.id, data: { description: { type: 'offer', sdp: 'v=0' } } });

    // not to someone outside the room, not from someone outside, and not to yourself
    a.send({ type: 'voice.signal', to: outsider.user.id, data: { x: 1 } });
    c.send({ type: 'voice.signal', to: owner.user.id, data: { x: 2 } });
    a.send({ type: 'voice.signal', to: owner.user.id, data: { x: 3 } });
    a.send({ type: 'voice.signal', to: guest.user.id, data: 'not an object' });
    a.send({ type: 'voice.signal', to: guest.user.id, data: { big: 'x'.repeat(70 * 1024) } });
    a.send({ type: 'voice.signal', to: guest.user.id, data: { last: true } });
    await b.waitFor(ofType('voice.signal', (e) => e.data.last === true));
    assert.equal(b.events.filter((e) => e.type === 'voice.signal').length, 2);
    assert.equal(a.events.filter((e) => e.type === 'voice.signal').length, 0);
    assert.equal(c.events.filter((e) => e.type === 'voice.signal').length, 0);
  });

  test('one place at a time, a room that is full, and every room can hold a call', async () => {
    const owner = await signUp(server);
    const others = await Promise.all([signUp(server), signUp(server), signUp(server)]);
    const space = await makeSpace(owner, others);
    const deck = await voiceRoom(owner, space.id, 'deck');
    const hold = await voiceRoom(owner, space.id, 'hold');
    const a = await owner.connect();
    const second = await owner.connect();

    // any room is a place to talk, whatever kind it was made as; a topic is not, and talks in its room
    const plain = space.rooms[0];
    assert.equal((await join(a, plain.id)).type, 'voice.joined', 'a room made for text holds a call too');
    assert.deepEqual(Object.keys((await owner.get('/me')).body.voice), [String(plain.id)]);
    const first = (await owner.post(`/rooms/${plain.id}/messages`, { body: 'which tide table?' })).body.message;
    const topic = (await owner.post(`/messages/${first.id}/thread`, { name: 'Tide table' })).body.thread;
    assert.equal((await join(a, topic.id)).code, 'not_found', 'a topic has no call of its own');
    // taking Talk away in one room makes that room text only
    await owner.put(`/rooms/${plain.id}/overrides`, { overrides: [{ roleId: 0, deny: P.CONNECT }] });
    const guest = await others[0].connect();
    assert.equal((await join(guest, plain.id)).code, 'forbidden');
    guest.close();
    await owner.put(`/rooms/${plain.id}/overrides`, { overrides: [] });
    assert.equal((await join(a, 999999)).code, 'not_found');
    assert.equal((await join(a, 'deck')).code, 'not_found');

    await join(a, deck.id);
    // the same person joining from another device moves there
    assert.equal((await join(second, hold.id)).type, 'voice.joined');
    assert.equal((await a.waitFor(ofType('voice.left'))).reason, 'moved');
    const me = (await owner.get('/me')).body.voice;
    assert.deepEqual(Object.keys(me), [String(hold.id)]);
    // the device that was moved out no longer speaks for them
    a.send({ type: 'voice.leave' });
    await pause(40);
    assert.equal(ids((await owner.get('/me')).body.voice[hold.id]).length, 1);

    const sockets = await Promise.all(others.map((client) => client.connect()));
    assert.equal((await join(sockets[0], hold.id)).type, 'voice.joined');
    assert.equal((await join(sockets[1], hold.id)).type, 'voice.joined');
    assert.equal((await join(sockets[2], hold.id)).code, 'full');
    // joining the room you are already in is not counted twice
    assert.equal((await join(second, hold.id)).type, 'voice.joined');
  });

  test('permissions: who may join, who may show a camera, and people who are timed out', async () => {
    const owner = await signUp(server);
    const guest = await signUp(server);
    const space = await makeSpace(owner, [guest]);
    const room = await voiceRoom(owner, space.id);
    const hidden = await voiceRoom(owner, space.id, 'officers');
    await owner.put(`/rooms/${hidden.id}/overrides`, { overrides: [{ roleId: 0, deny: P.VIEW }] });
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.VIDEO }] });
    const [a, b] = await Promise.all([owner.connect(), guest.connect()]);

    assert.equal((await join(b, hidden.id)).code, 'not_found', 'a room you cannot see is not there');
    await join(a, hidden.id);
    await pause(40);
    assert.equal(b.events.some((e) => e.type === 'voice.update' && e.roomId === hidden.id), false, 'nor are you told who is in it');
    assert.deepEqual((await guest.get('/me')).body.voice, {});
    a.send({ type: 'voice.leave' });

    await join(b, room.id);
    b.send({ type: 'voice.state', video: true, screen: true });
    const refused = await b.waitFor(ofType('voice.error', (e) => e.code === 'forbidden'));
    const after = await b.waitFor(ofType('voice.update', (e) => e.roomId === room.id && e.participants.length === 1 && b.events.indexOf(e) > b.events.indexOf(refused)));
    assert.equal(after.participants[0].video, false);
    assert.equal(after.participants[0].screen, false);

    // losing the right to join puts you out, without anything being asked of you
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [{ roleId: 0, deny: P.CONNECT }] });
    assert.equal((await b.waitFor(ofType('voice.left'))).reason, 'access');
    assert.equal((await join(b, room.id)).code, 'forbidden');
    await owner.put(`/rooms/${room.id}/overrides`, { overrides: [] });

    await join(b, room.id);
    await owner.put(`/spaces/${space.id}/members/${guest.user.id}/timeout`, { seconds: 60 });
    assert.equal((await b.waitFor(ofType('voice.left', (e) => e.reason === 'timed_out'))).roomId, room.id);
    assert.equal((await join(b, room.id)).code, 'timed_out');
    await owner.put(`/spaces/${space.id}/members/${guest.user.id}/timeout`, { seconds: 0 });

    // removed from the space is removed from the call
    await join(b, room.id);
    await owner.del(`/spaces/${space.id}/members/${guest.user.id}`);
    assert.equal((await b.waitFor(ofType('voice.left', (e) => e.reason === 'access' && b.events.indexOf(e) > b.events.length - 4))).roomId, room.id);
  });

  test('moderators silence people and take them out of a call', async () => {
    const owner = await signUp(server);
    const helper = await signUp(server);
    const guest = await signUp(server);
    const space = await makeSpace(owner, [helper, guest]);
    const room = await voiceRoom(owner, space.id);
    const role = (await owner.post(`/spaces/${space.id}/roles`, { name: 'Wardens', permissions: P.VOICE_MODERATE })).body.role;
    await owner.put(`/spaces/${space.id}/members/${helper.user.id}/roles`, { roles: [role.id] });
    const [a, h, g] = await Promise.all([owner.connect(), helper.connect(), guest.connect()]);
    await join(a, room.id);
    await join(g, room.id);

    const path = (user) => `/rooms/${room.id}/voice/${user.user.id}`;
    assert.equal((await guest.put(path(owner), { silenced: true })).status, 403, 'a member may not');
    assert.equal((await helper.put(path(owner), { silenced: true })).status, 403, 'nor a moderator to someone above them');
    assert.equal((await helper.put(path(helper), { silenced: true })).status, 404, 'they are not in the room');
    assert.equal((await helper.put(path(guest), { silenced: 'yes' })).status, 400);

    assert.equal((await helper.put(path(guest), { silenced: true })).body.participant.silenced, true);
    await g.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === guest.user.id && p.silenced)));
    assert.equal((await helper.put(path(guest), { silenced: false })).body.participant.silenced, false);

    assert.equal((await helper.del(path(guest))).status, 200);
    assert.equal((await g.waitFor(ofType('voice.left'))).reason, 'removed');
    assert.equal((await helper.del(path(guest))).status, 404);

    const log = (await owner.get(`/spaces/${space.id}/audit`)).body.entries.map((entry) => entry.action);
    for (const action of ['voice.silence', 'voice.unsilence', 'voice.disconnect']) assert.ok(log.includes(action), action);
    void h;
  });

  test('pings on a shared screen reach everyone in the call, and only there', async () => {
    const owner = await signUp(server);
    const guest = await signUp(server);
    const watcher = await signUp(server);
    const space = await makeSpace(owner, [guest, watcher]);
    const room = await voiceRoom(owner, space.id);
    const [a, b, w] = await Promise.all([owner.connect(), guest.connect(), watcher.connect()]);
    await join(a, room.id);
    await join(b, room.id);
    const pinged = (extra = () => true) => ofType('voice.ping', extra);

    // nothing to ping until a screen is shared
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'danger', x: 0.5, y: 0.5 });
    a.send({ type: 'voice.state', screen: true });
    await b.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === owner.user.id && p.screen && p.pings)));

    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'omw', x: 0.25, y: 0.123456 });
    const seen = await a.waitFor(pinged());
    assert.deepEqual(
      { from: seen.from, to: seen.to, kind: seen.kind, x: seen.x, y: seen.y, roomId: seen.roomId },
      { from: guest.user.id, to: owner.user.id, kind: 'omw', x: 0.25, y: 0.1235, roomId: room.id },
    );
    await b.waitFor(pinged((e) => e.kind === 'omw')); // the sender sees it land too

    // what is not a ping is dropped: unknown kinds, places outside the picture, people who share nothing
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'laugh', x: 0.5, y: 0.5 });
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'danger', x: 1.2, y: 0.5 });
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'danger', x: '0.5', y: 0.5 });
    a.send({ type: 'voice.ping', to: guest.user.id, kind: 'danger', x: 0.5, y: 0.5 });
    w.send({ type: 'voice.ping', to: owner.user.id, kind: 'danger', x: 0.5, y: 0.5 }); // not in the call
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'missing', x: 0, y: 1 });
    await a.waitFor(pinged((e) => e.kind === 'missing'));
    assert.deepEqual(a.events.filter(pinged()).map((e) => e.kind), ['omw', 'missing']);
    assert.equal(w.events.filter(pinged()).length, 0);

    // the person sharing can turn pings off, and can still point at their own screen
    a.send({ type: 'voice.state', pings: false });
    await b.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === owner.user.id && p.pings === false)));
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'assist', x: 0.5, y: 0.5 });
    await b.waitFor(ofType('voice.error', (e) => e.code === 'pings_off'));
    a.send({ type: 'voice.ping', to: owner.user.id, kind: 'assist', x: 0.5, y: 0.5 });
    await b.waitFor(pinged((e) => e.kind === 'assist' && e.from === owner.user.id));
    a.send({ type: 'voice.state', pings: true });
    await b.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === owner.user.id && p.pings === true)));

    // someone a moderator silenced cannot ping
    assert.equal((await owner.put(`/rooms/${room.id}/voice/${guest.user.id}`, { silenced: true })).status, 200);
    b.send({ type: 'voice.ping', to: owner.user.id, kind: 'danger', x: 0.5, y: 0.5 });
    await b.waitFor(ofType('voice.error', (e) => e.code === 'forbidden' && /silenced/.test(e.message)));
    assert.equal((await owner.put(`/rooms/${room.id}/voice/${guest.user.id}`, { silenced: false })).status, 200);

    // a burst is cut short, with one notice
    const before = a.events.filter(pinged((e) => e.from === guest.user.id)).length;
    for (let i = 0; i < 12; i += 1) b.send({ type: 'voice.ping', to: owner.user.id, kind: 'danger', x: 0.5, y: 0.5 });
    await b.waitFor(ofType('voice.error', (e) => e.code === 'slow_down'));
    await pause(80);
    const after = a.events.filter(pinged((e) => e.from === guest.user.id)).length;
    assert.ok(after - before <= 6, `at most six in a burst, saw ${after - before}`);
    assert.equal(b.events.filter(ofType('voice.error', (e) => e.code === 'slow_down')).length, 1);
  });

  test('a server can show its own pictures for pings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-pings-'));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
    fs.writeFileSync(path.join(dir, 'danger.png'), png);
    fs.writeFileSync(path.join(dir, 'omw.png'), '<svg onload="alert(1)">'); // a picture in name only
    fs.writeFileSync(path.join(dir, 'laugh.png'), png); // not one of the pings
    const own = await startServer({ pingsDir: dir });
    try {
      const person = await signUp(own);
      const { pingArt } = (await person.get('/me')).body;
      assert.deepEqual(Object.keys(pingArt), ['danger']);
      assert.match(pingArt.danger, /^\/api\/pings\/danger\?v=\w+$/);
      const res = await fetch(`${own.base}${pingArt.danger}`, { headers: { Cookie: person.cookie } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
      assert.equal((await person.get('/pings/omw')).status, 404);
      assert.equal((await person.get('/pings/laugh')).status, 404);
      assert.equal((await fetch(`${own.base}/api/pings/danger`)).status, 401);
    } finally {
      await own.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // with no folder there are no pictures, and the drawn icons are used
    assert.deepEqual((await (await signUp(server)).get('/me')).body.pingArt, {});
  });

  test('deleting a room ends its call', async () => {
    const owner = await signUp(server);
    const space = await makeSpace(owner);
    const room = await voiceRoom(owner, space.id);
    const a = await owner.connect();
    await join(a, room.id);
    assert.equal((await owner.del(`/rooms/${room.id}`)).status, 200);
    assert.equal((await a.waitFor(ofType('voice.left'))).reason, 'room_deleted');
    assert.deepEqual((await owner.get('/me')).body.voice, {});
  });

  test('a direct conversation can become a call for the two people in it', async () => {
    const one = await signUp(server);
    const two = await signUp(server);
    const stranger = await signUp(server);
    await makeSpace(one, [two, stranger]);
    const dm = { id: (await one.post('/dms', { userId: two.user.id })).body.dm.roomId };
    const [a, b, c] = await Promise.all([one.connect(), two.connect(), stranger.connect()]);

    assert.equal((await join(c, dm.id)).code, 'not_found');
    assert.equal((await join(a, dm.id)).type, 'voice.joined');
    const rung = await b.waitFor(ofType('voice.update', (e) => e.roomId === dm.id));
    assert.deepEqual(ids(rung.participants), [one.user.id]);
    assert.equal(c.events.some((e) => e.type === 'voice.update'), false);
    assert.equal((await join(b, dm.id)).participants.length, 2);
    b.send({ type: 'voice.state', video: true });
    await a.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.video)));
    assert.equal((await one.del(`/rooms/${dm.id}/voice/${two.user.id}`)).status, 403);
  });
});

describe('the built in STUN server', () => {
  const request = (id = Buffer.from('0123456789ab')) => Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), id]);

  test('answers a binding request with the address it saw', () => {
    const answer = bindingResponse(request(), '192.0.2.7', 54321);
    assert.equal(answer.readUInt16BE(0), 0x0101);
    assert.equal(answer.readUInt16BE(2), 12);
    assert.deepEqual(answer.subarray(4, 20), request().subarray(4, 20));
    assert.equal(answer.readUInt16BE(20), 0x0020);
    assert.equal(answer[25], 0x01);
    assert.equal(answer.readUInt16BE(26) ^ 0x2112, 54321);
    const address = [...answer.subarray(28, 32)].map((byte, i) => byte ^ [0x21, 0x12, 0xa4, 0x42][i]);
    assert.deepEqual(address, [192, 0, 2, 7]);

    const six = bindingResponse(request(), '2001:db8::1', 9);
    assert.equal(six[25], 0x02);
    assert.equal(six.length, 20 + 4 + 20);
    const key = request().subarray(4, 20);
    const plain = [...six.subarray(28, 44)].map((byte, i) => byte ^ key[i]);
    assert.deepEqual(plain, [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  });

  test('ignores everything else', () => {
    assert.equal(bindingResponse(Buffer.from('hello'), '192.0.2.7', 1), null);
    const wrongCookie = request();
    wrongCookie[4] = 0;
    assert.equal(bindingResponse(wrongCookie, '192.0.2.7', 1), null);
    const indication = request();
    indication[1] = 0x11;
    assert.equal(bindingResponse(indication, '192.0.2.7', 1), null);
    const badLength = request();
    badLength[3] = 8;
    assert.equal(bindingResponse(badLength, '192.0.2.7', 1), null);
    assert.equal(bindingResponse(Buffer.alloc(2000), '192.0.2.7', 1), null);
    assert.equal(bindingResponse(request(), 'not an address', 1), null);
  });

  test('listens on a port, answers over the network, and says so in /me', async () => {
    const withStun = await startServer({ stunPort: 0, stunHost: '127.0.0.1' });
    try {
      await withStun.app.ready;
      const user = await signUp(withStun);
      const { rtc } = (await user.get('/me')).body;
      assert.ok(rtc.stunPort > 0);
      const socket = dgram.createSocket('udp4');
      socket.send(request(), rtc.stunPort, '127.0.0.1');
      const [answer] = await once(socket, 'message');
      assert.equal(answer.readUInt16BE(0), 0x0101);
      assert.equal(answer.readUInt16BE(26) ^ 0x2112, socket.address().port);
      socket.close();
    } finally {
      await withStun.close();
    }
  });

  test('a port that is taken leaves the rest of the server working', async () => {
    const taken = await startStun({ port: 0, host: '127.0.0.1' });
    const messages = [];
    const second = await startStun({ port: taken.port, host: '127.0.0.1', log: { error: (text) => messages.push(text) } });
    assert.equal(second, null);
    assert.match(messages[0], /could not use UDP port/);
    await taken.close();
  });
});
