// Music: every room has a player, with nothing to connect. It holds a queue of
// tracks, which one is playing, and when it started by this server's clock.
// That is all the server does: no sound passes through it. Each browser in the
// room's call plays the track itself, at the place the shared clock says.
//
// A track is one of two things. A station is made in the browser as it plays,
// from a seed the server picks, so everyone in the call hears the same notes.
// A file is an audio attachment already kept on this server, played by each
// browser from this server. Nothing is ever fetched from anywhere else.
//
// Anyone who can see a room sees what plays there. Changing it needs the
// room's "Join voice" permission. The player is kept in memory: it ends when
// its room goes, when the server stops, and when nobody has been in the room's
// voice for a while.
//
// The player is also a built-in MCP server named Music. It answers the same
// two questions a connected server is asked over HTTP (tools/list, tools/call),
// but in process, so server/commands.js can offer its tools as commands in
// every room: /play, /queue, /skip, /pause, /resume, /stop, /nowplaying.

import crypto from 'node:crypto';

/** The stations every browser can make. public/music.js holds how each one sounds, by id. */
export const STATIONS = [
  { id: 'low-tide', name: 'Low Tide', about: 'Slow pads that drift from chord to chord.' },
  { id: 'night-shift', name: 'Night Shift', about: 'A soft, steady beat with a low bass.' },
  { id: 'glass-stairs', name: 'Glass Stairs', about: 'A bright arpeggio that climbs and falls.' },
  { id: 'ember-room', name: 'Ember Room', about: 'A low drone with bells far off.' },
];

export const QUEUE_MAX = 50;       // tracks one room holds, the playing one included
export const IDLE_MS = 10 * 60 * 1000; // how long a player goes on with nobody in voice
const MINUTES_MAX = 600;
const LENGTH_MAX_S = 12 * 60 * 60;
const FILES_SHOWN = 50;
const BUILT_IN = 'music';
const ACTIONS = new Set(['play', 'add', 'skip', 'pause', 'resume', 'stop', 'remove', 'clear', 'length']);

const clock = (ms) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const rest = String(seconds % 60).padStart(2, '0');
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${rest}`
    : `${Math.floor(seconds / 60)}:${rest}`;
};

/**
 * kit is what server/app.js hands every feature module.
 * inVoice(roomId) says how many people are in that room's call right now.
 */
export function createMusic(kit, { inVoice = () => 0 } = {}) {
  const { db, hub, route, v, HttpError, P, has, limit, roomAccess, roomAudience, requireVoice, ROOM_COLS } = kit;
  const players = new Map(); // roomId -> { roomId, queue, startedAt, position, paused, timer, heardAt }
  let stopped = false;

  const bad = (code, message) => new HttpError(400, code, message);
  const roomRow = (roomId) => db.get(`SELECT ${ROOM_COLS} FROM rooms WHERE id = ?`, roomId);

  // ------------------------------------------------------------ on or off

  /** A space can switch music off for itself. Direct conversations always have it. */
  const enabledIn = (spaceId) => !db.get('SELECT 1 AS off FROM builtins_off WHERE space_id = ? AND name = ?', spaceId, BUILT_IN);
  const enabledFor = (room) => !room.spaceId || enabledIn(room.spaceId);

  // ------------------------------------------------------------ the player

  const trackView = (track) => ({
    id: track.id, kind: track.kind, title: track.title, duration: track.duration, addedBy: track.addedBy, addedAt: track.addedAt,
    ...(track.kind === 'station' ? { station: track.station, seed: track.seed } : { file: track.file }),
  });

  /**
   * What plays in a room, as everyone who can see the room is told. `now` is this server's clock when
   * it was said: a browser sets its own beside it, and from then on knows how far into the track
   * everyone is. While it plays that is now - startedAt; while paused it is `position`.
   */
  function view(room, now = Date.now()) {
    const p = players.get(room.id);
    const [current = null, ...next] = p?.queue ?? [];
    return {
      roomId: room.id,
      now,
      enabled: enabledFor(room),
      current: current && trackView(current),
      queue: next.map(trackView),
      paused: Boolean(current && p.paused),
      startedAt: current && !p.paused ? p.startedAt : null,
      position: current ? (p.paused ? p.position : Math.max(0, now - p.startedAt)) : 0,
    };
  }

  const tell = (room) => hub.send(roomAudience(room), { type: 'voice.music', roomId: room.id, music: view(room) });

  function drop(roomId) {
    const p = players.get(roomId);
    if (!p) return false;
    clearTimeout(p.timer);
    players.delete(roomId);
    return true;
  }

  /** Sets the clock that ends the playing track, where its length is known. */
  function arm(p) {
    clearTimeout(p.timer);
    p.timer = null;
    const current = p.queue[0];
    if (stopped || !current || p.paused || current.duration === null) return;
    p.timer = setTimeout(() => ended(p.roomId, current.id), Math.max(0, p.startedAt + current.duration - Date.now()));
    p.timer.unref();
  }

  /** Starts whatever is first in the queue from its beginning. */
  function begin(p, now) {
    p.startedAt = now;
    p.position = 0;
    p.paused = false;
    arm(p);
  }

  /** Moves on to the next track, or ends the player when there is none. */
  function advance(p, now) {
    p.queue.shift();
    if (p.queue.length === 0) drop(p.roomId);
    else begin(p, now);
  }

  /** A track ran to its end. */
  function ended(roomId, trackId) {
    const p = players.get(roomId);
    if (stopped || !p || p.paused || p.queue[0]?.id !== trackId) return;
    const room = roomRow(roomId);
    if (!room) {
      drop(roomId);
      return;
    }
    advance(p, Date.now());
    tell(room);
  }

  const playerOf = (roomId, now) => {
    let p = players.get(roomId);
    if (!p) players.set(roomId, p = { roomId, queue: [], startedAt: now, position: 0, paused: false, timer: null, heardAt: now });
    return p;
  };

  const adder = (userId) => {
    const row = db.get('SELECT id, display_name AS displayName FROM users WHERE id = ?', userId);
    return { id: userId, displayName: row?.displayName ?? 'Someone' };
  };

  const newId = () => crypto.randomBytes(6).toString('hex');

  /** A station, by its id or by its name. */
  function stationOf(value) {
    const want = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const station = STATIONS.find((item) => item.id === want || item.name.toLowerCase() === want);
    if (!station) throw bad('invalid_station', `Choose one of the stations: ${STATIONS.map((item) => item.name).join(', ')}.`);
    return station;
  }

  function minutesOf(value) {
    if (value === undefined || value === null || value === '') return null;
    if (!Number.isInteger(value) || value < 1 || value > MINUTES_MAX) throw bad('invalid_minutes', `Minutes must be a whole number from 1 to ${MINUTES_MAX}.`);
    return value * 60_000;
  }

  function stationTrack(userId, station, duration, now) {
    return {
      id: newId(), kind: 'station', station: station.id, title: station.name, seed: crypto.randomInt(0x100000000),
      duration, addedBy: adder(userId), addedAt: now,
    };
  }

  const FILE_COLS = 'f.token, f.name, f.type, f.kind, f.size, m.room_id AS roomId';

  /**
   * An audio file kept on this server, for someone who may read the message it is attached to.
   * Only a file in a message counts: an upload nobody posted, a profile picture or an emoji is no track.
   */
  function fileTrack(userId, token, now) {
    const missing = new HttpError(404, 'file_not_found', 'That audio file is not on this server any more, or you cannot read where it was posted.');
    if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token)) throw bad('invalid_file', 'Name an audio file by the token it was posted with.');
    const row = db.get(`SELECT ${FILE_COLS} FROM files f JOIN messages m ON m.id = f.message_id WHERE f.token = ?`, token);
    if (!row) throw missing;
    try {
      roomAccess(userId, row.roomId);
    } catch {
      throw missing;
    }
    if (row.kind !== 'audio') throw bad('not_audio', 'Only an audio file can be played.');
    return {
      id: newId(), kind: 'file', title: row.name, file: { token: row.token, name: row.name, type: row.type, size: row.size },
      duration: null, addedBy: adder(userId), addedAt: now,
    };
  }

  /** The audio files posted in a room and its threads, newest first. */
  function filesIn(roomId, limitTo = FILES_SHOWN) {
    return db.all(
      `SELECT f.token, f.name, f.type, f.size, m.created_at AS postedAt, u.display_name AS postedBy
       FROM files f JOIN messages m ON m.id = f.message_id JOIN rooms r ON r.id = m.room_id JOIN users u ON u.id = m.author_id
       WHERE f.kind = 'audio' AND (r.id = ? OR r.parent_id = ?) ORDER BY m.id DESC, f.rowid LIMIT ?`,
      roomId, roomId, limitTo,
    );
  }

  /** The room whose player this is, for someone who can see it. A thread has none: its room's player is the one. */
  function home(userId, roomId) {
    const access = roomAccess(userId, roomId);
    return access.room.parentId ? roomAccess(userId, access.room.parentId) : access;
  }

  /** The same, for someone who may change what plays there. */
  function controlling(userId, roomId) {
    const access = home(userId, roomId);
    if (!enabledFor(access.room)) throw new HttpError(403, 'music_off', 'Music is switched off in this space.');
    if (!has(access.perms, P.CONNECT)) throw new HttpError(403, 'forbidden', 'Changing the music here needs the "Join voice" permission in this room.');
    requireVoice(access); // someone timed out can read, and no more
    return access;
  }

  /**
   * One change to a room's player, by someone already checked. Returns { said }, a sentence about what
   * happened, and tells everyone who can see the room.
   *   play    { track }   plays it now, in place of what was playing; the rest of the queue stays
   *   add     { track }   to the end of the queue; it starts if nothing is playing
   *   skip                on to the next track
   *   pause, resume
   *   stop                ends the player and empties the queue
   *   remove  { trackId } takes one track out; the playing one is skipped
   *   clear               empties the queue behind the playing track
   *   length  { trackId, seconds }  how long a file runs, as the first browser to load it found
   */
  function change(room, action, detail = {}) {
    const now = Date.now();
    let p = players.get(room.id);
    const current = p?.queue[0] ?? null;
    const nothing = () => new HttpError(409, 'nothing_playing', 'Nothing is playing here.');
    let said = '';

    switch (action) {
      case 'play': {
        p = playerOf(room.id, now);
        if (p.queue.length === 0) p.queue.push(detail.track);
        else p.queue[0] = detail.track;
        begin(p, now);
        said = `Now playing ${detail.track.title}.`;
        break;
      }
      case 'add': {
        if ((p?.queue.length ?? 0) >= QUEUE_MAX) throw new HttpError(409, 'queue_full', `The queue holds ${QUEUE_MAX} tracks. Skip or remove one first.`);
        p = playerOf(room.id, now);
        p.queue.push(detail.track);
        if (p.queue.length === 1) {
          begin(p, now);
          said = `Now playing ${detail.track.title}.`;
        } else {
          said = `Added ${detail.track.title} to the queue, at place ${p.queue.length - 1}.`;
        }
        break;
      }
      case 'skip': {
        if (!current) throw nothing();
        advance(p, now);
        said = players.has(room.id) ? `Skipped ${current.title}. Now playing ${p.queue[0].title}.` : `Skipped ${current.title}. The queue is empty, so the music stopped.`;
        break;
      }
      case 'pause': {
        if (!current) throw nothing();
        if (!p.paused) {
          p.position = Math.max(0, now - p.startedAt);
          p.paused = true;
          arm(p);
        }
        said = `Paused ${current.title}.`;
        break;
      }
      case 'resume': {
        if (!current) throw nothing();
        if (p.paused) {
          p.startedAt = now - p.position;
          p.paused = false;
          arm(p);
        }
        said = `Playing ${current.title} again.`;
        break;
      }
      case 'stop': {
        if (!current) throw nothing();
        drop(room.id);
        said = 'Stopped the music and emptied the queue.';
        break;
      }
      case 'remove': {
        const at = p?.queue.findIndex((track) => track.id === detail.trackId) ?? -1;
        if (at === -1) throw new HttpError(404, 'track_not_found', 'That track is not in the queue any more.');
        const [gone] = at === 0 ? [current] : p.queue.splice(at, 1);
        if (at === 0) advance(p, now);
        said = `Removed ${gone.title}.`;
        break;
      }
      case 'clear': {
        if (!current) throw nothing();
        p.queue.length = 1;
        said = 'Emptied the queue. What is playing goes on.';
        break;
      }
      case 'length': {
        // A file's length is not known until a browser has loaded it. The first to say so is believed.
        const track = p?.queue.find((item) => item.id === detail.trackId);
        if (!track || track.kind !== 'file' || track.duration !== null) return { said: '' };
        track.duration = Math.round(detail.seconds * 1000);
        if (track === current && !p.paused && now - p.startedAt >= track.duration) advance(p, now);
        else if (track === current) arm(p);
        break;
      }
      default:
        throw bad('invalid_action', 'That is not something the player can do.');
    }
    const after = players.get(room.id);
    if (after) after.heardAt = now;
    tell(room);
    return { said };
  }

  // ------------------------------------------------------------ ending on its own

  /**
   * Ends the players nobody is listening to: where the room is gone, where the playing file is gone,
   * and where nobody has been in the room's voice for a while. Returns how many players are left.
   */
  function sweep(now = Date.now()) {
    for (const p of [...players.values()]) {
      const room = roomRow(p.roomId);
      if (!room) {
        drop(p.roomId);
        continue;
      }
      if (inVoice(p.roomId) > 0) {
        p.heardAt = now;
      } else if (now - p.heardAt >= IDLE_MS) {
        drop(p.roomId);
        tell(room);
        continue;
      }
      const current = p.queue[0];
      if (current?.kind === 'file' && !db.get('SELECT 1 AS ok FROM files WHERE token = ? AND message_id IS NOT NULL', current.file.token)) {
        advance(p, Date.now());
        tell(room);
      }
    }
    return players.size;
  }
  const sweeper = setInterval(() => {
    if (players.size > 0) sweep();
  }, 60_000);
  sweeper.unref();

  /** A room is going away: its player ends first, while the people there can still be told. */
  function closeRoom(roomId) {
    const room = roomRow(roomId);
    if (drop(roomId) && room) tell(room);
  }

  /** The players of a whole space end: it is being deleted, or has switched music off. */
  function closeSpace(spaceId, { announce = false } = {}) {
    for (const roomId of [...players.keys()]) {
      const room = roomRow(roomId);
      if (room && room.spaceId !== spaceId) continue;
      drop(roomId);
      if (room && announce) tell(room);
    }
  }

  /** Switches music on or off for a space. Off ends what is playing there. */
  function setEnabled(spaceId, on) {
    if (on) db.run('DELETE FROM builtins_off WHERE space_id = ? AND name = ?', spaceId, BUILT_IN);
    else db.run('INSERT OR IGNORE INTO builtins_off (space_id, name) VALUES (?, ?)', spaceId, BUILT_IN);
    if (!on) closeSpace(spaceId);
    // Every room of the space is told, so the row in its voice strip comes or goes without a reload.
    for (const room of db.all(`SELECT ${ROOM_COLS} FROM rooms WHERE space_id = ? AND parent_id IS NULL`, spaceId)) tell(room);
  }

  // ------------------------------------------------------------ routes

  route('GET', '/rooms/:id/music', (ctx) => {
    const access = home(ctx.user.id, v.id(ctx.params.id));
    return { music: view(access.room), stations: STATIONS, queueMax: QUEUE_MAX };
  });

  // The audio files posted in this room: what the queue offers to play.
  route('GET', '/rooms/:id/music/files', (ctx) => {
    const access = home(ctx.user.id, v.id(ctx.params.id));
    return { files: filesIn(access.room.id) };
  });

  route('POST', '/rooms/:id/music', async (ctx) => {
    const access = controlling(ctx.user.id, v.id(ctx.params.id));
    limit(`music:${ctx.user.id}`, 30, 10_000);
    const body = await ctx.json();
    const { action } = body;
    if (typeof action !== 'string' || !ACTIONS.has(action)) throw bad('invalid_action', 'action must be one of play, add, skip, pause, resume, stop, remove, clear.');
    const detail = {};
    if (action === 'play' || action === 'add') {
      const now = Date.now();
      if ((body.station === undefined) === (body.file === undefined)) throw bad('invalid_track', 'Give a station or an audio file, one of the two.');
      detail.track = body.station !== undefined
        ? stationTrack(ctx.user.id, stationOf(body.station), minutesOf(body.minutes), now)
        : fileTrack(ctx.user.id, body.file, now);
    } else if (action === 'remove' || action === 'length') {
      if (typeof body.trackId !== 'string' || !/^[a-f0-9]{12}$/.test(body.trackId)) throw bad('invalid_track', 'Say which track, by its id.');
      detail.trackId = body.trackId;
      if (action === 'length') {
        if (typeof body.seconds !== 'number' || !Number.isFinite(body.seconds) || body.seconds < 0.1 || body.seconds > LENGTH_MAX_S) {
          throw bad('invalid_length', 'A track is between a moment and twelve hours long.');
        }
        detail.seconds = body.seconds;
      }
    }
    change(access.room, action, detail);
    return { music: view(access.room) };
  });

  // ------------------------------------------------------------ the built-in MCP server

  const pick = {
    station: {
      type: 'string', title: 'Station', enum: STATIONS.map((station) => station.name),
      description: `Made in each browser as it plays, the same for everyone. ${STATIONS.map((station) => `${station.name}: ${station.about}`).join(' ')}`,
    },
    file: { type: 'string', title: 'Audio file', maxLength: 200, description: 'Or the name of an audio file posted in this room. Part of the name is enough.' },
    minutes: { type: 'integer', title: 'Minutes', minimum: 1, maximum: MINUTES_MAX, description: 'How long a station plays. Left empty, it plays until someone skips it.' },
  };
  const none = { type: 'object', properties: {} };
  const TOOLS = [
    { name: 'play', title: 'Play music', description: 'Plays a station or an audio file now, in place of what is playing. Everyone in voice in this room hears it.', inputSchema: { type: 'object', properties: pick } },
    { name: 'queue', title: 'Add to the queue', description: 'Adds a station or an audio file to the end of the queue. With nothing chosen, it shows the queue.', inputSchema: { type: 'object', properties: pick } },
    { name: 'skip', title: 'Skip', description: 'Moves on to the next track in the queue.', inputSchema: none },
    { name: 'pause', title: 'Pause', description: 'Pauses the music for everyone in this room.', inputSchema: none },
    { name: 'resume', title: 'Resume', description: 'Goes on with the music where it was paused.', inputSchema: none },
    { name: 'stop', title: 'Stop', description: 'Stops the music and empties the queue.', inputSchema: none },
    { name: 'nowplaying', title: 'Now playing', description: 'Says what is playing in this room and what comes next.', inputSchema: none },
  ];

  /** What plays in a room and what follows, in words. */
  function inWords(room) {
    const state = view(room);
    if (!state.current) return 'Nothing is playing here. Run /play to start a station or an audio file posted in this room.';
    const sort = (track) => (track.kind === 'station' ? 'a station' : 'an audio file');
    const lines = [
      `${state.paused ? 'Paused' : 'Now playing'}: ${state.current.title}, ${sort(state.current)} added by ${state.current.addedBy.displayName}, ${clock(state.position)} in${state.current.duration === null ? '' : ` of ${clock(state.current.duration)}`}.`,
    ];
    if (state.queue.length === 0) lines.push('Nothing is queued after it.');
    else {
      lines.push('Up next:');
      state.queue.slice(0, 10).forEach((track, index) => lines.push(`${index + 1}. ${track.title}, added by ${track.addedBy.displayName}`));
      if (state.queue.length > 10) lines.push(`and ${state.queue.length - 10} more.`);
    }
    return lines.join('\n');
  }

  /** The track a command asks for: a station by name, or the newest audio file of the room whose name fits. */
  function askedTrack(userId, room, args, now) {
    const station = typeof args.station === 'string' && args.station.trim() !== '' ? args.station : null;
    const name = typeof args.file === 'string' ? args.file.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (station && name) throw bad('invalid_track', 'Choose a station or name an audio file, not both.');
    if (station) return stationTrack(userId, stationOf(station), minutesOf(args.minutes), now);
    if (!name) return null;
    const files = filesIn(room.id, 500);
    const want = name.toLowerCase();
    const found = files.find((file) => file.name.toLowerCase() === want) ?? files.find((file) => file.name.toLowerCase().includes(want));
    if (!found) throw new HttpError(404, 'file_not_found', `No audio file named "${name}" has been posted in this room. Post one in the chat first.`);
    return fileTrack(userId, found.token, now);
  }

  /** Runs one tool for the person and room the command was run by and in. Returns the answer's text. */
  function runTool(name, args, { userId, roomId }) {
    if (!Number.isInteger(userId) || !Number.isInteger(roomId)) throw bad('no_room', 'Music is played from a room.');
    if (name === 'nowplaying') {
      const access = home(userId, roomId);
      if (!enabledFor(access.room)) throw new HttpError(403, 'music_off', 'Music is switched off in this space.');
      return inWords(access.room);
    }
    const access = controlling(userId, roomId);
    const { room } = access;
    if (name === 'play' || name === 'queue') {
      const track = askedTrack(userId, room, args, Date.now());
      if (!track) {
        if (name === 'queue') return inWords(room);
        throw bad('invalid_track', 'Choose a station, or name an audio file posted in this room.');
      }
      const { said } = change(room, name === 'play' ? 'play' : 'add', { track });
      const hears = inVoice(room.id) > 0 ? 'Everyone in voice here hears it.' : 'Nobody is in voice here yet. Join voice to hear it.';
      return `${said} ${hears}`;
    }
    return change(room, name).said;
  }

  /**
   * One request as an MCP client sends it (JSON-RPC 2.0: tools/list or tools/call), answered here and
   * now. `context` says who runs the tool and in which room: what a session would carry over HTTP.
   * A tool that cannot do what was asked answers with isError and a sentence, as MCP has it.
   */
  function handle(request, context = {}) {
    const id = request?.id ?? null;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const refuse = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    const params = request?.params !== null && typeof request?.params === 'object' ? request.params : {};
    if (request?.method === 'tools/list') return reply({ tools: TOOLS });
    if (request?.method !== 'tools/call') return refuse(-32601, 'Method not found');
    if (!TOOLS.some((tool) => tool.name === params.name)) return refuse(-32602, 'Unknown tool');
    const args = params.arguments !== null && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
    try {
      return reply({ content: [{ type: 'text', text: runTool(params.name, args, context) }], isError: false });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return reply({ content: [{ type: 'text', text: err.message }], isError: true });
    }
  }

  /** The player as the commands system holds it: a server with an id below zero, always there. */
  const server = {
    id: -1,
    key: BUILT_IN,
    name: 'Music',
    about: 'Built into Harmonize. Plays stations made in your browser and audio files posted here, for everyone in voice in a room. Nothing is sent to another server.',
    handle,
    enabledIn,
    setEnabled,
  };

  return {
    server, view, change, sweep, closeRoom, closeSpace, enabledIn, setEnabled,
    stop() {
      stopped = true;
      clearInterval(sweeper);
      for (const roomId of [...players.keys()]) drop(roomId);
    },
  };
}
