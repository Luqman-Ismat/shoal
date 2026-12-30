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
// towards one of four, let go. They go through the server to everyone in the
// call, as a place on the picture from 0 to 1 each way, so they land on the
// same spot whatever size each person sees the picture at.

import { $, h, fill, icon } from './dom.js';
import { P } from './perms.js';

const SLOTS = ['mic', 'camera', 'screen', 'screenAudio'];
const KIND = { mic: 'audio', camera: 'video', screen: 'video', screenAudio: 'audio' };
const PREFS_KEY = 'harmonize.voice';
const DEFAULTS = {
  mic: '', speaker: '', camera: '', echo: true, noise: true, gain: true,
  cameraSize: 720, screenSize: 1080, screenRate: 30, sounds: true, pings: true, volumes: {}, hushed: {},
};
// `angle` is the direction to drag in, in degrees: 0 is right, 90 is down.
const PINGS = {
  danger: { label: 'Danger', icon: 'pingDanger', angle: 270, notes: [880, 660, 880] },
  omw: { label: 'On my way', icon: 'pingOmw', angle: 0, notes: [520, 780] },
  assist: { label: 'Assist me', icon: 'pingAssist', angle: 90, notes: [600, 600, 900] },
  missing: { label: 'Missing', icon: 'pingMissing', angle: 180, notes: [700, 500] },
};
const PING_DEAD = 26; // how far to drag before a ping is picked
const PING_HOLD_MS = 170; // a press shorter than this, without moving, is an ordinary click
const PING_SHOW_MS = 3200;
const PING_REACH = 62; // how far the choices sit from the middle of the wheel
const PING_SMALLEST = 200; // pictures narrower than this are too small to point at

/** Which ping a drag of (dx, dy) picks, or null while still in the middle. */
function pickPing(dx, dy) {
  if (Math.hypot(dx, dy) < PING_DEAD) return null;
  const angle = ((Math.round(Math.atan2(dy, dx) / (Math.PI / 2)) * 90) + 360) % 360;
  return Object.keys(PINGS).find((kind) => PINGS[kind].angle === angle);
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
  const call = {
    roomId: null,
    status: 'idle', // idle | joining | in
    muted: false,
    deafened: false,
    wasMuted: false,
    listenOnly: false,
    minimised: false, // the call put away: only its strip shows
    focus: null, // the tile shown large
    tracks: { mic: null, camera: null, screen: null, screenAudio: null },
    peers: new Map(), // userId -> peer
    speaking: new Set(),
  };
  const tiles = new Map(); // key -> element
  const previews = new WeakMap(); // one of my tracks -> a stream to show it with
  const watchers = new WeakMap(); // a screen's tile -> what keeps its pings over the picture
  const lastHeard = new Map();
  const rings = new Map(); // roomId -> the notice that someone is calling
  const sink = h('div', { hidden: true });
  const said = h('div', { class: 'sr', 'aria-live': 'polite' }); // pings, for people who cannot see them
  document.body.append(sink, said);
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

  /** Works out who is speaking, a few times a second. */
  function tick() {
    const now = Date.now();
    if (call.tracks.mic?.enabled && myLevel() > 0.06) lastHeard.set(myId(), now);
    for (const peer of call.peers.values()) {
      const level = peer.slots.mic?.receiver.getSynchronizationSources?.()[0]?.audioLevel ?? 0;
      if (level > 0.02 && !entry(peer.userId)?.muted) lastHeard.set(peer.userId, now);
    }
    const speaking = new Set([...lastHeard].filter(([, at]) => now - at < 450).map(([userId]) => userId));
    if (speaking.size === call.speaking.size && [...speaking].every((userId) => call.speaking.has(userId))) return;
    call.speaking = speaking;
    paintSpeaking();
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
  }

  // ------------------------------------------------------------- joining and leaving

  async function join(roomId) {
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
    await useMic();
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
    call.minimised = false;
    call.listenOnly = false;
    call.speaking = new Set();
    lastHeard.clear();
    paintSpeaking();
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
        const sharing = event.participants.find((p) => p.screen && p.userId !== myId());
        if (sharing && call.focus === null) call.focus = `${sharing.userId}:screen`;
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
      default:
    }
  }

  /** Who is where, as /me tells it, and what browsers need to reach each other. */
  function applySnapshot(voice = {}, info = null, pictures = null) {
    if (pictures) pingArt = pictures;
    rooms.clear();
    for (const [roomId, participants] of Object.entries(voice)) rooms.set(Number(roomId), participants);
    if (info) rtc = { stunPort: info.stunPort ?? null, iceServers: info.iceServers ?? [], relayOnly: Boolean(info.relayOnly) };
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
    let press = null;
    const open = () => {
      if (!press || press.wheel) return;
      const edge = PING_REACH + 30;
      const { width, height } = press.frame;
      const at = (value, size) => (size > edge * 2 ? clamp(value, edge, size - edge) : size / 2);
      press.name = h('span', { class: 'ping-name' }, 'Drag to pick');
      press.wheel = h('span', { class: 'ping-wheel', 'aria-hidden': 'true' }, press.name,
        Object.entries(PINGS).map(([kind, ping]) => {
          const slot = h('span', { class: 'ping-slot', dataset: { kind } }, pingIcon(kind));
          const turn = (ping.angle * Math.PI) / 180;
          slot.style.left = `${Math.cos(turn) * PING_REACH}px`;
          slot.style.top = `${Math.sin(turn) * PING_REACH}px`;
          return slot;
        }));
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
    const choice = (event) => (press.wheel ? pickPing(event.clientX - press.cx, event.clientY - press.cy) ?? null : null);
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
      const kind = choice(event);
      for (const slot of press.wheel.querySelectorAll('.ping-slot')) slot.classList.toggle('on', slot.dataset.kind === kind);
      press.name.textContent = kind ? PINGS[kind].label : 'Drag to pick';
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

  /** A ping the server passed on: drawn on the screen it points at, with its notes. */
  function showPing(event) {
    const ping = PINGS[event.kind];
    const mine = event.from === myId();
    if (!ping || (!mine && prefs.hushed[event.from])) return;
    const who = mine ? 'You' : ctx.person(event.from).displayName;
    const el = tiles.get(`${event.to}:screen`);
    if (el && placePings(el)) {
      const mark = h('span', { class: 'ping', dataset: { kind: event.kind } },
        h('i'), h('i'),
        h('span', { class: 'ping-badge' }, pingIcon(event.kind)),
        h('span', { class: 'ping-text' }, h('b', null, ping.label), ` ${who}`));
      mark.style.left = `${event.x * 100}%`;
      mark.style.top = `${event.y * 100}%`;
      mark.classList.toggle('low', event.y > 0.8);
      el.querySelector('.ping-layer').append(mark);
      setTimeout(() => mark.remove(), PING_SHOW_MS);
    }
    chime(ping.notes);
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
    if (!screen) el.dataset.voiceUser = String(userId);
    else armPings(el, userId, clicks);
    return el;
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
      button('settings', 'Settings', openSettings),
      button('hangup', 'Leave', leave, { danger: true, title: 'Leave the call' }),
    ];
  }

  function lobby(roomId, info, people) {
    const mine = ctx.remote ? ctx.remote.roomId() : call.roomId; // the call this person is in, wherever it is held
    const joining = call.status === 'joining' && call.roomId === roomId;
    const elsewhere = mine !== null && mine !== roomId;
    const here = mine === roomId && !joining;
    const may = ctx.can(roomId, P.CONNECT);
    const full = people.length >= ctx.limit();
    const names = people.map((p) => ctx.person(p.userId).displayName);
    const said = people.length === 0
      ? (info.dm ? 'Nobody is in a call here.' : 'Nobody is in voice here yet. Join, and others can drop in.')
      : `${names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(names.length === 2 ? ' and ' : ', ')} ${people.length === 1 ? 'is' : 'are'} in ${info.dm ? 'a call' : 'voice'}.`;
    return h('div', { class: 'stage-lobby' },
      people.length > 0 && h('div', { class: 'lobby-faces' }, people.slice(0, 8).map((p) => ctx.avatar(ctx.person(p.userId), '', { presence: false }))),
      h('div', { class: 'lobby-text' },
        h('strong', null, said),
        h('small', null, here ? 'You are in this call.'
          : !may ? 'You may not join voice in this room.'
            : full ? `This room is full. It holds ${ctx.limit()} people.`
              : 'You join with your microphone on and your camera off.')),
      here && !ctx.remote && call.minimised && h('button', { class: 'btn', type: 'button', onclick: () => { call.minimised = false; draw(); } }, icon('expand'), 'Show the call'),
      !here && may && !full && h('button', { class: 'btn primary', type: 'button', disabled: joining, onclick: () => join(roomId) },
        icon(info.dm ? 'phone' : 'voice'), joining ? 'Joining' : elsewhere ? 'Leave the other call and join' : info.dm && people.length === 0 ? 'Start a call' : 'Join'));
  }

  /** In the conversation: the way into a call that can be held here. The call itself has a pane of its own. */
  function renderStage() {
    const stage = $('stage');
    const roomId = ctx.activeRoomId();
    const info = roomId === null ? null : ctx.room(roomId);
    const people = roomId === null ? [] : peopleIn(roomId);
    const show = Boolean(info) && (info.voice || people.length > 0 || call.roomId === roomId);
    stage.hidden = !show;
    fill(stage, show && lobby(roomId, info, people));
    renderCall();
  }

  /** The call you are in, in its own pane beside whatever else is open. */
  function renderCall() {
    const pane = $('callPane');
    const stage = $('callStage');
    const live = !ctx.remote && call.roomId !== null && call.status === 'in';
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
      call.minimised
        ? strip()
        : h('a', { class: 'call-where', href: info?.href ?? '#/', title: 'Open the chat of this call' },
          icon('voice'), h('span', { class: 'who' }, h('strong', null, 'In voice'), h('small', null, info?.label ?? 'Voice'))),
      call.minimised
        ? small('expand', 'Show the call', () => { call.minimised = false; draw(); })
        : small('down', 'Put the call away. You stay in it.', () => { call.minimised = true; draw(); }));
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
        icon('voice'), h('span', { class: 'who' }, h('strong', null, status), h('small', null, info?.label ?? 'Voice'))),
      small(quiet() ? 'micOff' : 'mic', silenced() ? 'Silenced by a moderator' : call.listenOnly ? 'No microphone. Press to try again.' : call.muted ? 'Unmute' : 'Mute', toggleMute, quiet() ? ' on' : ''),
      small(call.deafened ? 'headphonesOff' : 'headphones', call.deafened ? 'Listen again' : 'Deafen', toggleDeafen, call.deafened ? ' on' : ''),
      small('hangup', 'Leave the call', leave, ' danger'),
    ];
  }

  /** The strip in the bar at the top: there while you are joining, and while the call is put away. */
  function renderDock() {
    const dock = $('voiceDock');
    const live = call.roomId !== null && call.status === 'in';
    dock.hidden = ctx.remote !== null || call.roomId === null || (live && !call.minimised);
    fill(dock, dock.hidden ? null : [strip(), live && h('button', {
      class: 'icon-btn', type: 'button', title: 'Show the call', 'aria-label': 'Show the call', onclick: () => { call.minimised = false; draw(); },
    }, icon('expand'))]);
  }

  /** The people in voice in one room, for the list of rooms. */
  function listPeople(roomId) {
    const people = peopleIn(roomId);
    if (people.length === 0) return null;
    return h('ul', { class: 'voice-people', 'aria-label': 'In voice' }, people.map((p) => {
      const person = ctx.person(p.userId);
      const el = h('button', { class: `voice-person${call.speaking.has(p.userId) ? ' speaking' : ''}`, type: 'button', title: `Options for ${person.displayName}`, onclick: () => openPerson(roomId, p.userId) },
        ctx.avatar(person, 'small', { presence: false }),
        h('span', { class: 'name' }, person.displayName),
        h('span', { class: 'speak-mark', title: 'Speaking' }, icon('voice')),
        p.screen && h('span', { class: 'mark', title: 'Sharing a screen' }, icon('screen'), h('span', { class: 'sr' }, 'Sharing a screen')),
        p.video && h('span', { class: 'mark', title: 'Camera on' }, icon('camera'), h('span', { class: 'sr' }, 'Camera on')),
        p.silenced && h('span', { class: 'mark', title: 'Silenced by a moderator' }, icon('lock'), h('span', { class: 'sr' }, 'Silenced by a moderator')),
        p.deafened && h('span', { class: 'mark', title: 'Not listening' }, icon('headphonesOff'), h('span', { class: 'sr' }, 'Not listening')),
        p.muted && !p.deafened && h('span', { class: 'mark', title: 'Muted' }, icon('micOff'), h('span', { class: 'sr' }, 'Muted')));
      el.dataset.voiceUser = String(p.userId);
      return h('li', null, el);
    }));
  }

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
        h('p', { class: 'muted' }, 'A ping is a mark on a shared screen that everyone in the call sees and hears. Hold on the picture, drag towards Danger, On my way, Assist me or Missing, and let go. Letting go in the middle sends nothing.'),
        h('hr'),
        check('sounds', 'Play a sound when someone joins, leaves, calls or pings'),
      ]) body.append(node);
    });
  }

  return {
    onEvent, applySnapshot, reconnected, join, leave, toggleMute, toggleDeafen,
    renderStage, renderDock, listPeople, openSettings,
    peopleIn,
    get roomId() { return call.roomId; },
    get busy() { return call.status !== 'idle'; },
  };
}
