import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { P } from '../public/perms.js';
import { STATIONS, QUEUE_MAX, IDLE_MS } from '../server/music.js';
import { startServer, signUp, makeSpace, pause } from './helpers.js';

// Music is made in the browser or played from this server's own files: nothing here reaches the internet.

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const read = (name) => fs.readFileSync(path.join(PUBLIC, name), 'utf8');

const roomOf = async (client, spaceId) => (await client.get(`/spaces/${spaceId}`)).body.space.rooms[0];
const newRoom = async (owner, spaceId, name) => (await owner.post(`/spaces/${spaceId}/rooms`, { name })).body.room;
const state = async (client, roomId) => (await client.get(`/rooms/${roomId}/music`)).body.music;
const act = (client, roomId, action, extra = {}) => client.post(`/rooms/${roomId}/music`, { action, ...extra });
const run = (client, roomId, tool, args = {}) => client.post(`/rooms/${roomId}/commands/run`, { connectionId: -1, tool, arguments: args });
const musicFor = (roomId, extra = () => true) => (event) => event.type === 'voice.music' && event.roomId === roomId && extra(event.music);
const titles = (music) => [music.current?.title ?? null, ...music.queue.map((track) => track.title)];

/** A second of silence as a WAV file: enough for the server to tell it is sound. */
function wav(seconds = 1) {
  const samples = Math.round(8000 * seconds);
  const bytes = Buffer.alloc(44 + samples);
  bytes.write('RIFF', 0, 'latin1');
  bytes.writeUInt32LE(36 + samples, 4);
  bytes.write('WAVEfmt ', 8, 'latin1');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(8000, 28);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34);
  bytes.write('data', 36, 'latin1');
  bytes.writeUInt32LE(samples, 40);
  bytes.fill(128, 44);
  return bytes;
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** Posts a file in a room and returns it as stored. */
async function postFile(client, roomId, bytes, name, type) {
  const { file } = (await client.upload(bytes, { name, type })).body;
  const posted = await client.post(`/rooms/${roomId}/messages`, { body: '', files: [file.token] });
  assert.equal(posted.status, 201);
  return file;
}

describe('the player of a room', () => {
  let server; let owner; let member; let outsider; let space; let room;

  before(async () => {
    server = await startServer();
    owner = await signUp(server);
    member = await signUp(server);
    outsider = await signUp(server);
    space = await makeSpace(owner, [member]);
    room = await roomOf(owner, space.id);
  });
  after(() => server.close());

  test('every room has one, empty until someone plays something', async () => {
    const seen = await member.get(`/rooms/${room.id}/music`);
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body.stations, STATIONS);
    assert.ok(STATIONS.length >= 3 && STATIONS.length <= 4);
    assert.equal(seen.body.queueMax, QUEUE_MAX);
    const { now, ...rest } = seen.body.music;
    assert.ok(Math.abs(now - Date.now()) < 2000, 'the answer carries the server clock');
    assert.deepEqual(rest, { roomId: room.id, enabled: true, current: null, queue: [], paused: false, startedAt: null, position: 0 });

    // a room you are not in looks like one that does not exist, and nothing is served without a session
    assert.equal((await outsider.get(`/rooms/${room.id}/music`)).status, 404);
    assert.equal((await outsider.get(`/rooms/${room.id}/music/files`)).status, 404);
    assert.equal((await act(outsider, room.id, 'play', { station: 'low-tide' })).status, 404);
    const anonymous = await fetch(`${server.base}/api/rooms/${room.id}/music`);
    assert.equal(anonymous.status, 401);
  });

  test('changing the music needs "Join voice" in the room, and a timeout takes it away', async () => {
    const quiet = await newRoom(owner, space.id, 'library');
    await owner.put(`/rooms/${quiet.id}/overrides`, { overrides: [{ roleId: 0, deny: P.CONNECT }] });
    const refused = await act(member, quiet.id, 'play', { station: 'low-tide' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, 'forbidden');
    assert.match(refused.body.error.message, /Join voice/);
    assert.equal((await member.get(`/rooms/${quiet.id}/music`)).status, 200, 'seeing what plays needs no more than seeing the room');
    // whoever administers the space keeps every permission, in any room
    assert.equal((await act(owner, quiet.id, 'play', { station: 'low-tide' })).status, 200);
    assert.equal((await state(member, quiet.id)).current.title, 'Low Tide');
    for (const action of ['pause', 'resume', 'skip', 'stop', 'clear']) assert.equal((await act(member, quiet.id, action)).status, 403, action);
    await act(owner, quiet.id, 'stop');

    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 60 });
    const timedOut = await act(member, room.id, 'play', { station: 'low-tide' });
    assert.equal(timedOut.status, 403);
    assert.equal(timedOut.body.error.code, 'timed_out');
    await owner.put(`/spaces/${space.id}/members/${member.user.id}/timeout`, { seconds: 0 });
    assert.equal((await act(member, room.id, 'play', { station: 'low-tide' })).status, 200);
    await act(member, room.id, 'stop');
  });

  test('what is asked for is checked', async () => {
    const code = async (body) => (await member.post(`/rooms/${room.id}/music`, body)).body.error?.code;
    assert.equal(await code({}), 'invalid_action');
    assert.equal(await code({ action: 'explode' }), 'invalid_action');
    assert.equal(await code({ action: 'play' }), 'invalid_track');
    assert.equal(await code({ action: 'play', station: 'low-tide', file: 'a'.repeat(32) }), 'invalid_track');
    assert.equal(await code({ action: 'play', station: 'no such station' }), 'invalid_station');
    assert.equal(await code({ action: 'play', station: 'low-tide', minutes: 0 }), 'invalid_minutes');
    assert.equal(await code({ action: 'play', station: 'low-tide', minutes: 1.5 }), 'invalid_minutes');
    assert.equal(await code({ action: 'add', file: 'https://example.org/song.mp3' }), 'invalid_file');
    assert.equal(await code({ action: 'add', file: 'a'.repeat(32) }), 'file_not_found');
    assert.equal(await code({ action: 'remove' }), 'invalid_track');
    assert.equal(await code({ action: 'remove', trackId: 'abcdefabcdef' }), 'track_not_found');
    assert.equal(await code({ action: 'length', trackId: 'abcdefabcdef', seconds: -1 }), 'invalid_length');
    for (const action of ['skip', 'pause', 'resume', 'stop', 'clear']) assert.equal(await code({ action }), 'nothing_playing', action);
    assert.equal((await state(member, room.id)).current, null);
  });

  test('the queue keeps its order through play, add, remove, clear and skip', async () => {
    const [low, night, glass, ember] = STATIONS.map((station) => station.name);
    const first = await act(member, room.id, 'add', { station: 'low-tide' });
    assert.equal(first.status, 200);
    assert.deepEqual(titles(first.body.music), [low], 'the first track added starts');
    const { current } = first.body.music;
    assert.equal(current.kind, 'station');
    assert.equal(current.station, 'low-tide');
    assert.ok(Number.isInteger(current.seed) && current.seed >= 0 && current.seed < 2 ** 32, 'a station carries the seed every browser plays it from');
    assert.equal(current.duration, null, 'a station plays until it is skipped unless minutes are given');
    assert.deepEqual(current.addedBy, { id: member.user.id, displayName: member.user.displayName });
    assert.match(current.id, /^[a-f0-9]{12}$/);

    await act(owner, room.id, 'add', { station: 'Night Shift', minutes: 5 }); // by name, as the command's form sends it
    await act(member, room.id, 'add', { station: 'glass-stairs' });
    let now = await state(owner, room.id);
    assert.deepEqual(titles(now), [low, night, glass]);
    assert.equal(now.queue[0].duration, 5 * 60_000);
    assert.equal(now.queue[0].addedBy.id, owner.user.id);

    // play puts a track in place of the playing one and leaves the rest of the queue alone
    now = (await act(owner, room.id, 'play', { station: 'ember-room' })).body.music;
    assert.deepEqual(titles(now), [ember, night, glass]);

    now = (await act(member, room.id, 'remove', { trackId: now.queue[0].id })).body.music;
    assert.deepEqual(titles(now), [ember, glass]);

    await act(member, room.id, 'add', { station: 'low-tide' });
    now = (await act(member, room.id, 'skip')).body.music;
    assert.deepEqual(titles(now), [glass, low]);

    // removing the playing track is skipping it
    now = (await act(member, room.id, 'remove', { trackId: now.current.id })).body.music;
    assert.deepEqual(titles(now), [low]);

    await act(member, room.id, 'add', { station: 'night-shift' });
    await act(member, room.id, 'add', { station: 'ember-room' });
    now = (await act(member, room.id, 'clear')).body.music;
    assert.deepEqual(titles(now), [low], 'clear empties what is queued and leaves what plays');

    now = (await act(member, room.id, 'skip')).body.music;
    assert.deepEqual(titles(now), [null], 'skipping the last track ends the music');
    assert.equal((await act(member, room.id, 'skip')).status, 409);
  });

  test('the queue holds only so many tracks', async () => {
    const hall = await newRoom(owner, space.id, 'hall');
    for (let index = 0; index < QUEUE_MAX; index += 1) assert.equal((await act(owner, hall.id, 'add', { station: 'low-tide' })).status, 200);
    const full = await act(owner, hall.id, 'add', { station: 'low-tide' });
    assert.equal(full.status, 409);
    assert.equal(full.body.error.code, 'queue_full');
    assert.equal((await act(owner, hall.id, 'play', { station: 'night-shift' })).status, 200, 'play takes the place of a track, so it still fits');
    assert.equal((await act(owner, hall.id, 'stop')).body.music.current, null);
  });

  test('play, pause, resume and skip say where everyone is by the server clock', async () => {
    const before = Date.now();
    const played = (await act(member, room.id, 'play', { station: 'night-shift' })).body.music;
    const after = Date.now();
    assert.equal(played.paused, false);
    assert.ok(played.startedAt >= before && played.startedAt <= after, 'it started when it was asked for');
    assert.ok(played.now >= played.startedAt && played.now <= after);
    assert.equal(played.position, played.now - played.startedAt);

    await pause(60);
    const paused = (await act(member, room.id, 'pause')).body.music;
    assert.equal(paused.paused, true);
    assert.equal(paused.startedAt, null, 'a paused track has no start: it stands at its position');
    assert.ok(paused.position >= 55 && paused.position < 2000, `paused ${paused.position} ms in`);
    await pause(40);
    const still = await state(owner, room.id);
    assert.equal(still.position, paused.position, 'time does not pass while paused');
    assert.equal((await act(owner, room.id, 'pause')).body.music.position, paused.position, 'pausing twice changes nothing');

    const resumed = (await act(owner, room.id, 'resume')).body.music;
    assert.equal(resumed.paused, false);
    assert.ok(Math.abs(resumed.startedAt - (resumed.now - paused.position)) <= 5, 'it goes on from where it stood');
    assert.ok(resumed.position >= paused.position && resumed.position < paused.position + 1000);
    assert.equal(resumed.current.id, played.current.id);
    assert.equal((await act(owner, room.id, 'resume')).body.music.startedAt, resumed.startedAt, 'resuming twice changes nothing');

    await act(member, room.id, 'add', { station: 'glass-stairs' });
    await act(member, room.id, 'pause');
    const skipAt = Date.now();
    const skipped = (await act(member, room.id, 'skip')).body.music;
    assert.equal(skipped.current.title, 'Glass Stairs');
    assert.equal(skipped.paused, false, 'the next track starts playing, even after a pause');
    assert.ok(skipped.startedAt >= skipAt && skipped.position < 1000, 'and from its beginning');
    await act(member, room.id, 'stop');
  });

  test('a station given minutes ends by itself, and the next track starts', async () => {
    const den = await newRoom(owner, space.id, 'den');
    const socket = await member.connect();
    await act(owner, den.id, 'play', { station: 'low-tide' });
    await act(owner, den.id, 'add', { station: 'night-shift' });
    // a file's length is set the same way a station's minutes are: the clock is the server's
    const wavFile = await postFile(owner, den.id, wav(), 'short.wav', 'audio/wav');
    const now = (await act(owner, den.id, 'play', { file: wavFile.token })).body.music;
    assert.equal(now.current.duration, null);
    await act(member, den.id, 'length', { trackId: now.current.id, seconds: 0.15 });
    const moved = await socket.waitFor(musicFor(den.id, (music) => music.current?.title === 'Night Shift'));
    assert.ok(moved.music.position < 500);
    assert.deepEqual(titles(await state(owner, den.id)), ['Night Shift']);
    await act(owner, den.id, 'stop');
    socket.close();
  });

  test('everyone who can see the room is told, with the server clock, and nobody else', async () => {
    const hidden = await newRoom(owner, space.id, 'crew');
    await owner.put(`/rooms/${hidden.id}/overrides`, { overrides: [{ roleId: 0, deny: P.VIEW }] });
    const [mine, theirs, elsewhere] = await Promise.all([owner.connect(), member.connect(), outsider.connect()]);

    const sent = Date.now();
    await act(owner, room.id, 'play', { station: 'glass-stairs', minutes: 30 });
    const event = await theirs.waitFor(musicFor(room.id, (music) => music.current !== null));
    assert.deepEqual(Object.keys(event).sort(), ['music', 'roomId', 'type']);
    assert.ok(event.music.now >= sent && event.music.now <= Date.now());
    assert.equal(event.music.current.title, 'Glass Stairs');
    assert.equal(event.music.current.duration, 30 * 60_000);
    assert.equal(event.music.startedAt, (await state(member, room.id)).startedAt);
    await mine.waitFor(musicFor(room.id, (music) => music.current !== null));

    await act(member, room.id, 'pause');
    assert.equal((await mine.waitFor(musicFor(room.id, (music) => music.paused))).music.startedAt, null);
    await act(member, room.id, 'stop');
    await mine.waitFor(musicFor(room.id, (music) => music.current === null));

    // a room the member cannot see: its music is not theirs to hear about
    await act(owner, hidden.id, 'play', { station: 'low-tide' });
    await mine.waitFor(musicFor(hidden.id));
    await act(owner, hidden.id, 'stop');
    await mine.waitFor(musicFor(hidden.id, (music) => music.current === null));
    await pause(40);
    assert.equal(theirs.events.some((e) => e.type === 'voice.music' && e.roomId === hidden.id), false);
    assert.equal(elsewhere.events.some((e) => e.type === 'voice.music'), false);
    for (const socket of [mine, theirs, elsewhere]) socket.close();
  });

  test('an audio file posted here can be played, and nothing else can', async () => {
    const song = await postFile(member, room.id, wav(), 'evening.wav', 'audio/wav');
    assert.equal(song.kind, 'audio');
    const picture = await postFile(member, room.id, PNG, 'cover.png', 'image/png');
    const loose = (await member.upload(wav(), { name: 'loose.wav', type: 'audio/wav' })).body.file; // uploaded, never posted
    const other = await signUp(server);
    const apart = await makeSpace(other, [], 'Elsewhere');
    const far = await postFile(other, (await roomOf(other, apart.id)).id, wav(), 'far.wav', 'audio/wav');

    const listed = (await owner.get(`/rooms/${room.id}/music/files`)).body.files;
    assert.deepEqual(listed.map((file) => file.name), ['evening.wav']);
    assert.equal(listed[0].token, song.token);
    assert.equal(listed[0].postedBy, member.user.displayName);

    const added = await act(owner, room.id, 'play', { file: song.token });
    assert.equal(added.status, 200);
    const { current } = added.body.music;
    assert.equal(current.kind, 'file');
    assert.equal(current.title, 'evening.wav');
    assert.deepEqual(current.file, { token: song.token, name: 'evening.wav', type: 'audio/wav', size: song.size });
    assert.equal(current.duration, null, 'its length is not known until a browser has loaded it');
    // each listener plays it from this server, by the address every attachment has
    const served = await member.download(song.token, { Range: 'bytes=0-3' });
    assert.equal(served.status, 206);
    assert.equal(served.headers.get('content-type'), 'audio/wav');

    assert.equal((await act(owner, room.id, 'add', { file: picture.token })).body.error.code, 'not_audio');
    assert.equal((await act(member, room.id, 'add', { file: loose.token })).body.error.code, 'file_not_found');
    assert.equal((await act(owner, room.id, 'add', { file: far.token })).body.error.code, 'file_not_found', 'a file posted where you cannot read is no track');
    assert.deepEqual(titles(await state(owner, room.id)), ['evening.wav']);

    // the first browser to load the file says how long it runs; later words are not taken
    const set = (await act(member, room.id, 'length', { trackId: current.id, seconds: 90.5 })).body.music;
    assert.equal(set.current.duration, 90_500);
    assert.equal((await act(owner, room.id, 'length', { trackId: current.id, seconds: 3 })).body.music.current.duration, 90_500);
    await act(owner, room.id, 'stop');
  });

  test('a direct conversation has a player too, for the two people in it', async () => {
    const dm = (await owner.post('/dms', { userId: member.user.id })).body;
    const roomId = dm.dm?.roomId ?? dm.roomId ?? dm.room?.id;
    assert.ok(Number.isInteger(roomId));
    assert.equal((await act(member, roomId, 'play', { station: 'ember-room' })).status, 200);
    assert.equal((await state(owner, roomId)).current.title, 'Ember Room');
    assert.equal((await outsider.get(`/rooms/${roomId}/music`)).status, 404);
    await act(owner, roomId, 'stop');
  });
});

describe('music as commands', () => {
  let server; let owner; let member; let outsider; let space; let room;

  before(async () => {
    server = await startServer();
    owner = await signUp(server);
    member = await signUp(server);
    outsider = await signUp(server);
    space = await makeSpace(owner, [member]);
    room = await roomOf(owner, space.id);
  });
  after(() => server.close());

  test('every space has the Music server without connecting anything', async () => {
    const seen = (await member.get(`/spaces/${space.id}/commands`)).body;
    assert.deepEqual(seen.servers, [], 'nothing is connected');
    assert.equal(seen.builtIn.length, 1);
    const [music] = seen.builtIn;
    assert.equal(music.id, -1, 'a built-in server has an id no connection can have');
    assert.equal(music.name, 'Music');
    assert.deepEqual(music.tools.map((tool) => tool.name), ['play', 'queue', 'skip', 'pause', 'resume', 'stop', 'nowplaying']);
    const play = music.tools[0];
    assert.deepEqual(play.schema.properties.station.enum, STATIONS.map((station) => station.name), 'the stations are a fixed choice in the form');
    assert.equal(play.schema.properties.minutes.type, 'integer');
    assert.equal(play.schema.properties.file.type, 'string');
    assert.deepEqual(play.fills, {});
    assert.ok(music.tools.every((tool) => tool.title && tool.description));
    assert.equal((await outsider.get(`/spaces/${space.id}/commands`)).status, 404);
  });

  test('the commands run the player of the room they are run in', async () => {
    const socket = await member.connect();
    const played = await run(member, room.id, 'play', { station: 'Low Tide' });
    assert.equal(played.status, 200);
    assert.equal(played.body.run.server, 'Music');
    assert.equal(played.body.run.tool, 'play');
    assert.equal(played.body.run.isError, false);
    assert.match(played.body.run.text, /^Now playing Low Tide\./);
    assert.match(played.body.run.text, /Join voice to hear it/);
    await socket.waitFor(musicFor(room.id, (music) => music.current?.title === 'Low Tide'));

    assert.match((await run(owner, room.id, 'queue', { station: 'Night Shift', minutes: 10 })).body.run.text, /Added Night Shift to the queue, at place 1\./);
    const listed = (await run(member, room.id, 'queue')).body.run.text;
    assert.match(listed, /^Now playing: Low Tide, a station added by /);
    assert.match(listed, /Up next:\n1\. Night Shift, added by /);
    assert.match((await run(member, room.id, 'nowplaying')).body.run.text, /^Now playing: Low Tide, a station added by .*, 0:0\d in\.\nUp next:/);

    assert.match((await run(member, room.id, 'pause')).body.run.text, /^Paused Low Tide\./);
    assert.equal((await state(owner, room.id)).paused, true);
    assert.match((await run(member, room.id, 'nowplaying')).body.run.text, /^Paused: Low Tide/);
    assert.match((await run(member, room.id, 'resume')).body.run.text, /^Playing Low Tide again\./);
    assert.equal((await state(owner, room.id)).paused, false);
    assert.match((await run(member, room.id, 'skip')).body.run.text, /^Skipped Low Tide\. Now playing Night Shift\./);
    assert.deepEqual(titles(await state(owner, room.id)), ['Night Shift']);
    assert.match((await run(member, room.id, 'stop')).body.run.text, /^Stopped the music/);
    assert.equal((await state(owner, room.id)).current, null);
    assert.match((await run(member, room.id, 'nowplaying')).body.run.text, /^Nothing is playing here\./);
    socket.close();
  });

  test('an audio file is asked for by its name', async () => {
    const song = await postFile(member, room.id, wav(), 'Harbour Lights.wav', 'audio/wav');
    const played = await run(owner, room.id, 'play', { file: 'harbour' });
    assert.match(played.body.run.text, /^Now playing Harbour Lights\.wav\./);
    assert.equal((await state(owner, room.id)).current.file.token, song.token);
    const missing = await run(owner, room.id, 'queue', { file: 'no such song' });
    assert.equal(missing.body.run.isError, true);
    assert.match(missing.body.run.text, /No audio file named "no such song"/);
    await run(owner, room.id, 'stop');
  });

  test('a command that cannot do what was asked says why', async () => {
    const report = async (client, tool, args) => (await run(client, room.id, tool, args)).body.run;
    const empty = await report(member, 'play', {});
    assert.equal(empty.isError, true);
    assert.match(empty.text, /Choose a station/);
    assert.equal((await report(member, 'play', { station: 'Low Tide', file: 'x' })).isError, true);
    assert.equal((await report(member, 'play', { station: 'Static' })).isError, true);
    assert.equal((await report(member, 'skip')).isError, true);
    assert.match((await report(member, 'pause')).text, /Nothing is playing here/);
    assert.equal((await state(member, room.id)).current, null);
    assert.equal((await run(member, room.id, 'dance')).status, 404);
    assert.equal((await member.post(`/rooms/${room.id}/commands/run`, { connectionId: -2, tool: 'play', arguments: {} })).status, 404);
  });

  test('running them needs "Use commands", and changing the music still needs "Join voice"', async () => {
    const quiet = await newRoom(owner, space.id, 'library');
    await owner.put(`/rooms/${quiet.id}/overrides`, { overrides: [{ roleId: 0, deny: P.CONNECT }] });
    const refused = (await run(member, quiet.id, 'play', { station: 'Low Tide' })).body.run;
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Join voice/);
    assert.equal((await state(member, quiet.id)).current, null);
    assert.equal((await run(member, quiet.id, 'nowplaying')).body.run.isError, false, 'asking what plays changes nothing');

    await owner.put(`/rooms/${quiet.id}/overrides`, { overrides: [{ roleId: 0, deny: P.COMMANDS }] });
    assert.equal((await run(member, quiet.id, 'play', { station: 'Low Tide' })).status, 403);
    assert.equal((await run(outsider, room.id, 'play', { station: 'Low Tide' })).status, 404);
  });

  test('an answer can be posted, marked as the Music command it came from', async () => {
    const { run: answer } = (await run(member, room.id, 'play', { station: 'Glass Stairs', minutes: 5 })).body;
    const posted = await member.post(`/rooms/${room.id}/commands/post`, { runId: answer.id });
    assert.equal(posted.status, 201);
    assert.match(posted.body.message.body, /^Now playing Glass Stairs\./);
    assert.deepEqual(posted.body.message.via, { server: 'Music', tool: 'play', args: 'station: Glass Stairs, minutes: 5', error: false, read: false, timer: false });
    await run(member, room.id, 'stop');
  });

  test('run in a thread, they play in the room the thread belongs to', async () => {
    const message = (await owner.post(`/rooms/${room.id}/messages`, { body: 'what shall we listen to?' })).body.message;
    const thread = (await owner.post(`/messages/${message.id}/thread`, { name: 'Requests' })).body.thread;
    assert.match((await run(member, thread.id, 'play', { station: 'Ember Room' })).body.run.text, /^Now playing Ember Room\./);
    assert.equal((await state(owner, room.id)).current.title, 'Ember Room');
    assert.equal((await state(owner, thread.id)).roomId, room.id, 'a thread shows its room\'s player');
    await run(member, thread.id, 'stop');
  });

  test('a built-in command cannot be put on a timer', async () => {
    const timer = await owner.post(`/rooms/${room.id}/timers`, { connectionId: -1, tool: 'play', arguments: { station: 'Low Tide' }, every: 600 });
    assert.equal(timer.status, 404);
    assert.equal(timer.body.error.code, 'command_not_found');
  });

  test('it is listed as built in, and a space can switch it off', async () => {
    const listed = (await owner.get(`/spaces/${space.id}/connections`)).body;
    assert.deepEqual(listed.connections, []);
    assert.equal(listed.builtIn.length, 1);
    assert.deepEqual({ id: listed.builtIn[0].id, key: listed.builtIn[0].key, name: listed.builtIn[0].name, enabled: listed.builtIn[0].enabled }, { id: -1, key: 'music', name: 'Music', enabled: true });
    assert.equal(listed.builtIn[0].tools.length, 7);
    assert.ok(listed.builtIn[0].about.length > 0);

    assert.equal((await member.put(`/spaces/${space.id}/builtins/music`, { enabled: false })).status, 403);
    assert.equal((await outsider.put(`/spaces/${space.id}/builtins/music`, { enabled: false })).status, 404);
    assert.equal((await owner.put(`/spaces/${space.id}/builtins/radio`, { enabled: false })).status, 404);
    assert.equal((await owner.put(`/spaces/${space.id}/builtins/music`, { enabled: 'no' })).body.error.code, 'invalid_enabled');
    assert.equal((await owner.del('/connections/-1')).status, 404, 'there is nothing to disconnect');

    await act(member, room.id, 'play', { station: 'low-tide' });
    const socket = await member.connect();
    const off = await owner.put(`/spaces/${space.id}/builtins/music`, { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.builtIn.enabled, false);
    const told = await socket.waitFor(musicFor(room.id, (music) => music.enabled === false));
    assert.equal(told.music.current, null, 'switching it off ends what was playing');
    await socket.waitFor((event) => event.type === 'commands.changed' && event.spaceId === space.id);

    assert.deepEqual((await member.get(`/spaces/${space.id}/commands`)).body.builtIn, []);
    assert.equal((await owner.get(`/spaces/${space.id}/connections`)).body.builtIn[0].enabled, false);
    assert.equal((await run(member, room.id, 'play', { station: 'Low Tide' })).status, 404);
    const refused = await act(owner, room.id, 'play', { station: 'low-tide' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, 'music_off');
    assert.equal((await state(member, room.id)).enabled, false);
    assert.equal(JSON.stringify((await owner.get(`/spaces/${space.id}/audit`)).body).includes('builtin.switch'), true);

    // another space is not touched, and it comes back when switched on
    const other = await makeSpace(owner, [], 'Second space');
    assert.equal((await owner.get(`/spaces/${other.id}/commands`)).body.builtIn.length, 1);
    assert.equal((await owner.put(`/spaces/${space.id}/builtins/music`, { enabled: true })).body.builtIn.enabled, true);
    await socket.waitFor(musicFor(room.id, (music) => music.enabled === true));
    assert.equal((await run(member, room.id, 'play', { station: 'Low Tide' })).status, 200);
    await run(member, room.id, 'stop');
    socket.close();
  });

  test('with commands turned off on the server, the player in the room still works', async () => {
    const plain = await startServer({ mcp: false });
    try {
      const host = await signUp(plain);
      const home = await makeSpace(host);
      const lobby = await roomOf(host, home.id);
      assert.equal((await run(host, lobby.id, 'play', { station: 'Low Tide' })).status, 404);
      assert.equal((await act(host, lobby.id, 'play', { station: 'low-tide' })).status, 200);
      assert.equal((await state(host, lobby.id)).current.title, 'Low Tide');
    } finally {
      await plain.close();
    }
  });
});

describe('a player ends with its room', () => {
  let server; let owner; let member; let space;

  before(async () => {
    server = await startServer({ voiceRecheckMs: 60 });
    owner = await signUp(server);
    member = await signUp(server);
    space = await makeSpace(owner, [member]);
  });
  after(() => server.close());

  test('deleting a room stops its music and lets go of its player', async () => {
    const doomed = await newRoom(owner, space.id, 'doomed');
    const socket = await member.connect();
    await act(owner, doomed.id, 'play', { station: 'low-tide' });
    await act(owner, doomed.id, 'add', { station: 'night-shift', minutes: 1 });
    assert.equal(server.app.sweepMusic(), 1, 'one room is playing');

    assert.equal((await owner.del(`/rooms/${doomed.id}`)).status, 200);
    const last = await socket.waitFor(musicFor(doomed.id, (music) => music.current === null));
    assert.deepEqual(last.music.queue, []);
    await socket.waitFor((event) => event.type === 'room.delete' && event.roomId === doomed.id);
    assert.equal(server.app.sweepMusic(), 0, 'nothing is kept for a room that is gone');
    assert.equal((await owner.get(`/rooms/${doomed.id}/music`)).status, 404);
    assert.equal((await act(owner, doomed.id, 'play', { station: 'low-tide' })).status, 404);
    socket.close();
  });

  test('deleting a space ends the players of its rooms', async () => {
    const brief = await makeSpace(owner, [], 'Brief');
    const lobby = await roomOf(owner, brief.id);
    await act(owner, lobby.id, 'play', { station: 'glass-stairs', minutes: 1 });
    assert.equal(server.app.sweepMusic(), 1);
    assert.equal((await owner.del(`/spaces/${brief.id}`)).status, 200);
    assert.equal(server.app.sweepMusic(), 0);
  });

  test('music goes on while someone is in voice, and stops when nobody has been for a while', async () => {
    const room = await roomOf(owner, space.id);
    const [caller, watcher] = await Promise.all([owner.connect(), member.connect()]);
    caller.send({ type: 'voice.join', roomId: room.id });
    await caller.waitFor((event) => event.type === 'voice.joined');
    const played = await run(member, room.id, 'play', { station: 'Low Tide' });
    assert.match(played.body.run.text, /Everyone in voice here hears it/);

    const later = Date.now() + IDLE_MS + 1000;
    assert.equal(server.app.sweepMusic(later), 1, 'someone is listening');
    assert.equal((await state(member, room.id)).current.title, 'Low Tide');

    caller.send({ type: 'voice.leave' });
    await caller.waitFor((event) => event.type === 'voice.left');
    assert.equal(server.app.sweepMusic(later + 1000), 1, 'it does not stop the moment the last person leaves');
    assert.equal(server.app.sweepMusic(later + IDLE_MS + 1000), 0);
    const told = await watcher.waitFor(musicFor(room.id, (music) => music.current === null));
    assert.equal(told.music.enabled, true);
    assert.equal((await state(member, room.id)).current, null);
    caller.close();
    watcher.close();
  });

  test('a playing file that is deleted is passed over', async () => {
    const room = await roomOf(owner, space.id);
    const { file } = (await owner.upload(wav(), { name: 'gone.wav', type: 'audio/wav' })).body;
    const message = (await owner.post(`/rooms/${room.id}/messages`, { body: 'one for the road', files: [file.token] })).body.message;
    await act(owner, room.id, 'play', { file: file.token });
    await act(owner, room.id, 'add', { station: 'ember-room' });
    assert.equal((await owner.del(`/messages/${message.id}`)).status, 200);
    assert.equal(server.app.sweepMusic(), 1);
    assert.deepEqual(titles(await state(owner, room.id)), ['Ember Room']);
    await act(owner, room.id, 'stop');
  });
});

describe('the music files the browser is sent', () => {
  const js = read('music.js');
  const css = read('music.css');
  const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '');

  test('they are served, and the page links the stylesheet', async () => {
    const server = await startServer();
    try {
      for (const [name, type] of [['music.js', 'text/javascript; charset=utf-8'], ['music.css', 'text/css; charset=utf-8']]) {
        const res = await fetch(`${server.base}/${name}`);
        assert.equal(res.status, 200, name);
        assert.equal(res.headers.get('content-type'), type, name);
        assert.match(res.headers.get('content-security-policy'), /^default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; /);
      }
    } finally {
      await server.close();
    }
    assert.match(read('index.html'), /<link rel="stylesheet" href="\/music\.css">/);
    assert.match(read('voice.js'), /import \{ createMusic \} from '\.\/music\.js';/);
  });

  test('every station the server names has a sound in the browser, and no other', () => {
    const made = [...js.matchAll(/^  '([a-z-]+)': \{$/gm)].map((match) => match[1]);
    assert.deepEqual(made.sort(), STATIONS.map((station) => station.id).sort());
  });

  test('a station is the same notes in every browser: the seed and the step decide them', async () => {
    const { STATION_IDS, stationNotes } = await import('../public/music.js');
    assert.deepEqual([...STATION_IDS].sort(), STATIONS.map((station) => station.id).sort());
    for (const id of STATION_IDS) {
      let differs = false;
      let most = 0;
      for (let n = 0; n < 400; n += 1) {
        const once = stationNotes(id, 4242, n);
        assert.deepEqual(once, stationNotes(id, 4242, n), `${id}, step ${n}`);
        assert.ok(once.step > 0);
        most = Math.max(most, once.notes.length);
        for (const note of once.notes) {
          assert.ok(['tone', 'bell', 'kick', 'hat', 'rim'].includes(note.kind));
          assert.ok(note.at >= 0 && note.at < once.step * 2 && note.level > 0 && note.level < 0.5, `${id}, step ${n}`);
        }
        if (JSON.stringify(once) !== JSON.stringify(stationNotes(id, 4243, n))) differs = true;
      }
      assert.ok(differs, `${id} should differ from one seed to the next`);
      assert.ok(most > 0 && most <= 12, `${id} starts at most a handful of notes in a step, not ${most}`);
    }
    assert.equal(stationNotes('no-such-station', 1, 0), null);
    assert.equal(stationNotes('constructor', 1, 0), null);
  });

  test('sound comes from this server or is made in the page, and never from elsewhere', () => {
    assert.doesNotMatch(js, /https?:\/\//, 'no address of another host');
    assert.doesNotMatch(js, /blob:|createObjectURL|data:audio/, 'nothing the content policy would refuse');
    assert.doesNotMatch(js, /ScriptProcessor|AudioWorklet|innerHTML|insertAdjacentHTML|\beval\(/);
    assert.match(js, /`\/api\/files\/\$\{[^}]+\}`/, 'a file is played from where attachments are served');
    assert.match(js, /setSinkId/, 'it follows the chosen speakers');
    assert.match(js, /localStorage/, 'its volume is kept on the device');
  });

  test('the words and the stylesheet keep the house rules', () => {
    for (const [name, text] of [['music.js', js], ['music.css', css], ['server/music.js', fs.readFileSync(path.join(PUBLIC, '..', 'server', 'music.js'), 'utf8')]]) {
      assert.doesNotMatch(text, /[\u2012-\u2015]/, `${name} has a long dash`);
    }
    assert.doesNotMatch(css, /backdrop-filter|gradient\(|@import|url\(/);
    const sizes = [...withoutComments(css).matchAll(/font(?:-size)?\s*:[^;}]*?(\d+(?:\.\d+)?)(px|rem|em)\b/g)];
    assert.ok(sizes.length > 0);
    for (const [, amount, unit] of sizes) assert.ok(Number(amount) * (unit === 'px' ? 1 : 15) >= 11, `text of ${amount}${unit} is too small`);
    // a state is said in words as well as shown: playing, paused and muted are all written out
    for (const word of ['Playing', 'Paused', 'Pause', 'Resume', 'Skip', 'Queue', 'Mute music', 'Unmute music']) assert.ok(js.includes(`'${word}'`), word);
  });
});
