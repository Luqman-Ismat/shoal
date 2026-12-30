// Harmonize web client. No build step, no dependencies.
// User-written text is only ever placed in the page as text nodes, never as HTML.

import { $, h, appendAll, fill, icon } from './dom.js';
import { openLookEditor } from './look-editor.js';
import { format, isOnlyEmoji, excerpt } from './markdown.js';
import { QUICK, emojiPicker, emojiImage, customGroups, upsertEmoji, removeEmoji, openEmojiManager } from './emoji.js';
import { uploadFile, attachmentNode, previewNode, fileUrl, fileSize } from './files.js';
import { openPollComposer, pollNode, pollClosed } from './polls.js';
import { adminSections, duration, INVITE_USES, INVITE_LASTS } from './admin.js';
import { P, DM_PERMS, has, spacePerms, roomPerms, rank } from './perms.js';
import { openRoles, openRoomPermissions, memberRolesNode } from './roles.js';
import { openArrange } from './arrange.js';
import { openSwitcher } from './attention.js';
import { catchupNode, boardNode } from './views.js';
import { createVoice } from './voice.js';

const Look = window.HarmonizeLook;
// How loudly a space or a room may call for you.
const LEVELS = [['all', 'Everything'], ['mentions', 'Only when I am called on by name'], ['none', 'Nothing']];
const LEVEL_NAME = Object.fromEntries(LEVELS);
const GROUP_WINDOW_MS = 5 * 60 * 1000;
const STATUS_LABEL = { online: 'Online', idle: 'Away', dnd: 'Do not disturb', invisible: 'Invisible', offline: 'Offline' };
const SLOW_MODES = [0, 5, 10, 30, 60, 300, 900, 3600, 21600];
const TIMEOUTS = [60, 300, 600, 3600, 86400, 604800];

const state = {
  me: null,
  limits: { uploadBytes: 100 * 1024 * 1024, filesPerMessage: 10, messageLength: 4000, emojiBytes: 512 * 1024, emojiPerSpace: 500, voicePeople: 12 },
  spaces: new Map(),   // spaceId -> { id, name, ownerId, role, mutedUntil, rooms: [] }
  dms: new Map(),      // roomId -> { roomId, unread, user }
  members: new Map(),  // spaceId -> member[]
  messages: new Map(), // roomId -> store (see loadRoom)
  people: new Map(),   // userId -> the latest we were told about someone
  typing: new Map(),   // roomId -> Map(userId -> { name, timer })
  view: 'home',        // 'home' (catching up) | 'space' | 'dm'
  spaceId: null,
  roomId: null,        // the room whose messages are shown; a thread's own id when a thread is open
  parentId: null,      // with a thread open, the room it hangs off
  thread: null,        // the open thread
  boardId: null,       // the room whose topics are listed, when that page is open instead of messages
  boards: new Map(),   // roomId -> { list, loaded, error }: the topics of a room
  boardFilter: 'all',  // 'all' | 'open' | 'answered'
  catchup: { items: null, rooms: {}, more: 0, loading: false, error: null },
  collapsed: new Set(), // categories folded shut, as "spaceId:categoryId"
  onlyNew: false,      // show only rooms with something new
  editing: null,       // { id, draft }
  replyTo: null,       // the message the next one answers
  uploads: [],         // files waiting to be sent: { id, name, size, token, error }
  suggest: null,       // offered while typing @name or :emoji: { kind: 'person' | 'emoji', start, items, index }
  socket: null,
  connected: false,
  everConnected: false,
  retries: 0,
  reconnectTimer: null,
  lastTypingSent: 0,
};

// ------------------------------------------------------------------ helpers

function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable; preferences just do not persist.
  }
  return null;
}

function loadJson(key, fallback) {
  try {
    return JSON.parse(store(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

// A side pane is this same app in a frame of its own, beside the main one. It leaves calls
// and rings to the window that holds it, and asks that window to close it or open another.
const PANE = window.parent !== window && new URLSearchParams(location.search).has('pane');
function host() {
  try {
    return PANE ? window.parent.__harmonize ?? null : null;
  } catch {
    return null;
  }
}
const narrow = () => matchMedia('(max-width: 760px)').matches;

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('Could not reach the server.'), { status: 0 });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = Object.assign(new Error(data?.error?.message ?? `Request failed (${res.status}).`), {
      status: res.status,
      code: data?.error?.code,
    });
    if (res.status === 401 && state.me) signedOut();
    throw err;
  }
  return data;
}

function toast(message) {
  const el = h('div', { class: 'toast' }, message);
  $('toasts').append(el);
  setTimeout(() => el.remove(), 4000);
}

/** Remembers the latest we were told about someone. */
function know(person) {
  if (!person) return;
  const { role, mutedUntil, ...rest } = person; // those belong to one space, not to the person
  state.people.set(person.id, { ...state.people.get(person.id), ...rest });
}

/** online, idle, dnd or offline. Your own may also be invisible. */
function statusOf(userId) {
  if (state.me && userId === state.me.id) return state.me.status;
  return state.people.get(userId)?.status ?? 'offline';
}

const isOnline = (userId) => !['offline', 'invisible'].includes(statusOf(userId));

/** "Away · 🌊 On the flats" */
function statusLine(user) {
  const known = user.id === state.me.id ? state.me : state.people.get(user.id) ?? user;
  const custom = [known.statusEmoji, known.statusText].filter(Boolean).join(' ');
  return [STATUS_LABEL[statusOf(user.id)], custom].filter(Boolean).join(' · ');
}

/** Someone's picture, or their initial on a tile. `presence` adds the status mark. */
function avatar(user, size = '', { presence = true } = {}) {
  const known = state.people.get(user.id);
  const picture = user.avatar ?? known?.avatar;
  const accent = user.accent ?? known?.accent;
  const el = h('span', { class: `avatar ${size}`.trim(), 'aria-hidden': 'true' });
  el.style.setProperty('--hue', String((user.id * 67) % 360));
  if (accent) {
    el.style.setProperty('--tile', accent);
    el.style.color = Look.contrast(accent, '#f2f0e6') >= 3 ? '#f2f0e6' : '#10201a';
  }
  if (picture) {
    el.classList.add('pic');
    el.append(h('img', { src: fileUrl(picture), alt: '', loading: 'lazy' }));
  } else {
    el.append((Array.from(user.displayName.trim())[0] ?? '?').toUpperCase());
  }
  if (presence) el.dataset.status = statusOf(user.id);
  return el;
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const dayKey = (ts) => new Date(ts).toDateString();

function dayLabel(ts) {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(ts) === today.toDateString()) return 'Today';
  if (dayKey(ts) === yesterday.toDateString()) return 'Yesterday';
  return dayFormat.format(ts);
}

const activeSpace = () => (state.view === 'space' ? state.spaces.get(state.spaceId) ?? null : null);

/** The room (or DM) object that carries the unread count for a room id. */
function findRoom(roomId) {
  const dm = state.dms.get(roomId);
  if (dm) return dm;
  for (const space of state.spaces.values()) {
    const room = space.rooms.find((item) => item.id === roomId) ?? space.threads.find((item) => item.id === roomId);
    if (room) return room;
  }
  return state.thread?.id === roomId ? state.thread : null;
}

// -------------------------------------------------- permissions and attention

const meIn = (space) => ({ role: space.role, roles: space.myRoles ?? [] });
const spaceCan = (space, bit) => Boolean(space) && has(spacePerms(meIn(space), space), bit);

/** Whether you may do something in any room you can see, open or not. */
function canIn(roomId, bit) {
  if (state.dms.has(roomId)) return has(DM_PERMS, bit);
  for (const space of state.spaces.values()) {
    const room = space.rooms.find((item) => item.id === roomId);
    if (room) return has(roomPerms(meIn(space), space, room.overrides ?? []), bit);
  }
  return false;
}

/** Sends one event to the server. False when the connection is down. */
function sendSocket(event) {
  if (!state.connected || state.socket?.readyState !== WebSocket.OPEN) return false;
  state.socket.send(JSON.stringify(event));
  return true;
}

// Voice, camera and screen sharing live in voice.js; this is what it needs from the rest of the app.
const voice = createVoice({
  me: () => state.me,
  send: sendSocket,
  toast: (message) => toast(message),
  api: (...args) => api(...args),
  person: (userId) => (userId === state.me?.id ? state.me : state.people.get(userId)) ?? { id: userId, username: '', displayName: 'Someone' },
  avatar: (...args) => avatar(...args),
  can: canIn,
  limit: () => state.limits.voicePeople ?? 12,
  openDialog: (...args) => openDialog(...args),
  openProfile: (userId) => openPersonById(userId),
  // In a side pane the call belongs to the window that holds the pane.
  remote: PANE ? { join: (roomId) => host()?.joinCall(roomId), roomId: () => host()?.callRoomId() ?? null } : null,
  // The room on screen that can hold a call: a room or a conversation, not a thread.
  activeRoomId: () => (state.view === 'dm' ? state.roomId : state.view === 'space' && !state.parentId ? state.roomId : null),
  room(roomId) {
    const dm = state.dms.get(roomId);
    if (dm) return { dm: true, voice: false, href: `#/dm/${roomId}`, label: dm.user.displayName };
    for (const space of state.spaces.values()) {
      const room = space.rooms.find((item) => item.id === roomId);
      if (room) return { dm: false, voice: room.kind === 'voice', href: `#/s/${space.id}/r/${room.id}`, label: `${room.name} · ${space.name}` };
    }
    return null;
  },
  redraw() {
    if (!state.me) return;
    renderNav();
    renderHead();
    voice.renderStage();
    voice.renderDock();
    if (!PANE) {
      syncPanes(); // a call takes a pane's worth of room
      for (const pane of sidePanes.frames) {
        try {
          pane.firstChild.contentWindow.__harmonizePane?.redraw();
        } catch {
          // a pane that is still loading draws itself when it is ready
        }
      }
    }
  },
});

/** People named in a call list may be strangers to this page; remember them so they can be shown. */
function learnCallers(participants) {
  for (const { user } of participants) {
    if (user && !state.people.has(user.id) && user.id !== state.me?.id) state.people.set(user.id, user);
  }
}

/** Whether you may do something in the room that is open. A thread goes by the room it hangs off. */
function roomCan(bit) {
  if (state.view === 'dm') return has(DM_PERMS, bit);
  const space = activeSpace();
  const room = activeRoom();
  return Boolean(space && room) && has(roomPerms(meIn(space), space, room.overrides ?? []), bit);
}

const levelOf = (room) => room.notify ?? state.spaces.get(room.spaceId)?.notify ?? 'all';

/**
 * What a room, thread or conversation asks of you once its level is applied:
 * `unread` messages, of which `calls` call on you. "Nothing" means nothing.
 */
function waiting(item) {
  if (item.roomId !== undefined) return { unread: item.unread, calls: item.unread }; // a conversation: every message is for you
  const space = state.spaces.get(item.spaceId);
  const base = item.parentId ? space?.rooms.find((room) => room.id === item.parentId) : item;
  const level = base ? levelOf(base) : 'all';
  if (level === 'none') return { unread: 0, calls: 0 };
  if (level === 'mentions') return { unread: 0, calls: item.direct ?? 0 };
  return { unread: item.unread, calls: item.mentions ?? 0 };
}

function spaceWaiting(space) {
  const total = { unread: 0, calls: 0 };
  for (const item of [...space.rooms, ...space.threads.filter((thread) => !thread.closed)]) {
    const due = waiting(item);
    total.unread += due.unread;
    total.calls += due.calls;
  }
  return total;
}

const totalUnread = () => [...state.spaces.values()].reduce((sum, space) => sum + spaceWaiting(space).unread, 0)
  + [...state.dms.values()].reduce((sum, dm) => sum + dm.unread, 0);

const totalCalls = () => [...state.spaces.values()].reduce((sum, space) => sum + spaceWaiting(space).calls, 0)
  + [...state.dms.values()].reduce((sum, dm) => sum + dm.unread, 0);

/** The address of a room, thread or conversation. `context` is what a search or the catch-up page said about rooms we do not hold. */
function hashFor(roomId, context = null) {
  if (state.dms.has(roomId)) return `#/dm/${roomId}`;
  for (const space of state.spaces.values()) {
    if (space.rooms.some((room) => room.id === roomId)) return `#/s/${space.id}/r/${roomId}`;
    const thread = space.threads.find((item) => item.id === roomId)
      ?? (state.thread?.id === roomId && state.thread.spaceId === space.id ? state.thread : null);
    if (thread) return `#/s/${space.id}/r/${thread.parentId}/t/${roomId}`;
  }
  const info = context?.[roomId];
  if (info?.spaceId) return info.parentId ? `#/s/${info.spaceId}/r/${info.parentId}/t/${roomId}` : `#/s/${info.spaceId}/r/${roomId}`;
  return null;
}

/** Asks the server for a space again: after roles, permissions or the arrangement of rooms change. */
async function reloadSpace(spaceId) {
  try {
    const { space, members } = await api('GET', `/spaces/${spaceId}`);
    if (!state.spaces.has(spaceId)) return;
    state.spaces.set(spaceId, space);
    state.members.set(spaceId, members);
    for (const member of members) know(member);
    route();
  } catch (err) {
    if (err.status === 404) removeSpace(spaceId);
  }
}

// -------------------------------------------------------------------- threads

/** Keeps what we hold about a thread current. Followed threads live in their space's list. */
function rememberThread(thread) {
  const space = state.spaces.get(thread.spaceId);
  if (!space) return null;
  let known = space.threads.find((item) => item.id === thread.id) ?? (state.thread?.id === thread.id ? state.thread : null);
  if (known) Object.assign(known, thread);
  else known = thread;
  const listed = space.threads.includes(known);
  if (known.following && !listed) space.threads.push(known);
  if (!known.following && listed) space.threads = space.threads.filter((item) => item !== known);
  if (state.thread?.id === known.id) state.thread = known;
  return known;
}

const pendingThreads = new Set();
const threadRoots = new Map(); // thread id -> the message it hangs off, when that is not among the loaded messages

/** The message a thread started from, if we hold it. */
function rootOf(thread) {
  return state.messages.get(thread.parentId)?.list.find((message) => message.id === thread.rootMessageId)
    ?? threadRoots.get(thread.id) ?? null;
}

async function loadRoot(thread) {
  if (!thread.rootMessageId || rootOf(thread) || threadRoots.has(thread.id)) return;
  threadRoots.set(thread.id, null);
  try {
    const { root } = await api('GET', `/threads/${thread.id}`);
    threadRoots.set(thread.id, root);
    if (state.roomId === thread.id) renderMessages();
  } catch {
    threadRoots.delete(thread.id);
  }
}

/** Loads a thread we were pointed at but do not hold, then goes to it. */
async function fetchThread(threadId) {
  if (pendingThreads.has(threadId)) return;
  pendingThreads.add(threadId);
  try {
    const { thread, root } = await api('GET', `/threads/${threadId}`);
    threadRoots.set(thread.id, root);
    state.thread = rememberThread(thread) ?? thread;
    navigate(`#/s/${thread.spaceId}/r/${thread.parentId}/t/${thread.id}`);
  } catch (err) {
    toast(err.status === 404 ? 'That topic is gone.' : err.message);
  } finally {
    pendingThreads.delete(threadId);
  }
}

/** Opens the thread on a message, starting one if there is none. */
async function openThreadOn(message) {
  const space = activeSpace();
  if (!space) return;
  if (message.thread) {
    navigate(`#/s/${space.id}/r/${message.roomId}/t/${message.thread.id}`);
    return;
  }
  try {
    const { thread } = await api('POST', `/messages/${message.id}/thread`);
    state.thread = rememberThread(thread) ?? thread;
    navigate(`#/s/${thread.spaceId}/r/${thread.parentId}/t/${thread.id}`);
  } catch (err) {
    toast(err.message);
  }
}

async function followThread(thread, follow) {
  try {
    const { thread: updated } = await api(follow ? 'PUT' : 'DELETE', `/threads/${thread.id}/follow`);
    rememberThread(updated);
    renderNav();
    renderHead();
  } catch (err) {
    toast(err.message);
  }
}

// ---------------------------------------------------------- marking things read

function clearCounts(item) {
  item.unread = 0;
  if ('mentions' in item) item.mentions = 0;
  if ('direct' in item) item.direct = 0;
}

async function markRoomRead(roomId) {
  try {
    await api('POST', `/rooms/${roomId}/read`, { lastReadId: Number.MAX_SAFE_INTEGER });
    const room = findRoom(roomId);
    if (room) clearCounts(room);
    renderNav();
    refreshCatchup();
  } catch (err) {
    toast(err.message);
  }
}

async function markSpaceRead(spaceId) {
  try {
    await api('POST', `/spaces/${spaceId}/read`);
    const space = state.spaces.get(spaceId);
    for (const item of [...(space?.rooms ?? []), ...(space?.threads ?? [])]) clearCounts(item);
    renderNav();
    refreshCatchup();
  } catch (err) {
    toast(err.message);
  }
}

async function markAllRead() {
  try {
    await api('POST', '/read');
    for (const space of state.spaces.values()) for (const item of [...space.rooms, ...space.threads]) clearCounts(item);
    for (const dm of state.dms.values()) clearCounts(dm);
    renderNav();
    refreshCatchup();
  } catch (err) {
    toast(err.message);
  }
}

let catchTimer = null;

/** What is new, conversation by conversation. */
async function loadCatchup() {
  clearTimeout(catchTimer);
  state.catchup.loading = true;
  state.catchup.error = null;
  try {
    const data = await api('GET', '/catchup');
    state.catchup.items = data.items;
    state.catchup.rooms = data.rooms;
    state.catchup.more = data.more;
  } catch (err) {
    state.catchup.error = err.message;
  }
  state.catchup.loading = false;
  if (state.view === 'home') {
    renderHead();
    renderMessages();
  }
}

/** Asks again in a moment, while the page is open: several things often change at once. */
function refreshCatchup() {
  if (state.view !== 'home') return;
  clearTimeout(catchTimer);
  catchTimer = setTimeout(loadCatchup, 250);
}

const catchDrafts = new Map(); // roomId -> an answer being typed on the catch-up page

/** Answers from the catch-up page. Posting moves your read marker past what you answered. */
async function replyFromCatchup(roomId, text) {
  try {
    await api('POST', `/rooms/${roomId}/messages`, { body: text });
  } catch (err) {
    toast(err.message);
    return false;
  }
  const room = findRoom(roomId);
  if (room) clearCounts(room);
  catchDrafts.delete(roomId);
  renderNav();
  await loadCatchup();
  return true;
}

// --------------------------------------------------------------------- topics

/** Every topic of a room, for its board. */
async function loadBoard(roomId) {
  const board = state.boards.get(roomId) ?? { list: [], loaded: false, error: null };
  state.boards.set(roomId, board);
  board.error = null;
  try {
    const { threads } = await api('GET', `/rooms/${roomId}/threads`);
    board.list = threads;
    board.loaded = true;
  } catch (err) {
    board.error = err.message;
  }
  if (state.boardId === roomId) renderMessages();
}

/** The row a board holds for a topic, if any board we hold lists it. */
function topicRow(threadId) {
  for (const board of state.boards.values()) {
    const row = board.list.find((item) => item.id === threadId);
    if (row) return row;
  }
  return null;
}

/** Keeps a board current with what we were told about one of its topics. */
function noteTopic(thread, { added = false } = {}) {
  const row = topicRow(thread.id);
  if (row) Object.assign(row, thread);
  else if (added && state.boards.has(thread.parentId)) loadBoard(thread.parentId); // a new one comes with who started it
  if (state.boardId === thread.parentId) renderMessages();
}

function openNewTopic(room) {
  openDialog(`New topic in ≈ ${room.name}`, (body, close) => {
    const title = h('input', { type: 'text', maxlength: '80', required: true, autocomplete: 'off', placeholder: 'What is it about?' });
    const words = h('textarea', {
      rows: '6', maxlength: String(state.limits.messageLength), required: true,
      placeholder: 'Say what you need, or what you found. Formatting works as in any message.',
    });
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Start topic');
    body.append(h('form', {
      class: 'form',
      onsubmit: async (event) => {
        event.preventDefault();
        const name = title.value.trim();
        const text = words.value.trim();
        if (!name || !text || submit.disabled) return;
        submit.disabled = true;
        error.hidden = true;
        try {
          const { message } = await api('POST', `/rooms/${room.id}/messages`, { body: text });
          const { thread } = await api('POST', `/messages/${message.id}/thread`, { name });
          state.thread = rememberThread(thread) ?? thread;
          close();
          navigate(`#/s/${thread.spaceId}/r/${thread.parentId}/t/${thread.id}`);
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
          submit.disabled = false;
        }
      },
    },
      h('label', null, 'Title', title),
      h('label', null, 'First message', words),
      h('p', { class: 'muted' }, 'It is posted in the room\'s chat with its title, and replies gather under it.'),
      error,
      h('div', { class: 'row end' }, submit)));
    title.focus();
  });
}

/** Whether you may say which reply answers a topic: you started it, wrote its first message, or manage messages. */
const mayAnswer = (thread) => thread.createdBy === state.me.id || rootOf(thread)?.author.id === state.me.id || roomCan(P.MANAGE_MESSAGES);

async function setAnswer(thread, messageId) {
  try {
    const { thread: updated } = messageId === null
      ? await api('DELETE', `/threads/${thread.id}/answer`)
      : await api('PUT', `/threads/${thread.id}/answer`, { messageId });
    rememberThread(updated);
    noteTopic(updated);
    renderHead();
    renderMessages();
  } catch (err) {
    toast(err.message);
  }
}

// -------------------------------------------------------------------- theme

let lookTimer = null;

/** Opens the look editor. A changed look is kept in this browser and with your account. */
function openLook() {
  openLookEditor({
    openDialog,
    toast,
    onChange: (look) => {
      clearTimeout(lookTimer);
      lookTimer = setTimeout(() => {
        if (!state.me) return;
        api('PATCH', '/me', { look })
          .then(({ user }) => { if (state.me) state.me.look = user.look; })
          .catch(() => {}); // it is still kept in this browser
      }, 800);
    },
  });
}

/** A look saved with the account follows you to every browser you sign in from. */
function adoptLook(look) {
  if (!look || Object.keys(look).length === 0) return;
  const mine = Look.clean(look);
  if (JSON.stringify(Look.trim(mine)) === JSON.stringify(Look.trim(Look.load()))) return;
  Look.save(mine);
  Look.apply(mine);
}

// --------------------------------------------------------------------- auth

let registering = false;

function renderAuthMode() {
  $('authLead').textContent = registering ? 'Create your account on this server.' : 'Sign in to this server.';
  $('authDisplayRow').hidden = !registering;
  $('authSubmit').textContent = registering ? 'Create account' : 'Sign in';
  $('authSwitch').textContent = registering ? 'I already have an account' : 'Create an account';
  $('authPassword').autocomplete = registering ? 'new-password' : 'current-password';
  $('authError').hidden = true;
}

function showAuth() {
  clearPanes();
  $('shell').hidden = true;
  $('auth').hidden = false;
  document.title = 'Harmonize';
  renderAuthMode();
  $('authUsername').focus();
}

async function submitAuth(event) {
  event.preventDefault();
  const error = $('authError');
  const submit = $('authSubmit');
  error.hidden = true;
  submit.disabled = true;
  try {
    const body = { username: $('authUsername').value, password: $('authPassword').value };
    if (registering) body.displayName = $('authDisplay').value.trim();
    await api('POST', registering ? '/register' : '/login', body);
    $('authPassword').value = '';
    await enter();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

/** Called when the server says our session is gone. */
function signedOut() {
  voice.leave();
  state.me = null;
  clearTimeout(state.reconnectTimer);
  state.socket?.close();
  state.socket = null;
  state.connected = false;
  state.everConnected = false;
  for (const map of [state.spaces, state.dms, state.members, state.messages, state.typing]) map.clear();
  state.people.clear();
  state.replyTo = null;
  state.uploads = [];
  state.suggest = null;
  if ($('dialog').open) $('dialog').close();
  showAuth();
}

async function signOut() {
  try {
    await api('POST', '/logout');
  } catch {
    // Even if the request failed, drop the local session view.
  }
  signedOut();
}

// --------------------------------------------------------------- data + sync

function applyMe(data) {
  state.me = data.user;
  if (data.limits) state.limits = data.limits;
  state.spaces = new Map(data.spaces.map((space) => [space.id, space]));
  state.dms = new Map(data.dms.map((dm) => [dm.roomId, dm]));
  for (const dm of data.dms) know(dm.user);
  for (const participants of Object.values(data.voice ?? {})) learnCallers(participants);
  voice.applySnapshot(data.voice, data.rtc, data.pingArt);
}

async function enter() {
  applyMe(await api('GET', '/me'));
  adoptLook(state.me.look);
  $('auth').hidden = true;
  $('shell').hidden = false;
  route();
  syncPanes();
  connect();
}

/** Refetches everything after a (re)connection so missed events cannot leave us stale. */
async function resync({ messages }) {
  try {
    applyMe(await api('GET', '/me'));
  } catch {
    return;
  }
  state.members.clear();
  if (messages) state.messages.clear();
  route();
}

async function loadMembers(spaceId) {
  try {
    const { members } = await api('GET', `/spaces/${spaceId}`);
    if (!state.spaces.has(spaceId)) return;
    state.members.set(spaceId, members);
    for (const member of members) know(member);
    if (state.spaceId === spaceId) {
      renderMembers();
      renderMessages();
    }
  } catch (err) {
    if (err.status !== 404) toast(err.message);
  }
}

/**
 * A room's message store. Events can arrive while a page of history is still
 * in flight, so deletions, edits and reaction updates are remembered and
 * applied to whatever the server returns.
 */
function newStore() {
  return { list: [], hasMore: false, loaded: false, loadingOlder: false, deleted: new Set(), edits: new Map(), reactions: new Map(), polls: new Map() };
}

function merge(target, incoming) {
  const byId = new Map(target.list.map((message) => [message.id, message]));
  for (const message of incoming) {
    if (target.deleted.has(message.id)) continue;
    const edit = target.edits.get(message.id);
    // An edit we were told of wins a tie: a link preview arrives as an edit with the same edit time,
    // and it can get here before the answer to the request that sent the message.
    const newest = edit && (edit.editedAt ?? 0) >= (message.editedAt ?? 0) ? edit : message;
    const current = byId.get(message.id);
    if (!current || (newest.editedAt ?? 0) >= (current.editedAt ?? 0)) byId.set(message.id, newest);
  }
  for (const [id, reactions] of target.reactions) {
    const message = byId.get(id);
    if (message) message.reactions = reactions;
  }
  for (const [id, poll] of target.polls) {
    const message = byId.get(id);
    if (message) message.poll = poll;
  }
  target.list = [...byId.values()].sort((a, b) => a.id - b.id);
}

async function loadRoom(roomId) {
  const target = newStore();
  state.messages.set(roomId, target);
  try {
    const data = await api('GET', `/rooms/${roomId}/messages?limit=50`);
    if (state.messages.get(roomId) !== target) return;
    merge(target, data.messages);
    target.hasMore = data.hasMore;
    target.loaded = true;
  } catch (err) {
    if (state.messages.get(roomId) === target) state.messages.delete(roomId);
    if (state.roomId === roomId) renderMessages();
    if (err.status !== 404 && err.status !== 401) toast(err.message);
    return;
  }
  if (state.roomId === roomId) {
    renderMessages({ bottom: true });
    markRead(roomId);
  }
}

async function loadOlder(roomId) {
  const target = state.messages.get(roomId);
  if (!target?.loaded || !target.hasMore || target.loadingOlder || target.list.length === 0) return;
  target.loadingOlder = true;
  try {
    const data = await api('GET', `/rooms/${roomId}/messages?limit=50&before=${target.list[0].id}`);
    if (state.messages.get(roomId) !== target) return;
    merge(target, data.messages);
    target.hasMore = data.hasMore;
    if (state.roomId === roomId) renderMessages({ keepOffset: true });
  } catch (err) {
    toast(err.message);
  } finally {
    target.loadingOlder = false;
  }
}

function markRead(roomId, force = false) {
  const room = findRoom(roomId);
  const last = state.messages.get(roomId)?.list.at(-1);
  const row = topicRow(roomId);
  if (row && row !== room) clearCounts(row);
  if (!room || (!force && room.unread === 0 && !room.mentions)) return;
  clearCounts(room);
  renderNav();
  if (last) api('POST', `/rooms/${roomId}/read`, { lastReadId: last.id }).catch(() => {});
}

// ------------------------------------------------------------------ routing

// Which page of a room was used last: its topics or its chat.
const roomViews = loadJson('harmonize.roomViews', {});
const chatHash = (room) => `#/s/${room.spaceId}/r/${room.id}`;
const boardHash = (room) => `${chatHash(room)}/topics`;
/** Where a room opens: the page of it used last; before that its topics if it has any, else its chat. A voice room has only chat. */
const roomHref = (room) => (room.kind === 'voice' || (roomViews[room.id] ?? (room.topics > 0 ? 'topics' : 'chat')) === 'chat' ? chatHash(room) : boardHash(room));

const lastRooms = (() => {
  try {
    return JSON.parse(store('harmonize.lastRooms') ?? '{}') ?? {};
  } catch {
    return {};
  }
})();

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  if (parts[0] === 's') {
    return {
      kind: 'space', spaceId: Number(parts[1]), roomId: parts[2] === 'r' ? Number(parts[3]) : null,
      threadId: parts[4] === 't' ? Number(parts[5]) : null, board: parts[4] === 'topics',
    };
  }
  if (parts[0] === 'dm') return { kind: 'dm', roomId: parts[1] ? Number(parts[1]) : null };
  if (parts[0] === 'invite' && parts[1]) return { kind: 'invite', code: parts[1] };
  return { kind: 'home' };
}

function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

/** Makes the visible selection match the URL, falling back to something that exists. */
function route() {
  if (!state.me) return;
  let target = parseHash();
  if (target.kind === 'invite') {
    const { code } = target;
    history.replaceState(null, '', '#/');
    target = { kind: 'home' };
    openInvite(code);
  }

  let view = 'home';
  let spaceId = null;
  let roomId = null;
  let parentId = null;
  let thread = null;
  let boardId = null;

  if (target.kind === 'dm' && state.dms.has(target.roomId)) {
    view = 'dm';
    roomId = target.roomId;
  } else if (target.kind === 'space' && state.spaces.has(target.spaceId)) {
    const space = state.spaces.get(target.spaceId);
    view = 'space';
    spaceId = space.id;
    const room = space.rooms.find((item) => item.id === target.roomId)
      ?? space.rooms.find((item) => item.id === lastRooms[space.id])
      ?? space.rooms[0];
    roomId = room?.id ?? null;
    if (room && target.threadId) {
      thread = space.threads.find((item) => item.id === target.threadId)
        ?? (state.thread?.id === target.threadId ? state.thread : null);
      if (thread && thread.parentId === room.id) {
        parentId = room.id;
        roomId = thread.id;
      } else {
        thread = null;
        fetchThread(target.threadId); // comes back here once it is known
      }
    } else if (room && room.kind !== 'voice' && (target.board || (target.roomId !== room.id && roomHref(room) !== chatHash(room)))) {
      // The topics of a room: asked for, or how the room opens when a space was named without one.
      boardId = room.id;
      roomId = null;
    }
  }

  const canonical = view === 'dm' ? `#/dm/${roomId}`
    : view === 'space' ? `#/s/${spaceId}${boardId ? `/r/${boardId}/topics` : roomId ? `/r/${parentId ?? roomId}${parentId ? `/t/${roomId}` : ''}` : ''}`
      : '#/';
  if (location.hash !== canonical) history.replaceState(null, '', canonical);

  const changed = state.view !== view || state.spaceId !== spaceId || state.roomId !== roomId || state.boardId !== boardId;
  state.view = view;
  state.spaceId = spaceId;
  state.roomId = roomId;
  state.parentId = parentId;
  state.thread = thread;
  state.boardId = boardId;
  if (changed) {
    state.editing = null;
    state.replyTo = null;
    state.uploads = [];
    state.suggest = null;
    $('jumpBtn').hidden = true;
    closePanels();
  }
  if (view === 'space' && !parentId && (boardId || roomId)) {
    const kind = boardId ? 'topics' : 'chat';
    if (roomViews[boardId ?? roomId] !== kind) {
      roomViews[boardId ?? roomId] = kind;
      store('harmonize.roomViews', JSON.stringify(roomViews));
    }
  }
  if (view === 'space' && (roomId || boardId)) {
    lastRooms[spaceId] = parentId ?? roomId ?? boardId;
    store('harmonize.lastRooms', JSON.stringify(lastRooms));
  }

  renderAll({ bottom: changed });
  if (view === 'home' && (changed || state.catchup.items === null)) loadCatchup();
  if (boardId && (changed || !state.boards.get(boardId)?.loaded)) loadBoard(boardId);
  if (PANE) host()?.paneMoved(window.frameElement, location.hash);
  if (thread) loadRoot(thread);
  if (view === 'space' && spaceId && !state.members.has(spaceId)) loadMembers(spaceId);
  if (roomId) {
    const target2 = state.messages.get(roomId);
    if (!target2) loadRoom(roomId);
    else if (target2.loaded && document.hasFocus()) markRead(roomId);
  }
  if (changed && roomId && matchMedia('(pointer: fine)').matches && !$('dialog').open) $('composerInput').focus();
}

// ---------------------------------------------------------------- rendering

function renderAll(options) {
  renderNav();
  renderHead();
  renderMessages(options);
  renderMembers();
  renderTyping();
  renderUser();
  renderComposer();
  voice.renderStage();
  voice.renderDock();
}

const roomUnread = (rooms) => rooms.reduce((sum, room) => sum + room.unread, 0);

const short = (count) => (count > 99 ? '99+' : String(count));

function renderNav() {
  renderSidebar();
  // The title counts only what calls on you: by name, or in a conversation.
  const calls = totalCalls();
  const unread = totalUnread();
  document.title = calls > 0 ? `(${calls}) Harmonize` : 'Harmonize';
  for (const id of ['homeCount', 'dockCount']) {
    const count = $(id);
    count.textContent = calls > 0 ? `@${short(calls)}` : unread > 0 ? short(unread) : '';
    count.hidden = calls === 0 && unread === 0;
    count.classList.toggle('mention', calls > 0);
    count.setAttribute('aria-label', calls > 0 ? `${calls} that call on you, ${unread} unread` : `${unread} unread`);
  }
  if (state.view === 'home') $('homeLink').setAttribute('aria-current', 'page');
  else $('homeLink').removeAttribute('aria-current');
}

function renderUser() {
  fill($('userBtn'), avatar(state.me, 'small'), h('span', { class: 'sr' }, `${state.me.displayName}: your profile and status`));
  $('userBtn').title = 'Your profile and status';
  fill($('userChip'),
    avatar(state.me, 'small'),
    h('span', { class: 'who' }, h('strong', null, state.me.displayName), h('small', null, statusLine(state.me))));
  $('userChip').title = 'Your profile and status';
}

/** How much is waiting. Messages that call on you are counted apart and marked with @. */
function badge(unread, mentions = 0) {
  if (mentions > 0) {
    return h('span', { class: 'badge mention', 'aria-label': `${mentions} that mention you, ${unread} unread` }, `@${short(mentions)}`);
  }
  return unread > 0 && h('span', { class: 'badge', 'aria-label': `${unread} unread` }, short(unread));
}

function toggleFold(key) {
  if (state.collapsed.has(key)) state.collapsed.delete(key);
  else state.collapsed.add(key);
  store('harmonize.collapsed', JSON.stringify([...state.collapsed]));
  renderSidebar();
}

function roomRow(space, room, { where = false } = {}) {
  const due = waiting(room);
  const here = room.id === hereId();
  const quiet = levelOf(room) === 'none';
  const closedOff = (room.overrides ?? []).some((entry) => entry.roleId === 0 && has(entry.deny, P.VIEW));
  const inVoice = voice.peopleIn(room.id).length;
  return h('a', {
    class: `room-link${here && !state.parentId ? ' active' : ''}${due.unread || due.calls ? ' unread' : ''}${quiet ? ' quiet' : ''}`,
    href: roomHref(room),
    'aria-current': here && !state.parentId ? 'page' : null,
    title: [room.kind === 'voice' && 'Voice room', closedOff && 'Private room', quiet && 'Notifications off', room.favourite && 'Favourite'].filter(Boolean).join(' · ') || null,
  },
    room.kind === 'voice' ? icon(closedOff ? 'lock' : 'voice') : closedOff ? icon('lock') : h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'),
    h('span', { class: 'name' }, room.name),
    room.kind === 'voice' && h('span', { class: 'sr' }, ', voice room'),
    where && h('span', { class: 'where' }, space.name),
    where && inVoice > 0 && h('span', { class: 'mark', title: `${inVoice} in voice` }, icon('voice'), String(inVoice)),
    !where && room.favourite && h('span', { class: 'mark' }, icon('star'), h('span', { class: 'sr' }, 'Favourite')),
    quiet && h('span', { class: 'mark' }, icon('quiet'), h('span', { class: 'sr' }, 'Notifications off')),
    badge(due.unread, due.calls),
    !where && canBeside() && h('button', {
      class: 'icon-btn', type: 'button', title: 'Open beside', 'aria-label': `Open ${room.name} beside`,
      onclick: (event) => { event.preventDefault(); closePanels(); openBeside(roomHref(room)); },
    }, icon('columns')),
    !where && h('button', {
      class: 'icon-btn', type: 'button', title: 'Room options', 'aria-label': `Options for ${room.name}`,
      onclick: (event) => { event.preventDefault(); openRoomDialog(space, room); },
    }, icon('settings')));
}

function threadRow(space, thread) {
  const due = waiting(thread);
  const here = thread.id === state.roomId;
  return h('a', {
    class: `room-link thread${here ? ' active' : ''}${due.unread || due.calls ? ' unread' : ''}`,
    href: `#/s/${space.id}/r/${thread.parentId}/t/${thread.id}`, 'aria-current': here ? 'page' : null, title: thread.name,
  },
    icon('thread'),
    h('span', { class: 'name' }, thread.name),
    badge(due.unread, due.calls));
}

const isNew = (item) => {
  const due = waiting(item);
  return due.unread > 0 || due.calls > 0;
};

/** One space in the list: its name, then its rooms. Folded, it keeps only what is new and where you are. */
function spaceSection(space) {
  const manage = spaceCan(space, P.MANAGE_ROOMS);
  const key = `space:${space.id}`;
  const folded = state.collapsed.has(key);
  const current = state.view === 'space' && state.spaceId === space.id;
  const brief = folded || state.onlyNew; // only what needs you
  const threadsOf = (room) => space.threads.filter((thread) => thread.parentId === room.id && !thread.closed);
  const hasNew = (room) => isNew(room) || threadsOf(room).some(isNew) || voice.peopleIn(room.id).length > 0; // a call under way counts as news
  const here = (room) => current && room.id === hereId();
  const wanted = (room) => !brief || here(room) || hasNew(room);
  const rows = (rooms) => rooms.flatMap((room) => [
    roomRow(space, room),
    voice.listPeople(room.id),
    ...threadsOf(room).filter((thread) => !brief || isNew(thread) || thread.id === state.roomId).map((thread) => threadRow(space, thread)),
  ]);

  const loose = rows(space.rooms.filter((room) => !room.categoryId).filter(wanted));
  const groups = space.categories.map((category) => {
    const categoryKey = `${space.id}:${category.id}`;
    const closed = state.collapsed.has(categoryKey);
    const all = space.rooms.filter((room) => room.categoryId === category.id).filter(wanted);
    // A folded category still shows the room you are in and any room with something new.
    const shown = closed ? all.filter((room) => here(room) || hasNew(room)) : all;
    if (brief) return rows(shown);
    return [
      h('button', { class: `side-label fold${closed ? ' folded' : ''}`, type: 'button', 'aria-expanded': String(!closed), onclick: () => toggleFold(categoryKey) },
        icon('down'), h('span', null, category.name), closed && all.length > shown.length && h('span', { class: 'count' }, `${all.length - shown.length} hidden`)),
      rows(shown),
    ];
  });
  const shownRooms = loose.length + groups.flat(2).filter((node) => node?.classList?.contains('room-link')).length;
  const quietSpace = (space.notify ?? 'all') === 'none';
  if (state.onlyNew && shownRooms === 0) return null;

  return h('section', { class: `space${current ? ' current' : ''}${folded ? ' folded' : ''}`, 'aria-label': space.name },
    h('div', { class: 'space-head' },
      h('button', {
        class: 'space-fold', type: 'button', 'aria-expanded': String(!folded), title: folded ? `Show the rooms of ${space.name}` : `Fold ${space.name} away`,
        onclick: () => toggleFold(key),
      }, icon('down'), h('span', { class: 'name' }, space.name)),
      quietSpace && h('span', { class: 'mark', title: 'Notifications off for this space' }, icon('quiet'), h('span', { class: 'sr' }, 'Notifications off')),
      manage && h('button', { class: 'icon-btn', type: 'button', title: 'New room', 'aria-label': `New room in ${space.name}`, onclick: () => openRoomDialog(space) }, icon('plus')),
      h('button', { class: 'icon-btn', type: 'button', title: 'Space settings', 'aria-label': `Settings of ${space.name}`, onclick: () => openSpaceSettings(space) }, icon('settings'))),
    loose,
    groups,
    !brief && space.rooms.length === 0 && h('p', { class: 'side-hint' }, manage ? 'No rooms yet. Add the first one with the plus above.' : 'No rooms here yet.'));
}

/** The list of places: favourites, conversations, then every space with its rooms. */
function renderSidebar() {
  const side = $('sidebar');
  const spaces = [...state.spaces.values()];
  const setFilter = (onlyNew) => {
    state.onlyNew = onlyNew;
    store('harmonize.onlyNew', onlyNew ? '1' : null);
    renderSidebar();
  };
  const favourites = spaces.flatMap((space) => space.rooms
    .filter((room) => room.favourite && (!state.onlyNew || isNew(room) || room.id === hereId()))
    .map((room) => roomRow(space, room, { where: true })));
  const calling = (dm) => voice.peopleIn(dm.roomId).length > 0;
  const dms = [...state.dms.values()].filter((dm) => !state.onlyNew || dm.unread > 0 || dm.roomId === state.roomId || calling(dm)).map((dm) => h('a', {
    class: `room-link${dm.roomId === state.roomId ? ' active' : ''}${dm.unread ? ' unread' : ''}`,
    href: `#/dm/${dm.roomId}`,
    'aria-current': dm.roomId === state.roomId ? 'page' : null,
    title: statusLine(dm.user),
  },
    avatar(dm.user, 'small'),
    h('span', { class: 'name' }, dm.user.displayName),
    calling(dm) && h('span', { class: 'mark', title: 'A call is under way' }, icon('phone'), h('span', { class: 'sr' }, 'A call is under way')),
    badge(dm.unread)));
  const sections = spaces.map(spaceSection).filter(Boolean);

  fill(side,
    h('div', { class: 'nav-filter', role: 'group', 'aria-label': 'Which rooms to list' },
      h('button', { type: 'button', 'aria-pressed': String(!state.onlyNew), onclick: () => setFilter(false) }, 'Everything'),
      h('button', { type: 'button', 'aria-pressed': String(state.onlyNew), title: 'Only rooms and conversations with something new', onclick: () => setFilter(true) }, 'Only new')),
    favourites.length > 0 && [h('div', { class: 'side-label' }, 'Favourites'), favourites],
    dms.length > 0 && [h('div', { class: 'side-label' }, 'Direct messages'), dms],
    sections,
    state.onlyNew && favourites.length === 0 && dms.length === 0 && sections.length === 0
      && h('p', { class: 'side-hint' }, 'Nothing new anywhere. Choose "Everything" to see every room.'),
    !state.onlyNew && spaces.length === 0 && h('p', { class: 'side-hint' }, 'You are not in any spaces yet.'),
    h('button', { class: 'nav-add', type: 'button', onclick: openAddSpace }, icon('plus'), 'Create or join a space'),
  );
}

/** The room on screen: the one whose chat, topic or list of topics is open. */
function hereId() {
  return state.parentId ?? state.roomId ?? state.boardId;
}

const activeRoom = () => (state.view === 'space' ? activeSpace()?.rooms.find((item) => item.id === hereId()) ?? null : null);
const activeThread = () => (state.view === 'space' && state.parentId ? state.thread : null);
const activeDm = () => (state.view === 'dm' ? state.dms.get(state.roomId) ?? null : null);

/** Puts away what slides over the page: the list of places, and the members where they cover the conversation. */
function closePanels() {
  const shell = $('shell');
  shell.classList.remove('nav-open');
  if (narrow()) {
    shell.classList.remove('members-open');
    membersCalled = false;
  }
  $('placesBtn').setAttribute('aria-expanded', String(shell.classList.contains('nav-pinned')));
}

/** Shows or hides the list of places. Called up, it slides over the page; pinned, it stays as a column. */
function togglePlaces(show = !($('shell').classList.contains('nav-open') || $('shell').classList.contains('nav-pinned'))) {
  const shell = $('shell');
  if (show) {
    if (narrow()) {
      shell.classList.remove('members-open');
      membersCalled = false;
    }
    if (!shell.classList.contains('nav-pinned')) shell.classList.add('nav-open');
  } else {
    shell.classList.remove('nav-open', 'nav-pinned');
    store('harmonize.navPinned', null);
    $('navPin').setAttribute('aria-pressed', 'false');
  }
  $('placesBtn').setAttribute('aria-expanded', String(show));
  if (show) ($('sidebar').querySelector('.room-link.active') ?? $('sidebar').querySelector('.room-link') ?? $('navHide')).focus();
}

function pinPlaces(pin) {
  const shell = $('shell');
  shell.classList.toggle('nav-pinned', pin);
  shell.classList.toggle('nav-open', !pin);
  store('harmonize.navPinned', pin ? '1' : null);
  $('navPin').setAttribute('aria-pressed', String(pin));
  $('placesBtn').setAttribute('aria-expanded', 'true');
}

/** True where the pane is too narrow for the people beside the conversation, so they lie over it. */
const membersOver = () => getComputedStyle($('members')).position === 'absolute';
let membersCalled = false; // called up over the conversation, for now

function toggleMembers() {
  const shell = $('shell');
  if (narrow()) shell.classList.remove('nav-open');
  const open = shell.classList.toggle('members-open');
  // Beside the conversation it is a choice that is kept. Over it, it is called up and put away again.
  if (membersOver()) membersCalled = open;
  else store('harmonize.membersOpen', open ? '1' : null);
}

/** After a pane changes width: the kept choice holds where the people fit beside, and nothing covers the conversation unasked. */
function settleMembers() {
  const shell = $('shell');
  if (membersOver()) {
    if (!membersCalled) shell.classList.remove('members-open');
  } else {
    membersCalled = false;
    shell.classList.toggle('members-open', store('harmonize.membersOpen') === '1');
  }
}

function renderHead() {
  const head = $('roomHead');
  const input = $('composerInput');
  const dm = activeDm();
  const room = activeRoom();
  const thread = activeThread();
  const board = state.boardId !== null;
  const tools = [
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Search messages', title: 'Search', onclick: () => openSearch() }, icon('search')),
    !board && h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Pinned messages', title: 'Pinned messages', onclick: openPins }, icon('pin')),
  ];
  const people = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Show or hide members', title: 'Members', onclick: toggleMembers }, icon('members'));
  // A side pane has no bar above it: its list of places and its way out sit in its own head.
  const lead = PANE && h('button', {
    class: 'icon-btn', type: 'button', 'aria-label': 'Places', title: 'Go somewhere else in this pane', onclick: () => togglePlaces(),
  }, icon('menu'));
  const tail = PANE
    ? h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close this pane', title: 'Close this pane', onclick: () => host()?.closePane(window.frameElement) }, icon('close'))
    : (dm || room) && h('button', {
      class: 'icon-btn wide-only', type: 'button', 'aria-label': 'Keep this open beside', title: 'Keep this open beside, and go somewhere else here',
      onclick: () => openBeside(location.hash),
    }, icon('columns'));

  $('composer').hidden = (!dm && !room) || board;
  if (dm) {
    fill(head,
      lead,
      avatar(dm.user, 'small'),
      h('h2', null, dm.user.displayName),
      h('span', { class: 'topic' }, `@${dm.user.username} · ${statusLine(dm.user)}`),
      voice.roomId !== dm.roomId && h('button', {
        class: 'icon-btn', type: 'button', 'aria-label': voice.peopleIn(dm.roomId).length > 0 ? 'Join the call' : `Call ${dm.user.displayName}`,
        title: voice.peopleIn(dm.roomId).length > 0 ? 'Join the call' : 'Start a call', onclick: () => voice.join(dm.roomId),
      }, icon('phone')),
      tools,
      tail,
    );
    input.placeholder = `Message ${dm.user.displayName}`;
  } else if (room && thread) {
    const keeper = thread.createdBy === state.me.id || roomCan(P.MANAGE_MESSAGES);
    fill(head,
      lead,
      h('a', { class: 'crumb', href: boardHash(room), title: `Back to the topics of ≈ ${room.name}` },
        icon('back'), h('span', null, `≈ ${room.name}`), h('span', { class: 'sr' }, ', back to its topics')),
      h('h2', { class: 'grow', title: thread.name }, icon('thread'), thread.name),
      thread.answerId && h('button', {
        class: 'chip-btn on', type: 'button', title: 'Go to the reply marked as the answer', onclick: () => jumpTo(thread.id, thread.answerId),
      }, icon('check'), 'Answered'),
      thread.closed && h('span', { class: 'role-tag' }, 'Closed'),
      h('button', {
        class: `chip-btn${thread.following ? ' on' : ''}`, type: 'button', 'aria-pressed': String(Boolean(thread.following)),
        title: thread.following ? 'You hear about new replies here. Select to stop.' : 'Hear about new replies in this topic',
        onclick: () => followThread(thread, !thread.following),
      }, thread.following ? 'Following' : 'Follow'),
      keeper && h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Topic options', title: 'Topic options', onclick: () => openThreadDialog(thread) }, icon('settings')),
      tools,
      people,
      tail,
    );
    input.placeholder = 'Reply in this topic';
  } else if (room) {
    const talk = room.kind === 'voice';
    const due = waiting(room);
    fill(head,
      lead,
      talk ? h('h2', null, icon('voice'), room.name, h('span', { class: 'sr' }, ', voice room')) : h('h2', null, `≈ ${room.name}`),
      !talk && h('div', { class: 'seg', role: 'group', 'aria-label': 'Pages of this room' },
        h('a', { href: boardHash(room), 'aria-current': board ? 'page' : null }, 'Topics'),
        h('a', { href: chatHash(room), 'aria-current': board ? null : 'page' }, 'Chat', board && badge(due.unread, due.calls))),
      h('span', { class: 'topic', title: room.topic }, room.topic || (talk ? 'Voice room' : '')),
      tools,
      people,
      tail,
    );
    input.placeholder = talk ? `Message ${room.name}` : `Message ≈ ${room.name}`;
  } else if (state.view === 'home') {
    const { items } = state.catchup;
    fill(head,
      lead,
      h('h2', null, 'Catch up'),
      h('span', { class: 'topic' }, !items ? 'What is new since you were last here'
        : items.length === 0 ? 'Nothing is waiting for you'
          : items.length === 1 ? '1 conversation has something new' : `${items.length + state.catchup.more} conversations have something new`),
      items?.length > 0 && h('button', { class: 'btn mini', type: 'button', onclick: markAllRead }, 'Mark everything read'),
      tail,
    );
  } else {
    fill(head, lead, h('h2', null, activeSpace()?.name ?? 'Harmonize'), h('span', { class: 'topic' }), tail);
  }
}

function openThreadDialog(thread) {
  openDialog('Topic', (body, close) => {
    const act = async (run) => {
      try {
        await run();
      } catch (err) {
        toast(err.message);
      }
    };
    body.append(
      formNode([{ name: 'name', label: 'Name', max: 80, value: thread.name }], 'Rename', async ({ name }) => {
        const { thread: updated } = await api('PATCH', `/threads/${thread.id}`, { name });
        rememberThread(updated);
        noteTopic(updated);
        close();
        renderAll();
      }),
      h('hr'),
      h('p', { class: 'muted' }, thread.closed
        ? 'This topic is closed. Nobody can post in it until it is reopened.'
        : 'Closing a topic keeps what was said and stops new replies. It stays in the room\'s list of topics.'),
      h('div', { class: 'row wrap' },
        h('button', {
          class: 'btn', type: 'button',
          onclick: () => act(async () => {
            const { thread: updated } = await api('PATCH', `/threads/${thread.id}`, { closed: !thread.closed });
            rememberThread(updated);
            noteTopic(updated);
            close();
            renderAll();
          }),
        }, thread.closed ? 'Reopen topic' : 'Close topic'),
        h('button', {
          class: 'btn danger', type: 'button',
          onclick: () => act(async () => {
            if (!(await confirmDialog('Delete this topic?', 'Every reply in it will be gone for good. Its first message stays in the chat.', 'Delete topic'))) return;
            await api('DELETE', `/threads/${thread.id}`);
          }),
        }, 'Delete topic')),
    );
  });
}

/** The colour of the highest coloured role someone holds, if any. */
const roleColour = (space, member) => space.roles.find((role) => role.color && (member.roles ?? []).includes(role.id))?.color ?? null;

function renderMembers() {
  const panel = $('members');
  const space = activeSpace();
  panel.hidden = !space;
  $('dockPeople').disabled = !space;
  if (!space) return;
  const members = state.members.get(space.id);
  if (!members) {
    fill(panel, h('div', { class: 'side-label' }, 'Members'), h('p', { class: 'side-hint' }, 'Loading…'));
    return;
  }
  const row = (member, online) => {
    const known = state.people.get(member.id) ?? member;
    const custom = [known.statusEmoji, known.statusText].filter(Boolean).join(' ');
    const top = space.roles.find((role) => (member.roles ?? []).includes(role.id));
    const name = h('span', { class: 'name' }, member.displayName, custom && h('small', null, custom));
    const colour = roleColour(space, member);
    if (colour) name.style.color = colour;
    return h('button', {
      class: `member${online ? '' : ' offline'}`, type: 'button', title: statusLine(member), onclick: () => openPerson(member, space),
    },
      avatar(member, 'small'),
      name,
      member.mutedUntil > Date.now() && h('span', { class: 'role-tag' }, 'timed out'),
      member.role !== 'member' ? h('span', { class: 'role-tag' }, member.role) : top && h('span', { class: 'role-tag' }, top.name));
  };
  // Roles shown as a group come first, highest first; each person is listed once.
  const online = members.filter((member) => isOnline(member.id));
  const offline = members.filter((member) => !isOnline(member.id));
  const placed = new Set();
  const groups = space.roles.filter((role) => role.hoist).map((role) => {
    const inside = online.filter((member) => !placed.has(member.id) && (member.roles ?? []).includes(role.id));
    for (const member of inside) placed.add(member.id);
    return inside.length > 0 && [h('div', { class: 'side-label' }, role.name, h('span', null, inside.length)), inside.map((member) => row(member, true))];
  });
  const rest = online.filter((member) => !placed.has(member.id));
  fill(panel,
    // Where the panel lies over the conversation it covers the button that opened it, so it carries its own way out.
    h('div', { class: 'members-top' },
      h('strong', null, 'People'),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Hide members', title: 'Hide members', onclick: toggleMembers }, icon('close'))),
    groups,
    rest.length > 0 && h('div', { class: 'side-label' }, 'Online', h('span', null, rest.length)),
    rest.map((member) => row(member, true)),
    offline.length > 0 && h('div', { class: 'side-label' }, 'Offline', h('span', null, offline.length)),
    offline.map((member) => row(member, false)),
  );
}

/** The people a name in this room's messages can mean. */
function roomPeople() {
  if (state.view === 'dm') {
    const dm = activeDm();
    return dm ? [dm.user, state.me] : [state.me];
  }
  return state.members.get(state.spaceId) ?? [state.me];
}

/** How names written with @ and custom emoji written between colons are shown in one message. */
function mentionContext(message, names) {
  return {
    emoji(name) {
      const shown = message.emoji && Object.hasOwn(message.emoji, name) ? message.emoji[name] : null;
      return shown ? emojiImage(name, shown.file) : null;
    },
    mention(name) {
      if (name === 'everyone' || name === 'here') return message.mentionsAll ? h('span', { class: 'mention' }, `@${name}`) : null;
      const person = names.get(name);
      if (!person) return null;
      return h('span', { class: `mention${person.id === state.me.id ? ' me' : ''}`, title: `@${person.username}` }, `@${person.displayName}`);
    },
  };
}

const namesInRoom = () => new Map(roomPeople().map((person) => [person.username, person]));

// A player or a picture is built once and moved on each redraw, so a video
// that is playing keeps playing when a new message arrives.
const attachmentNodes = new Map();

function attachmentFor(file) {
  let node = attachmentNodes.get(file.token);
  if (!node) {
    if (attachmentNodes.size > 600) attachmentNodes.clear();
    const box = $('messages');
    node = attachmentNode(file, {
      // A picture of unknown size grows when it loads: stay at the bottom if we were there.
      onLoad: () => { if (!file.width && box.scrollHeight - box.scrollTop - box.clientHeight < 400) box.scrollTop = box.scrollHeight; },
    });
    attachmentNodes.set(file.token, node);
  }
  return node;
}

/** A link preview is kept between redraws too, so its picture does not blink. */
function previewFor(message, preview) {
  const key = `preview ${message.id} ${preview.url} ${preview.image?.token ?? ''}`;
  let node = attachmentNodes.get(key);
  if (!node) {
    if (attachmentNodes.size > 600) attachmentNodes.clear();
    const box = $('messages');
    node = previewNode(preview, {
      onLoad: () => { if (!preview.image?.width && box.scrollHeight - box.scrollTop - box.clientHeight < 400) box.scrollTop = box.scrollHeight; },
    });
    attachmentNodes.set(key, node);
  }
  return node;
}

async function removePreviews(message) {
  try {
    const { message: updated } = await api('DELETE', `/messages/${message.id}/previews`);
    applyEdit(updated);
  } catch (err) {
    toast(err.message);
  }
}

// A poll with an end time closes by itself: redraw when the next one does.
let pollTimer = null;
function watchPolls(list) {
  clearTimeout(pollTimer);
  const now = Date.now();
  let next = Infinity;
  for (const message of list) {
    if (message.poll && message.poll.closesAt !== null && !pollClosed(message.poll, now) && message.poll.closesAt < next) next = message.poll.closesAt;
  }
  if (next !== Infinity) pollTimer = setTimeout(renderMessages, Math.min(next - now + 250, 2 ** 31 - 1));
}

const atBottom = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 48;

function renderMessages({ bottom = false, keepOffset = false } = {}) {
  const box = $('messages');
  const roomId = state.roomId;
  const previous = { height: box.scrollHeight, top: box.scrollTop, bottom: atBottom(box) };
  const editorFocused = Boolean(document.activeElement?.closest?.('.msg-edit'));
  // A page (catching up, a room's topics) is read from the top, and is not a log of messages.
  const page = state.view === 'home' || state.boardId !== null;
  const answering = document.activeElement?.closest?.('.catch-reply');
  const held = answering && { room: answering.dataset.room, at: document.activeElement.selectionStart };
  box.setAttribute('role', page ? 'region' : 'log');
  box.setAttribute('aria-live', page ? 'off' : 'polite');
  box.setAttribute('aria-label', state.view === 'home' ? 'Catch up' : state.boardId !== null ? 'Topics' : 'Messages');

  const nodes = [];
  const target = state.messages.get(roomId);
  const dm = activeDm();
  const room = activeRoom();

  if (state.view === 'home') {
    nodes.push(catchupNode(viewCtx()));
  } else if (state.boardId !== null) {
    nodes.push(room ? boardNode({
      ...viewCtx(), room, board: state.boards.get(room.id),
      canStart: roomCan(P.THREADS) && roomCan(P.SEND),
      newTopic: () => openNewTopic(room),
      reload: () => loadBoard(room.id),
    }) : null);
  } else if (!roomId) {
    const space = activeSpace();
    nodes.push(h('div', { class: 'empty' },
      h('h3', null, space ? space.name : 'Harmonize'),
      h('p', null, space && spaceCan(space, P.MANAGE_ROOMS) ? 'This space has no rooms yet.' : 'There are no rooms here that you can see.'),
      space && spaceCan(space, P.MANAGE_ROOMS) && h('button', { class: 'btn primary', type: 'button', onclick: () => openRoomDialog(space) }, 'Add the first room')));
  } else if (!target) {
    nodes.push(h('div', { class: 'empty' },
      h('p', null, 'Messages could not be loaded.'),
      h('button', { class: 'btn', type: 'button', onclick: () => { loadRoom(roomId); renderMessages(); } }, 'Try again')));
  } else if (!target.loaded) {
    nodes.push(h('div', { class: 'empty' }, h('p', null, 'Loading messages…')));
  } else {
    if (target.hasMore) {
      nodes.push(h('button', { class: 'btn load-older', type: 'button', onclick: () => loadOlder(roomId) }, 'Load earlier messages'));
    } else {
      const thread = activeThread();
      const root = thread && rootOf(thread);
      nodes.push(h('div', { class: 'intro' },
        h('h3', null, dm ? dm.user.displayName : thread ? thread.name : room?.kind === 'voice' ? room.name : `≈ ${room?.name ?? ''}`),
        h('p', null, dm ? `This is the start of your conversation with ${dm.user.displayName}.`
          : thread ? `A topic in ≈ ${room?.name ?? ''}. It started from this message:`
            : room?.kind === 'voice' ? 'The chat of this voice room starts here. It stays after the call ends.' : 'This is the start of the room.'),
        thread && (root
          ? h('blockquote', { class: 'thread-root' },
            h('div', { class: 'msg-head' },
              h('span', { class: 'who' }, root.author.displayName),
              h('time', { datetime: new Date(root.createdAt).toISOString() }, stampFormat.format(root.createdAt))),
            root.body && h('div', { class: 'msg-body' }, format(root.body, mentionContext(root, namesInRoom()))),
            root.attachments.length > 0 && h('p', { class: 'muted' }, root.attachments.length === 1 ? `1 file: ${root.attachments[0].name}` : `${root.attachments.length} files`),
            h('a', { class: 'link', href: `#/s/${thread.spaceId}/r/${thread.parentId}/topics` }, `Back to the topics of ≈ ${room?.name ?? 'the room'}`))
          : h('p', { class: 'muted' }, thread.rootMessageId ? 'Loading…' : 'That message has since been deleted.'))));
    }
    const names = namesInRoom();
    let before = null;
    for (const message of target.list) {
      const newDay = !before || dayKey(before.createdAt) !== dayKey(message.createdAt);
      if (newDay) nodes.push(h('div', { class: 'day', role: 'separator' }, dayLabel(message.createdAt)));
      const grouped = !newDay && !message.replyTo && !message.pinned
        && before.author.id === message.author.id && message.createdAt - before.createdAt < GROUP_WINDOW_MS;
      nodes.push(messageNode(message, grouped, names));
      before = message;
    }
  }

  fill(box, nodes);
  watchPolls(!page && target?.loaded ? target.list : []);
  if (page) {
    box.scrollTop = bottom ? 0 : previous.top;
    if (held) {
      const again = box.querySelector(`.catch-reply[data-room="${held.room}"] input`);
      if (again) {
        again.focus();
        again.setSelectionRange(held.at, held.at);
      }
    }
  } else if (bottom || (previous.bottom && !keepOffset)) box.scrollTop = box.scrollHeight;
  else if (keepOffset) box.scrollTop = box.scrollHeight - previous.height + previous.top;
  else box.scrollTop = previous.top;

  if (state.editing && (editorFocused || state.editing.fresh)) {
    const editor = box.querySelector('.msg-edit textarea');
    if (editor) {
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    }
    state.editing.fresh = false;
  }
  if (atBottom(box)) $('jumpBtn').hidden = true;
}

const canPin = () => roomCan(P.PIN);

/** Opens the profile of whoever wrote a message. */
function openAuthor(author) {
  const space = activeSpace();
  const member = space && state.members.get(space.id)?.find((item) => item.id === author.id);
  openPerson(member ?? author, member ? space : null);
}

function messageNode(message, grouped, names) {
  const mine = message.author.id === state.me.id;
  const space = activeSpace();
  const canDelete = mine || roomCan(P.MANAGE_MESSAGES);
  const custom = () => customGroups(state.spaces, space);
  // Threads start from messages in a room of a space, not from inside a thread.
  const threadable = Boolean(space) && !state.parentId && (message.thread || roomCan(P.THREADS));
  const time = timeFormat.format(message.createdAt);
  const editing = state.editing?.id === message.id;
  const calledOn = !mine && (message.mentionsAll || message.mentions.includes(state.me.id));
  const hasReacted = (emoji) => message.reactions.some((reaction) => reaction.emoji === emoji && reaction.userIds.includes(state.me.id));
  // In a topic, one reply can be marked as the answer.
  const topic = state.parentId ? state.thread : null;
  const isAnswer = Boolean(topic) && topic.answerId === message.id;

  const parent = message.replyTo && h('button', {
    class: 'reply-ref', type: 'button', title: 'Go to the message this answers',
    onclick: () => jumpTo(message.roomId, message.replyTo.id),
  },
    icon('reply'),
    h('span', { class: 'who' }, message.replyTo.author.displayName),
    h('span', { class: 'excerpt' }, excerpt(message.replyTo.body) || 'A file'));

  const edited = message.editedAt && h('span', { class: 'edited' }, '(edited)');
  const body = editing
    ? editorNode(message)
    : message.body
      ? h('div', { class: `msg-body${isOnlyEmoji(message.body, message.emoji) ? ' big' : ''}` }, format(message.body, mentionContext(message, names)), edited)
      : edited && h('div', { class: 'msg-body' }, edited);

  const files = message.attachments.length > 0 && h('div', { class: 'attachments' }, message.attachments.map(attachmentFor));

  const poll = message.poll && pollNode(moduleCtx, message, { canClose: canDelete });

  const previews = message.previews?.length > 0 && h('div', { class: 'previews' },
    message.previews.map((preview) => previewFor(message, preview)),
    canDelete && h('button', {
      class: 'link preview-remove', type: 'button', onclick: () => removePreviews(message),
    }, message.previews.length === 1 ? 'Remove preview' : 'Remove previews'));

  const reactions = message.reactions.length > 0 && h('div', { class: 'reactions' },
    message.reactions.map((reaction) => {
      const reacted = reaction.userIds.includes(state.me.id);
      // A custom emoji is a picture with a name; any other is a character.
      const shown = reaction.file ? `:${reaction.name}:` : reaction.emoji;
      return h('button', {
        class: `reaction${reacted ? ' mine' : ''}`,
        type: 'button',
        title: reaction.file ? shown : null,
        'aria-pressed': String(reacted),
        'aria-label': `${shown} ${reaction.userIds.length}, ${reacted ? 'remove your reaction' : 'add your reaction'}`,
        onclick: () => react(message, reaction.emoji, !reacted),
      }, reaction.file ? emojiImage(reaction.name, reaction.file) : reaction.emoji, h('span', null, reaction.userIds.length));
    }));

  const thread = message.thread && !state.parentId && h('button', {
    class: 'thread-chip', type: 'button', onclick: () => openThreadOn(message),
    title: 'Open this topic',
  },
    icon(message.thread.answered ? 'check' : 'thread'),
    h('span', { class: 'name' }, message.thread.name),
    h('span', { class: 'count' }, message.thread.count === 1 ? '1 reply' : `${message.thread.count} replies`),
    message.thread.answered && h('span', { class: 'role-tag answered' }, 'Answered'),
    message.thread.lastAt && h('span', { class: 'last' }, `last ${stampFormat.format(message.thread.lastAt)}`),
    message.thread.closed && h('span', { class: 'role-tag' }, 'Closed'));

  const picker = h('div', { class: 'picker', hidden: true },
    QUICK.map((emoji) => h('button', {
      class: 'icon-btn', type: 'button', 'aria-label': `React with ${emoji}`,
      onclick: () => react(message, emoji, !hasReacted(emoji)),
    }, emoji)),
    h('button', {
      class: 'icon-btn', type: 'button', title: 'More emoji', 'aria-label': 'More emoji',
      onclick: () => openDialog('React', (dialogBody, close) => {
        dialogBody.append(emojiPicker((picked) => {
          const key = typeof picked === 'string' ? picked : `:${picked.id}`;
          close();
          react(message, key, !hasReacted(key));
        }, { custom: custom() }));
      }),
    }, icon('plus')));
  const actions = h('div', { class: 'msg-actions' },
    picker,
    roomCan(P.REACT) && h('button', {
      class: 'icon-btn', type: 'button', title: 'Add reaction', 'aria-label': 'Add reaction',
      onclick: () => {
        picker.hidden = !picker.hidden;
        actions.classList.toggle('open', !picker.hidden);
      },
    }, icon('react')),
    roomCan(P.SEND) && h('button', { class: 'icon-btn', type: 'button', title: 'Reply', 'aria-label': 'Reply', onclick: () => startReply(message) }, icon('reply')),
    threadable && h('button', {
      class: 'icon-btn', type: 'button', title: message.thread ? 'Open topic' : 'Start a topic from this', 'aria-label': message.thread ? 'Open topic' : 'Start a topic from this',
      onclick: () => openThreadOn(message),
    }, icon('thread')),
    topic && mayAnswer(topic) && h('button', {
      class: 'icon-btn', type: 'button', title: isAnswer ? 'Not the answer after all' : 'Mark as the answer',
      'aria-label': isAnswer ? 'Not the answer after all' : 'Mark as the answer', 'aria-pressed': String(isAnswer),
      onclick: () => setAnswer(topic, isAnswer ? null : message.id),
    }, icon('check')),
    canPin() && h('button', {
      class: 'icon-btn', type: 'button', title: message.pinned ? 'Unpin' : 'Pin', 'aria-label': message.pinned ? 'Unpin message' : 'Pin message',
      'aria-pressed': String(message.pinned), onclick: () => pin(message, !message.pinned),
    }, icon('pin')),
    mine && h('button', { class: 'icon-btn', type: 'button', title: 'Edit', 'aria-label': 'Edit message', onclick: () => startEdit(message) }, icon('edit')),
    canDelete && h('button', { class: 'icon-btn', type: 'button', title: 'Delete', 'aria-label': 'Delete message', onclick: () => deleteMessage(message) }, icon('trash')));

  const who = h('button', { class: 'who', type: 'button', onclick: () => openAuthor(message.author) }, message.author.displayName);
  const member = space && state.members.get(space.id)?.find((item) => item.id === message.author.id);
  const colour = member && roleColour(space, member);
  if (colour) who.style.color = colour;

  return h('article', { class: `msg${grouped ? ' grouped' : ''}${calledOn ? ' mentioned' : ''}${isAnswer ? ' answer' : ''}`, dataset: { id: message.id } },
    grouped ? h('span', { class: 'stamp' }, time.replace(/\s?[AP]M$/i, '')) : avatar(message.author, '', { presence: false }),
    h('div', null,
      parent,
      !grouped && h('div', { class: 'msg-head' },
        who,
        h('time', { datetime: new Date(message.createdAt).toISOString() }, time),
        message.pinned && h('span', { class: 'pin-tag' }, icon('pin'), 'Pinned')),
      isAnswer && h('div', { class: 'answer-tag' }, icon('check'), 'Marked as the answer'),
      body,
      poll,
      files,
      previews,
      reactions,
      thread),
    !editing && actions);
}

function editorNode(message) {
  const input = h('textarea', {
    rows: '2', maxlength: String(state.limits.messageLength), 'aria-label': 'Edit message', value: state.editing.draft,
    oninput: () => { state.editing.draft = input.value; },
    onkeydown: (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelEdit();
      } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        saveEdit(message);
      }
    },
  });
  return h('div', { class: 'msg-edit' },
    input,
    h('div', { class: 'hint' }, 'Enter to save · Esc to cancel'));
}

function renderTyping() {
  const names = [...(state.typing.get(state.roomId)?.values() ?? [])].map((entry) => entry.name);
  $('typing').textContent = names.length === 0 ? ''
    : names.length === 1 ? `${names[0]} is typing…`
      : names.length === 2 ? `${names[0]} and ${names[1]} are typing…`
        : 'Several people are typing…';
}

let composerTimer = null;

/** What sits above the message box: the reply in hand, files waiting, names on offer, and any hold on you. */
function renderComposer() {
  const extras = $('composerExtras');
  const input = $('composerInput');
  const space = activeSpace();
  const room = activeRoom();
  const now = Date.now();
  const mutedUntil = space?.mutedUntil ?? 0;
  const muted = mutedUntil > now;
  const thread = activeThread();
  const closed = Boolean(thread?.closed);
  const open = Boolean(room || activeDm());
  const silent = open && !roomCan(P.SEND);
  clearTimeout(composerTimer);
  if (muted) composerTimer = setTimeout(renderComposer, Math.min(mutedUntil - now + 500, 2 ** 31 - 1));

  input.disabled = muted || closed || silent;
  $('attachBtn').disabled = input.disabled || (open && !roomCan(P.ATTACH));
  $('pollBtn').disabled = input.disabled || !open;
  $('emojiBtn').disabled = input.disabled || !open;
  $('sendBtn').disabled = input.disabled;

  const parts = [];
  if (muted) {
    parts.push(h('p', { class: 'hold' }, `You are timed out here until ${dayFormat.format(mutedUntil)}, ${timeFormat.format(mutedUntil)}. You can still read.`));
  } else if (closed) {
    parts.push(h('p', { class: 'hold' }, 'This thread is closed. It can be read, and reopened from its options.'));
  } else if (silent) {
    parts.push(h('p', { class: 'hold' }, 'You can read here, but not post.'));
  } else if (room?.slowSeconds > 0 && !thread && !roomCan(P.MANAGE_MESSAGES)) {
    parts.push(h('p', { class: 'hold' }, `Slow mode: one message every ${duration(room.slowSeconds)}.`));
  }
  if (state.replyTo) {
    parts.push(h('div', { class: 'reply-bar' },
      icon('reply'),
      h('span', null, 'Replying to ', h('strong', null, state.replyTo.author.displayName)),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Cancel reply', title: 'Cancel reply', onclick: cancelReply }, icon('close'))));
  }
  if (state.uploads.length > 0) {
    parts.push(h('div', { class: 'uploads' }, state.uploads.map((upload) => h('span', { class: `upload${upload.error ? ' failed' : ''}` },
      h('span', { class: 'file-name' }, upload.name),
      h('span', { class: 'file-size' }, upload.error ?? (upload.token ? fileSize(upload.size) : 'Uploading…')),
      h('button', {
        class: 'icon-btn', type: 'button', 'aria-label': `Remove ${upload.name}`, title: 'Remove',
        onclick: () => {
          state.uploads = state.uploads.filter((item) => item !== upload);
          renderComposer();
        },
      }, icon('close'))))));
  }
  if (state.suggest) {
    const people = state.suggest.kind === 'person';
    parts.push(h('div', { class: 'suggest', role: 'listbox', 'aria-label': people ? 'People' : 'Emoji' }, state.suggest.items.map((item, index) => h('button', {
      class: 'suggest-item', type: 'button', role: 'option', 'aria-selected': String(index === state.suggest.index),
      // mousedown, so the message box keeps its place
      onmousedown: (event) => { event.preventDefault(); pickSuggestion(item); },
    }, people
      ? [avatar(item, 'small'), h('span', null, item.displayName), h('small', null, `@${item.username}`)]
      : [emojiImage(item.name, item.file), h('span', null, `:${item.name}:`)]))));
  }
  extras.hidden = parts.length === 0;
  fill(extras, parts);
}

// ------------------------------------------------------------ message actions

function resizeComposer() {
  const input = $('composerInput');
  input.style.height = 'auto';
  const wanted = input.scrollHeight + 2; // the border is not part of scrollHeight
  input.style.height = `${Math.min(wanted, 192)}px`;
  input.style.overflowY = wanted > 192 ? 'auto' : 'hidden';
}

async function sendMessage() {
  const input = $('composerInput');
  const roomId = state.roomId;
  const body = input.value.trim();
  if (!roomId) return;
  if (state.uploads.some((upload) => !upload.token && !upload.error)) {
    toast('A file is still uploading.');
    return;
  }
  const held = { replyTo: state.replyTo, uploads: state.uploads };
  const ready = held.uploads.filter((upload) => upload.token);
  if (!body && ready.length === 0) return;

  input.value = '';
  state.replyTo = null;
  state.uploads = [];
  state.suggest = null;
  resizeComposer();
  renderComposer();
  try {
    const payload = {};
    if (body) payload.body = body;
    if (held.replyTo) payload.replyTo = held.replyTo.id;
    if (ready.length > 0) payload.files = ready.map((upload) => upload.token);
    const { message } = await api('POST', `/rooms/${roomId}/messages`, payload);
    addMessage(message);
  } catch (err) {
    toast(err.message);
    // Put back what was not sent, unless something new has been started meanwhile.
    if (state.roomId === roomId && !input.value && state.uploads.length === 0 && !state.replyTo) {
      input.value = body;
      state.replyTo = held.replyTo;
      state.uploads = held.uploads;
      resizeComposer();
      renderComposer();
    }
  }
}

function startReply(message) {
  state.replyTo = message;
  renderComposer();
  $('composerInput').focus();
}

function cancelReply() {
  state.replyTo = null;
  renderComposer();
  $('composerInput').focus();
}

let uploadSeq = 0;

/** Starts uploading files for the next message. They are sent as they are, at full quality. */
function addFiles(files) {
  if (!state.roomId || $('composerInput').disabled) return;
  for (const file of files) {
    if (state.uploads.length >= state.limits.filesPerMessage) {
      toast(`A message can carry ${state.limits.filesPerMessage} files.`);
      break;
    }
    if (file.size > state.limits.uploadBytes) {
      toast(`${file.name} is larger than this server allows (${fileSize(state.limits.uploadBytes)}).`);
      continue;
    }
    const upload = { id: (uploadSeq += 1), name: file.name || 'file', size: file.size, token: null, error: null };
    state.uploads.push(upload);
    uploadFile(file).then(
      (stored) => { upload.token = stored.token; },
      (err) => { upload.error = err.message; },
    ).finally(() => { if (state.uploads.includes(upload)) renderComposer(); });
  }
  renderComposer();
}

/** Offers people's names while an @ is being typed. */
function updateSuggestions() {
  const input = $('composerInput');
  const before = input.value.slice(0, input.selectionStart);
  const match = /(?:^|[\s(])@([a-z0-9_.]{0,32})$/i.exec(before);
  const had = state.suggest !== null;
  state.suggest = null;
  if (match) {
    const typed = match[1].toLowerCase();
    const items = roomPeople()
      .filter((person) => person.id !== state.me.id
        && (person.username.startsWith(typed) || person.displayName.toLowerCase().split(/\s+/).some((word) => word.startsWith(typed))))
      .slice(0, 6);
    if (items.length > 0) state.suggest = { kind: 'person', start: before.length - match[1].length - 1, items, index: 0 };
  }
  // A custom emoji, once two letters of its name stand after a colon.
  const colon = !match && /(?:^|\s):([a-z0-9_]{2,32})$/i.exec(before);
  if (colon) {
    const typed = colon[1].toLowerCase();
    const all = customGroups(state.spaces, activeSpace(), { forText: true }).flatMap((group) => group.items);
    const items = [...all.filter((emoji) => emoji.name.startsWith(typed)), ...all.filter((emoji) => !emoji.name.startsWith(typed) && emoji.name.includes(typed))].slice(0, 6);
    if (items.length > 0) state.suggest = { kind: 'emoji', start: before.length - colon[1].length - 1, items, index: 0 };
  }
  if (had || state.suggest) renderComposer();
}

/** Puts text into the message box where the cursor is. */
function insertText(text) {
  const input = $('composerInput');
  if (input.disabled) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  if (input.value.length - (end - start) + text.length > state.limits.messageLength) {
    toast('There is no room left in this message.');
    return;
  }
  input.value = input.value.slice(0, start) + text + input.value.slice(end);
  input.focus();
  input.setSelectionRange(start + text.length, start + text.length);
  resizeComposer();
}

function openComposerEmoji() {
  openDialog('Emoji', (body, close) => {
    body.append(emojiPicker((picked) => {
      close();
      insertText(typeof picked === 'string' ? picked : `:${picked.name}: `);
    }, { custom: customGroups(state.spaces, activeSpace(), { forText: true }) }));
  });
}

function pickSuggestion(item) {
  const input = $('composerInput');
  const { start, kind } = state.suggest;
  const text = kind === 'person' ? `@${item.username} ` : `:${item.name}: `;
  input.value = input.value.slice(0, start) + text + input.value.slice(input.selectionStart);
  state.suggest = null;
  input.focus();
  input.setSelectionRange(start + text.length, start + text.length);
  resizeComposer();
  renderComposer();
}

async function pin(message, pinned) {
  try {
    const { message: updated } = await api(pinned ? 'PUT' : 'DELETE', `/messages/${message.id}/pin`);
    applyEdit(updated);
  } catch (err) {
    toast(err.message);
  }
}

/** Shows one message in its room, loading earlier pages until it is reached. */
async function jumpTo(roomId, messageId, context = null) {
  if (state.roomId !== roomId) {
    const hash = hashFor(roomId, context);
    if (!hash) return;
    location.hash = hash;
    route();
    // A thread we do not hold yet is fetched first.
    for (let tries = 0; tries < 100 && state.roomId !== roomId; tries += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    if (state.roomId !== roomId) return;
  }
  for (let tries = 0; tries < 100 && state.messages.has(roomId) && !state.messages.get(roomId).loaded; tries += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  const target = state.messages.get(roomId);
  if (!target?.loaded) return;
  for (let pages = 0; pages < 60 && target.hasMore && target.list[0]?.id > messageId; pages += 1) {
    await loadOlder(roomId);
  }
  if (state.roomId !== roomId) return;
  const node = $('messages').querySelector(`.msg[data-id="${messageId}"]`);
  if (!node) {
    toast(target.hasMore ? 'That message is a long way back. Load earlier messages to reach it.' : 'That message is no longer here.');
    return;
  }
  node.scrollIntoView({ block: 'center' });
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 1800);
}

/** Adds a message we sent or were told about. Safe to call twice for the same message. */
function addMessage(message) {
  const target = state.messages.get(message.roomId);
  if (!target) return;
  const mine = message.author.id === state.me.id;
  const known = target.list.some((item) => item.id === message.id);
  merge(target, [message]);
  if (state.roomId !== message.roomId || !target.loaded) return;
  const stick = mine || atBottom($('messages'));
  renderMessages({ bottom: stick });
  if (!stick && !known) $('jumpBtn').hidden = false;
}

function startEdit(message) {
  state.editing = { id: message.id, draft: message.body, fresh: true };
  renderMessages();
}

function cancelEdit() {
  state.editing = null;
  renderMessages();
  $('composerInput').focus();
}

async function saveEdit(message) {
  const body = state.editing?.draft.trim();
  if (!body && message.attachments.length === 0 && !message.poll) return deleteMessage(message);
  if (body === message.body) return cancelEdit();
  try {
    const { message: updated } = await api('PATCH', `/messages/${message.id}`, { body });
    applyEdit(updated);
    cancelEdit();
  } catch (err) {
    toast(err.message);
  }
}

function applyEdit(message) {
  const target = state.messages.get(message.roomId);
  if (!target) return;
  target.edits.set(message.id, message);
  const index = target.list.findIndex((item) => item.id === message.id);
  if (index >= 0 && (message.editedAt ?? 0) >= (target.list[index].editedAt ?? 0)) target.list[index] = message;
  if (state.roomId === message.roomId) renderMessages();
}

async function deleteMessage(message) {
  if (!(await confirmDialog('Delete message', 'This message will be removed for everyone.', 'Delete'))) return;
  try {
    await api('DELETE', `/messages/${message.id}`);
    applyDelete(message.roomId, message.id);
  } catch (err) {
    if (err.status === 404) applyDelete(message.roomId, message.id);
    else toast(err.message);
  }
}

function applyDelete(roomId, id) {
  const target = state.messages.get(roomId);
  if (!target) return;
  target.deleted.add(id);
  target.list = target.list.filter((item) => item.id !== id);
  if (state.editing?.id === id) state.editing = null;
  if (state.roomId === roomId) renderMessages();
}

async function react(message, emoji, add) {
  try {
    const { reactions } = await api(add ? 'PUT' : 'DELETE', `/messages/${message.id}/reactions/${encodeURIComponent(emoji)}`);
    applyReactions(message.roomId, message.id, reactions);
  } catch (err) {
    toast(err.message);
  }
}

function applyReactions(roomId, messageId, reactions) {
  const target = state.messages.get(roomId);
  if (!target) return;
  target.reactions.set(messageId, reactions);
  const message = target.list.find((item) => item.id === messageId);
  if (message) message.reactions = reactions;
  if (state.roomId === roomId) renderMessages();
}

/** A poll changed: someone voted, or it was closed. */
function applyPoll(roomId, messageId, poll) {
  const target = state.messages.get(roomId);
  if (!target) return;
  target.polls.set(messageId, poll);
  for (const message of [target.list.find((item) => item.id === messageId), target.edits.get(messageId)]) {
    if (message) message.poll = poll;
  }
  if (state.roomId === roomId) renderMessages();
}

/** A custom emoji is gone: the messages in hand stop showing it. */
function forgetEmoji(emojiId) {
  const key = `:${emojiId}`;
  for (const target of state.messages.values()) {
    for (const message of [...target.list, ...target.edits.values()]) {
      for (const [name, shown] of Object.entries(message.emoji ?? {})) {
        if (shown.id === emojiId) delete message.emoji[name];
      }
      message.reactions = message.reactions.filter((reaction) => reaction.emoji !== key);
    }
    for (const [id, reactions] of target.reactions) target.reactions.set(id, reactions.filter((reaction) => reaction.emoji !== key));
  }
}

const nameOf = (userId) => (userId === state.me.id ? state.me.displayName : state.people.get(userId)?.displayName ?? 'Someone who has left');

function clearTyping(roomId, userId) {
  const room = state.typing.get(roomId);
  const entry = room?.get(userId);
  if (!entry) return;
  clearTimeout(entry.timer);
  room.delete(userId);
  if (state.roomId === roomId) renderTyping();
}

// ------------------------------------------------------------------ dialogs

function openDialog(title, build, { side = false, wide = false } = {}) {
  const dialog = $('dialog');
  if (dialog.open) dialog.close(); // a sheet at the side opens modeless, so start clean
  dialog.className = side ? 'dialog side' : wide ? 'dialog wide' : 'dialog';
  const body = h('div', { class: 'dialog-body' });
  const close = () => { if (dialog.open) dialog.close(); };
  fill(dialog, 
    h('div', { class: 'dialog-head' },
      h('h2', null, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: close }, icon('close'))),
    body,
  );
  build(body, close);
  dialog.showModal();
  return close;
}

/**
 * Parts of a dialog as tabs: the names down the side, one part shown at a time.
 * `tabs` is a list of { label, nodes }; empty ones are left out.
 */
function tabsNode(tabs, label) {
  const shown = tabs.filter((tab) => tab && tab.nodes);
  const panel = h('div', { class: 'tab-panel', role: 'tabpanel', tabindex: '0' });
  const buttons = shown.map((tab, index) => h('button', {
    class: 'tab-btn', type: 'button', role: 'tab', id: `tab-${index}`,
    onclick: () => select(index),
    onkeydown: (event) => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const next = (index + step + shown.length) % shown.length;
      select(next);
      buttons[next].focus();
    },
  }, tab.label));
  function select(index) {
    buttons.forEach((button, at) => {
      button.setAttribute('aria-selected', String(at === index));
      button.tabIndex = at === index ? 0 : -1;
    });
    panel.setAttribute('aria-labelledby', `tab-${index}`);
    fill(panel, h('h3', { class: 'tab-title' }, shown[index].label), shown[index].nodes);
    panel.scrollTop = 0;
  }
  select(0);
  return h('div', { class: 'tabbed' }, h('div', { class: 'tab-list', role: 'tablist', 'aria-label': label, 'aria-orientation': 'vertical' }, buttons), panel);
}

/** Resolves true when the action is confirmed, false when the dialog is dismissed. */
function confirmDialog(title, text, actionLabel) {
  return new Promise((resolve) => {
    const dialog = $('dialog');
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('close', dismissed);
      resolve(answer);
    };
    // Escape, the close button or a click outside. When this question replaced another dialog,
    // that dialog's own close event arrives late, while this one is open: that is not an answer.
    function dismissed() {
      if (!dialog.open) settle(false);
    }
    openDialog(title, (body, done) => {
      body.append(
        h('p', null, text),
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', onclick: () => { settle(false); done(); } }, 'Cancel'),
          h('button', { class: 'btn danger', type: 'button', onclick: () => { settle(true); done(); } }, actionLabel)),
      );
    });
    dialog.addEventListener('close', dismissed);
  });
}

/** A small form inside a dialog. onSubmit gets the field values; throwing shows the error. */
function formNode(fields, submitLabel, onSubmit, { focus = true } = {}) {
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, submitLabel);
  const inputs = {};
  const form = h('form', {
    novalidate: true,
    onsubmit: async (event) => {
      event.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await onSubmit(Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.value])));
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        submit.disabled = false;
      }
    },
  },
    fields.map((field) => {
      inputs[field.name] = field.options ? selectNode(field.options, field.value ?? '', field.label) : h('input', {
        maxlength: field.max, placeholder: field.placeholder, value: field.value ?? '',
        autocomplete: 'off', spellcheck: 'false',
      });
      return h('label', null, field.label, inputs[field.name]);
    }),
    error,
    h('div', { class: 'row end' }, submit));
  if (focus) queueMicrotask(() => Object.values(inputs)[0]?.focus());
  return form;
}

function openAddSpace() {
  openDialog('Add a space', (body, close) => {
    body.append(
      h('h3', null, 'Create a new space'),
      formNode([{ name: 'name', label: 'Space name', max: 50, placeholder: 'Tide Watchers' }], 'Create', async ({ name }) => {
        const { space } = await api('POST', '/spaces', { name });
        state.spaces.set(space.id, space);
        close();
        navigate(`#/s/${space.id}`);
      }),
      h('hr'),
      h('h3', null, 'Join with an invite'),
      formNode([{ name: 'invite', label: 'Invite link or code', max: 200, placeholder: 'abcde23456' }], 'Look up', async ({ invite }) => {
        const code = invite.trim().split('/').pop().toLowerCase();
        if (!code) throw new Error('Paste an invite link or code.');
        await openInvite(code, true);
      }, { focus: false }),
    );
  });
}

async function openInvite(code, rethrow = false) {
  let invite;
  try {
    ({ invite } = await api('GET', `/invites/${encodeURIComponent(code)}`));
  } catch (err) {
    if (rethrow) throw err;
    toast(err.message);
    return;
  }
  if (invite.alreadyMember) {
    if ($('dialog').open) $('dialog').close();
    navigate(`#/s/${invite.space.id}`);
    return;
  }
  openDialog('You have been invited', (body, close) => {
    const people = invite.space.memberCount === 1 ? '1 member' : `${invite.space.memberCount} members`;
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    body.append(
      h('h3', null, invite.space.name),
      h('p', { class: 'muted' }, people),
      error,
      h('div', { class: 'row end' },
        h('button', { class: 'btn', type: 'button', onclick: close }, 'Not now'),
        h('button', {
          class: 'btn primary', type: 'button',
          onclick: async () => {
            try {
              const { space } = await api('POST', `/invites/${encodeURIComponent(code)}/join`);
              state.spaces.set(space.id, space);
              close();
              navigate(`#/s/${space.id}`);
            } catch (err) {
              error.textContent = err.message;
              error.hidden = false;
            }
          },
        }, 'Join space')),
    );
  });
}

/** A drop-down list. `options` are [value, label] pairs. */
function selectNode(options, value, label) {
  const select = h('select', { 'aria-label': label }, options.map(([option, text]) => h('option', { value: String(option) }, text)));
  select.value = String(value);
  return select;
}

function copyButton(input, done) {
  return h('button', {
    class: 'btn', type: 'button', disabled: true,
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(input.value);
        toast(done);
      } catch {
        input.select();
        toast('Press Ctrl/Cmd+C to copy.');
      }
    },
  }, 'Copy');
}

function openSpaceSettings(space) {
  openDialog(space.name, (body, close) => {
    const can = (bit) => spaceCan(space, bit);
    const linkInput = h('input', { readonly: true, 'aria-label': 'Invite link', placeholder: 'No link yet' });
    const copy = copyButton(linkInput, 'Invite link copied.');
    const uses = selectNode(INVITE_USES, 0, 'How many times the link can be used');
    const lasts = selectNode(INVITE_LASTS, 604800, 'How long the link lasts');
    const level = selectNode(LEVELS, space.notify ?? 'all', 'What this space may notify you about');
    level.addEventListener('change', async () => {
      try {
        await api('PUT', `/spaces/${space.id}/notify`, { level: level.value });
        space.notify = level.value;
        renderNav();
      } catch (err) {
        toast(err.message);
      }
    });

    const leaveOrDelete = space.role === 'owner'
      ? [
        h('p', { class: 'muted' }, 'Deleting the space removes its rooms and every message in them, for everyone.'),
        h('button', {
          class: 'btn danger', type: 'button',
          onclick: async () => {
            if (!(await confirmDialog(`Delete ${space.name}?`, 'The space, its rooms and every message in it will be gone for good.', 'Delete space'))) return;
            try {
              await api('DELETE', `/spaces/${space.id}`);
              removeSpace(space.id);
            } catch (err) {
              toast(err.message);
            }
          },
        }, 'Delete space'),
      ]
      : [
        h('p', { class: 'muted' }, 'Leaving takes you out of every room here. You need a new invite to come back.'),
        h('button', {
          class: 'btn danger', type: 'button',
          onclick: async () => {
            if (!(await confirmDialog(`Leave ${space.name}?`, 'You will need a new invite to come back.', 'Leave space'))) return;
            try {
              await api('POST', `/spaces/${space.id}/leave`);
              removeSpace(space.id);
            } catch (err) {
              toast(err.message);
            }
          },
        }, 'Leave space'),
      ];

    body.append(tabsNode([
      {
        label: 'Notifications',
        nodes: [
          h('label', null, 'Count and badge', level),
          h('p', { class: 'muted' }, 'This holds for every room here unless a room says otherwise. "Nothing" means no badge and no count, even for @everyone.'),
          h('div', { class: 'row' },
            h('button', { class: 'btn', type: 'button', onclick: () => { markSpaceRead(space.id); close(); } }, 'Mark every room read')),
        ],
      },
      can(P.INVITE) && {
        label: 'Invite people',
        nodes: [
          h('p', { class: 'muted' }, 'Anyone with the link can join until it runs out.'),
          h('div', { class: 'row' }, h('label', null, 'Uses', uses), h('label', null, 'Lasts', lasts)),
          h('div', { class: 'row' }, linkInput, copy),
          h('div', { class: 'row end' },
            h('button', {
              class: 'btn primary', type: 'button',
              onclick: async () => {
                try {
                  const { invite } = await api('POST', `/spaces/${space.id}/invites`, { maxUses: Number(uses.value), expiresIn: Number(lasts.value) });
                  linkInput.value = `${location.origin}/#/invite/${invite.code}`;
                  copy.disabled = false;
                  linkInput.select();
                } catch (err) {
                  toast(err.message);
                }
              },
            }, 'Create invite link')),
        ],
      },
      {
        label: 'Emoji',
        nodes: [
          h('p', { class: 'muted' }, can(P.MANAGE_EMOJI)
            ? 'Add this space\'s own emoji. Everyone here can use them, in any of their spaces.'
            : 'This space\'s own emoji. You can use them here and in your other spaces.'),
          h('div', { class: 'row' },
            h('button', { class: 'btn', type: 'button', onclick: () => openEmojiManager(moduleCtx, space.id) },
              space.emoji?.length ? `Emoji (${space.emoji.length})` : 'Emoji')),
        ],
      },
      (can(P.MANAGE_ROLES) || can(P.MANAGE_ROOMS)) && {
        label: 'Roles and rooms',
        nodes: [
          h('p', { class: 'muted' }, 'Who may do what, and how the rooms are grouped and ordered.'),
          h('div', { class: 'row wrap' },
            can(P.MANAGE_ROLES) && h('button', { class: 'btn', type: 'button', onclick: () => openRoles(moduleCtx, space.id) }, 'Roles and permissions'),
            can(P.MANAGE_ROOMS) && h('button', { class: 'btn', type: 'button', onclick: () => openArrange(moduleCtx, space.id) }, 'Categories and room order')),
        ],
      },
      (can(P.MANAGE_SPACE) || can(P.BAN)) && {
        label: 'Moderation',
        nodes: [adminSections({ space, api, toast, show: { invites: can(P.MANAGE_SPACE), bans: can(P.BAN), audit: can(P.MANAGE_SPACE) } })],
      },
      {
        label: 'This space',
        nodes: [
          can(P.MANAGE_SPACE) && [
            formNode([{ name: 'name', label: 'Space name', max: 50, value: space.name }], 'Rename', async ({ name }) => {
              await api('PATCH', `/spaces/${space.id}`, { name });
              close();
            }, { focus: false }),
            h('hr'),
          ],
          leaveOrDelete,
        ],
      },
    ], `Settings of ${space.name}`));
  }, { wide: true });
}

/** A room's options. Everyone gets the part about themselves; people who manage rooms get the rest. */
function openRoomDialog(space, room = null) {
  const manage = spaceCan(space, P.MANAGE_ROOMS);
  const categories = [['', 'No category'], ...space.categories.map((category) => [category.id, category.name])];
  openDialog(room ? `${room.kind === 'voice' ? '' : '≈ '}${room.name}` : 'New room', (body, close) => {
    if (room) {
      const level = selectNode([['', `Same as the space (${LEVEL_NAME[space.notify ?? 'all']})`], ...LEVELS], room.notify ?? '', 'What this room may notify you about');
      level.addEventListener('change', async () => {
        try {
          await api('PUT', `/rooms/${room.id}/notify`, { level: level.value || null });
          room.notify = level.value || null;
          renderNav();
        } catch (err) {
          toast(err.message);
        }
      });
      const star = h('button', { class: 'btn', type: 'button', 'aria-pressed': String(Boolean(room.favourite)) });
      const drawStar = () => fill(star, icon('star'), room.favourite ? 'Remove from favourites' : 'Add to favourites');
      star.addEventListener('click', async () => {
        try {
          await api(room.favourite ? 'DELETE' : 'PUT', `/rooms/${room.id}/favourite`);
          room.favourite = !room.favourite;
          star.setAttribute('aria-pressed', String(room.favourite));
          drawStar();
          renderNav();
        } catch (err) {
          toast(err.message);
        }
      });
      drawStar();
      appendAll(body, [
        h('h3', null, 'For you'),
        h('label', null, 'Count and badge', level),
        h('div', { class: 'row wrap' },
          star,
          h('button', { class: 'btn', type: 'button', onclick: () => { markRoomRead(room.id); close(); } }, 'Mark read'),
          h('a', { class: 'btn', href: `/api/rooms/${room.id}/export`, download: '' }, icon('download'), 'Save a copy')),
        h('p', { class: 'muted' }, 'Favourites are kept on the catch-up page. "Save a copy" downloads everything said in this room as a text file you can keep.'),
      ]);
    }
    if (!manage) return;
    if (room) body.append(h('hr'), h('h3', null, 'The room'));
    body.append(formNode([
      { name: 'name', label: 'Name', max: 32, value: room?.name, placeholder: 'field-notes' },
      { name: 'topic', label: 'Topic (optional)', max: 200, value: room?.topic, placeholder: 'What this room is for' },
      !room && { name: 'kind', label: 'Kind', value: 'text', options: [['text', 'Text: messages, files and threads'], ['voice', 'Voice: talk, camera and screen sharing, with its own chat']] },
      { name: 'categoryId', label: 'Category', value: room?.categoryId ?? '', options: categories },
      room && {
        name: 'slowSeconds', label: 'Slow mode: how often a member may post', value: room.slowSeconds ?? 0,
        options: SLOW_MODES.map((seconds) => [seconds, seconds === 0 ? 'Off' : `Every ${duration(seconds)}`]),
      },
    ].filter(Boolean), room ? 'Save' : 'Create room', async ({ name, topic, kind, slowSeconds, categoryId }) => {
      const category = categoryId === '' ? null : Number(categoryId);
      if (room) {
        await api('PATCH', `/rooms/${room.id}`, { name, topic, slowSeconds: Number(slowSeconds), categoryId: category });
        close();
      } else {
        const { room: created } = await api('POST', `/spaces/${space.id}/rooms`, { name, topic, kind, categoryId: category });
        upsertRoom(created);
        close();
        navigate(`#/s/${space.id}/r/${created.id}`);
      }
    }, { focus: !room }));
    if (!room) return;
    const tools = [];
    if (spaceCan(space, P.MANAGE_ROLES)) {
      tools.push(h('button', { class: 'btn', type: 'button', onclick: () => openRoomPermissions(moduleCtx, space.id, room.id) }, icon('lock'), 'Who may see and post'));
    }
    if (space.rooms.length > 1) {
      tools.push(h('button', {
        class: 'btn danger', type: 'button',
        onclick: async () => {
          if (!(await confirmDialog(`Delete ≈ ${room.name}?`, 'The room, its threads and all of their messages will be gone for good.', 'Delete room'))) return;
          try {
            await api('DELETE', `/rooms/${room.id}`);
            removeRoom(space.id, room.id);
          } catch (err) {
            toast(err.message);
          }
        },
      }, 'Delete room'));
    }
    if (tools.length > 0) body.append(h('hr'), h('div', { class: 'row wrap' }, tools));
  });
}

/** The top of a profile: banner, picture, name, status and what they wrote about themselves. */
function profileCard(user, role, roles = []) {
  const banner = h('div', { class: 'banner-art' });
  if (user.banner) banner.append(h('img', { src: fileUrl(user.banner), alt: '' }));
  else if (user.accent) banner.style.background = user.accent;
  const facts = [`@${user.username}`, user.pronouns, role && role !== 'member' && role].filter(Boolean).join(' · ');
  return h('div', { class: 'card' },
    banner,
    h('div', { class: 'profile' },
      avatar(user, 'large'),
      h('div', null,
        h('h3', null, user.displayName),
        h('p', { class: 'muted' }, facts),
        h('p', { class: 'status-line' }, statusLine(user)))),
    roles.length > 0 && h('p', { class: 'role-tags' }, roles.map((item) => {
      const tag = h('span', { class: 'role-tag' }, item.color && h('span', { class: 'swatch', 'aria-hidden': 'true' }), item.name);
      if (item.color) tag.firstChild.style.background = item.color;
      return tag;
    })),
    user.bio && h('p', { class: 'bio' }, user.bio));
}

/** Someone's profile. With `space`, also what you may do about them there. */
function openPerson(person, space = null) {
  openDialog('Profile', (body, close) => {
    const me = person.id === state.me.id;
    const card = h('div');
    const held = () => (space ? space.roles.filter((item) => (person.roles ?? []).includes(item.id)) : []);
    const show = (extra) => fill(card, profileCard({ ...person, ...state.people.get(person.id), ...extra }, space && person.role, held()));
    show(me ? state.me : {});
    body.append(card);
    if (me) {
      body.append(h('button', { class: 'btn', type: 'button', onclick: openProfile }, 'Edit your profile'));
      return;
    }
    // The rest of the profile (what they wrote, their banner) comes from the server.
    api('GET', `/users/${person.id}`).then(({ user }) => show(user)).catch(() => {});

    const act = (label, run, danger = false) => h('button', {
      class: `btn block${danger ? ' danger' : ''}`, type: 'button',
      onclick: async () => {
        try {
          await run();
        } catch (err) {
          toast(err.message);
        }
      },
    }, label);

    body.append(act('Send a message', async () => {
      const { dm } = await api('POST', '/dms', { userId: person.id });
      addDm(dm);
      close();
      navigate(`#/dm/${dm.roomId}`);
    }));
    if (!space) return;

    const setRole = (role) => api('PATCH', `/spaces/${space.id}/members/${person.id}`, { role }).then(close);
    if (space.role === 'owner') {
      body.append(
        person.role === 'admin' ? act('Remove admin role', () => setRole('member')) : act('Make admin', () => setRole('admin')),
        act('Transfer ownership', async () => {
          if (await confirmDialog('Transfer ownership', `${person.displayName} will own ${space.name}. You will stay on as an admin.`, 'Transfer')) {
            await api('PATCH', `/spaces/${space.id}/members/${person.id}`, { role: 'owner' });
          }
        }, true),
      );
    }
    const above = rank(meIn(space), space) > rank(person, space);
    const roles = person.role === 'member' && memberRolesNode(moduleCtx, space, person, (member) => {
      applyMember(space.id, member);
      close();
      toast(`Roles of ${person.displayName} saved.`);
    });
    if (roles) body.append(h('hr'), roles);
    const mayTimeout = above && spaceCan(space, P.TIMEOUT);
    const mayKick = above && spaceCan(space, P.KICK);
    const mayBan = above && spaceCan(space, P.BAN);
    if (mayTimeout || mayKick || mayBan) {
      const length = selectNode(TIMEOUTS.map((seconds) => [seconds, duration(seconds)]), 600, 'How long the timeout lasts');
      const timeout = (seconds) => api('PUT', `/spaces/${space.id}/members/${person.id}/timeout`, { seconds }).then(({ member }) => {
        applyMember(space.id, member);
        close();
        toast(seconds ? `${person.displayName} is timed out for ${duration(seconds)}.` : `${person.displayName} can speak again.`);
      });
      appendAll(body, [
        h('hr'),
        h('h3', null, 'Moderation'),
        mayTimeout && (person.mutedUntil > Date.now()
          ? act(`End timeout (until ${timeFormat.format(person.mutedUntil)})`, () => timeout(0))
          : h('div', { class: 'row' }, h('label', null, 'Timeout: cannot post or react', length),
            h('button', { class: 'btn', type: 'button', onclick: () => timeout(Number(length.value)).catch((err) => toast(err.message)) }, 'Time out'))),
        mayKick && act('Remove from space', async () => {
          if (await confirmDialog('Remove member', `${person.displayName} will be removed from ${space.name}. They can come back with a new invite.`, 'Remove')) {
            await api('DELETE', `/spaces/${space.id}/members/${person.id}`);
          }
        }, true),
        mayBan && act('Ban from space', () => {
          openDialog(`Ban ${person.displayName}`, (banBody, done) => {
            banBody.append(
              h('p', null, `${person.displayName} will be removed from ${space.name} and cannot come back until the ban is lifted.`),
              formNode([{ name: 'reason', label: 'Reason (optional, shown in the audit log)', max: 300 }], 'Ban', async ({ reason }) => {
                await api('PUT', `/spaces/${space.id}/bans/${person.id}`, reason.trim() ? { reason: reason.trim() } : {});
                done();
              }));
          });
        }, true),
      ]);
    }
  });
}

/** A button that uploads a picture and hands back its token. */
function pictureButton(label, onPicked) {
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp,image/avif', hidden: true });
  const button = h('button', { class: 'btn mini', type: 'button', onclick: () => input.click() }, label);
  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    button.disabled = true;
    try {
      await onPicked((await uploadFile(file)).token);
    } catch (err) {
      toast(err.message);
    } finally {
      button.disabled = false;
    }
  });
  return [input, button];
}

function openProfile() {
  openDialog('Your profile', (body, close) => {
    const card = h('div');
    const pictures = h('div', { class: 'row wrap' });
    const patch = async (changes) => {
      const { user } = await api('PATCH', '/me', changes);
      Object.assign(state.me, user);
      applyUser({ ...user, status: user.status === 'invisible' ? 'offline' : user.status });
      draw();
    };
    function draw() {
      fill(card, profileCard(state.me));
      fill(pictures,
        pictureButton(state.me.avatar ? 'Change picture' : 'Add a picture', (token) => patch({ avatar: token })),
        state.me.avatar && h('button', { class: 'btn mini', type: 'button', onclick: () => patch({ avatar: null }).catch((err) => toast(err.message)) }, 'Remove picture'),
        pictureButton(state.me.banner ? 'Change banner' : 'Add a banner', (token) => patch({ banner: token })),
        state.me.banner && h('button', { class: 'btn mini', type: 'button', onclick: () => patch({ banner: null }).catch((err) => toast(err.message)) }, 'Remove banner'));
    }
    draw();

    const field = (attrs) => h('input', { autocomplete: 'off', ...attrs });
    const displayName = field({ maxlength: '32', value: state.me.displayName });
    const pronouns = field({ maxlength: '40', value: state.me.pronouns, placeholder: 'they/them' });
    const bio = h('textarea', { rows: '3', maxlength: '300', value: state.me.bio, placeholder: 'A few words about you' });
    const accent = h('input', { type: 'color', value: state.me.accent ?? '#0b5d43', 'aria-label': 'Your colour' });
    const useAccent = h('input', { type: 'checkbox' });
    useAccent.checked = state.me.accent !== null;
    const status = selectNode(['online', 'idle', 'dnd', 'invisible'].map((value) => [value, STATUS_LABEL[value]]), state.me.status, 'Status');
    const statusEmoji = field({ maxlength: '16', value: state.me.statusEmoji, placeholder: '🌊', class: 'emoji-field', 'aria-label': 'Status emoji' });
    const statusText = field({ maxlength: '128', value: state.me.statusText, placeholder: 'What you are up to' });
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Save');

    body.append(
      card,
      pictures,
      h('form', {
        novalidate: true,
        onsubmit: async (event) => {
          event.preventDefault();
          error.hidden = true;
          const wanted = {
            displayName: displayName.value.trim(),
            pronouns: pronouns.value.trim(),
            bio: bio.value.trim(),
            accent: useAccent.checked ? accent.value : null,
            status: status.value,
            statusEmoji: statusEmoji.value.trim(),
            statusText: statusText.value.trim(),
          };
          const changes = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== state.me[key]));
          if (Object.keys(changes).length === 0) return close();
          submit.disabled = true;
          try {
            await patch(changes);
            close();
          } catch (err) {
            error.textContent = err.message;
            error.hidden = false;
          } finally {
            submit.disabled = false;
          }
        },
      },
        h('label', null, 'Display name', displayName),
        h('label', null, 'Pronouns', pronouns),
        h('label', null, 'About you', bio),
        h('label', { class: 'line' }, 'Use your own colour', useAccent, accent),
        h('div', { class: 'group' },
          h('h3', null, 'Status'),
          h('label', null, 'Shown as', status),
          h('div', { class: 'row' }, statusEmoji, statusText),
          h('p', { class: 'note' }, 'Invisible: you look offline to everyone else and can still use everything.')),
        error,
        h('div', { class: 'row end' }, submit)),
      h('hr'),
      h('button', { class: 'btn', type: 'button', onclick: signOut }, 'Sign out'),
    );
  });
}

const stampFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Where a message is, in words: its room, the thread if it is in one, and the space when that is not the one open. */
function placeName(roomId, context) {
  const dm = state.dms.get(roomId);
  if (dm) return `with ${dm.user.displayName}`;
  const known = findRoom(roomId);
  const info = known
    ? { name: known.name, spaceId: known.spaceId, parentId: known.parentId ?? null, parentName: known.parentId ? findRoom(known.parentId)?.name : null }
    : context?.[roomId];
  if (!info) return '';
  if (!info.spaceId) return 'a conversation';
  const space = state.spaces.get(info.spaceId);
  const room = info.parentId ? `≈ ${info.parentName ?? 'a room'} › ${info.name}` : `≈ ${info.name}`;
  return space && space.id !== state.spaceId ? `${room} · ${space.name}` : room;
}

/** A message shown outside its room: in the pinned list or in search results. */
function resultNode(message, close, extra, context = null) {
  const count = message.attachments.length;
  const where = placeName(message.roomId, context);
  const spaceId = findRoom(message.roomId)?.spaceId ?? context?.[message.roomId]?.spaceId;
  const people = (spaceId && state.members.get(spaceId)) || roomPeople();
  const names = new Map(people.map((person) => [person.username, person]));
  return h('article', { class: 'result' },
    h('div', { class: 'msg-head' },
      h('span', { class: 'who' }, message.author.displayName),
      h('time', { datetime: new Date(message.createdAt).toISOString() }, stampFormat.format(message.createdAt)),
      where && h('span', { class: 'where' }, where)),
    message.body && h('div', { class: 'msg-body' }, format(message.body, mentionContext(message, names))),
    count > 0 && h('p', { class: 'muted' }, count === 1 ? `1 file: ${message.attachments[0].name}` : `${count} files`),
    h('div', { class: 'row end' },
      extra,
      h('button', {
        class: 'btn mini', type: 'button',
        onclick: () => {
          close();
          jumpTo(message.roomId, message.id, context);
        },
      }, 'Go to message')));
}

function openPins() {
  const roomId = state.roomId;
  if (!roomId) return;
  openDialog('Pinned messages', (body, close) => {
    const load = async () => {
      fill(body, h('p', { class: 'muted' }, 'Loading…'));
      try {
        const { messages } = await api('GET', `/rooms/${roomId}/pins`);
        fill(body, messages.length === 0
          ? h('p', { class: 'muted' }, canPin() ? 'Nothing is pinned here yet. Pin a message from its row of actions.' : 'Nothing is pinned here yet.')
          : messages.map((message) => resultNode(message, close, canPin() && h('button', {
            class: 'btn mini', type: 'button',
            onclick: async () => {
              await pin(message, false);
              load();
            },
          }, 'Unpin'))));
      } catch (err) {
        fill(body, h('p', { class: 'form-error', role: 'alert' }, err.message));
      }
    };
    load();
  });
}

const HAS_KINDS = [['', 'Anything'], ['link', 'A link'], ['file', 'A file'], ['image', 'A picture'], ['video', 'A video'], ['audio', 'A sound']];

/** Search. `start` may give words and a scope ('room', 'space' or 'all') to begin with. */
function openSearch(start = {}) {
  const roomId = state.roomId;
  const space = activeSpace();
  const room = activeRoom();
  const thread = activeThread();
  openDialog('Search', (body, close) => {
    const input = h('input', { type: 'search', maxlength: '100', placeholder: 'Words to look for', 'aria-label': 'Search for', autocomplete: 'off', value: start.text ?? '' });
    const scopes = [
      roomId && ['room', thread ? `In this thread's room, ≈ ${room?.name ?? ''}` : room ? `In ≈ ${room.name} and its threads` : 'In this conversation'],
      space && ['space', `In all of ${space.name}`],
      ['all', 'Everywhere I can read'],
    ].filter(Boolean);
    const scope = selectNode(scopes, scopes.some(([value]) => value === start.scope) ? start.scope : scopes[0][0], 'Where to search');
    const people = space ? state.members.get(space.id) ?? [] : [...state.dms.values()].map((dm) => dm.user).concat(state.me);
    const from = selectNode([['', 'Anyone'], ...people.map((person) => [person.id, person.displayName])], '', 'Written by');
    const has = selectNode(HAS_KINDS, '', 'Containing');
    const since = h('input', { type: 'date', 'aria-label': 'From this day' });
    const until = h('input', { type: 'date', 'aria-label': 'Up to this day' });
    const pinned = h('input', { type: 'checkbox' });
    const mine = h('input', { type: 'checkbox' });
    const results = h('div', { class: 'results' });
    const more = h('button', { class: 'btn mini', type: 'button', hidden: true }, 'Earlier results');
    let before = null;
    let query = null;

    const build = () => {
      const params = new URLSearchParams();
      const text = input.value.trim();
      if (text) params.set('q', text);
      if (from.value) params.set('from', from.value);
      if (has.value) params.set('has', has.value);
      if (pinned.checked) params.set('pinned', '1');
      if (mine.checked) params.set('mentions', 'me');
      // A day is taken in the reader's own time, from its first moment to its last.
      if (since.value) params.set('since', String(new Date(`${since.value}T00:00:00`).getTime()));
      if (until.value) params.set('until', String(new Date(`${until.value}T23:59:59.999`).getTime()));
      if (text && text.length < 2) throw new Error('Type at least two characters.');
      if ([...params.keys()].length === 0) throw new Error('Type at least two characters, or pick a filter.');
      if (scope.value === 'room') params.set('room', String(state.parentId ?? roomId));
      if (scope.value === 'space') params.set('space', String(space.id));
      return params;
    };
    const page = async () => {
      const params = new URLSearchParams(query);
      if (before) params.set('before', String(before));
      const data = await api('GET', `/search?${params}`);
      if (!before && data.messages.length === 0) results.append(h('p', { class: 'muted' }, 'Nothing found.'));
      for (const message of data.messages) results.append(resultNode(message, close, null, data.rooms));
      before = data.messages.at(-1)?.id ?? before;
      more.hidden = !data.hasMore;
    };
    const failed = (err) => results.append(h('p', { class: 'form-error', role: 'alert' }, err.message));
    more.addEventListener('click', () => page().catch(failed));
    const run = () => {
      before = null;
      more.hidden = true;
      fill(results);
      try {
        query = build();
      } catch (err) {
        return failed(err);
      }
      return page().catch(failed);
    };

    appendAll(body, [
      h('form', {
        class: 'search-form',
        onsubmit: (event) => {
          event.preventDefault();
          run();
        },
      },
        h('div', { class: 'row' }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Search')),
        h('div', { class: 'filters' },
          h('label', null, 'Where', scope),
          h('label', null, 'From', from),
          h('label', null, 'Containing', has),
          h('label', null, 'Since', since),
          h('label', null, 'Until', until)),
        h('div', { class: 'row wrap' },
          h('label', { class: 'perm' }, pinned, h('span', null, 'Pinned only')),
          h('label', { class: 'perm' }, mine, h('span', null, 'Mentions me')))),
      results,
      more,
    ]);
    if (start.text) run();
    queueMicrotask(() => input.focus());
  });
}

function openPersonById(userId) {
  const space = activeSpace();
  const member = space && state.members.get(space.id)?.find((item) => item.id === userId);
  if (member) openPerson(member, space);
}

/** Applies a member's changed role or timeout. */
function applyMember(spaceId, member) {
  const space = state.spaces.get(spaceId);
  if (!space) return;
  know(member);
  if (member.id === state.me.id) Object.assign(space, { role: member.role, mutedUntil: member.mutedUntil });
  const current = state.members.get(spaceId)?.find((item) => item.id === member.id);
  if (current) Object.assign(current, { role: member.role, mutedUntil: member.mutedUntil, roles: member.roles ?? current.roles ?? [] });
  if (member.id === state.me.id && member.roles) space.myRoles = member.roles;
  if (state.spaceId === spaceId) renderAll();
}

// ------------------------------------------------------- local state changes

function upsertRoom(room) {
  const space = state.spaces.get(room.spaceId);
  if (!space) return;
  const current = space.rooms.find((item) => item.id === room.id);
  if (room.parentId) return; // threads have their own events
  if (current) {
    Object.assign(current, { name: room.name, topic: room.topic, position: room.position, slowSeconds: room.slowSeconds });
    if ('categoryId' in room) current.categoryId = room.categoryId;
    if (room.overrides) current.overrides = room.overrides;
  } else {
    space.rooms.push({
      categoryId: null, overrides: [], notify: null, favourite: false, ...room,
      unread: room.unread ?? 0, mentions: room.mentions ?? 0, direct: room.direct ?? 0,
    });
  }
  space.rooms.sort((a, b) => a.position - b.position || a.id - b.id);
}

function removeRoom(spaceId, roomId) {
  const space = state.spaces.get(spaceId);
  if (!space) return;
  space.rooms = space.rooms.filter((room) => room.id !== roomId);
  for (const thread of space.threads.filter((item) => item.parentId === roomId)) state.messages.delete(thread.id);
  space.threads = space.threads.filter((thread) => thread.parentId !== roomId);
  if (state.thread?.parentId === roomId) state.thread = null;
  state.messages.delete(roomId);
  state.typing.delete(roomId);
  if ($('dialog').open) $('dialog').close();
  route();
}

function removeSpace(spaceId) {
  const space = state.spaces.get(spaceId);
  if (!space) return;
  for (const room of [...space.rooms, ...space.threads]) {
    state.messages.delete(room.id);
    state.typing.delete(room.id);
  }
  if (state.thread?.spaceId === spaceId) state.thread = null;
  state.spaces.delete(spaceId);
  state.members.delete(spaceId);
  if (state.spaceId === spaceId && $('dialog').open) $('dialog').close();
  route();
}

function addDm(dm) {
  if (!state.dms.has(dm.roomId)) state.dms.set(dm.roomId, dm);
  know(dm.user);
}

/** Applies what changed about someone (name, picture, colour, status) everywhere they are shown. */
function applyUser(user) {
  know(user);
  // Other people see an invisible person as offline; you keep seeing your own real status.
  const { status, online, ...shown } = user;
  if (state.me.id === user.id) Object.assign(state.me, shown);
  for (const members of state.members.values()) {
    for (const member of members) if (member.id === user.id) Object.assign(member, user);
  }
  for (const dm of state.dms.values()) if (dm.user.id === user.id) Object.assign(dm.user, user);
  const author = { displayName: user.displayName, avatar: user.avatar, accent: user.accent };
  for (const target of state.messages.values()) {
    for (const message of target.list) {
      if (message.author.id === user.id) Object.assign(message.author, author);
      if (message.replyTo?.author.id === user.id) message.replyTo.author.displayName = user.displayName;
    }
  }
  renderAll();
}

// ----------------------------------------------------------------- realtime

function connect() {
  clearTimeout(state.reconnectTimer);
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.socket = socket;

  socket.addEventListener('message', (event) => {
    if (state.socket !== socket) return;
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    onEvent(data);
  });

  socket.addEventListener('close', () => {
    if (state.socket !== socket) return;
    state.connected = false;
    if (!state.me) return;
    $('banner').hidden = false;
    // If the session itself is gone this request signs us out instead.
    api('GET', '/me').catch(() => {});
    const delay = Math.min(15_000, 500 * 2 ** state.retries);
    state.retries += 1;
    state.reconnectTimer = setTimeout(() => { if (state.me) connect(); }, delay);
  });
}

function onEvent(event) {
  if (typeof event.type === 'string' && event.type.startsWith('voice.')) {
    if (event.participants) learnCallers(event.participants);
    voice.onEvent(event);
    return;
  }
  switch (event.type) {
    case 'hello': {
      state.connected = true;
      state.retries = 0;
      $('banner').hidden = true;
      // Once the picture is fresh, a call that was cut by the lost connection is joined again.
      resync({ messages: state.everConnected }).then(() => voice.reconnected());
      state.everConnected = true;
      break;
    }
    case 'message.new': {
      const { message } = event;
      const room = findRoom(message.roomId);
      // A topic nobody here follows still counts on its room's board.
      const row = topicRow(message.roomId);
      if (row && row !== room && message.author.id !== state.me.id && state.roomId !== message.roomId) {
        row.unread += 1;
        if (state.boardId === row.parentId) renderMessages();
      }
      if (!room) break;
      clearTyping(message.roomId, message.author.id);
      addMessage(message);
      if (message.author.id === state.me.id) break;
      const visible = state.roomId === message.roomId && document.hasFocus() && state.messages.get(message.roomId)?.loaded;
      if (visible) {
        markRead(message.roomId, true);
      } else {
        room.unread += 1;
        const direct = message.mentions.includes(state.me.id);
        if (message.mentionsAll || direct) room.mentions = (room.mentions ?? 0) + 1;
        if (direct) room.direct = (room.direct ?? 0) + 1;
        renderNav();
        if (state.boardId !== null) renderHead();
        refreshCatchup();
      }
      break;
    }
    case 'space.refresh':
      reloadSpace(event.spaceId);
      break;
    case 'thread.new':
    case 'thread.update': {
      // What everyone is told about a thread; what is yours alone (unread, following) is kept.
      noteTopic(event.thread, { added: event.type === 'thread.new' });
      if (event.type === 'thread.new') {
        const parent = findRoom(event.thread.parentId);
        if (parent) parent.topics = (parent.topics ?? 0) + 1;
      }
      const known = findRoom(event.thread.id);
      if (!known) break;
      rememberThread(event.thread);
      renderNav();
      if (state.roomId === event.thread.id) {
        renderHead();
        renderMessages();
        renderComposer();
      }
      break;
    }
    case 'thread.follow':
      rememberThread({ ...event.thread, following: true });
      renderNav();
      if (state.roomId === event.thread.id) renderHead();
      break;
    case 'thread.unfollow': {
      const known = findRoom(event.id);
      if (!known) break;
      rememberThread({ ...known, following: false });
      renderNav();
      if (state.roomId === event.id) renderHead();
      break;
    }
    case 'thread.delete': {
      const space = state.spaces.get(event.spaceId);
      if (!space) break;
      space.threads = space.threads.filter((thread) => thread.id !== event.id);
      const board = state.boards.get(event.parentId);
      if (board) board.list = board.list.filter((thread) => thread.id !== event.id);
      const parent = space.rooms.find((room) => room.id === event.parentId);
      if (parent?.topics > 0) parent.topics -= 1;
      if (state.boardId === event.parentId) renderMessages();
      state.messages.delete(event.id);
      state.typing.delete(event.id);
      if (state.thread?.id === event.id) {
        state.thread = null;
        if ($('dialog').open) $('dialog').close();
        toast('That topic was deleted.');
        navigate(`#/s/${event.spaceId}/r/${event.parentId}/topics`);
      } else {
        renderNav();
      }
      break;
    }
    case 'message.edit':
      applyEdit(event.message);
      break;
    case 'message.delete':
      applyDelete(event.roomId, event.id);
      break;
    case 'reaction.update':
      applyReactions(event.roomId, event.messageId, event.reactions);
      break;
    case 'poll.update':
      applyPoll(event.roomId, event.messageId, event.poll);
      break;
    case 'emoji.new':
    case 'emoji.update': {
      const space = state.spaces.get(event.emoji.spaceId);
      if (space) upsertEmoji(space, event.emoji);
      break;
    }
    case 'emoji.delete': {
      const space = state.spaces.get(event.spaceId);
      if (space) removeEmoji(space, event.id);
      forgetEmoji(event.id);
      if (state.view !== 'home') renderMessages();
      break;
    }
    case 'room.new':
    case 'room.update':
      upsertRoom(event.room);
      renderNav();
      renderHead();
      renderComposer();
      break;
    case 'room.delete':
      removeRoom(event.spaceId, event.roomId);
      break;
    case 'space.update': {
      const space = state.spaces.get(event.space.id);
      if (!space) break;
      Object.assign(space, { name: event.space.name, ownerId: event.space.ownerId });
      renderNav();
      break;
    }
    case 'space.delete':
      removeSpace(event.spaceId);
      break;
    case 'member.join': {
      if (event.member.id === state.me.id) {
        if (!state.spaces.has(event.spaceId)) resync({ messages: false });
        break;
      }
      const members = state.members.get(event.spaceId);
      know(event.member);
      if (members && !members.some((member) => member.id === event.member.id)) members.push(event.member);
      if (state.spaceId === event.spaceId) renderMembers();
      break;
    }
    case 'member.leave': {
      if (event.userId === state.me.id) {
        removeSpace(event.spaceId);
        break;
      }
      const members = state.members.get(event.spaceId);
      if (members) state.members.set(event.spaceId, members.filter((member) => member.id !== event.userId));
      if (state.spaceId === event.spaceId) renderMembers();
      break;
    }
    case 'member.update':
      applyMember(event.spaceId, event.member);
      break;
    case 'presence':
      if (event.userId === state.me.id) break; // your own status is the one you chose
      know({ id: event.userId, online: event.online, status: event.status ?? (event.online ? 'online' : 'offline') });
      renderMembers();
      renderHead();
      if (state.view === 'dm') renderSidebar();
      break;
    case 'typing': {
      if (event.userId === state.me.id) break;
      let room = state.typing.get(event.roomId);
      if (!room) state.typing.set(event.roomId, (room = new Map()));
      clearTimeout(room.get(event.userId)?.timer);
      room.set(event.userId, {
        name: event.displayName,
        timer: setTimeout(() => clearTyping(event.roomId, event.userId), 6000),
      });
      if (state.roomId === event.roomId) renderTyping();
      break;
    }
    case 'dm.new':
      addDm(event.dm);
      renderNav();
      break;
    case 'user.update':
      applyUser(event.user);
      break;
    default:
      break;
  }
}

// --------------------------------------------------------------------- wiring

// What the dialogs and views in other files need from here.
const moduleCtx = {
  api, state, toast, openDialog, confirmDialog, reloadSpace, navigate,
  waiting, hashFor, roomHref, badge, avatar, resultNode, openSearch, openPersonById,
  markRoomRead, markSpaceRead, markAllRead,
  addMessage, applyPoll, nameOf, redraw: () => renderMessages(),
};

/** What the pages in views.js need from the rest of the app. */
function viewCtx() {
  return {
    state, hashFor, badge, avatar, waiting, excerpt, roomHref,
    stamp: (at) => stampFormat.format(at),
    drafts: catchDrafts,
    bodyNode(message, context) {
      const spaceId = findRoom(message.roomId)?.spaceId ?? context?.[message.roomId]?.spaceId;
      const dm = state.dms.get(message.roomId);
      const people = (spaceId && state.members.get(spaceId)) || (dm ? [dm.user, state.me] : [state.me]);
      return format(message.body, mentionContext(message, new Map(people.map((person) => [person.username, person]))));
    },
    canSend(roomId, context) {
      const info = context?.[roomId];
      return canIn(info?.parentId ?? roomId, P.SEND);
    },
    reply: replyFromCatchup,
    reload: loadCatchup,
    redraw: () => renderMessages(),
    remember: (thread) => { state.thread = rememberThread({ ...thread }) ?? thread; },
    markRoomRead, openAddSpace, canBeside, openBeside,
    showPlaces: () => togglePlaces(true),
    // A link on a page opens in the pane that has the focus, as a place chosen from the list does.
    follow(event, href) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!focusedFrame()) return;
      event.preventDefault();
      goTo(href);
    },
  };
}

// ---------------------------------------------------------------------- panes

// Up to two more places can be open beside the main one. Each is this app again in a frame,
// so it keeps its own place, scroll and draft; the window decides how many fit.
const MAX_SIDE = 2;
const PANE_MIN = 400;
const sidePanes = { saved: PANE ? [] : loadJson('harmonize.panes', []).filter((hash) => typeof hash === 'string').slice(0, MAX_SIDE), frames: [], focus: null };

/** How many side panes there is room for right now. */
function sideRoom() {
  if (PANE || narrow() || $('shell').hidden) return 0;
  const callPane = $('callPane');
  const call = !callPane.hidden && !callPane.classList.contains('small') ? 1 : 0;
  return Math.max(0, Math.min(MAX_SIDE, Math.floor($('panes').clientWidth / PANE_MIN) - 1 - call));
}

const canBeside = () => (PANE ? Boolean(host()) : !narrow());
const focusedFrame = () => (sidePanes.focus?.isConnected ? sidePanes.focus.firstChild : null);

function setFocusPane(pane) {
  sidePanes.focus = pane;
  $('mainPane').classList.toggle('focused', pane === null);
  for (const item of sidePanes.frames) item.classList.toggle('focused', item === pane);
}

/** Makes the frames on the page match the saved list, as far as the window has room. */
function syncPanes() {
  if (PANE) return;
  const want = Math.min(sideRoom(), sidePanes.saved.length);
  while (sidePanes.frames.length > want) {
    const pane = sidePanes.frames.pop();
    if (sidePanes.focus === pane) setFocusPane(null);
    pane.remove();
  }
  while (sidePanes.frames.length < want) {
    const hash = sidePanes.saved[sidePanes.frames.length];
    const pane = h('div', { class: 'pane side' }, h('iframe', { src: `/?pane=1${hash}`, title: 'A place opened beside' }));
    $('panes').append(pane);
    sidePanes.frames.push(pane);
  }
  $('shell').classList.toggle('split', sidePanes.frames.length > 0);
}

const savePanes = () => store('harmonize.panes', sidePanes.saved.length ? JSON.stringify(sidePanes.saved) : null);
const paneOf = (frame) => sidePanes.frames.findIndex((pane) => pane.firstChild === frame);

/** Opens a place in a pane beside the main one. With no room for another, the last pane goes there. */
function openBeside(hash) {
  if (PANE) {
    host()?.openBeside(hash);
    return;
  }
  if (!hash || !hash.startsWith('#/')) return;
  const room = sideRoom();
  if (room === 0) {
    toast('There is no room to open another pane. Widen the window, or put the call away.');
    return;
  }
  sidePanes.saved.length = Math.min(sidePanes.saved.length, sidePanes.frames.length); // panes that did not fit are let go
  if (sidePanes.saved.length < room) {
    sidePanes.saved.push(hash);
    syncPanes();
  } else {
    sidePanes.saved[sidePanes.saved.length - 1] = hash;
    sidePanes.frames.at(-1).firstChild.contentWindow.location.hash = hash;
  }
  savePanes();
  setFocusPane(sidePanes.frames.at(-1));
}

function closePane(frame) {
  const at = paneOf(frame);
  if (at < 0) return;
  const [pane] = sidePanes.frames.splice(at, 1);
  sidePanes.saved.splice(at, 1);
  if (sidePanes.focus === pane) setFocusPane(null);
  pane.remove();
  savePanes();
  syncPanes();
}

/** Takes every side pane off the page without forgetting them: when signed out. */
/** Signed out: the panes go, and so does the memory of them, which belongs to whoever was signed in. */
function clearPanes() {
  if (PANE) return; // a side pane has none of its own, and must not touch the window's
  for (const pane of sidePanes.frames.splice(0)) pane.remove();
  sidePanes.saved = [];
  savePanes();
  setFocusPane(null);
  $('shell').classList.remove('split');
}

/** Goes somewhere in the pane that has the focus. */
function goTo(hash) {
  const frame = focusedFrame();
  if (frame?.contentWindow) frame.contentWindow.location.hash = hash;
  else navigate(hash);
}

// What a side pane may ask of the window that holds it.
if (!PANE) {
  window.__harmonize = {
    openBeside,
    closePane,
    paneMoved(frame, hash) {
      const at = paneOf(frame);
      if (at < 0 || typeof hash !== 'string' || sidePanes.saved[at] === hash) return;
      sidePanes.saved[at] = hash;
      savePanes();
    },
    focusPane(frame) {
      const at = paneOf(frame);
      if (at >= 0) setFocusPane(sidePanes.frames[at]);
    },
    joinCall: (roomId) => voice.join(roomId),
    callRoomId: () => voice.roomId,
  };
} else {
  window.__harmonizePane = { redraw: () => { if (state.me) voice.renderStage(); } };
}

function wire() {
  try {
    state.collapsed = new Set(JSON.parse(store('harmonize.collapsed') ?? '[]'));
  } catch {
    state.collapsed = new Set();
  }
  state.onlyNew = store('harmonize.onlyNew') === '1';
  const shell = $('shell');
  if (PANE) document.documentElement.classList.add('pane-mode');
  new ResizeObserver(settleMembers).observe($('mainPane'));

  // The list of places: called up over the page, or pinned as a column where there is room.
  const applyPin = () => {
    const pinned = !PANE && !narrow() && store('harmonize.navPinned') === '1';
    shell.classList.toggle('nav-pinned', pinned);
    if (pinned) shell.classList.remove('nav-open');
    $('navPin').setAttribute('aria-pressed', String(pinned));
    $('placesBtn').setAttribute('aria-expanded', String(pinned || shell.classList.contains('nav-open')));
  };
  applyPin();
  matchMedia('(max-width: 760px)').addEventListener('change', () => {
    applyPin();
    syncPanes();
  });
  $('placesBtn').addEventListener('click', () => togglePlaces());
  $('navPin').addEventListener('click', () => pinPlaces(!shell.classList.contains('nav-pinned')));
  $('navHide').addEventListener('click', () => togglePlaces(false));
  // A place chosen from the list opens in the pane that has the focus.
  $('sidebar').addEventListener('click', (event) => {
    const link = event.target.closest('a[href^="#/"]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    closePanels();
    if (!focusedFrame()) return;
    event.preventDefault();
    goTo(link.getAttribute('href'));
  });
  $('homeLink').addEventListener('click', (event) => {
    if (!focusedFrame() || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    goTo('#/');
  });
  const switcher = (beside = false) => openSwitcher({ ...moduleCtx, navigate: beside ? openBeside : goTo, beside });
  $('switchBtn').addEventListener('click', () => switcher());
  $('paneBtn').addEventListener('click', () => {
    if (sideRoom() === 0) toast('There is no room to open another pane. Widen the window, or put the call away.');
    else switcher(true);
  });
  $('dockInbox').addEventListener('click', () => { closePanels(); navigate('#/'); });
  $('dockRooms').addEventListener('click', () => togglePlaces(!shell.classList.contains('nav-open')));
  $('dockGo').addEventListener('click', () => { closePanels(); switcher(); });
  $('dockPeople').addEventListener('click', toggleMembers);
  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k' && state.me) {
      event.preventDefault();
      switcher();
    } else if (event.key === 'Escape' && shell.classList.contains('nav-open') && !$('dialog').open) {
      closePanels();
      $('placesBtn').focus();
    } else if (event.key === 'Escape' && shell.classList.contains('members-open') && !$('dialog').open
      && getComputedStyle($('members')).position === 'absolute') {
      toggleMembers(); // lying over the conversation: Escape puts it away
    }
  });
  window.addEventListener('hashchange', closePanels);

  // Panes: the main one takes the focus back when it is used; a side pane says so itself.
  if (PANE) {
    const tell = () => host()?.focusPane(window.frameElement);
    window.addEventListener('focus', tell);
    document.addEventListener('pointerdown', tell, true);
  } else {
    $('mainPane').addEventListener('pointerdown', () => setFocusPane(null), true);
    $('mainPane').addEventListener('focusin', () => setFocusPane(null));
    new ResizeObserver(syncPanes).observe($('panes'));
  }
  // A look changed in one pane shows in the others.
  window.addEventListener('storage', (event) => {
    if (event.key === 'harmonize.look' && window.HarmonizeLook) window.HarmonizeLook.apply(window.HarmonizeLook.load());
  });

  $('authForm').addEventListener('submit', submitAuth);
  $('authSwitch').addEventListener('click', () => {
    registering = !registering;
    renderAuthMode();
  });
  for (const id of ['themeBtn', 'themeBtn2']) $(id).addEventListener('click', openLook);
  for (const id of ['userBtn', 'userChip']) $(id).addEventListener('click', openProfile);
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('switchKey').textContent = '⌘K';
  // The edge of the list drags, and answers to the arrow keys.
  const grip = $('navGrip');
  const setWidth = (width) => {
    const clamped = Math.round(Math.min(460, Math.max(220, width)));
    $('shell').style.setProperty('--nav-w', `${clamped}px`);
    store('harmonize.navWidth', String(clamped));
  };
  const savedWidth = Number(store('harmonize.navWidth'));
  if (savedWidth >= 220 && savedWidth <= 460) $('shell').style.setProperty('--nav-w', `${savedWidth}px`);
  grip.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    grip.classList.add('dragging');
    const move = (moved) => setWidth(moved.clientX - $('nav').getBoundingClientRect().left);
    const stop = () => {
      grip.classList.remove('dragging');
      grip.removeEventListener('pointermove', move);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', stop, { once: true });
    grip.addEventListener('pointercancel', stop, { once: true });
  });
  grip.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    setWidth($('nav').getBoundingClientRect().width + (event.key === 'ArrowRight' ? 16 : -16));
  });
  $('scrim').addEventListener('click', closePanels);

  const dialog = $('dialog');
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close(); // a click on the backdrop
  });

  const input = $('composerInput');
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });
  input.addEventListener('keydown', (event) => {
    const offer = state.suggest;
    if (offer && !event.isComposing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        offer.index = (offer.index + (event.key === 'ArrowDown' ? 1 : offer.items.length - 1)) % offer.items.length;
        renderComposer();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        pickSuggestion(offer.items[offer.index]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        state.suggest = null;
        renderComposer();
        return;
      }
    }
    if (event.key === 'Escape' && state.replyTo) {
      event.preventDefault();
      cancelReply();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('click', updateSuggestions);
  input.addEventListener('blur', () => {
    if (!state.suggest) return;
    state.suggest = null;
    renderComposer();
  });
  input.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  });
  $('attachBtn').addEventListener('click', () => $('fileInput').click());
  $('pollBtn').addEventListener('click', () => { if (state.roomId) openPollComposer(moduleCtx, state.roomId); });
  $('emojiBtn').addEventListener('click', openComposerEmoji);
  $('fileInput').addEventListener('change', () => {
    addFiles([...$('fileInput').files]);
    $('fileInput').value = '';
  });
  // Files dropped anywhere on the conversation are attached to the next message.
  const conversation = $('messages').parentElement;
  conversation.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.types ?? [])].includes('Files')) event.preventDefault();
  });
  conversation.addEventListener('drop', (event) => {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  });

  input.addEventListener('input', () => {
    resizeComposer();
    updateSuggestions();
    const now = Date.now();
    if (input.value.trim() && state.roomId && state.connected && now - state.lastTypingSent > 3000) {
      state.lastTypingSent = now;
      sendSocket({ type: 'typing', roomId: state.roomId });
    }
  });

  const box = $('messages');
  box.addEventListener('scroll', () => {
    if (atBottom(box)) $('jumpBtn').hidden = true;
    if (box.scrollTop < 120 && state.roomId) loadOlder(state.roomId);
  });
  // The composer floats over the log. Tell the stylesheet how tall it is so the
  // last message is never hidden behind it, and stay at the bottom as it grows.
  new ResizeObserver(() => {
    const stick = atBottom(box);
    box.parentElement.style.setProperty('--composer-h', `${$('composer').offsetHeight}px`);
    if (stick) box.scrollTop = box.scrollHeight;
  }).observe($('composer'));

  $('jumpBtn').addEventListener('click', () => {
    box.scrollTop = box.scrollHeight;
    $('jumpBtn').hidden = true;
  });

  window.addEventListener('hashchange', route);
  window.addEventListener('focus', () => {
    if (state.me && state.roomId && state.messages.get(state.roomId)?.loaded) markRead(state.roomId);
  });
}

async function boot() {
  wire();
  try {
    await enter();
  } catch (err) {
    showAuth();
    if (err.status !== 401) {
      $('authError').textContent = err.message;
      $('authError').hidden = false;
    }
  }
}

boot();
