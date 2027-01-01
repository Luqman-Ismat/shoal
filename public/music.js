// Music in a room: what plays, as a row in the room's voice strip, and the sound itself.
//
// The server keeps one player for each room: a queue, the playing track and when
// it started by the server's clock. It sends no sound. Only the window that
// holds the call plays, at the place the shared clock says, so everyone in the
// call hears the same thing within a fraction of a second. People who are not
// in voice see what plays and hear nothing.
//
// A track is one of two things:
//   a station  made here with Web Audio as it plays. Which notes fall on which
//              step is worked out from the track's seed and the step's number
//              alone, so every browser arrives at the same notes, and someone
//              who joins late comes in on the step everyone else is on.
//   a file     an audio attachment kept on this server, played from the address
//              every attachment has, and moved to the shared place in it.
//
// The sound is mixed with the call: it is silent while you are deafened, goes
// to the speakers chosen for the call, and has a volume and a mute of its own
// that are kept on this device.

import { h, fill, icon } from './dom.js';
import { P } from './perms.js';

const PREFS_KEY = 'harmonize.music';
const AHEAD = 1.6;   // seconds of notes kept scheduled ahead of the clock
const PUMP_MS = 250; // how often more are scheduled; a hidden tab is slowed to about a second, which AHEAD covers

function loadPrefs() {
  try {
    const held = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
    return { volume: Number.isFinite(held.volume) ? Math.min(1, Math.max(0, held.volume)) : 0.6, muted: held.muted === true };
  } catch {
    return { volume: 0.6, muted: false };
  }
}

// ------------------------------------------------------------------ stations

const hertz = (note) => 440 * 2 ** ((note - 69) / 12);

/** Numbers from 0 to 1 that are the same in every browser for the same seed and step. */
function dice(seed, step) {
  let t = (seed ^ Math.imul(step + 1, 0x9e3779b1)) >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), t | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const pickOf = (list, roll) => list[Math.floor(roll() * list.length)];

// Each station says how long a step is, in seconds, and which notes start in step n.
// A note is { kind, at, ... }: `at` is seconds into the step. Kinds are a tone
// (an oscillator with a slow or quick rise and fall), a kick, a hat, a rim and a bell.
const VOICES = {
  'low-tide': {
    // Slow pads: a chord every eight seconds, each fading in under the last.
    step: 8,
    notes(n, seed) {
      const chords = [[50, 57, 60, 65], [46, 53, 57, 62], [53, 57, 60, 64], [43, 53, 58, 62], [45, 52, 55, 60], [48, 55, 57, 62]];
      const drawn = (step) => Math.floor(dice(seed ^ 0x51ed, step)() * chords.length);
      const at = drawn(n);
      const chord = chords[n > 0 && at === drawn(n - 1) ? (at + 1) % chords.length : at]; // seldom the same chord twice
      const roll = dice(seed, n);
      const out = chord.map((note, index) => ({ kind: 'tone', at: index * 0.35, dur: 11, note, wave: 'sine', level: 0.085, attack: 3.2, release: 4.5 }));
      out.push({ kind: 'tone', at: 0, dur: 11, note: chord[0] - 12, wave: 'triangle', level: 0.07, attack: 3.5, release: 4.5 });
      if (roll() < 0.6) out.push({ kind: 'tone', at: 1 + roll() * 4, dur: 5, note: pickOf(chord, roll) + 12, wave: 'sine', level: 0.05, attack: 1.4, release: 3 });
      return out;
    },
  },
  'night-shift': {
    // A soft beat at 78 to the minute: sixteen steps a bar, a chord a bar.
    step: 60 / 78 / 4,
    notes(n, seed) {
      const bars = [[45, [0, 3, 7, 10]], [41, [0, 4, 7, 11]], [48, [0, 4, 7, 11]], [43, [0, 4, 7, 10]]];
      const bar = Math.floor(n / 16);
      const beat = n % 16;
      const [root, shape] = bars[(bar + Math.floor(dice(seed ^ 0x2f, 0)() * 4)) % 4];
      const roll = dice(seed, n);
      const out = [];
      if (beat === 0 || beat === 10 || (beat === 7 && roll() < 0.25)) out.push({ kind: 'kick', at: 0, level: 0.42 });
      if (beat === 4 || beat === 12) out.push({ kind: 'rim', at: 0, level: 0.13 });
      if (beat % 2 === 0) out.push({ kind: 'hat', at: 0, level: 0.03 + roll() * 0.03 });
      else if (roll() < 0.2) out.push({ kind: 'hat', at: 0, level: 0.02 });
      if (beat === 0 || beat === 10) out.push({ kind: 'tone', at: 0, dur: 0.55, note: root - 12, wave: 'sine', level: 0.2, attack: 0.01, release: 0.25 });
      if (beat === 0 || (beat === 6 && roll() < 0.5)) {
        for (const add of shape) out.push({ kind: 'tone', at: 0, dur: 1.4, note: root + 12 + add, wave: 'triangle', level: 0.04, attack: 0.02, release: 1, cutoff: 1400 });
      }
      return out;
    },
  },
  'glass-stairs': {
    // An arpeggio at 104 to the minute, up and down a chord over two octaves, with an echo.
    step: 60 / 104 / 4,
    echo: { time: 3 * (60 / 104 / 4), feedback: 0.34, mix: 0.3 },
    notes(n, seed) {
      const bars = [[57, [0, 3, 7, 12, 15, 19, 24]], [53, [0, 4, 7, 12, 16, 19, 24]], [60, [0, 4, 7, 12, 16, 19, 24]], [55, [0, 4, 7, 12, 16, 19, 24]]];
      const shapes = [
        (i) => i % 7,
        (i) => [0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1][i % 12],
        (i) => [0, 2, 1, 3, 2, 4, 3, 5, 4, 6, 5, 3, 4, 2, 3, 1][i % 16],
      ];
      const bar = Math.floor(n / 16);
      const beat = n % 16;
      const [root, ladder] = bars[(bar + Math.floor(dice(seed ^ 0x2f, 0)() * 4)) % 4];
      const shape = pickOf(shapes, dice(seed ^ 0x7a11, Math.floor(bar / 4))); // one way of climbing for every four bars
      const roll = dice(seed, n);
      const out = [];
      if (beat === 0) out.push({ kind: 'tone', at: 0, dur: 1.7, note: root - 12, wave: 'sine', level: 0.16, attack: 0.02, release: 0.9 });
      if (beat === 0 || roll() >= 0.12) {
        out.push({ kind: 'tone', at: 0, dur: 0.34, note: root + ladder[shape(beat)], wave: 'triangle', level: beat % 4 === 0 ? 0.1 : 0.07, attack: 0.005, release: 0.26 });
      }
      return out;
    },
  },
  'ember-room': {
    // A low drone that never quite settles, and bells a long way off.
    step: 4,
    notes(n, seed) {
      const roll = dice(seed, n);
      const out = [
        { kind: 'tone', at: 0, dur: 6.5, note: 38, wave: 'sawtooth', level: 0.05, attack: 2, release: 2.5, cutoff: 190 + roll() * 110 },
        { kind: 'tone', at: 0, dur: 6.5, note: 26, wave: 'sine', level: 0.15, attack: 2, release: 2.5 },
      ];
      if (n % 2 === 1) out.push({ kind: 'tone', at: 0.5, dur: 7, note: 45, wave: 'triangle', level: 0.035, attack: 3, release: 3 });
      const high = [62, 65, 67, 69, 72, 74, 77];
      if (roll() < 0.65) out.push({ kind: 'bell', at: roll() * 3.4, dur: 4.5, note: pickOf(high, roll), level: 0.05 + roll() * 0.04 });
      if (roll() < 0.22) out.push({ kind: 'bell', at: roll() * 3.4, dur: 4, note: pickOf(high, roll) - 12, level: 0.05 });
      return out;
    },
  },
};

/** The stations this page can make, by id. */
export const STATION_IDS = Object.keys(VOICES);

/**
 * The notes that start in one step of a station, and how long a step is: { step, notes }, or null
 * for a station this page does not know. The same seed and step give the same notes everywhere.
 */
export function stationNotes(station, seed, n) {
  const voice = Object.hasOwn(VOICES, station) ? VOICES[station] : null;
  return voice ? { step: voice.step, notes: voice.notes(n, seed) } : null;
}

/** A second of hiss for hats and rims: the same in every browser. */
function hissOf(ac) {
  const buffer = ac.createBuffer(1, Math.round(ac.sampleRate), ac.sampleRate);
  const data = buffer.getChannelData(0);
  const roll = dice(0x5eed, 0);
  for (let index = 0; index < data.length; index += 1) data[index] = roll() * 2 - 1;
  return buffer;
}

/**
 * Starts one note on the audio clock at `when`. `late` is how far into a long tone we already are,
 * for someone who came in while it sounds: it fades in quickly and ends when it would have.
 */
function soundNote(ac, out, hiss, note, when, late = 0) {
  const amp = ac.createGain();
  amp.connect(out);
  if (note.kind === 'tone' || note.kind === 'bell') {
    const osc = ac.createOscillator();
    osc.type = note.wave ?? 'sine';
    osc.frequency.value = hertz(note.note);
    const dur = note.dur - late;
    const end = when + dur;
    if (note.kind === 'bell') {
      // a bell rings at once and dies away, with a second, brighter voice that dies sooner
      amp.gain.setValueAtTime(0.0001, when);
      amp.gain.exponentialRampToValueAtTime(note.level, when + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, end);
      const over = ac.createOscillator();
      const overAmp = ac.createGain();
      over.frequency.value = hertz(note.note) * 2.76;
      overAmp.gain.setValueAtTime(note.level * 0.35, when);
      overAmp.gain.exponentialRampToValueAtTime(0.0001, when + dur * 0.35);
      over.connect(overAmp);
      overAmp.connect(out);
      over.start(when);
      over.stop(when + dur * 0.4);
      osc.connect(amp);
    } else {
      const attack = late > 0 ? Math.min(0.6, dur * 0.3) : Math.min(note.attack ?? 0.01, dur * 0.5);
      const release = Math.min(note.release ?? 0.1, Math.max(0.01, dur - attack));
      amp.gain.setValueAtTime(0, when);
      amp.gain.linearRampToValueAtTime(note.level, when + attack);
      amp.gain.setValueAtTime(note.level, end - release);
      amp.gain.linearRampToValueAtTime(0, end);
      if (note.cutoff) {
        const soften = ac.createBiquadFilter();
        soften.type = 'lowpass';
        soften.frequency.value = note.cutoff;
        osc.connect(soften);
        soften.connect(amp);
      } else {
        osc.connect(amp);
      }
    }
    osc.start(when);
    osc.stop(end + 0.05);
    return;
  }
  if (note.kind === 'kick') {
    const osc = ac.createOscillator();
    osc.frequency.setValueAtTime(130, when);
    osc.frequency.exponentialRampToValueAtTime(42, when + 0.14);
    amp.gain.setValueAtTime(note.level, when);
    amp.gain.exponentialRampToValueAtTime(0.0001, when + 0.32);
    osc.connect(amp);
    osc.start(when);
    osc.stop(when + 0.35);
    return;
  }
  // a hat or a rim: a moment of hiss through a narrow opening
  const source = ac.createBufferSource();
  source.buffer = hiss;
  const shape = ac.createBiquadFilter();
  const long = note.kind === 'rim' ? 0.11 : 0.05;
  shape.type = note.kind === 'rim' ? 'bandpass' : 'highpass';
  shape.frequency.value = note.kind === 'rim' ? 1700 : 7000;
  amp.gain.setValueAtTime(note.level, when);
  amp.gain.exponentialRampToValueAtTime(0.0001, when + long);
  source.connect(shape);
  shape.connect(amp);
  source.start(when, (when * 7.3) % 0.8, long + 0.02);
}

// ------------------------------------------------------------------ the page

// Marks the icon set has nothing for, as lines on a 24 unit grid, drawn the way dom.js draws its own.
const MARKS = {
  pause: 'M8.5 5v14M15.5 5v14',
  skip: 'M5 5l10 7-10 7zM19 5v14',
  note: 'M9 18V6l10-2v12M9 18a2.6 2.6 0 1 1-5.2 0A2.6 2.6 0 0 1 9 18zM19 16a2.6 2.6 0 1 1-5.2 0 2.6 2.6 0 0 1 5.2 0z',
  sound: 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11',
  soundOff: 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9.5l5 5M20.5 9.5l-5 5',
};
function mark(name) {
  const svg = icon(`music-${name}`); // a name the set does not have gives an empty line mark, to draw in
  svg.querySelector('path')?.setAttribute('d', MARKS[name]);
  return svg;
}

const megabytes = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/**
 * ctx: { api, toast, openDialog, me(), can(roomId, bit), redraw(),
 *        callRoomId()  the room whose call this window holds and is in, or null,
 *        deafened(), speaker()  the output device chosen for the call, or '',
 *        sound()       the page's AudioContext, sink  the element remote voices play in,
 *        needGesture() says that the browser holds sound back until the page is pressed }
 */
export function createMusic(ctx) {
  const prefs = loadPrefs();
  const rooms = new Map(); // roomId -> { music, loading, stale, failed }
  const told = new Set();  // files whose length this page has already reported
  let stations = [];
  let skew = null;         // the server's clock minus this one's, as best known
  let live = null;         // what sounds now: { track, startedAt, pump(), level(), stop() }
  let rig = null;          // what stations play through, made on first use
  let watching = null;     // the open queue: { roomId, draw }

  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch { /* private mode: the choice lasts until the page closes */ }
  };
  const loudness = () => prefs.volume * prefs.volume; // ears hear steps of loudness, not of size
  const route = (element) => {
    const speaker = ctx.speaker();
    if (speaker && element.setSinkId) element.setSinkId(speaker).catch(() => {});
  };
  /** A browser may hold sound back until the page is pressed. Being stopped on purpose is no such thing. */
  const blocked = (err) => {
    if (err?.name === 'NotAllowedError') ctx.needGesture();
  };
  /** Seconds into the playing track, by the clock everyone shares. */
  const position = (playing) => (Date.now() + (skew ?? 0) - playing.startedAt) / 1000;

  // ------------------------------------------------------------- what the server says

  /** Takes in what plays in a room, as a request answered it or the server announced it. */
  function take(music) {
    if (!music || !Number.isInteger(music.roomId)) return;
    const held = rooms.get(music.roomId);
    if (held?.music && held.music.now > music.now && !held.stale) return; // older than what is already known
    // The server's clock beside ours. What it said took a moment to arrive, so the largest
    // difference seen is the nearest; it is let down slowly in case a clock was set.
    const sample = music.now - Date.now();
    skew = skew === null ? sample : Math.max(sample, skew - 5);
    rooms.set(music.roomId, { music });
    sync();
    if (watching?.roomId === music.roomId) watching.draw();
    ctx.redraw();
  }

  /** What is known of a room's player. Asked for the first time it is wanted, and again after a reconnect. */
  function entryOf(roomId) {
    let entry = rooms.get(roomId);
    if (!entry) rooms.set(roomId, entry = { music: null });
    if ((entry.music === null || entry.stale) && !entry.loading && !entry.failed) {
      entry.loading = true;
      ctx.api('GET', `/rooms/${roomId}/music`).then((data) => {
        if (Array.isArray(data.stations)) stations = data.stations;
        entry.loading = false;
        take(data.music);
      }, () => {
        entry.loading = false;
        entry.failed = true; // not asked again until the connection is made anew
      });
    }
    return entry;
  }

  /** Something the server sent about music. */
  function onEvent(event) {
    if (event.type === 'voice.music') take(event.music);
  }

  /** The picture was fetched afresh: what is held may be out of date, so it is asked for again when wanted. */
  function reset() {
    for (const [roomId, entry] of [...rooms]) {
      if (entry.music) {
        entry.stale = true;
        entry.failed = false;
      } else if (!entry.loading) rooms.delete(roomId);
    }
    if (ctx.callRoomId() !== null) sync();
  }

  async function send(roomId, action, extra = {}) {
    try {
      const { music } = await ctx.api('POST', `/rooms/${roomId}/music`, { action, ...extra });
      take(music);
      return true;
    } catch (err) {
      ctx.toast(err.message);
      // What is shown may be behind: someone else was quicker, or music was switched off here.
      const entry = rooms.get(roomId);
      if (entry) entry.stale = true;
      entryOf(roomId);
      return false;
    }
  }

  // ------------------------------------------------------------- the sound

  /** What stations play through: one volume, then the same kind of element a remote voice plays in. */
  function rigged() {
    if (rig) return rig;
    const ac = ctx.sound();
    const master = ac.createGain();
    master.gain.value = 0;
    let element = null;
    if (ac.createMediaStreamDestination) {
      // Through an audio element, so that it goes to the speakers chosen for the call.
      const out = ac.createMediaStreamDestination();
      master.connect(out);
      element = h('audio', { autoplay: true });
      element.srcObject = out.stream;
      ctx.sink.append(element);
    } else {
      master.connect(ac.destination);
    }
    rig = { ac, master, element, hiss: hissOf(ac) };
    return rig;
  }

  function playStation(track, startedAt) {
    const voice = Object.hasOwn(VOICES, track.station) ? VOICES[track.station] : null;
    if (!voice) return null; // a station this page does not know how to make
    const { ac, master, element, hiss } = rigged();
    const bus = ac.createGain();
    const parts = [bus]; // everything made for this track, to be let go when it ends
    bus.connect(master);
    if (voice.echo) {
      const delay = ac.createDelay(2);
      const again = ac.createGain();
      const wet = ac.createGain();
      delay.delayTime.value = voice.echo.time;
      again.gain.value = voice.echo.feedback;
      wet.gain.value = voice.echo.mix;
      bus.connect(delay);
      delay.connect(again);
      again.connect(delay);
      delay.connect(wet);
      wet.connect(master);
      parts.push(delay, again, wet);
    }
    if (element) {
      route(element);
      element.play().catch(blocked);
    }
    const playing = { track, startedAt, next: null, anchor: null };

    /** Schedules the notes of every step that begins within the next moment. */
    playing.pump = () => {
      const pos = position(playing);
      if (track.duration !== null && pos * 1000 >= track.duration) return; // over: the server moves on
      // Where a step falls on the audio clock. The two clocks drift apart slowly, so this is set
      // again only when it is off by more than a blink: steps keep their even spacing.
      const lead = ac.currentTime - pos;
      if (playing.anchor === null || Math.abs(lead - playing.anchor) > 0.04) playing.anchor = lead;
      const here = Math.max(0, Math.floor(pos / voice.step));
      // Coming in, or after the page slept: start from the step everyone is on.
      // One step back, so that a long tone begun in the last step is faded in and not missed.
      if (playing.next === null || playing.next < here - 1) playing.next = Math.max(0, here - 1);
      while (playing.next * voice.step < pos + AHEAD) {
        const start = playing.anchor + playing.next * voice.step;
        for (const note of voice.notes(playing.next, track.seed)) {
          const when = start + note.at;
          const late = ac.currentTime - when;
          if (late <= 0) soundNote(ac, bus, hiss, note, when);
          else if (note.kind === 'tone' && note.dur - late > 0.6) soundNote(ac, bus, hiss, note, ac.currentTime + 0.02, late);
        }
        playing.next += 1;
      }
    };
    playing.level = () => master.gain.setTargetAtTime(loudness(), ac.currentTime, 0.03);
    playing.stop = () => {
      clearInterval(playing.timer);
      bus.gain.setTargetAtTime(0, ac.currentTime, 0.02);
      // notes already on the clock die unheard
      setTimeout(() => {
        for (const node of parts) node.disconnect();
      }, 250);
    };
    playing.timer = setInterval(() => playing.pump(), PUMP_MS);
    return playing;
  }

  function playFile(roomId, track, startedAt) {
    const element = h('audio', { preload: 'auto' });
    element.src = `/api/files/${track.file.token}`;
    route(element);
    ctx.sink.append(element);
    const playing = { track, startedAt };

    /** Moves to the shared place in the file when this page has strayed from it. */
    playing.pump = () => {
      if (live !== playing || element.readyState < 1) return;
      const pos = position(playing);
      if (Number.isFinite(element.duration) && pos >= element.duration) {
        element.pause(); // over: the server moves on
        return;
      }
      if (Math.abs(element.currentTime - pos) > 0.35) element.currentTime = Math.max(0, pos);
      if (element.paused) element.play().catch(blocked);
    };
    element.addEventListener('loadedmetadata', () => {
      // The server cannot know how long a file runs. The first browser to load it says so.
      if (track.duration === null && Number.isFinite(element.duration) && element.duration > 0 && !told.has(track.id)) {
        told.add(track.id);
        ctx.api('POST', `/rooms/${roomId}/music`, { action: 'length', trackId: track.id, seconds: element.duration }).then(({ music }) => take(music), () => {});
      }
      playing.pump();
    });
    element.addEventListener('error', () => {
      if (live === playing) ctx.toast(`${track.title} could not be played here.`);
    });
    playing.level = () => {
      element.volume = Math.min(1, loudness());
    };
    playing.stop = () => {
      clearInterval(playing.timer);
      element.pause();
      element.removeAttribute('src');
      element.load();
      element.remove();
    };
    playing.timer = setInterval(() => playing.pump(), 2000);
    return playing;
  }

  function halt() {
    if (!live) return;
    live.stop();
    live = null;
  }

  /**
   * Makes the sound match what should be heard here: the playing track of the room whose call this
   * window holds, unless it is paused, you are deafened, or you muted the music or turned it right down.
   */
  function sync() {
    const roomId = ctx.callRoomId();
    const music = roomId === null ? null : entryOf(roomId).music;
    const track = music && music.enabled !== false && music.current && !music.paused ? music.current : null;
    if (!track || ctx.deafened() || prefs.muted || prefs.volume <= 0) {
      halt();
      return;
    }
    if (live?.track.id !== track.id) {
      halt();
      live = track.kind === 'file' ? playFile(roomId, track, music.startedAt) : playStation(track, music.startedAt);
      if (!live) return;
    }
    live.startedAt = music.startedAt;
    live.level();
    live.pump();
  }

  // ------------------------------------------------------------- the row in the voice strip

  const who = (track) => (track.addedBy.id === ctx.me()?.id ? 'you' : track.addedBy.displayName);
  const sort = (track) => (track.kind === 'station' ? 'Station' : 'File');

  function setVolume(value) {
    prefs.volume = Math.min(1, Math.max(0, value));
    savePrefs();
    sync();
  }

  function toggleMuted() {
    prefs.muted = !prefs.muted;
    savePrefs();
    sync();
    ctx.redraw();
  }

  /**
   * The music of a room, for its voice strip: what plays and who added it, pause and skip, and the
   * way to the queue. The window that holds the call has the volume too. Null where there is nothing
   * to show: music is switched off here, or nothing plays and this person may not start any.
   *   held  this window holds the call in this room, so the sound is made here
   *   here  this person is in this room's call, held here or in another window
   */
  function row(roomId, { held = false, here = false } = {}) {
    const music = entryOf(roomId).music;
    if (!music || music.enabled === false) return null;
    const may = ctx.can(roomId, P.CONNECT);
    const { current } = music;
    if (!current && !may) return null;
    // Drawing again must not take the keyboard away from the control someone is on.
    const active = document.activeElement;
    const focused = active?.closest?.('.music-row') ? active.dataset.musicKey : null;
    const button = (key, label, onclick, { art = null, pressed = null, title = label } = {}) => h('button', {
      class: 'music-btn', type: 'button', title, 'aria-label': title === label ? null : title, 'aria-pressed': pressed === null ? null : String(pressed),
      dataset: { musicKey: key }, onclick,
    }, art, h('span', null, label));
    const queued = music.queue.length;

    const el = h('div', { class: `music-row${current ? (music.paused ? ' paused' : ' playing') : ''}`, role: 'group', 'aria-label': 'Music in this room' },
      h('div', { class: 'music-now' },
        mark('note'),
        h('span', { class: 'label' }, 'Music'),
        current
          ? [
            h('span', { class: 'music-state' }, music.paused ? 'Paused' : 'Playing'),
            h('span', { class: 'music-title', title: current.title }, current.title),
            h('span', { class: 'music-by' }, `${sort(current)}, added by ${who(current)}`),
          ]
          : h('span', { class: 'music-by' }, 'Nothing is playing')),
      current && !here && h('div', { class: 'music-hint' }, 'Join voice to hear it'),
      current && here && !held && h('div', { class: 'music-hint' }, 'It plays in the window that holds your call'),
      current && held && ctx.deafened() && h('div', { class: 'music-hint' }, 'Not heard while you are deafened'),
      may && current && (music.paused
        ? button('toggle', 'Resume', () => send(roomId, 'resume'), { art: icon('play'), title: 'Resume the music for everyone here' })
        : button('toggle', 'Pause', () => send(roomId, 'pause'), { art: mark('pause'), title: 'Pause the music for everyone here' })),
      may && current && button('skip', 'Skip', () => send(roomId, 'skip'), { art: mark('skip'), title: 'Skip to the next track' }),
      held && current && h('label', { class: 'music-vol' },
        h('span', null, 'Volume'),
        h('input', {
          type: 'range', min: '0', max: '100', step: '1', value: String(Math.round(prefs.volume * 100)), 'aria-label': 'Music volume, for you alone',
          dataset: { musicKey: 'volume' },
          oninput: (event) => setVolume(Number(event.target.value) / 100),
        })),
      held && current && button('mute', prefs.muted ? 'Unmute' : 'Mute', toggleMuted, {
        art: mark(prefs.muted ? 'soundOff' : 'sound'), pressed: prefs.muted, title: prefs.muted ? 'Unmute music' : 'Mute music',
      }),
      (may || queued > 0) && button('queue', current ? (queued > 0 ? `Queue (${queued})` : 'Queue') : 'Add music', () => openQueue(roomId), {
        art: icon(current ? 'list' : 'listAdd'), title: current ? 'What plays next, and adding more' : 'Play a station or an audio file posted here',
      }));
    if (focused) {
      queueMicrotask(() => {
        if (el.isConnected && !el.contains(document.activeElement)) el.querySelector(`[data-music-key="${focused}"]`)?.focus();
      });
    }
    return el;
  }

  // ------------------------------------------------------------- the queue

  /** The queue of a room: what plays, what follows, and the stations and audio files that can be added. */
  function openQueue(roomId) {
    ctx.openDialog('Music', (body) => {
      let files = null; // the audio files posted in the room, once they are known
      let pressing = null; // the button whose work is under way: it is drawn anew when the answer comes
      const act = (key, label, work, cls = 'btn mini') => {
        const el = h('button', { class: cls, type: 'button', dataset: { musicKey: key } }, label);
        el.addEventListener('click', async () => {
          el.disabled = true;
          pressing = key;
          await work();
          pressing = null;
          el.disabled = false;
        });
        return el;
      };
      const part = (title) => h('h3', { class: 'music-part' }, title);
      const adders = (key, extra) => h('div', { class: 'row wrap' },
        act(`play-${key}`, 'Play now', () => send(roomId, 'play', extra)),
        act(`add-${key}`, 'Add to queue', () => send(roomId, 'add', extra)));

      function draw() {
        const music = entryOf(roomId).music;
        if (!music) {
          fill(body, h('p', { class: 'muted' }, 'Loading'));
          return;
        }
        if (music.enabled === false) {
          fill(body, h('p', { class: 'muted' }, 'Music is switched off in this space.'));
          return;
        }
        const may = ctx.can(roomId, P.CONNECT);
        const { current, queue } = music;
        // Drawing again must not take the keyboard away from the button someone is on.
        const focused = pressing ?? (body.contains(document.activeElement) ? document.activeElement.dataset.musicKey : null);
        fill(body,
          h('p', { class: 'muted' }, 'Music plays for everyone in voice in this room, and each person sets how loud it is for themselves. Anyone who may join voice here can change it.'),
          part(current ? (music.paused ? 'Paused' : 'Now playing') : 'Now playing'),
          current
            ? h('ul', { class: 'music-list' }, h('li', null,
              h('div', { class: 'music-what' }, h('strong', null, current.title), h('span', { class: 'muted' }, `${sort(current)}, added by ${who(current)}`)),
              may && h('div', { class: 'row wrap' },
                music.paused ? act('toggle', 'Resume', () => send(roomId, 'resume')) : act('toggle', 'Pause', () => send(roomId, 'pause')),
                act('skip', 'Skip', () => send(roomId, 'skip')),
                act('stop', 'Stop', () => send(roomId, 'stop'), 'btn mini danger'))))
            : h('p', { class: 'muted' }, 'Nothing is playing.'),
          queue.length > 0 && [
            part(`Up next: ${queue.length}`),
            h('ol', { class: 'music-list' }, queue.map((track) => h('li', null,
              h('div', { class: 'music-what' }, h('strong', null, track.title), h('span', { class: 'muted' }, `${sort(track)}, added by ${who(track)}`)),
              may && act(`remove-${track.id}`, 'Remove', () => send(roomId, 'remove', { trackId: track.id }))))),
            may && h('div', { class: 'row end' }, act('clear', 'Empty the queue', () => send(roomId, 'clear'))),
          ],
          may && [
            part('Stations'),
            h('p', { class: 'muted' }, 'Made in your browser as they play, the same for everyone. A station plays until someone skips it.'),
            h('ul', { class: 'music-list' }, stations.map((station) => h('li', null,
              h('div', { class: 'music-what' }, h('strong', null, station.name), h('span', { class: 'muted' }, station.about)),
              adders(station.id, { station: station.id })))),
            part('Audio files posted here'),
            files === null
              ? h('p', { class: 'muted' }, 'Looking for audio files')
              : files.length === 0
                ? h('p', { class: 'muted' }, 'No audio file has been posted in this room yet. Post one in the chat and it can be played from here.')
                : h('ul', { class: 'music-list' }, files.map((file) => h('li', null,
                  h('div', { class: 'music-what' }, h('strong', null, file.name), h('span', { class: 'muted' }, `${megabytes(file.size)}, posted by ${file.postedBy}`)),
                  adders(file.token, { file: file.token })))),
          ],
          !may && h('p', { class: 'muted' }, 'Changing the music here needs the "Join voice" permission in this room.'));
        if (focused) body.querySelector(`[data-music-key="${focused}"]`)?.focus();
      }

      watching = { roomId, draw };
      draw();
      ctx.api('GET', `/rooms/${roomId}/music/files`).then((data) => {
        files = data.files;
        if (watching?.draw === draw) draw();
      }, () => {
        files = [];
        if (watching?.draw === draw) draw();
      });
      // The stations come with a room's first answer; a room first heard of by an announcement has none yet.
      if (stations.length === 0) {
        ctx.api('GET', `/rooms/${roomId}/music`).then((data) => {
          stations = data.stations ?? [];
          if (watching?.draw === draw) draw();
        }, () => {});
      }
    });
  }

  return {
    onEvent, reset, sync, row, openQueue,
    /** Is anything playing in this room? The strip shows itself for music as it does for people. */
    playing: (roomId) => Boolean(entryOf(roomId).music?.current),
  };
}
