// Voice, camera and screen sharing.
//
// Every browser in a room sends its sound and picture straight to every other
// browser there (a mesh), encrypted between them. The server only says who is
// in the room and passes their connection offers along.
//
// Each pair of browsers keeps one connection with four fixed lines, always in
// this order: microphone, camera, screen, the screen's sound. Turning a camera
// on or off swaps the track on its line, so nothing has to be agreed again.
// Whoever joined later makes the offer; the other answers.
//
// Pings are marks people put on a shared screen: hold on the picture, drag
// towards one of the eight on the wheel, let go. They go through the server to
// everyone in the call, as a place on the picture from 0 to 1 each way, so they
// land on the same spot whatever size each person sees the picture at.
// The wheel follows lolPing (github.com/darrenprx/lolPing, MIT): its eight
// pings and their order, slices told by angle around a middle that picks
// nothing, a tick as the pick changes, and how a mark lands and fades.

import { $, h, fill, icon } from './dom.js';
import { P } from './perms.js';
import { createMusic } from './music.js';

const SLOTS = ['mic', 'camera', 'screen', 'screenAudio'];
const KIND = { mic: 'audio', camera: 'video', screen: 'video', screenAudio: 'audio' };
const PREFS_KEY = 'harmonize.voice';
const DEFAULTS = {
  mic: '', speaker: '', camera: '', echo: true, noise: true, gain: true,
  cameraSize: 720, screenSize: 1080, screenRate: 30, sounds: true, pings: true, volumes: {}, hushed: {},
  layout: 'scene', // how a call with a screen in it is laid out: 'scene' or 'grid'
  inset: 'br', // the corner of the screen the camera lies over in a scene: t or b, then l or r
  preview: true, // look before you join: who is inside, your microphone, your speakers, your camera
};
// The wheel's pings, top first and then clockwise. `notes` is how a ping sounds where the
// server has no sound of its own for it.
export const PINGS = {
  danger: { label: 'Danger', icon: 'pingDanger', notes: [880, 660, 880] },
  push: { label: 'Push', icon: 'pingPush', notes: [520, 660, 780] },
  omw: { label: 'On my way', icon: 'pingOmw', notes: [520, 780] },
  allin: { label: 'All in', icon: 'pingAllin', notes: [660, 660, 990, 990] },
  assist: { label: 'Assist me', icon: 'pingAssist', notes: [600, 600, 900] },
  needvision: { label: 'Need vision', icon: 'pingNeedvision', notes: [740, 880] },
  missing: { label: 'Enemy missing', icon: 'pingMissing', notes: [700, 500] },
  enemyvision: { label: 'Enemy vision', icon: 'pingEnemyvision', notes: [880, 740, 620] },
};
export const WHEEL = Object.keys(PINGS);
const SLICE = 360 / WHEEL.length; // degrees each ping takes of the wheel
// The wheel at full size, measured from its middle: where picking starts, where the slices
// end, and where their pictures sit. A small picture gets a smaller wheel.
const WHEEL_IN = 40;
const WHEEL_OUT = 112;
const WHEEL_ICON = 76;
const PING_HOLD_MS = 170; // a press shorter than this, without moving, is an ordinary click
const PING_SHOW_MS = 3200;
const PING_SMALLEST = 200; // pictures narrower than this are too small to point at
const PING_MOST = 40; // marks one screen shows at once
const SOUND_PING = 0.5; // how loud a server's own sound plays, out of 1
const SOUND_TICK = 0.22;
const SOUND_OVERLAP = 3; // how many times one sound may play over itself
const SOUND_LONGEST = 5; // seconds of a sound that are played

/**
 * Which ping a drag of (dx, dy) picks, or null while still in the middle. A slice is told by
 * the angle alone, so dragging further than the wheel reaches still picks.
 */
export function pickPing(dx, dy, dead = WHEEL_IN) {
  if (Math.hypot(dx, dy) < dead) return null;
  const turn = (Math.atan2(dy, dx) * 180) / Math.PI + 90 + SLICE / 2; // 0 where the top slice begins
  return WHEEL[Math.floor((((turn % 360) + 360) % 360) / SLICE) % WHEEL.length];
}
const CAMERA_SIZES = [[360, 'Small (360p)'], [720, 'Clear (720p)'], [1080, 'Sharp (1080p)']];
const SCREEN_SIZES = [[720, '720p'], [1080, '1080p'], [1440, '1440p'], [0, 'As it is']];
const SCREEN_RATES = [[5, '5 a second, for text'], [15, '15 a second'], [30, '30 a second'], [60, '60 a second, for motion']];
const WHY_NO_MIC = {
  NotAllowedError: 'The microphone was not allowed, so you are listening only. The mute button tries again.',
  NotFoundError: 'No microphone was found, so you are listening only.',
  NotReadableError: 'The microphone is in use by something else, so you are listening only.',
  InsecureError: 'Microphones and cameras need HTTPS or localhost. You are listening only.',
};
const LEFT = {
  moved: 'You joined voice somewhere else, so this call ended here.',
  removed: 'A moderator took you out of the call.',
  access: 'You may no longer be in that voice room.',
  timed_out: 'You are timed out, so you left the call.',
  room_deleted: 'That room was deleted, so the call ended.',
};

function loadPrefs() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/**
 * ctx: { me(), send(event), toast, person(userId), avatar(user, size, options), room(roomId), can(roomId, bit),
 *        api, openDialog, confirmDialog, openProfile(userId), activeRoomId(), redraw(), limit(),
 *        remote: null, or in a side pane { join(roomId), roomId() } of the window that holds the call }
 */
export function createVoice(ctx) {
  const prefs = loadPrefs();
  const rooms = new Map(); // roomId -> the people in voice there, as the server tells it
  let rtc = { stunPort: null, iceServers: [], relayOnly: false };
  let pingArt = {}; // kind -> this server's own picture for it, where it has one
  let pingSound = {}; // kind, or "tick" -> this server's own sound for it, where it has one
  const ownSounds = new Map(); // a sound's address -> { buffer, playing: what is sounding now, failed }
  const call = {
    roomId: null,
    status: 'idle', // idle | joining | in
    muted: false,
    deafened: false,
    wasMuted: false,
    listenOnly: false,
    minimised: true, // the stage put away: the call is the strip in its room and in your dock
    auto: true, // the stage follows the pictures: it opens when someone shows one and goes when the last one ends
    focus: null, // the tile shown large
    tracks: { mic: null, camera: null, screen: null, screenAudio: null },
    peers: new Map(), // userId -> peer
    speaking: new Set(),
  };
  const tiles = new Map(); // key -> element
  const previews = new WeakMap(); // one of my tracks -> a stream to show it with
  const watchers = new WeakMap(); // a screen's tile -> what keeps its pings over the picture
  const lastHeard = new Map();
  // The score: each voice in the call you are in leaves a trace of how loud it was, a few times a
  // second, and the few who spoke last hold a line each (the floor). Everyone else listens.
  const FLOOR = 4;
  const TRAIL = 240; // samples kept for each voice: about 36 seconds
  const trail = new Map(); // userId -> Float32Array ring of levels 0..1
  let trailAt = 0;
  let floor = [];
  const rings = new Map(); // roomId -> the notice that someone is calling
  const sink = h('div', { hidden: true });
  const said = h('div', { class: 'sr', 'aria-live': 'polite' }); // pings, for people who cannot see them
  document.body.append(sink, said);
  // Music in a room is mixed with its call: music.js plays it into the same sink, and only in the window that holds the call.
  const music = createMusic({
    api: ctx.api, toast: ctx.toast, openDialog: ctx.openDialog, me: ctx.me, can: ctx.can, redraw: () => ctx.redraw(),
    callRoomId: () => (!ctx.remote && call.status === 'in' ? call.roomId : null),
    deafened: () => call.deafened, speaker: () => prefs.speaker, sound: () => sound(), sink, needGesture: () => needGesture(),
  });
  let audioCtx = null;
  let meter = null;
  let ticker = null;
  let wantsGesture = false;

  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch { /* private mode: the choice lasts until the page closes */ }
  };
  const myId = () => ctx.me().id;
  const peopleIn = (roomId) => rooms.get(roomId) ?? [];
  const entry = (userId) => peopleIn(call.roomId).find((p) => p.userId === userId) ?? null;
  const silenced = () => Boolean(entry(myId())?.silenced);
  const quiet = () => call.muted || call.listenOnly || silenced();
  const signal = (to, data) => ctx.send({ type: 'voice.signal', to, data });
  const sendState = () => ctx.send({
    type: 'voice.state', muted: call.muted || call.listenOnly, deafened: call.deafened,
    video: Boolean(call.tracks.camera), screen: Boolean(call.tracks.screen), pings: prefs.pings,
  });
  const draw = () => ctx.redraw();
  /** Is anyone in the call you are in showing a camera or a screen? Voices alone need no stage. */
  const pictures = () => Boolean(call.tracks.camera || call.tracks.screen) || peopleIn(call.roomId).some((p) => p.video || p.screen);
  /** Opens or puts away the stage because you said so; from then on it stays as you left it. */
  const setStage = (show) => {
    call.minimised = !show;
    call.auto = false;
    draw();
  };
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

  function iceServers() {
    const host = location.hostname.includes(':') ? `[${location.hostname}]` : location.hostname;
    return [...(rtc.stunPort ? [{ urls: `stun:${host}:${rtc.stunPort}` }] : []), ...rtc.iceServers];
  }

  // ------------------------------------------------------------- sound

  function sound() {
    audioCtx ??= new (window.AudioContext ?? window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  /** A short rising or falling note: someone came or went. */
  function blip(up) {
    if (!prefs.sounds) return;
    try {
      const audio = sound();
      const at = audio.currentTime;
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      tone.frequency.setValueAtTime(up ? 520 : 400, at);
      tone.frequency.linearRampToValueAtTime(up ? 700 : 300, at + 0.12);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.07, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.2);
      tone.connect(gain).connect(audio.destination);
      tone.start(at);
      tone.stop(at + 0.22);
    } catch { /* no sound is fine */ }
  }

  /** The few notes that go with a ping. */
  function chime(notes) {
    if (!prefs.sounds) return;
    try {
      const audio = sound();
      notes.forEach((hz, index) => {
        const at = audio.currentTime + 0.02 + index * 0.11;
        const tone = audio.createOscillator();
        const gain = audio.createGain();
        tone.type = 'triangle';
        tone.frequency.value = hz;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.16, at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
        tone.connect(gain).connect(audio.destination);
        tone.start(at);
        tone.stop(at + 0.25);
      });
    } catch { /* no sound is fine */ }
  }

  /** Fetches one of this server's own sounds and makes it ready to play. */
  function loadOwn(name) {
    const url = pingSound[name];
    if (!url || ownSounds.has(url)) return;
    const entry = { buffer: null, playing: [], failed: false };
    ownSounds.set(url, entry);
    fetch(url)
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('no sound'))))
      .then((bytes) => sound().decodeAudioData(bytes))
      .then((buffer) => { entry.buffer = buffer; })
      .catch(() => { entry.failed = true; }); // its notes play instead
  }

  /**
   * Plays this server's own sound for a ping, or for the wheel's tick. False where there is
   * none ready, so the caller plays its own notes. A sound plays over itself a few times at
   * most: one more hushes the oldest. A long sound is faded out.
   */
  function playOwn(name, volume) {
    const entry = ownSounds.get(pingSound[name]);
    if (!entry?.buffer) {
      loadOwn(name);
      return false;
    }
    try {
      const audio = sound();
      const at = audio.currentTime;
      while (entry.playing.length >= SOUND_OVERLAP) {
        const oldest = entry.playing.shift();
        oldest.gain.gain.cancelScheduledValues(at);
        oldest.gain.gain.setTargetAtTime(0.0001, at, 0.01);
        oldest.source.stop(at + 0.06);
      }
      const source = audio.createBufferSource();
      const gain = audio.createGain();
      const length = Math.min(entry.buffer.duration, SOUND_LONGEST);
      source.buffer = entry.buffer;
      gain.gain.setValueAtTime(volume, at);
      if (entry.buffer.duration > length) {
        gain.gain.setValueAtTime(volume, at + length - 0.4);
        gain.gain.linearRampToValueAtTime(0.0001, at + length);
      }
      source.connect(gain).connect(audio.destination);
      const playing = { source, gain };
      source.onended = () => {
        const index = entry.playing.indexOf(playing);
        if (index >= 0) entry.playing.splice(index, 1);
      };
      source.start(at, 0, length);
      entry.playing.push(playing);
      return true;
    } catch {
      return false;
    }
  }

  /** Gets the server's own sounds ready once a screen is shared, so the first ping already has its sound. */
  function warmOwn() {
    if (prefs.sounds) for (const name of [...WHEEL, 'tick']) loadOwn(name);
  }

  /** How a ping sounds: the server's own sound where it has one, its few notes otherwise. */
  function soundPing(kind) {
    if (prefs.sounds && !playOwn(kind, SOUND_PING)) chime(PINGS[kind].notes);
  }

  /** The tick as the wheel's pick moves to another ping. */
  function wheelTick() {
    if (!prefs.sounds || playOwn('tick', SOUND_TICK)) return;
    try {
      const audio = sound();
      const at = audio.currentTime;
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      tone.frequency.setValueAtTime(1500, at);
      tone.frequency.exponentialRampToValueAtTime(900, at + 0.03);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.05, at + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.045);
      tone.connect(gain).connect(audio.destination);
      tone.start(at);
      tone.stop(at + 0.05);
    } catch { /* no sound is fine */ }
  }

  function watchMic() {
    if (meter) meter.source.disconnect();
    meter = null;
    if (!call.tracks.mic) return;
    try {
      const audio = sound();
      const source = audio.createMediaStreamSource(new MediaStream([call.tracks.mic]));
      const analyser = audio.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      meter = { source, analyser, data: new Uint8Array(analyser.fftSize) };
    } catch { /* no meter: nobody sees you speak, but they hear you */ }
  }

  function myLevel() {
    if (!meter) return 0;
    meter.analyser.getByteTimeDomainData(meter.data);
    let peak = 0;
    for (const value of meter.data) peak = Math.max(peak, Math.abs(value - 128));
    return peak / 128;
  }

  /** Works out who is speaking and how loud, a few times a second. */
  function tick() {
    const now = Date.now();
    const mine = call.tracks.mic?.enabled ? myLevel() : 0;
    if (mine > 0.06) lastHeard.set(myId(), now);
    const levels = new Map([[myId(), Math.min(1, mine * 1.6)]]);
    for (const peer of call.peers.values()) {
      const level = peer.slots.mic?.receiver.getSynchronizationSources?.()[0]?.audioLevel ?? 0;
      const muted = Boolean(entry(peer.userId)?.muted);
      if (level > 0.02 && !muted) lastHeard.set(peer.userId, now);
      levels.set(peer.userId, muted ? 0 : Math.min(1, Math.sqrt(level) * 1.3));
    }
    for (const p of peopleIn(call.roomId)) {
      let ring = trail.get(p.userId);
      if (!ring) trail.set(p.userId, ring = new Float32Array(TRAIL));
      ring[trailAt] = levels.get(p.userId) ?? 0;
    }
    trailAt = (trailAt + 1) % TRAIL;
    const speaking = new Set([...lastHeard].filter(([, at]) => now - at < 450).map(([userId]) => userId));
    if (speaking.size !== call.speaking.size || ![...speaking].every((userId) => call.speaking.has(userId))) {
      call.speaking = speaking;
      paintSpeaking();
    }
    if (settleFloor()) draw();
    else paintScore();
  }

  /**
   * Who holds a line. Lines are given in the order people came; when all are held and someone else
   * speaks, the one silent for longest gives up theirs. So lines change hands seldom, and never
   * while their holder is speaking. Returns whether anything changed.
   */
  function settleFloor() {
    const ids = peopleIn(call.roomId).map((p) => p.userId);
    const before = floor.join();
    floor = floor.filter((id) => ids.includes(id));
    const seat = (id) => {
      if (floor.includes(id)) return;
      if (floor.length < FLOOR) {
        floor.push(id);
        return;
      }
      let out = -1;
      let oldest = Infinity;
      floor.forEach((held, at) => {
        const heard = lastHeard.get(held) ?? 0;
        if (!call.speaking.has(held) && heard < oldest) {
          oldest = heard;
          out = at;
        }
      });
      if (out >= 0) floor[out] = id;
    };
    for (const id of call.speaking) if (ids.includes(id)) seat(id);
    for (const id of ids) if (floor.length < FLOOR) seat(id);
    return floor.join() !== before;
  }

  /** Draws each line of the score: the newest sound at the right, sliding left as it ages. */
  function paintScore() {
    for (const canvas of document.querySelectorAll('canvas.lane-trace')) {
      const w = canvas.clientWidth;
      const hgt = canvas.clientHeight;
      if (!w || !hgt) continue;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(hgt * ratio)) {
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(hgt * ratio);
      }
      const g = canvas.getContext('2d');
      const levels = trail.get(Number(canvas.dataset.user));
      const step = 4;
      const count = Math.min(TRAIL, Math.floor(w / step));
      const mid = hgt / 2;
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.clearRect(0, 0, w, hgt);
      g.fillStyle = getComputedStyle(canvas).color;
      g.globalAlpha = 0.3;
      g.fillRect(0, Math.round(mid) - 0.5, w, 1);
      for (let i = 0; levels && i < count; i += 1) {
        const level = levels[(trailAt - 1 - i + TRAIL * 2) % TRAIL];
        if (level < 0.03) continue;
        const bar = Math.max(2, level * (hgt - 2));
        g.globalAlpha = 0.3 + 0.7 * (1 - i / count);
        g.fillRect(w - (i + 1) * step, mid - bar / 2, step - 1.5, bar);
      }
      g.globalAlpha = 1;
    }
  }

  function paintSpeaking() {
    for (const el of document.querySelectorAll('[data-voice-user]')) {
      el.classList.toggle('speaking', call.speaking.has(Number(el.dataset.voiceUser)));
    }
  }

  /** Browsers may hold sound back until the page is used; the next press lets it through. */
  function needGesture() {
    if (wantsGesture) return;
    wantsGesture = true;
    ctx.toast('Press anywhere to hear the call.');
    addEventListener('pointerdown', () => {
      wantsGesture = false;
      for (const audio of sink.querySelectorAll('audio')) audio.play().catch(() => {});
    }, { once: true });
  }

  /** Sets how loudly each person plays here: deafened, hushed by you, silenced by a moderator, or turned down. */
  function applyAudio() {
    for (const peer of call.peers.values()) {
      const off = call.deafened || Boolean(prefs.hushed[peer.userId]) || Boolean(entry(peer.userId)?.silenced);
      for (const audio of Object.values(peer.audio)) {
        audio.muted = off;
        audio.volume = clamp(prefs.volumes[peer.userId] ?? 1, 0, 1);
      }
    }
    if (call.tracks.mic) call.tracks.mic.enabled = !quiet();
    music.sync(); // the room's music follows the call: silent while deafened
  }

  // ------------------------------------------------------------- my devices

  async function openMic() {
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('insecure'), { name: 'InsecureError' });
    const audio = { echoCancellation: prefs.echo, noiseSuppression: prefs.noise, autoGainControl: prefs.gain };
    if (prefs.mic) audio.deviceId = { ideal: prefs.mic };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    return stream.getAudioTracks()[0];
  }

  /** Puts one of my tracks on its line to everyone, or takes it off with null. */
  function setSlot(slot, track) {
    const old = call.tracks[slot];
    if (old && old !== track) old.stop();
    call.tracks[slot] = track;
    for (const peer of call.peers.values()) {
      peer.slots[slot]?.sender.replaceTrack(track).catch(() => {});
      tune(peer);
    }
    if (!track) return;
    track.addEventListener('ended', () => {
      // unplugged, or sharing stopped from the browser's own bar
      if (call.tracks[slot] !== track) return;
      setSlot(slot, null);
      if (slot === 'screen') setSlot('screenAudio', null);
      if (slot === 'mic') {
        call.listenOnly = true;
        watchMic();
      }
      sendState();
      draw();
    });
  }

  async function useMic() {
    try {
      const track = await openMic();
      setSlot('mic', track);
      call.listenOnly = false;
    } catch (err) {
      setSlot('mic', null);
      call.listenOnly = true;
      ctx.toast(WHY_NO_MIC[err.name] ?? 'The microphone could not be used, so you are listening only.');
    }
    watchMic();
    applyAudio();
  }

  async function toggleMute() {
    if (call.status === 'idle') return;
    if (silenced()) {
      ctx.toast('A moderator has silenced you in this room.');
      return;
    }
    if (call.listenOnly) {
      await useMic();
      if (call.listenOnly) return;
      call.muted = false;
    } else {
      call.muted = !call.muted;
      if (!call.muted && call.deafened) call.deafened = false; // speaking up means hearing too
    }
    applyAudio();
    sendState();
    draw();
  }

  function toggleDeafen() {
    if (call.status === 'idle') return;
    call.deafened = !call.deafened;
    if (call.deafened) {
      call.wasMuted = call.muted;
      call.muted = true;
    } else {
      call.muted = call.wasMuted;
    }
    applyAudio();
    sendState();
    draw();
  }

  async function toggleCamera() {
    if (call.status !== 'in') return;
    if (call.tracks.camera) {
      setSlot('camera', null);
    } else {
      if (!ctx.can(call.roomId, P.VIDEO)) {
        ctx.toast('You may not share your camera in this room.');
        return;
      }
      try {
        const video = { height: { ideal: prefs.cameraSize }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 30 } };
        if (prefs.camera) video.deviceId = { ideal: prefs.camera };
        if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('insecure'), { name: 'InsecureError' });
        const stream = await navigator.mediaDevices.getUserMedia({ video });
        if (call.status !== 'in') {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        setSlot('camera', stream.getVideoTracks()[0]);
      } catch (err) {
        ctx.toast(err.name === 'NotAllowedError' ? 'The camera was not allowed.'
          : err.name === 'NotFoundError' ? 'No camera was found.'
            : err.name === 'InsecureError' ? 'Cameras need HTTPS or localhost.' : 'The camera could not be started.');
        return;
      }
    }
    sendState();
    draw();
  }

  async function toggleScreen() {
    if (call.status !== 'in') return;
    if (call.tracks.screen) {
      setSlot('screen', null);
      setSlot('screenAudio', null);
    } else {
      if (!ctx.can(call.roomId, P.VIDEO)) {
        ctx.toast('You may not share your screen in this room.');
        return;
      }
      if (!navigator.mediaDevices?.getDisplayMedia) {
        ctx.toast('This browser cannot share a screen.');
        return;
      }
      try {
        const video = { frameRate: { ideal: prefs.screenRate } };
        if (prefs.screenSize) video.height = { ideal: prefs.screenSize };
        const stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: true });
        if (call.status !== 'in') {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const [picture] = stream.getVideoTracks();
        const [noise] = stream.getAudioTracks();
        picture.contentHint = prefs.screenRate >= 30 ? 'motion' : 'detail';
        setSlot('screen', picture);
        setSlot('screenAudio', noise ?? null);
      } catch (err) {
        if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') ctx.toast('The screen could not be shared.');
        return; // choosing nothing is not an error
      }
    }
    sendState();
    draw();
  }

  // ------------------------------------------------------------- connections

  function createPeer(userId, offerer) {
    const pc = new RTCPeerConnection({ iceServers: iceServers(), iceTransportPolicy: rtc.relayOnly ? 'relay' : 'all' });
    const peer = {
      userId, pc, offerer, chain: Promise.resolve(), slots: {}, media: {}, audio: {},
      closed: false, state: 'connecting', retryAt: 0, retryTimer: null,
    };
    call.peers.set(userId, peer);
    if (offerer) {
      for (const slot of SLOTS) adopt(peer, slot, pc.addTransceiver(KIND[slot], { direction: 'sendrecv' }));
    }
    pc.addEventListener('negotiationneeded', () => {
      if (peer.offerer) offer(peer);
    });
    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate) signal(userId, { candidate: event.candidate.toJSON() });
    });
    pc.addEventListener('connectionstatechange', () => onState(peer));
    applyAudio();
    return peer;
  }

  /** Takes one line of a connection into use: what arrives on it, and what I send on it. */
  function adopt(peer, slot, transceiver) {
    peer.slots[slot] = transceiver;
    transceiver.direction = 'sendrecv';
    const stream = new MediaStream([transceiver.receiver.track]);
    peer.media[slot] = stream;
    if (KIND[slot] === 'audio') {
      const audio = h('audio', { autoplay: true });
      audio.srcObject = stream;
      sink.append(audio);
      peer.audio[slot] = audio;
      if (prefs.speaker && audio.setSinkId) audio.setSinkId(prefs.speaker).catch(() => {});
      audio.play().catch((err) => {
        if (err.name === 'NotAllowedError') needGesture();
      });
    }
    return transceiver.sender.replaceTrack(call.tracks[slot] ?? null).catch(() => {});
  }

  function report(err) {
    console.warn('voice:', err);
  }

  function offer(peer) {
    peer.chain = peer.chain.then(async () => {
      if (peer.closed || peer.pc.signalingState !== 'stable') return;
      await peer.pc.setLocalDescription();
      signal(peer.userId, { description: peer.pc.localDescription.toJSON() });
    }).catch(report);
  }

  async function apply(peer, data) {
    if (peer.closed) return;
    const { pc } = peer;
    if (data.description) {
      const { type, sdp } = data.description;
      if (type === 'offer' && !peer.offerer) {
        await pc.setRemoteDescription({ type, sdp });
        const lines = pc.getTransceivers();
        await Promise.all(SLOTS.map((slot, index) => (lines[index] && !peer.slots[slot] ? adopt(peer, slot, lines[index]) : null)));
        await pc.setLocalDescription();
        signal(peer.userId, { description: pc.localDescription.toJSON() });
        applyAudio();
        draw();
      } else if (type === 'answer' && peer.offerer && pc.signalingState === 'have-local-offer') {
        await pc.setRemoteDescription({ type, sdp });
      }
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch { /* a route that no longer applies */ }
    } else if (data.restart && peer.offerer) {
      pc.restartIce();
    }
  }

  function onSignal(from, data) {
    if (!data || typeof data !== 'object') return;
    let peer = call.peers.get(from);
    const isOffer = data.description?.type === 'offer';
    if (isOffer && peer?.offerer) {
      // They rejoined and are starting over, so we do too, as the one who answers.
      closePeer(peer);
      peer = null;
    }
    if (!peer) {
      if (!isOffer || !entry(from)) return;
      peer = createPeer(from, false);
    }
    const target = peer;
    target.chain = target.chain.then(() => apply(target, data)).catch(report);
  }

  function onState(peer) {
    if (peer.closed) return;
    const now = peer.pc.connectionState;
    const before = peer.state;
    peer.state = now === 'connected' ? 'connected' : now === 'failed' || now === 'disconnected' ? 'lost' : 'connecting';
    clearTimeout(peer.retryTimer);
    if (now === 'connected') tune(peer);
    if (now === 'failed') recover(peer);
    if (now === 'disconnected') {
      peer.retryTimer = setTimeout(() => {
        if (!peer.closed && peer.pc.connectionState !== 'connected') recover(peer);
      }, 4000);
    }
    if (before !== peer.state) draw();
  }

  /** Looks for a new way to reach someone. Whoever made the offer does the asking. */
  function recover(peer) {
    if (peer.closed) return;
    const wait = peer.retryAt - Date.now();
    if (wait > 0) {
      clearTimeout(peer.retryTimer);
      peer.retryTimer = setTimeout(() => recover(peer), wait);
      return;
    }
    peer.retryAt = Date.now() + 8000;
    if (peer.offerer) peer.pc.restartIce();
    else signal(peer.userId, { restart: true });
  }

  /** Shares the upload between everyone a picture goes to. */
  function tune(peer) {
    const others = Math.max(1, call.peers.size);
    const most = { camera: clamp(2_400_000 / others, 300_000, 1_500_000), screen: clamp(8_000_000 / others, 600_000, 4_000_000) };
    for (const slot of ['camera', 'screen']) {
      const sender = peer.slots[slot]?.sender;
      if (!sender?.track) continue;
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      params.encodings[0].maxBitrate = Math.round(most[slot]);
      if (slot === 'screen') params.encodings[0].maxFramerate = prefs.screenRate;
      sender.setParameters(params).catch(() => {});
    }
  }

  function closePeer(peer) {
    peer.closed = true;
    clearTimeout(peer.retryTimer);
    peer.pc.close();
    for (const audio of Object.values(peer.audio)) {
      audio.srcObject = null;
      audio.remove();
    }
    if (call.peers.get(peer.userId) === peer) call.peers.delete(peer.userId);
    lastHeard.delete(peer.userId);
    trail.delete(peer.userId);
  }

  // ------------------------------------------------------------- joining and leaving

  /**
   * Joins voice in a room. `ready`, from the preview, carries the microphone that is already open
   * ({ track, muted, camera }), so the browser is not asked a second time.
   */
  async function join(roomId, ready = null) {
    if (ctx.remote) {
      ctx.remote.join(roomId); // a side pane hands the call to the window that holds it
      return;
    }
    if (call.status === 'joining' || (call.roomId === roomId && call.status === 'in')) return;
    if (!window.RTCPeerConnection) {
      ctx.toast('This browser cannot make calls.');
      return;
    }
    if (call.roomId !== null) hangUp(); // the server moves us; this end lets go first
    dismissRing(roomId);
    call.roomId = roomId;
    call.status = 'joining';
    draw();
    if (ready) {
      const live = ready.track?.readyState === 'live';
      setSlot('mic', live ? ready.track : null);
      call.listenOnly = !live;
      call.muted = Boolean(ready.muted);
      call.wantCamera = Boolean(ready.camera);
      watchMic();
      applyAudio();
    } else {
      await useMic();
    }
    if (call.roomId !== roomId || call.status !== 'joining') {
      // left again while the browser was asking about the microphone
      if (call.roomId === null) setSlot('mic', null);
      return;
    }
    if (!ctx.send({ type: 'voice.join', roomId, muted: call.muted || call.listenOnly, deafened: call.deafened, pings: prefs.pings })) {
      ctx.toast('You are offline. Joining again once the connection is back.');
    }
  }

  /** Lets go of everything on this end. The server is told separately. */
  function hangUp() {
    for (const peer of [...call.peers.values()]) closePeer(peer);
    for (const slot of SLOTS) setSlot(slot, null);
    watchMic();
    clearInterval(ticker);
    ticker = null;
    if (document.fullscreenElement && $('callStage').contains(document.fullscreenElement)) document.exitFullscreen().catch(() => {});
    call.roomId = null;
    call.status = 'idle';
    call.focus = null;
    call.minimised = true;
    call.auto = true;
    call.listenOnly = false;
    call.speaking = new Set();
    lastHeard.clear();
    trail.clear();
    floor = [];
    paintSpeaking();
    music.sync(); // out of the call, its music stops here
  }

  function leave() {
    if (call.roomId === null) return;
    ctx.send({ type: 'voice.leave' });
    hangUp();
    blip(false);
    draw();
  }

  /** The connection to the server came back: the server has forgotten the call, so join it again. */
  function reconnected() {
    if (call.roomId === null) return;
    for (const peer of [...call.peers.values()]) closePeer(peer);
    call.status = 'joining';
    ctx.send({ type: 'voice.join', roomId: call.roomId, muted: call.muted || call.listenOnly, deafened: call.deafened, pings: prefs.pings });
    draw();
  }

  // ------------------------------------------------------------- what the server says

  function ring(roomId, userId) {
    if (ctx.remote) return; // the window that holds this pane rings
    dismissRing(roomId);
    const person = ctx.person(userId);
    const el = h('div', { class: 'toast ring', role: 'alert' },
      icon('phone'),
      h('span', null, `${person.displayName} is calling`),
      h('button', { class: 'btn primary', type: 'button', onclick: () => { location.hash = ctx.room(roomId)?.href ?? '#/'; join(roomId); } }, 'Join'),
      h('button', { class: 'btn', type: 'button', onclick: () => dismissRing(roomId) }, 'Not now'));
    $('toasts').append(el);
    rings.set(roomId, { el, timer: setTimeout(() => dismissRing(roomId), 30_000) });
    blip(true);
    setTimeout(() => {
      if (rings.has(roomId)) blip(true);
    }, 450);
  }

  function dismissRing(roomId) {
    const held = rings.get(roomId);
    if (!held) return;
    clearTimeout(held.timer);
    held.el.remove();
    rings.delete(roomId);
  }

  function onUpdate(roomId, participants) {
    const before = peopleIn(roomId);
    if (participants.length > 0) rooms.set(roomId, participants);
    else rooms.delete(roomId);
    const was = new Set(before.map((p) => p.userId));
    const now = new Set(participants.map((p) => p.userId));

    if (roomId === call.roomId && call.status === 'in') {
      for (const peer of [...call.peers.values()]) {
        if (!now.has(peer.userId)) closePeer(peer);
      }
      const came = participants.some((p) => !was.has(p.userId) && p.userId !== myId());
      const went = before.some((p) => !now.has(p.userId) && p.userId !== myId());
      if (came) blip(true);
      else if (went) blip(false);
      if (call.focus && !tileKeys(participants).includes(call.focus)) call.focus = null;
      // a screen that starts being shared takes the large place, unless you chose something yourself
      const shared = participants.find((p) => p.screen && !before.find((old) => old.userId === p.userId)?.screen && p.userId !== myId());
      if (shared && call.focus === null) call.focus = `${shared.userId}:screen`;
      applyAudio();
    } else if (ctx.room(roomId)?.dm) {
      const caller = participants.find((p) => p.userId !== myId());
      if (caller && before.length === 0 && !now.has(myId())) ring(roomId, caller.userId);
    }
    if (participants.length === 0 || now.has(myId())) dismissRing(roomId);
    draw();
  }

  /** Something the server sent about voice. */
  function onEvent(event) {
    switch (event.type) {
      case 'voice.update':
        onUpdate(event.roomId, event.participants);
        break;
      case 'voice.joined': {
        if (event.roomId !== call.roomId) {
          ctx.send({ type: 'voice.leave' }); // changed our mind while joining
          break;
        }
        rooms.set(event.roomId, event.participants);
        call.status = 'in';
        for (const p of event.participants) {
          if (p.userId !== myId() && !call.peers.has(p.userId)) createPeer(p.userId, true);
        }
        ticker ??= setInterval(tick, 150);
        if (call.tracks.camera || call.tracks.screen) sendState();
        // a screen that is already being shared is what a newcomer came to see
        // (in a scene it already is the programme; in the grid it is shown large)
        const sharing = event.participants.find((p) => p.screen && p.userId !== myId());
        if (sharing && call.focus === null && prefs.layout === 'grid') call.focus = `${sharing.userId}:screen`;
        if (call.wantCamera) {
          call.wantCamera = false;
          toggleCamera();
        }
        applyAudio();
        blip(true);
        draw();
        break;
      }
      case 'voice.left':
        if (event.roomId !== call.roomId) break;
        hangUp();
        if (LEFT[event.reason]) ctx.toast(LEFT[event.reason]);
        draw();
        break;
      case 'voice.signal':
        if (event.roomId === call.roomId && call.status === 'in') onSignal(event.from, event.data);
        break;
      case 'voice.ping':
        if (event.roomId === call.roomId && call.status === 'in') showPing(event);
        break;
      case 'voice.error':
        ctx.toast(event.message);
        if (call.status === 'joining') {
          hangUp();
          draw();
        }
        break;
      case 'voice.music':
        music.onEvent(event);
        break;
      default:
    }
  }

  /** Who is where, as /me tells it, and what browsers need to reach each other. */
  function applySnapshot(voice = {}, info = null, pictures = null) {
    if (pictures) {
      // Pictures by the ping's name, and under `sounds` the server's own sounds the same way.
      const { sounds, ...art } = pictures;
      pingArt = art;
      pingSound = sounds && typeof sounds === 'object' ? sounds : {};
      const kept = new Set(Object.values(pingSound));
      for (const url of [...ownSounds.keys()]) if (!kept.has(url)) ownSounds.delete(url);
    }
    rooms.clear();
    for (const [roomId, participants] of Object.entries(voice)) rooms.set(Number(roomId), participants);
    if (info) rtc = { stunPort: info.stunPort ?? null, iceServers: info.iceServers ?? [], relayOnly: Boolean(info.relayOnly) };
    music.reset(); // what plays where is asked for again
  }

  // ------------------------------------------------------------- the stage

  const tileKeys = (people) => people.flatMap((p) => [String(p.userId), ...(p.screen ? [`${p.userId}:screen`] : [])]);

  function previewOf(track) {
    if (!track) return null;
    if (!previews.has(track)) previews.set(track, new MediaStream([track]));
    return previews.get(track);
  }

  // ------------------------------------------------------------- pings

  /** Where the picture sits inside its tile, in the tile's own pixels, or null before the picture has a size. */
  function pictureBox(el) {
    const video = el.querySelector('video');
    if (video.hidden || !video.videoWidth || !video.videoHeight) return null;
    const frame = video.getBoundingClientRect();
    const scale = Math.min(frame.width / video.videoWidth, frame.height / video.videoHeight);
    const width = video.videoWidth * scale;
    const height = video.videoHeight * scale;
    return { left: (frame.width - width) / 2, top: (frame.height - height) / 2, width, height, frame };
  }

  /** Lays the layer that holds the pings exactly over the picture. */
  function placePings(el) {
    const box = pictureBox(el);
    const layer = el.querySelector('.ping-layer');
    if (!box || !layer) return null;
    layer.style.left = `${box.left}px`;
    layer.style.top = `${box.top}px`;
    layer.style.width = `${box.width}px`;
    layer.style.height = `${box.height}px`;
    return box;
  }

  /** A ping's picture: the server's own where it has one, the drawn icon otherwise. */
  const pingIcon = (kind) => (pingArt[kind]
    ? h('img', { class: 'ping-art', src: pingArt[kind], alt: '', draggable: 'false' })
    : icon(PINGS[kind].icon));

  const mayPing = (userId) => !silenced() && (userId === myId() || entry(userId)?.pings !== false);

  /** Hold on a shared screen, drag towards a ping, let go. Letting go in the middle, or Escape, sends nothing. */
  function armPings(el, userId, clicks) {
    const main = el.querySelector('.tile-main');
    main.append(h('span', { class: 'ping-layer', 'aria-hidden': 'true' }));
    warmOwn();
    let press = null;
    const open = () => {
      if (!press || press.wheel) return;
      const { width, height } = press.frame;
      const k = clamp(Math.min(width, height) / 300, 0.72, 1.15); // a small picture gets a smaller wheel
      const edge = WHEEL_OUT * k + 8;
      const at = (value, size) => (size > edge * 2 ? clamp(value, edge, size - edge) : size / 2);
      press.k = k;
      press.kind = null;
      press.name = h('span', { class: 'ping-name' }, 'Drag to pick');
      press.knob = h('span', { class: 'ping-knob' });
      press.wheel = h('span', { class: 'ping-wheel', 'aria-hidden': 'true' },
        h('span', { class: 'ping-ring' }),
        h('span', { class: 'ping-hot' }),
        WHEEL.map((kind, index) => {
          const slot = h('span', { class: 'ping-slot', dataset: { kind } }, pingIcon(kind));
          const turn = ((index * SLICE - 90) * Math.PI) / 180;
          slot.style.left = `${Math.cos(turn) * WHEEL_ICON * k}px`;
          slot.style.top = `${Math.sin(turn) * WHEEL_ICON * k}px`;
          return slot;
        }),
        h('span', { class: 'ping-core' }, press.name),
        press.knob);
      press.wheel.style.setProperty('--k', String(k));
      press.wheel.style.left = `${at(press.px, width)}px`;
      press.wheel.style.top = `${at(press.py, height)}px`;
      press.spot = h('span', { class: 'ping-spot', 'aria-hidden': 'true' });
      press.spot.style.left = `${press.px}px`;
      press.spot.style.top = `${press.py}px`;
      main.append(press.spot, press.wheel);
    };
    const close = () => {
      if (!press) return;
      clearTimeout(press.timer);
      press.wheel?.remove();
      press.spot?.remove();
      try {
        if (main.hasPointerCapture(press.id)) main.releasePointerCapture(press.id);
      } catch { /* nothing was held */ }
      press = null;
    };
    const choice = (event) => (press.wheel ? pickPing(event.clientX - press.cx, event.clientY - press.cy, WHEEL_IN * press.k) : null);
    main.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || press || !mayPing(userId)) return;
      const box = placePings(el);
      if (!box || box.width < PING_SMALLEST) return;
      const px = event.clientX - box.frame.left;
      const py = event.clientY - box.frame.top;
      const x = (px - box.left) / box.width;
      const y = (py - box.top) / box.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      press = { id: event.pointerId, cx: event.clientX, cy: event.clientY, px, py, x, y, frame: box.frame, wheel: null, timer: setTimeout(open, PING_HOLD_MS) };
      try {
        main.setPointerCapture(event.pointerId);
      } catch { /* the press still works while it stays over the picture */ }
    });
    main.addEventListener('pointermove', (event) => {
      if (!press || event.pointerId !== press.id) return;
      if (!press.wheel && Math.hypot(event.clientX - press.cx, event.clientY - press.cy) > 8) open();
      if (!press.wheel) return;
      // The knob shows the drag from the middle of the wheel, which matters where the wheel
      // could not open right under the pointer, at the edge of the picture.
      const dx = event.clientX - press.cx;
      const dy = event.clientY - press.cy;
      const far = Math.hypot(dx, dy);
      const reach = Math.min(far, WHEEL_OUT * press.k) / (far || 1);
      press.knob.style.left = `${dx * reach}px`;
      press.knob.style.top = `${dy * reach}px`;
      const kind = choice(event);
      if (kind === press.kind) return;
      press.kind = kind;
      for (const slot of press.wheel.querySelectorAll('.ping-slot')) slot.classList.toggle('on', slot.dataset.kind === kind);
      press.wheel.classList.toggle('picked', Boolean(kind));
      press.name.textContent = kind ? PINGS[kind].label : 'Drag to pick';
      if (!kind) {
        delete press.wheel.dataset.kind;
        return;
      }
      press.wheel.dataset.kind = kind; // the picked slice takes its ping's colour
      press.wheel.style.setProperty('--slice', String(WHEEL.indexOf(kind)));
      wheelTick();
    });
    main.addEventListener('pointerup', (event) => {
      if (!press || event.pointerId !== press.id) return;
      const opened = Boolean(press.wheel);
      const kind = choice(event);
      const { x, y } = press;
      close();
      if (!opened) return; // a plain click: the tile grows or shrinks as usual
      clicks.skip = true;
      setTimeout(() => { clicks.skip = false; }, 0);
      if (kind) ctx.send({ type: 'voice.ping', to: userId, kind, x, y });
    });
    main.addEventListener('pointercancel', close);
    main.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && press) {
        event.stopPropagation();
        close();
      }
    });
    main.addEventListener('contextmenu', (event) => {
      if (press?.wheel) event.preventDefault();
    });
    const video = el.querySelector('video');
    video.addEventListener('resize', () => placePings(el));
    if (window.ResizeObserver) {
      const watcher = new ResizeObserver(() => placePings(el));
      watcher.observe(el);
      watchers.set(el, watcher);
    }
  }

  /** A ping the server passed on: drawn on the screen it points at, with its sound. */
  function showPing(event) {
    const ping = PINGS[event.kind];
    const mine = event.from === myId();
    if (!ping || (!mine && prefs.hushed[event.from])) return;
    const who = mine ? 'You' : ctx.person(event.from).displayName;
    const el = tiles.get(`${event.to}:screen`);
    if (el && placePings(el)) {
      // A glow on the spot, three rings that spread from it, the ping itself, and its name with who sent it.
      const mark = h('span', { class: `ping${pingArt[event.kind] ? ' art' : ''}`, dataset: { kind: event.kind } },
        h('span', { class: 'ping-ground' }), h('i'), h('i'), h('i'),
        h('span', { class: 'ping-badge' }, pingIcon(event.kind)),
        h('span', { class: 'ping-text' }, h('b', null, ping.label), ` ${who}`));
      mark.style.left = `${event.x * 100}%`;
      mark.style.top = `${event.y * 100}%`;
      mark.classList.toggle('low', event.y > 0.8);
      const layer = el.querySelector('.ping-layer');
      layer.append(mark);
      while (layer.childElementCount > PING_MOST) layer.firstElementChild.remove();
      setTimeout(() => mark.remove(), PING_SHOW_MS);
    }
    soundPing(event.kind);
    const whose = event.to === myId() ? 'your screen' : `the screen of ${ctx.person(event.to).displayName}`;
    said.textContent = `${who} pinged ${ping.label} on ${whose}.`;
  }

  function makeTile(key, userId, screen) {
    const video = h('video', { autoplay: true, playsinline: true, hidden: true });
    video.muted = true; // sound plays through its own element, so it can be turned down per person
    const clicks = { skip: false }; // a press that became a ping must not also count as a click
    const el = h('div', { class: `tile${screen ? ' screen' : ' person'}` },
      h('button', {
        class: 'tile-main', type: 'button',
        onclick: () => {
          if (clicks.skip) return;
          call.focus = call.focus === key ? null : key;
          draw();
        },
      }, video, h('span', { class: 'tile-face' })),
      h('div', { class: 'tile-label' }),
      h('div', { class: 'tile-tools' },
        h('button', {
          class: 'icon-btn', type: 'button', title: 'Fill the screen', 'aria-label': 'Fill the screen',
          onclick: () => (document.fullscreenElement === el ? document.exitFullscreen() : el.requestFullscreen?.())?.catch?.(() => {}),
        }, icon('expand')),
        !screen && h('button', {
          class: 'icon-btn', type: 'button', title: 'Options for this person', 'aria-label': 'Options for this person',
          onclick: () => openPerson(call.roomId, userId),
        }, icon('more'))));
    el.dataset.key = key;
    if (!screen) {
      el.dataset.voiceUser = String(userId);
      armInset(el, clicks);
    } else armPings(el, userId, clicks);
    return el;
  }

  /**
   * The scene: while someone shows a screen, the call is laid out the way a broadcast is. The screen
   * is the programme and fills the stage, the camera of whoever shows it lies over one of its
   * corners, and everyone else is a row of sources under it. A call with a screen opens this way
   * unless you chose the grid, and a tile you pressed large still wins.
   */
  function sceneOf(people) {
    if (prefs.layout === 'grid' || call.focus !== null) return null;
    const sharer = people.find((p) => p.screen && p.userId !== myId()) ?? people.find((p) => p.screen);
    if (!sharer) return null;
    return { program: `${sharer.userId}:screen`, inset: sharer.video ? String(sharer.userId) : null };
  }

  /** In a scene the camera over the screen can be carried to another corner of it. */
  function armInset(el, clicks) {
    const main = el.querySelector('.tile-main');
    main.addEventListener('pointerdown', (event) => {
      if (!el.classList.contains('inset') || event.button !== 0) return;
      const from = { x: event.clientX, y: event.clientY };
      let carried = false;
      try {
        main.setPointerCapture(event.pointerId);
      } catch { /* the pointer is already gone */ }
      const move = (moved) => {
        const dx = moved.clientX - from.x;
        const dy = moved.clientY - from.y;
        if (!carried && Math.hypot(dx, dy) < 6) return;
        carried = true;
        clicks.skip = true;
        el.classList.add('carried');
        el.style.transform = `translate(${dx}px, ${dy}px)`;
      };
      const drop = (up) => {
        main.removeEventListener('pointermove', move);
        main.removeEventListener('pointerup', drop);
        main.removeEventListener('pointercancel', drop);
        el.classList.remove('carried');
        el.style.transform = '';
        if (!carried) return;
        const box = el.parentElement?.querySelector('.tile.program')?.getBoundingClientRect();
        if (box && up.type === 'pointerup') {
          prefs.inset = `${up.clientY < box.top + box.height / 2 ? 't' : 'b'}${up.clientX < box.left + box.width / 2 ? 'l' : 'r'}`;
          savePrefs();
        }
        setTimeout(() => { clicks.skip = false; }, 0);
        draw();
      };
      main.addEventListener('pointermove', move);
      main.addEventListener('pointerup', drop);
      main.addEventListener('pointercancel', drop);
    });
  }

  function updateTile(el, p, screen) {
    const me = p.userId === myId();
    const person = ctx.person(p.userId);
    const peer = call.peers.get(p.userId);
    const slot = screen ? 'screen' : 'camera';
    const stream = me ? previewOf(call.tracks[slot]) : (screen ? p.screen : p.video) ? peer?.media[slot] ?? null : null;
    const video = el.querySelector('video');
    if (video.srcObject !== stream) {
      video.srcObject = stream;
      if (stream) video.play().catch(() => {});
    }
    video.hidden = !stream;
    video.classList.toggle('mirror', me && !screen);
    const face = el.querySelector('.tile-face');
    face.hidden = Boolean(stream);
    if (!stream && face.dataset.for !== String(p.userId)) {
      face.dataset.for = String(p.userId);
      fill(face, ctx.avatar(person, 'large', { presence: false }));
    }
    const who = me ? `${person.displayName} (you)` : person.displayName;
    el.querySelector('.tile-main').setAttribute('aria-label',
      `${screen ? `The screen of ${who}` : who}. ${call.focus === el.dataset.key ? 'Shown large. Press to show everyone the same size.' : 'Press to show large.'}`);
    const note = me ? null : !peer || peer.state === 'connecting' ? 'Connecting' : peer.state === 'lost' ? 'Connection lost, trying again' : null;
    fill(el.querySelector('.tile-label'),
      !screen && h('span', { class: 'speak-mark', title: 'Speaking' }, icon('voice')),
      h('span', { class: 'name' }, screen ? `${who}: screen` : who),
      !screen && p.silenced && h('span', { class: 'mark', title: 'Silenced by a moderator' }, icon('lock'), h('span', { class: 'sr' }, 'Silenced by a moderator')),
      !screen && p.deafened && h('span', { class: 'mark', title: 'Not listening' }, icon('headphonesOff'), h('span', { class: 'sr' }, 'Not listening')),
      !screen && p.muted && !p.deafened && h('span', { class: 'mark', title: 'Muted' }, icon('micOff'), h('span', { class: 'sr' }, 'Muted')),
      !screen && !me && prefs.hushed[p.userId] && h('span', { class: 'mark', title: 'Muted for you' }, icon('voiceOff'), h('span', { class: 'sr' }, 'Muted for you')),
      note && h('span', { class: 'note' }, note),
      screen && !note && stream && h('span', { class: 'note' }, p.pings === false && !me ? 'Pings off' : 'Hold to ping'));
    el.classList.toggle('has-picture', screen || Boolean(me ? call.tracks.camera : p.video));
    el.classList.toggle('pingable', screen && mayPing(p.userId));
    el.classList.toggle('focused', call.focus === el.dataset.key);
    el.classList.toggle('speaking', !screen && call.speaking.has(p.userId));
  }

  function syncTiles(grid, people) {
    const mine = people.filter((p) => p.userId === myId());
    const ordered = [...mine, ...people.filter((p) => p.userId !== myId())];
    const wanted = [];
    for (const p of ordered) {
      wanted.push([String(p.userId), p, false]);
      if (p.screen) wanted.push([`${p.userId}:screen`, p, true]);
    }
    const keys = new Set(wanted.map(([key]) => key));
    for (const [key, el] of tiles) {
      if (keys.has(key)) continue;
      el.querySelector('video').srcObject = null;
      watchers.get(el)?.disconnect();
      el.remove();
      tiles.delete(key);
    }
    wanted.forEach(([key, p, screen], index) => {
      let el = tiles.get(key);
      if (!el) {
        el = makeTile(key, p.userId, screen);
        tiles.set(key, el);
      }
      updateTile(el, p, screen);
      if (grid.children[index] !== el) grid.insertBefore(el, grid.children[index] ?? null);
    });
    const scene = sceneOf(people);
    for (const [key, el] of tiles) {
      el.classList.toggle('program', scene?.program === key);
      el.classList.toggle('inset', scene?.inset === key);
    }
    grid.classList.toggle('scene', Boolean(scene));
    // under the programme stand the other pictures; voices alone are in the room's own strip, not here
    grid.classList.toggle('bare', Boolean(scene) && ![...tiles.values()].some((el) => el.classList.contains('has-picture') && !el.classList.contains('program') && !el.classList.contains('inset')));
    grid.dataset.inset = /^[tb][lr]$/.test(prefs.inset) ? prefs.inset : 'br';
    grid.classList.toggle('has-focus', call.focus !== null);
    grid.classList.toggle('solo', wanted.length === 1);
    grid.dataset.count = String(Math.min(wanted.length, 9));
  }

  function controls() {
    const button = (name, label, onclick, { on = false, danger = false, title = label } = {}) =>
      h('button', { class: `call-btn${on ? ' on' : ''}${danger ? ' danger' : ''}`, type: 'button', title, onclick }, icon(name), h('span', null, label));
    const canShow = ctx.can(call.roomId, P.VIDEO);
    return [
      silenced()
        ? button('micOff', 'Silenced', toggleMute, { on: true, title: 'A moderator has silenced you here' })
        : call.listenOnly
          ? button('micOff', 'No microphone', toggleMute, { on: true, title: 'Listening only. Press to try the microphone again.' })
          : button(call.muted ? 'micOff' : 'mic', call.muted ? 'Unmute' : 'Mute', toggleMute, { on: call.muted }),
      button(call.deafened ? 'headphonesOff' : 'headphones', call.deafened ? 'Listen again' : 'Deafen', toggleDeafen,
        { on: call.deafened, title: call.deafened ? 'Hear the call again' : 'Stop hearing the call, and mute yourself' }),
      canShow && button(call.tracks.camera ? 'camera' : 'cameraOff', call.tracks.camera ? 'Stop camera' : 'Camera', toggleCamera, { on: Boolean(call.tracks.camera) }),
      canShow && navigator.mediaDevices?.getDisplayMedia
        && button('screen', call.tracks.screen ? 'Stop sharing' : 'Share screen', toggleScreen, { on: Boolean(call.tracks.screen) }),
      peopleIn(call.roomId).some((p) => p.screen) && button(prefs.layout === 'grid' ? 'layout' : 'grid', prefs.layout === 'grid' ? 'Scene' : 'Grid', () => {
        prefs.layout = prefs.layout === 'grid' ? 'scene' : 'grid';
        call.focus = null;
        savePrefs();
        draw();
      }, { title: prefs.layout === 'grid' ? 'Show the screen large with the camera over its corner' : 'Show everyone the same size' }),
      button('settings', 'Settings', openSettings),
      button('hangup', 'Leave', leave, { danger: true, title: 'Leave voice' }),
    ];
  }

  /** The marks beside a person in a call: what they are showing, and whether they can be heard. */
  const marksOf = (p) => [
    p.screen && h('span', { class: 'mark', title: 'Sharing a screen' }, icon('screen'), h('span', { class: 'sr' }, ', sharing a screen')),
    p.video && h('span', { class: 'mark', title: 'Camera on' }, icon('camera'), h('span', { class: 'sr' }, ', camera on')),
    p.silenced && h('span', { class: 'mark', title: 'Silenced by a moderator' }, icon('lock'), h('span', { class: 'sr' }, ', silenced by a moderator')),
    p.deafened && h('span', { class: 'mark', title: 'Not listening' }, icon('headphonesOff'), h('span', { class: 'sr' }, ', not listening')),
    p.muted && !p.deafened && h('span', { class: 'mark', title: 'Muted' }, icon('micOff'), h('span', { class: 'sr' }, ', muted')),
  ];

  /**
   * The people talking in a room, at the top of its chat: one row of faces with their names, lit while
   * they speak, and the one thing you can do about it. Talking does not take you anywhere: you stay in
   * the chat, and a stage opens beside it only when someone has a picture to show.
   */
  function table(roomId, info, people) {
    const mine = ctx.remote ? ctx.remote.roomId() : call.roomId; // the call this person is in, wherever it is held
    const joining = call.status === 'joining' && call.roomId === roomId;
    const elsewhere = mine !== null && mine !== roomId;
    const here = mine === roomId && !joining;
    const held = here && !ctx.remote && call.status === 'in'; // this pane holds the call, so its controls work here
    const may = ctx.can(roomId, P.CONNECT);
    const full = people.length >= ctx.limit();
    const started = people.length > 0 ? Math.min(...people.map((p) => p.since)) : Date.now();
    const showing = people.filter((p) => p.screen || p.video);
    const first = (userId) => (userId === myId() ? 'You' : ctx.person(userId).displayName.split(/\s+/)[0]);
    const said = (p) => ({ title: `${ctx.person(p.userId).displayName}: sound and options`, onclick: () => openPerson(roomId, p.userId) });
    const hushed = (p) => (p.muted || p.deafened || p.silenced ? ' hushed' : '');
    // someone who listens: a face and a first name; in a crowd, the face alone
    const chip = (p, crowd) => {
      const person = ctx.person(p.userId);
      const el = h('button', { class: `voice-chip${call.speaking.has(p.userId) ? ' speaking' : ''}${hushed(p)}${crowd ? ' crowd' : ''}`, type: 'button', role: 'listitem', ...said(p) },
        ctx.avatar(person, 'small', { presence: false }),
        h('span', { class: crowd ? 'sr' : 'name' }, first(p.userId)),
        h('span', { class: 'speak-mark', title: 'Speaking' }, icon('voice'), h('span', { class: 'sr' }, ', speaking')),
        marksOf(p));
      el.dataset.voiceUser = String(p.userId);
      return el;
    };
    // someone who holds a line: the same, and the trace of their voice beside it
    const lane = (p) => {
      const person = ctx.person(p.userId);
      const trace = h('canvas', { class: 'lane-trace', 'aria-hidden': 'true' });
      trace.dataset.user = String(p.userId);
      const el = h('button', { class: `lane${call.speaking.has(p.userId) ? ' speaking' : ''}${hushed(p)}`, type: 'button', role: 'listitem', ...said(p) },
        ctx.avatar(person, 'small', { presence: false }),
        h('span', { class: 'name' }, first(p.userId)),
        marksOf(p),
        trace,
        h('span', { class: 'sr speak-word' }, ', speaking'));
      el.dataset.voiceUser = String(p.userId);
      return el;
    };
    // The score is kept by the pane that holds the call: it alone hears how loud each voice is.
    if (held) settleFloor();
    const lines = held ? floor.map((id) => people.find((p) => p.userId === id)).filter(Boolean) : [];
    const bench = people.filter((p) => !lines.includes(p));
    const note = joining ? 'Joining'
      : held && pictures() && call.minimised ? `${showing.length === 1 ? `${first(showing[0].userId)} ${showing[0].userId === myId() ? 'are' : 'is'}` : `${showing.length} people are`} showing a picture`
        : here && !held ? 'You are in this call'
          : here ? null
            : !may ? 'You may not join voice here'
              : full ? `Full: it holds ${ctx.limit()} people`
                : showing.length > 0 ? `${showing.length === 1 ? `${first(showing[0].userId)} is` : `${showing.length} people are`} showing a picture` : null;
    return h('div', { class: `voice-strip${here ? ' mine' : ''}`, role: 'group', 'aria-label': info.dm ? 'The call in this conversation' : 'People in voice in this room' },
      h('span', { class: 'voice-live' },
        h('span', { class: 'live-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'voice-live-text' },
          h('strong', null, people.length === 0 ? (joining || here ? 'Starting' : 'Nobody in voice') : info.dm ? 'In a call' : `${people.length} in voice`),
          people.length > 0 && h('small', null, `since ${clock.format(started)}`))),
      note && h('span', { class: 'voice-note' }, note),
      held && h('button', {
        class: 'btn mini flat', type: 'button', 'aria-pressed': String(!call.minimised),
        title: call.minimised ? 'Open the stage beside the chat: everyone\'s pictures, and every control' : 'Put the stage away. You stay in voice.',
        onclick: () => setStage(call.minimised),
      }, icon(call.minimised ? 'expand' : 'collapse'), call.minimised ? 'Open stage' : 'Close stage'),
      lines.length > 0 && h('div', { class: 'score', role: 'list', 'aria-label': 'Speaking lately' }, lines.map(lane)),
      bench.length > 0 && h('div', { class: 'bench' },
        lines.length > 0 && h('span', { class: 'label' }, `${bench.length} listening`),
        h('div', { class: 'voice-chips', role: 'list', 'aria-label': lines.length > 0 ? 'Listening' : 'In voice' }, bench.map((p) => chip(p, bench.length > 8)))),
      music.row(roomId, { held, here }));
  }

  /**
   * The one voice control of a room, always in the same place in its head: Join voice, and once you
   * are in, Mute and Leave. Nothing else on the page joins or leaves for this room.
   */
  function headControl(roomId) {
    const info = ctx.room(roomId);
    if (!info) return null;
    const people = peopleIn(roomId);
    const mine = ctx.remote ? ctx.remote.roomId() : call.roomId;
    const joining = call.status === 'joining' && call.roomId === roomId;
    const here = mine === roomId && !joining;
    const held = here && !ctx.remote && call.status === 'in';
    const word = info.dm ? 'the call' : 'voice';
    if (held) {
      const off = quiet();
      return h('span', { class: 'voice-ctl', role: 'group', 'aria-label': info.dm ? 'You are in this call' : 'You are in voice here' },
        h('button', {
          class: `btn flat${off ? ' on' : ''}`, type: 'button', 'aria-pressed': String(off), onclick: toggleMute,
          title: silenced() ? 'A moderator has silenced you here' : call.listenOnly ? 'No microphone. Press to try again.' : call.muted ? 'Unmute your microphone' : 'Mute your microphone',
        }, icon(off ? 'micOff' : 'mic'), h('span', { class: 'chip-word' }, silenced() ? 'Silenced' : call.listenOnly ? 'No mic' : call.muted ? 'Unmute' : 'Mute')),
        h('button', { class: 'btn danger', type: 'button', title: `Leave ${word}`, onclick: leave }, icon('hangup'), h('span', { class: 'chip-word' }, 'Leave')));
    }
    if (here) return h('span', { class: 'voice-ctl note' }, info.dm ? 'You are in this call' : 'You are in voice here');
    if (!ctx.can(roomId, P.CONNECT)) return null;
    const full = people.length >= ctx.limit();
    const label = joining ? 'Joining' : full ? 'Voice is full' : mine !== null ? (info.dm ? 'Switch to this call' : 'Switch voice here')
      : info.dm ? (people.length > 0 ? 'Join call' : 'Call') : 'Join voice';
    return h('button', {
      class: `btn voice-join${people.length > 0 ? ' primary' : ' flat'}`, type: 'button', disabled: joining || full,
      title: full ? `It holds ${ctx.limit()} people` : mine !== null ? 'You leave the call you are in and join this one. First a look at who is inside and at your microphone and speakers.' : 'First a look: who is inside, what your microphone hears and where the room will sound. Then you join, and stay in the chat.',
      onclick: () => preview(roomId),
    }, icon(info.dm ? 'phone' : 'voice'), h('span', null, label), people.length > 0 && h('span', { class: 'voice-count', 'aria-label': `${people.length} in voice` }, String(people.length)));
  }

  /** In the conversation: the way into a call that can be held here. The call itself has a pane of its own. */
  function renderStage() {
    if (!ctx.remote && call.roomId !== null && call.status === 'in' && call.auto) call.minimised = !pictures();
    const stage = $('stage');
    const roomId = ctx.activeRoomId();
    const info = roomId === null ? null : ctx.room(roomId);
    const people = roomId === null ? [] : peopleIn(roomId);
    // Nothing stands here while nobody talks: the way in is the Talk button in the room's head.
    const show = Boolean(info) && (people.length > 0 || call.roomId === roomId || music.playing(roomId));
    stage.hidden = !show;
    fill(stage, show && table(roomId, info, people));
    // On a phone the room's own strip is the call's controls while you are looking at that room.
    $('shell')?.classList.toggle('call-here', show && !ctx.remote && call.roomId === roomId && call.status === 'in');
    renderCall();
    paintScore();
  }

  /** The call you are in, in its own pane beside whatever else is open. */
  function renderCall() {
    const pane = $('callPane');
    const stage = $('callStage');
    const live = !ctx.remote && call.roomId !== null && call.status === 'in';
    if (live && call.auto) call.minimised = !pictures();
    pane.hidden = !live;
    pane.classList.toggle('small', live && call.minimised);
    if (!live) {
      tiles.clear();
      fill(stage);
      fill($('callbar'));
      return;
    }
    const info = ctx.room(call.roomId);
    const small = (name, label, onclick) => h('button', { class: 'icon-btn', type: 'button', title: label, 'aria-label': label, onclick }, icon(name));
    fill($('callbar'),
      !call.minimised && ctx.callGrip?.(),
      call.minimised
        ? strip()
        : h('a', { class: 'call-where', href: info?.href ?? '#/', title: 'Open the chat of this call' },
          icon('voice'), h('span', { class: 'who' }, h('strong', null, 'In voice'), h('small', null, info?.label ?? 'A call'))),
      call.minimised
        ? small('expand', 'Show the stage', () => setStage(true))
        : small('down', 'Put the stage away. You stay in the call.', () => setStage(false)));
    let grid = stage.querySelector('.stage-grid');
    if (!grid) {
      tiles.clear();
      grid = h('div', { class: 'stage-grid' });
      fill(stage, grid, h('div', { class: 'stage-bar', role: 'toolbar', 'aria-label': 'Call controls' }));
    }
    syncTiles(grid, peopleIn(call.roomId));
    // Keep the control that has focus where it is: redrawing must not pull focus away while someone is using the bar.
    const bar = stage.querySelector('.stage-bar');
    const held = bar.contains(document.activeElement) ? [...bar.children].indexOf(document.activeElement) : -1;
    fill(bar, controls());
    if (held >= 0) bar.children[held]?.focus();
  }

  /** The strip that stays with you while you are in a call: where, and the controls you reach for most. */
  function strip() {
    if (call.roomId === null) return null;
    const info = ctx.room(call.roomId);
    const waiting = [...call.peers.values()].some((peer) => peer.state !== 'connected');
    const status = call.status === 'joining' ? 'Joining' : waiting ? 'Connecting' : 'In voice';
    const small = (name, label, onclick, extra = '') => h('button', { class: `icon-btn${extra}`, type: 'button', title: label, 'aria-label': label, onclick }, icon(name));
    return [
      h('a', { class: 'call-where', href: info?.href ?? '#/', title: 'Go to the call' },
        icon('voice'), h('span', { class: 'who' }, h('strong', null, status), h('small', null, info?.label ?? 'A call'))),
      small(quiet() ? 'micOff' : 'mic', silenced() ? 'Silenced by a moderator' : call.listenOnly ? 'No microphone. Press to try again.' : call.muted ? 'Unmute' : 'Mute', toggleMute, quiet() ? ' on' : ''),
      small(call.deafened ? 'headphonesOff' : 'headphones', call.deafened ? 'Listen again' : 'Deafen', toggleDeafen, call.deafened ? ' on' : ''),
      small('hangup', 'Leave voice', leave, ' danger'),
    ];
  }

  /** The strip in the bar at the top: there while you are joining, and while the call is put away. */
  function renderDock() {
    const dock = $('voiceDock');
    const live = call.roomId !== null && call.status === 'in';
    if (!dock) return;
    // The dock is where you are, so the call you are in is always with you there.
    dock.hidden = ctx.remote !== null || call.roomId === null;
    fill(dock, dock.hidden ? null : [strip(), live && call.minimised && h('button', {
      class: 'icon-btn', type: 'button', title: 'Show the stage', 'aria-label': 'Show the stage', onclick: () => setStage(true),
    }, icon('expand'))]);
  }

  /**
   * Who is talking in a room, for the row of that room in a list: up to three faces and a count of the
   * rest, on the row itself. The list keeps its shape as people come and go.
   */
  function faces(roomId, most = 3) {
    const people = peopleIn(roomId);
    if (people.length === 0) return null;
    const names = people.map((p) => ctx.person(p.userId).displayName);
    return h('span', { class: 'voice-faces', title: `In voice: ${names.join(', ')}` },
      people.slice(0, most).map((p) => {
        const el = ctx.avatar(ctx.person(p.userId), 'small', { presence: false });
        el.dataset.voiceUser = String(p.userId);
        el.classList.toggle('speaking', call.speaking.has(p.userId));
        return el;
      }),
      people.length > most && h('span', { class: 'more' }, `+${people.length - most}`),
      h('span', { class: 'sr' }, `, ${people.length} in voice: ${names.join(', ')}`));
  }

  /** Every room and conversation where people are talking now, the one you are in first. */
  const live = () => [...rooms].filter(([, people]) => people.length > 0)
    .map(([roomId, people]) => ({ roomId, people, mine: roomId === call.roomId }))
    .sort((a, b) => Number(b.mine) - Number(a.mine) || b.people.length - a.people.length);

  // ------------------------------------------------------------- dialogs

  /** One person in a call: how loud they are for you, and what a moderator may do. */
  function openPerson(roomId, userId) {
    const person = ctx.person(userId);
    const info = ctx.room(roomId);
    const me = userId === myId();
    const together = roomId === call.roomId && call.status === 'in';
    ctx.openDialog(person.displayName, (body, close) => {
      const p = peopleIn(roomId).find((item) => item.userId === userId);
      const nodes = [];
      if (together && !me) {
        const level = h('input', {
          type: 'range', min: '0', max: '100', step: '5', value: String(Math.round((prefs.volumes[userId] ?? 1) * 100)), 'aria-label': `How loud ${person.displayName} is for you`,
          oninput: (event) => {
            prefs.volumes[userId] = Number(event.target.value) / 100;
            if (prefs.volumes[userId] === 1) delete prefs.volumes[userId];
            savePrefs();
            applyAudio();
          },
        });
        const hush = h('input', {
          type: 'checkbox', checked: Boolean(prefs.hushed[userId]),
          onchange: (event) => {
            if (event.target.checked) prefs.hushed[userId] = true;
            else delete prefs.hushed[userId];
            savePrefs();
            applyAudio();
            draw();
          },
        });
        nodes.push(
          h('h3', null, 'For you'),
          h('label', null, 'Volume', level),
          h('label', { class: 'check' }, hush, h('span', null, 'Mute for me. Nobody else is affected, and they are not told.')));
      }
      if (p && !me && info && !info.dm && ctx.can(roomId, P.VOICE_MODERATE)) {
        const act = async (run) => {
          try {
            await run();
            close();
          } catch (err) {
            ctx.toast(err.message);
          }
        };
        nodes.push(
          nodes.length > 0 && h('hr'),
          h('h3', null, 'For everyone'),
          h('p', { class: 'muted' }, 'Silencing stops this person being heard in this room until you let them speak again or they leave.'),
          h('div', { class: 'row wrap' },
            h('button', { class: 'btn', type: 'button', onclick: () => act(() => ctx.api('PUT', `/rooms/${roomId}/voice/${userId}`, { silenced: !p.silenced })) },
              icon(p.silenced ? 'mic' : 'micOff'), p.silenced ? 'Let them speak' : 'Silence'),
            h('button', { class: 'btn danger', type: 'button', onclick: () => act(() => ctx.api('DELETE', `/rooms/${roomId}/voice/${userId}`)) }, 'Take out of the call')));
      }
      nodes.push(
        nodes.length > 0 && h('hr'),
        h('div', { class: 'row wrap' },
          h('button', { class: 'btn', type: 'button', onclick: () => { close(); ctx.openProfile(userId); } }, 'Profile'),
          me && together && h('button', { class: 'btn', type: 'button', onclick: () => { close(); openSettings(); } }, 'Voice settings')));
      for (const node of nodes) {
        if (node) body.append(node);
      }
    });
  }

  async function restartMic() {
    if (call.status === 'idle') return;
    await useMic();
    sendState();
    draw();
  }

  async function restartCamera() {
    if (!call.tracks.camera) return;
    setSlot('camera', null);
    await toggleCamera();
  }

  function openSettings() {
    ctx.openDialog('Voice and video', (body) => {
      const select = (options, value, label, onchange) => {
        const el = h('select', { 'aria-label': label, onchange: (event) => onchange(event.target.value) },
          options.map(([key, text]) => h('option', { value: String(key) }, text)));
        el.value = String(value);
        return el;
      };
      const check = (key, text, after) => {
        const box = h('input', {
          type: 'checkbox', checked: prefs[key],
          onchange: (event) => {
            prefs[key] = event.target.checked;
            savePrefs();
            after?.();
          },
        });
        return h('label', { class: 'check' }, box, h('span', null, text));
      };
      const devices = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Looking for devices'));
      const listDevices = async () => {
        let found = [];
        try {
          found = await navigator.mediaDevices.enumerateDevices();
        } catch { /* none to list */ }
        const of = (kind, fallback) => [['', fallback], ...found.filter((device) => device.kind === kind && device.deviceId && device.deviceId !== 'default')
          .map((device, index) => [device.deviceId, device.label || `${fallback.split(' ')[1] ?? 'Device'} ${index + 1}`])];
        const set = (key, after) => (value) => {
          prefs[key] = value;
          savePrefs();
          after?.();
        };
        fill(devices,
          h('label', null, 'Microphone', select(of('audioinput', 'Default microphone'), prefs.mic, 'Microphone', set('mic', restartMic))),
          h('audio').setSinkId && h('label', null, 'Speakers', select(of('audiooutput', 'Default speakers'), prefs.speaker, 'Speakers', set('speaker', () => {
            for (const audio of sink.querySelectorAll('audio')) audio.setSinkId(prefs.speaker).catch(() => {});
          }))),
          h('label', null, 'Camera', select(of('videoinput', 'Default camera'), prefs.camera, 'Camera', set('camera', restartCamera))),
          !found.some((device) => device.label) && h('p', { class: 'muted' }, 'Devices get their names once you have allowed the microphone or camera.'));
      };
      if (navigator.mediaDevices?.enumerateDevices) listDevices();
      else fill(devices, h('p', { class: 'muted' }, 'Microphones and cameras need HTTPS or localhost.'));

      for (const node of [
        h('h3', null, 'Devices'),
        devices,
        h('hr'),
        h('h3', null, 'Your sound'),
        check('echo', 'Remove echo', restartMic),
        check('noise', 'Quieten background noise', restartMic),
        check('gain', 'Keep my volume even', restartMic),
        h('p', { class: 'muted' }, 'Turn all three off for music or an instrument.'),
        h('hr'),
        h('h3', null, 'Picture'),
        h('label', null, 'Camera', select(CAMERA_SIZES, prefs.cameraSize, 'Camera picture', (value) => { prefs.cameraSize = Number(value); savePrefs(); restartCamera(); })),
        h('div', { class: 'row' },
          h('label', null, 'Shared screen', select(SCREEN_SIZES, prefs.screenSize, 'Shared screen size', (value) => { prefs.screenSize = Number(value); savePrefs(); })),
          h('label', null, 'Frames', select(SCREEN_RATES, prefs.screenRate, 'Shared screen frames a second', (value) => { prefs.screenRate = Number(value); savePrefs(); }))),
        h('p', { class: 'muted' }, 'Every choice is open to everyone. Screen choices apply the next time you share. Sharper and smoother pictures need a faster connection, because your browser sends to each person in the call.'),
        h('hr'),
        h('h3', null, 'Pings'),
        check('pings', 'Let people ping my shared screen', () => { if (call.status === 'in') sendState(); }),
        h('p', { class: 'muted' }, 'A ping is a mark on a shared screen that everyone in the call sees and hears. Hold on the picture and a wheel of eight opens: Danger, Push, On my way, All in, Assist me, Need vision, Enemy missing and Enemy vision. Drag towards one and let go. Letting go in the middle sends nothing.'),
        h('hr'),
        check('sounds', 'Play a sound when someone joins, leaves, calls or pings, and a tick as the ping wheel turns'),
        check('preview', 'Show a preview before I join voice: who is inside, my microphone, my speakers and my camera'),
      ]) body.append(node);
    });
  }

  // ------------------------------------------------------------- a look before you join

  /**
   * The way into voice. Before you step in you see who is inside, what your microphone hears right
   * now, where the room will sound, and how your camera looks if you want it on. Nothing reaches
   * anyone until you press Join. A double click on a room in the list skips this.
   */
  function preview(roomId) {
    if (ctx.remote) {
      (ctx.remote.preview ?? ctx.remote.join)(roomId); // the window that holds the call shows it
      return;
    }
    const info = ctx.room(roomId);
    if (!info || call.status === 'joining' || (call.roomId === roomId && call.status === 'in')) return;
    if (prefs.preview === false) {
      join(roomId);
      return;
    }
    if (!window.RTCPeerConnection) {
      ctx.toast('This browser cannot make calls.');
      return;
    }
    const word = info.dm ? 'call' : 'voice';
    const look = { mic: null, cam: null, meter: null, out: null, frame: 0, level: 0, outLevel: 0, closed: false, handed: false, muted: false, camera: false };
    const canShow = ctx.can(roomId, P.VIDEO);
    const people = peopleIn(roomId);
    const full = people.length >= ctx.limit();

    const meterNode = (label) => h('div', { class: 'io-meter', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, h('i'));
    const micBar = meterNode('What your microphone hears');
    const outBar = meterNode('What your speakers play');
    const micNote = h('p', { class: 'io-note', role: 'status' }, 'Asking for your microphone');
    const camBox = h('div', { class: 'join-cam' });
    const devices = h('div', { class: 'join-devices' });
    const show = (bar, value) => {
      const part = Math.round(clamp(value, 0, 1) * 100);
      bar.firstChild.style.clipPath = `inset(0 ${100 - part}% 0 0)`;
      bar.setAttribute('aria-valuenow', String(part));
    };
    const read = (meterOf) => {
      if (!meterOf) return 0;
      meterOf.analyser.getByteTimeDomainData(meterOf.data);
      let peak = 0;
      for (const value of meterOf.data) peak = Math.max(peak, Math.abs(value - 128));
      return Math.min(1, (peak / 128) * 1.6);
    };
    const paint = () => {
      if (look.closed) return;
      look.level = Math.max(look.muted ? 0 : read(look.meter), look.level * 0.86);
      look.outLevel = Math.max(read(look.out), look.outLevel * 0.86);
      show(micBar, look.level);
      show(outBar, look.outLevel);
      look.frame = requestAnimationFrame(paint);
    };
    const stopMic = () => {
      look.meter?.source.disconnect();
      look.meter = null;
      if (look.mic && !look.handed) look.mic.stop();
      look.mic = null;
    };
    const startMic = async () => {
      stopMic();
      micBar.classList.remove('off');
      try {
        const track = await openMic();
        if (look.closed) {
          track.stop();
          return;
        }
        look.mic = track;
        try {
          const audio = sound();
          const source = audio.createMediaStreamSource(new MediaStream([track]));
          const analyser = audio.createAnalyser();
          analyser.fftSize = 512;
          source.connect(analyser);
          look.meter = { source, analyser, data: new Uint8Array(analyser.fftSize) };
        } catch { /* no meter, the microphone still works */ }
        micNote.textContent = 'Say something. The bar moves when your microphone hears you.';
        listDevices(); // devices have their names once the microphone is allowed
      } catch (err) {
        if (look.closed) return;
        micBar.classList.add('off');
        micNote.textContent = {
          NotAllowedError: 'The microphone was not allowed. You can still join and listen. Allow it in the address bar to speak.',
          NotFoundError: 'No microphone was found. You can still join and listen.',
          NotReadableError: 'The microphone is in use by something else. You can still join and listen.',
          InsecureError: 'Microphones need HTTPS or localhost. You can still join and listen.',
        }[err.name] ?? 'The microphone could not be used. You can still join and listen.';
      }
    };
    const stopCam = () => {
      look.cam?.stop();
      look.cam = null;
    };
    const drawCam = () => {
      const me = ctx.me();
      if (look.cam) {
        const video = h('video', { autoplay: true, playsinline: true, class: 'mirror' });
        video.muted = true;
        video.srcObject = new MediaStream([look.cam]);
        video.play().catch(() => {});
        fill(camBox, video, h('span', { class: 'join-cam-tag' }, 'Only you see this'));
      } else {
        fill(camBox, h('span', { class: 'join-cam-face' }, ctx.avatar(me, 'large', { presence: false })), h('span', { class: 'join-cam-tag' }, look.camera ? 'Camera on when you join' : 'Camera off'));
      }
    };
    const startCam = async () => {
      stopCam();
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('insecure'), { name: 'InsecureError' });
        const video = { height: { ideal: Math.min(prefs.cameraSize, 480) }, aspectRatio: { ideal: 16 / 9 } };
        if (prefs.camera) video.deviceId = { ideal: prefs.camera };
        const stream = await navigator.mediaDevices.getUserMedia({ video });
        if (look.closed || !look.camera) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        [look.cam] = stream.getVideoTracks();
        listDevices();
      } catch (err) {
        ctx.toast(err.name === 'NotAllowedError' ? 'The camera was not allowed.' : err.name === 'NotFoundError' ? 'No camera was found.'
          : err.name === 'InsecureError' ? 'Cameras need HTTPS or localhost.' : 'The camera could not be started.');
      }
      drawCam();
    };
    /** Three notes through the speakers you chose, with the bar showing what is played. */
    const testOutput = async () => {
      try {
        const audio = sound();
        if (typeof audio.setSinkId === 'function') await audio.setSinkId(prefs.speaker || '').catch(() => {});
        if (!look.out) {
          const analyser = audio.createAnalyser();
          analyser.fftSize = 512;
          analyser.connect(audio.destination);
          look.out = { analyser, data: new Uint8Array(analyser.fftSize) };
        }
        [520, 660, 780].forEach((hz, index) => {
          const at = audio.currentTime + 0.03 + index * 0.16;
          const tone = audio.createOscillator();
          const gain = audio.createGain();
          tone.type = 'triangle';
          tone.frequency.value = hz;
          gain.gain.setValueAtTime(0.0001, at);
          gain.gain.exponentialRampToValueAtTime(0.22, at + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
          tone.connect(gain).connect(look.out.analyser);
          tone.start(at);
          tone.stop(at + 0.32);
        });
      } catch {
        ctx.toast('This browser could not play the test sound.');
      }
    };
    const select = (options, value, label, onchange) => {
      const el = h('select', { 'aria-label': label, onchange: (event) => onchange(event.target.value) },
        options.map(([key, text]) => h('option', { value: String(key) }, text)));
      el.value = String(value);
      return el;
    };
    const listDevices = async () => {
      let found = [];
      try {
        found = await navigator.mediaDevices.enumerateDevices();
      } catch { /* none to list */ }
      if (look.closed) return;
      const of = (kind, fallback) => [['', fallback], ...found.filter((device) => device.kind === kind && device.deviceId && device.deviceId !== 'default')
        .map((device, index) => [device.deviceId, device.label || `${fallback.split(' ')[1] ?? 'Device'} ${index + 1}`])];
      const set = (key, after) => (value) => {
        prefs[key] = value;
        savePrefs();
        after?.();
      };
      const part = (name, glyph, ...nodes) => h('section', { class: 'join-part' }, h('h3', null, icon(glyph), name), ...nodes);
      fill(devices,
        part('Input', 'mic',
          h('label', null, h('span', { class: 'sr' }, 'Microphone'), select(of('audioinput', 'Default microphone'), prefs.mic, 'Microphone', set('mic', startMic))),
          micBar, micNote,
          check('Join muted', look.muted, (on) => { look.muted = on; })),
        part('Output', 'headphones',
          h('audio').setSinkId
            ? h('label', null, h('span', { class: 'sr' }, 'Speakers'), select(of('audiooutput', 'Default speakers'), prefs.speaker, 'Speakers', set('speaker', () => {
              for (const audio of sink.querySelectorAll('audio')) audio.setSinkId(prefs.speaker).catch(() => {});
            })))
            : h('p', { class: 'io-note' }, 'This browser plays through the speakers your computer has chosen.'),
          outBar,
          h('button', { class: 'btn mini', type: 'button', onclick: testOutput }, icon('play'), 'Play a test sound')),
        canShow && part('Camera', 'camera',
          h('label', null, h('span', { class: 'sr' }, 'Camera'), select(of('videoinput', 'Default camera'), prefs.camera, 'Camera', set('camera', () => { if (look.camera) startCam(); }))),
          check('Join with my camera on', look.camera, (on) => {
            look.camera = on;
            if (on) startCam();
            else {
              stopCam();
              drawCam();
            }
          })));
    };
    const check = (text, value, onchange) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: value, onchange: (event) => onchange(event.target.checked) }), h('span', null, text));

    ctx.openDialog(info.dm ? `Call ${info.label}` : `Join voice in ${info.label}`, (body, close) => {
      body.classList.add('join-sheet');
      const end = () => {
        look.closed = true;
        cancelAnimationFrame(look.frame);
        stopMic();
        stopCam();
        try {
          look.out?.analyser.disconnect();
        } catch { /* already apart */ }
      };
      $('dialog').addEventListener('close', end, { once: true });
      const inside = people.slice(0, 12).map((p) => {
        const person = ctx.person(p.userId);
        return h('li', { class: 'join-person' }, ctx.avatar(person, null, { presence: false }), h('span', { class: 'name' }, person.displayName), marksOf(p));
      });
      const go = () => {
        look.handed = true;
        const ready = { track: look.mic, muted: look.muted, camera: look.camera && canShow };
        close();
        join(roomId, ready);
      };
      body.append(
        h('section', { class: 'join-room' },
          h('h3', null, icon('team'), 'Inside', h('span', { class: 'join-count' }, String(people.length))),
          people.length > 0
            ? h('ul', { class: 'join-people' }, inside, people.length > 12 && h('li', { class: 'join-person more' }, `and ${people.length - 12} more`))
            : h('p', { class: 'io-note' }, info.dm ? 'Nobody is in the call yet. Joining rings them.' : 'Nobody is in here yet. You would be the first.'),
          camBox),
        devices,
        h('footer', { class: 'join-foot' },
          check('Skip this next time', false, (on) => {
            prefs.preview = !on;
            savePrefs();
          }),
          h('span', { class: 'join-acts' },
            h('button', { class: 'btn flat', type: 'button', onclick: close }, 'Cancel'),
            h('button', { class: 'btn primary', type: 'button', autofocus: '', disabled: full, title: full ? `It holds ${ctx.limit()} people` : null, onclick: go },
              icon(info.dm ? 'phone' : 'voice'), full ? 'Voice is full' : call.roomId !== null ? `Switch ${word} here` : info.dm ? 'Join the call' : 'Join voice'))));
      call.roomId !== null && body.querySelector('.join-foot').before(h('p', { class: 'join-warn' }, icon('info'), `You are in ${ctx.room(call.roomId)?.label ?? 'another call'}. Joining here leaves it.`));
      drawCam();
      if (navigator.mediaDevices?.enumerateDevices) listDevices();
      else fill(devices, h('p', { class: 'io-note' }, 'Microphones and cameras need HTTPS or localhost. You would be listening only.'));
      startMic();
      look.frame = requestAnimationFrame(paint);
      body.querySelector('.join-acts .primary')?.focus();
    }, { wide: true });
  }

  return {
    onEvent, applySnapshot, reconnected, join, preview, leave, toggleMute, toggleDeafen,
    renderStage, renderDock, faces, live, openSettings,
    /** May this person talk in this room? */
    mayJoin: (roomId) => ctx.can(roomId, P.CONNECT),
    headControl,
    /** Every control of the call you are in, for the dock: null while you are in none. */
    callControls: () => (ctx.remote === null && call.roomId !== null && call.status === 'in' ? controls() : null),
    peopleIn,
    putAway() {
      if (call.roomId === null || call.minimised) return;
      setStage(false);
    },
    get where() { return call.roomId === null ? null : ctx.room(call.roomId)?.label ?? null; },
    get roomId() { return call.roomId; },
    get busy() { return call.status !== 'idle'; },
  };
}
