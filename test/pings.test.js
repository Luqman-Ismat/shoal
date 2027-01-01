// The ping wheel: its eight pings, how a slice is picked, and a server's own
// pictures and sounds for them. Every file here is made by the test itself.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ICONS } from '../public/dom.js';
import { PINGS, WHEEL, pickPing } from '../public/voice.js';
import { startServer, signUp, makeSpace, pause } from './helpers.js';

const KINDS = ['danger', 'push', 'omw', 'allin', 'assist', 'needvision', 'missing', 'enemyvision'];
const ofType = (type, extra = () => true) => (event) => event.type === type && extra(event);

/** A real, very short WAV file: a header and a few silent samples. */
function wav(samples = 8) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + samples * 2, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16); // size of the format block
  head.writeUInt16LE(1, 20); // plain samples
  head.writeUInt16LE(1, 22); // one channel
  head.writeUInt32LE(8000, 24); // samples a second
  head.writeUInt32LE(16000, 28); // bytes a second
  head.writeUInt16LE(2, 32); // bytes a sample
  head.writeUInt16LE(16, 34); // bits a sample
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([head, Buffer.alloc(samples * 2)]);
}
const ogg = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(40, 1)]);
const mp3Tagged = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(40, 2)]);
const mp3Bare = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(40, 3)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const webp = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4, 9), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(24, 4)]);

describe('the ping wheel', () => {
  test('eight pings, top first and then clockwise, each with a name, an icon and notes', () => {
    assert.deepEqual(WHEEL, KINDS);
    assert.deepEqual(WHEEL.map((kind) => PINGS[kind].label),
      ['Danger', 'Push', 'On my way', 'All in', 'Assist me', 'Need vision', 'Enemy missing', 'Enemy vision']);
    for (const kind of WHEEL) {
      assert.equal(typeof ICONS[PINGS[kind].icon], 'string', `${kind} has a drawn icon`);
      assert.ok(PINGS[kind].notes.length > 0, `${kind} has notes`);
    }
    assert.equal(new Set(WHEEL.map((kind) => PINGS[kind].icon)).size, 8, 'no two pings share an icon');
  });

  test('a slice is picked by the angle of the drag, and the middle picks nothing', () => {
    const towards = (degrees, far = 80) => pickPing(Math.cos((degrees * Math.PI) / 180) * far, Math.sin((degrees * Math.PI) / 180) * far);
    // on screen, 0 degrees is right and 90 is down
    assert.deepEqual([-90, -45, 0, 45, 90, 135, 180, 225].map((degrees) => towards(degrees)), KINDS);
    // the four older pings are where they always were: up, right, down, left
    assert.deepEqual([pickPing(0, -60), pickPing(60, 0), pickPing(0, 60), pickPing(-60, 0)], ['danger', 'omw', 'assist', 'missing']);
    // each slice reaches 22.5 degrees either side of its direction
    assert.equal(towards(-90 + 22), 'danger');
    assert.equal(towards(-90 + 23), 'push');
    assert.equal(towards(-90 - 22), 'danger');
    assert.equal(towards(-90 - 23), 'enemyvision');
    assert.equal(towards(180 - 22), 'missing');
    assert.equal(towards(-180 + 22), 'missing');
    // the middle, and exactly where it ends
    assert.equal(pickPing(0, 0), null);
    assert.equal(pickPing(20, -20), null);
    assert.equal(pickPing(0, -39.9), null);
    assert.equal(pickPing(0, -40), 'danger');
    // a smaller wheel has a smaller middle, and distance never changes the pick
    assert.equal(pickPing(0, -30, 28), 'danger');
    assert.equal(pickPing(0, -27, 28), null);
    assert.equal(towards(45, 5000), 'allin');
  });
});

describe('pings through the server', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(() => server.close());

  /** Two people in a call, the first sharing a screen. */
  async function call() {
    const owner = await signUp(server);
    const guest = await signUp(server);
    const space = await makeSpace(owner, [guest]);
    const room = (await owner.post(`/spaces/${space.id}/rooms`, { name: 'deck', kind: 'voice' })).body.room;
    const [a, b] = await Promise.all([owner.connect(), guest.connect()]);
    for (const socket of [a, b]) {
      socket.send({ type: 'voice.join', roomId: room.id });
      await socket.waitFor(ofType('voice.joined'));
    }
    a.send({ type: 'voice.state', screen: true });
    await b.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === owner.user.id && p.screen)));
    return { owner, guest, a, b };
  }

  test('every ping of the wheel is passed on, and nothing else is', async () => {
    const { owner, guest, a, b } = await call();
    // two people send four each, so nobody runs into the limit on bursts
    for (const [index, kind] of WHEEL.entries()) {
      (index < 4 ? b : a).send({ type: 'voice.ping', to: owner.user.id, kind, x: 0.5, y: 0.25 });
    }
    await a.waitFor(ofType('voice.ping', (e) => e.kind === 'missing'));
    await b.waitFor(ofType('voice.ping', (e) => e.kind === 'enemyvision'));
    for (const socket of [a, b]) {
      const seen = socket.events.filter(ofType('voice.ping'));
      assert.deepEqual(seen.map((e) => e.kind).sort(), [...KINDS].sort());
      assert.deepEqual(seen.filter((e) => e.from === guest.user.id).map((e) => e.kind), KINDS.slice(0, 4));
      assert.deepEqual(seen.filter((e) => e.from === owner.user.id).map((e) => e.kind), KINDS.slice(4));
    }

    // kinds the wheel does not have, lolPing's extras among them, and things that are not names at all
    for (const kind of ['generic', 'bait', 'caution', 'tick', 'sounds', 'Danger', 'danger ', '', '__proto__', 'constructor', 7, null, ['danger'], { kind: 'danger' }]) {
      b.send({ type: 'voice.ping', to: owner.user.id, kind, x: 0.5, y: 0.5 });
    }
    b.send({ type: 'voice.ping', to: owner.user.id, x: 0.5, y: 0.5 });
    b.send({ type: 'voice.state', muted: true }); // something that does come back, sent after them
    await a.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === guest.user.id && p.muted)));
    await pause(40);
    assert.equal(a.events.filter(ofType('voice.ping')).length, 8);
    assert.equal(b.events.filter(ofType('voice.error')).length, 0, 'what is not a ping is dropped without a word');
  });

  test('six pings in five seconds, whatever their kind, then one notice', async () => {
    const { owner, guest, a, b } = await call();
    for (let i = 0; i < 16; i += 1) b.send({ type: 'voice.ping', to: owner.user.id, kind: WHEEL[i % 8], x: 0.5, y: 0.5 });
    await b.waitFor(ofType('voice.error', (e) => e.code === 'slow_down'));
    b.send({ type: 'voice.state', deafened: true });
    await a.waitFor(ofType('voice.update', (e) => e.participants.some((p) => p.userId === guest.user.id && p.deafened)));
    assert.deepEqual(a.events.filter(ofType('voice.ping')).map((e) => e.kind), KINDS.slice(0, 6));
    assert.equal(b.events.filter(ofType('voice.error')).length, 1);
    // the limit is each person's own
    a.send({ type: 'voice.ping', to: owner.user.id, kind: 'enemyvision', x: 0.1, y: 0.9 });
    await b.waitFor(ofType('voice.ping', (e) => e.from === owner.user.id && e.kind === 'enemyvision'));
  });
});

describe("a server's own pictures and sounds for pings", () => {
  let dir;
  let own;
  let person;
  const put = (name, bytes) => fs.writeFileSync(path.join(dir, name), bytes);
  const fetchAs = (who, address, headers = {}) => fetch(`${own.base}${address}`, { headers: { ...(who ? { Cookie: who.cookie } : {}), ...headers } });

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-pings-'));
    // sounds, each under a name that says something else than its bytes
    put('danger.mp3', wav());
    put('push.wav', ogg);
    put('omw.ogg', mp3Tagged);
    put('allin.mp3', mp3Bare);
    put('tick.wav', wav(2));
    // not sounds, whatever they are called
    put('assist.wav', webp); // a picture
    put('needvision.wav', 'RIFF and then nothing that is a sound');
    put('needvision.mp3', '<script>alert(1)</script>');
    put('missing.ogg', Buffer.alloc(0));
    put('laugh.wav', wav()); // not a ping
    put('enemyvision.wav', Buffer.concat([wav(), Buffer.alloc(3 * 1024 * 1024)])); // a real sound, but too large
    fs.mkdirSync(path.join(dir, 'missing.wav')); // a folder
    // pictures: one named for what it is, one not, and ones that are no picture
    put('danger.png', png);
    put('push.gif', webp);
    put('omw.png', wav()); // a sound
    put('allin.png', '<svg onload="alert(1)">');
    put('tick.png', png); // the tick has no picture
    own = await startServer({ pingsDir: dir });
    person = await signUp(own);
  });
  after(async () => {
    await own.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('what the client is told: pictures by name, and sounds beside them', async () => {
    const { pingArt } = (await person.get('/me')).body;
    assert.deepEqual(Object.keys(pingArt).sort(), ['danger', 'push', 'sounds']);
    assert.match(pingArt.danger, /^\/api\/pings\/danger\?v=\w+$/);
    assert.match(pingArt.push, /^\/api\/pings\/push\?v=\w+$/);
    assert.deepEqual(Object.keys(pingArt.sounds).sort(), ['allin', 'danger', 'omw', 'push', 'tick']);
    for (const [name, address] of Object.entries(pingArt.sounds)) {
      assert.match(address, new RegExp(`^/api/pings/${name}/sound\\?v=\\w+$`));
    }
    // a client from before sounds reads only the names it knows, and finds addresses there
    for (const kind of ['danger', 'omw', 'assist', 'missing']) {
      assert.ok(pingArt[kind] === undefined || typeof pingArt[kind] === 'string');
    }
  });

  test('pictures and sounds are told by their bytes, not their names', async () => {
    const { pingArt } = (await person.get('/me')).body;
    const types = {};
    for (const [name, address] of Object.entries(pingArt.sounds)) {
      const res = await fetchAs(person, address);
      assert.equal(res.status, 200);
      types[name] = res.headers.get('content-type');
      await res.arrayBuffer();
    }
    assert.deepEqual(types, { danger: 'audio/wav', push: 'audio/ogg', omw: 'audio/mpeg', allin: 'audio/mpeg', tick: 'audio/wav' });

    const picture = await fetchAs(person, pingArt.push);
    assert.equal(picture.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), webp);
    assert.equal((await fetchAs(person, pingArt.danger)).headers.get('content-type'), 'image/png');
  });

  test('the sound route: the bytes as they are, with headers that stop a browser guessing or running them', async () => {
    const res = await fetchAs(person, '/api/pings/danger/sound');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/wav');
    assert.equal(res.headers.get('content-length'), String(wav().length));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(res.headers.get('cache-control'), 'private, max-age=604800');
    assert.equal(res.headers.get('accept-ranges'), 'none');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), wav());

    // a part is never served: asking for one gets the whole sound
    const part = await fetchAs(person, '/api/pings/danger/sound', { Range: 'bytes=0-3' });
    assert.equal(part.status, 200);
    assert.equal(part.headers.get('content-range'), null);
    assert.equal((await part.arrayBuffer()).byteLength, wav().length);

    // the picture route has the same guards
    const picture = await fetchAs(person, '/api/pings/danger');
    assert.equal(picture.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(picture.headers.get('content-security-policy'), "default-src 'none'; sandbox");

    // signed-in people only, and only by GET
    assert.equal((await fetchAs(null, '/api/pings/danger/sound')).status, 401);
    assert.equal((await person.post('/pings/danger/sound', {})).status, 405);
  });

  test('404 where there is no sound, or no such ping', async () => {
    const none = await person.get('/pings/assist/sound'); // its file is a picture
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, 'not_found');
    for (const name of ['needvision', 'missing', 'enemyvision', 'laugh', 'sounds', 'generic', '__proto__', '..%2Fdanger', 'danger.mp3']) {
      assert.equal((await person.get(`/pings/${name}/sound`)).status, 404, name);
    }
    for (const name of ['omw', 'allin', 'tick', 'assist', 'laugh']) {
      assert.equal((await person.get(`/pings/${name}`)).status, 404, name);
    }
  });

  test('a file that changes into something else stops being served at once', async () => {
    const quiet = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-pings-'));
    fs.writeFileSync(path.join(quiet, 'omw.wav'), wav());
    const other = await startServer({ pingsDir: quiet });
    try {
      const someone = await signUp(other);
      const address = (await someone.get('/me')).body.pingArt.sounds.omw;
      assert.equal((await fetch(`${other.base}${address}`, { headers: { Cookie: someone.cookie } })).status, 200);
      fs.writeFileSync(path.join(quiet, 'omw.wav'), '<html>not a sound any more</html>');
      assert.equal((await fetch(`${other.base}${address}`, { headers: { Cookie: someone.cookie } })).status, 404);
    } finally {
      await other.close();
      fs.rmSync(quiet, { recursive: true, force: true });
    }
  });

  test('a server with pictures and no sounds says nothing about sounds', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-pings-'));
    fs.writeFileSync(path.join(plain, 'allin.png'), png);
    const other = await startServer({ pingsDir: plain });
    try {
      const someone = await signUp(other);
      assert.deepEqual(Object.keys((await someone.get('/me')).body.pingArt), ['allin']);
      assert.equal((await someone.get('/pings/allin/sound')).status, 404);
    } finally {
      await other.close();
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
