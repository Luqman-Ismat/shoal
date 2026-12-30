// Shoal web client. No build step, no dependencies.
// User-written text is only ever placed in the page as text nodes, never as HTML.

const EMOJI = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '👀'];
const RANK = { member: 1, admin: 2, owner: 3 };
const GROUP_WINDOW_MS = 5 * 60 * 1000;

const state = {
  me: null,
  spaces: new Map(),   // spaceId -> { id, name, ownerId, role, rooms: [] }
  dms: new Map(),      // roomId -> { roomId, unread, user }
  members: new Map(),  // spaceId -> member[]
  messages: new Map(), // roomId -> store (see loadRoom)
  online: new Set(),   // user ids known to be online
  typing: new Map(),   // roomId -> Map(userId -> { name, timer })
  view: 'space',       // 'space' | 'dm'
  spaceId: null,
  roomId: null,
  editing: null,       // { id, draft }
  socket: null,
  connected: false,
  everConnected: false,
  retries: 0,
  reconnectTimer: null,
  lastTypingSent: 0,
};

// ------------------------------------------------------------------ helpers

const $ = (id) => document.getElementById(id);

/** Builds an element. Children that are strings become text nodes. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  appendAll(el, children);
  return el;
}

/** Appends children, flattening arrays and skipping null, undefined and false. */
function appendAll(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Replaces an element's content. Unlike replaceChildren, accepts arrays and false. */
function fill(el, ...children) {
  el.replaceChildren();
  appendAll(el, children);
}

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

function avatar(user, size = '') {
  const letter = Array.from(user.displayName.trim())[0] ?? '?';
  const el = h('span', { class: `avatar ${size}${state.online.has(user.id) ? ' online' : ''}`, 'aria-hidden': 'true' }, letter.toUpperCase());
  el.style.setProperty('--hue', String((user.id * 67) % 360));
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
    const room = space.rooms.find((item) => item.id === roomId);
    if (room) return room;
  }
  return null;
}

// --------------------------------------------------------------- formatting

const INLINE_RULES = [
  { pattern: /`([^`\n]+)`/, build: (m) => h('code', null, m[1]) },
  {
    pattern: /https?:\/\/[^\s<>]*[^\s<>.,;:!?)\]}'"]/,
    build: (m) => h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]),
  },
  { pattern: /\*\*([^*\n]+)\*\*/, build: (m) => h('strong', null, inline(m[1])) },
  { pattern: /\*([^*\s][^*\n]*)\*/, build: (m) => h('em', null, inline(m[1])) },
  { pattern: /~~([^~\n]+)~~/, build: (m) => h('s', null, inline(m[1])) },
];

/** Turns one run of text into nodes: code, links, bold, italic, strikethrough. */
function inline(text) {
  const nodes = [];
  let rest = text;
  while (rest) {
    let best = null;
    for (const rule of INLINE_RULES) {
      const match = rule.pattern.exec(rest);
      if (match && (!best || match.index < best.match.index)) best = { rule, match };
    }
    if (!best) break;
    if (best.match.index > 0) nodes.push(rest.slice(0, best.match.index));
    nodes.push(best.rule.build(best.match));
    rest = rest.slice(best.match.index + best.match[0].length);
  }
  if (rest) nodes.push(rest);
  return nodes;
}

/** Message text to nodes. Fenced ``` blocks become code blocks. */
function format(body) {
  const nodes = [];
  const parts = body.split(/```/);
  // An odd-numbered part is inside a fence, as long as the fence was closed.
  const isFenced = (index) => index % 2 === 1 && index < parts.length - 1;
  parts.forEach((part, index) => {
    if (isFenced(index)) {
      nodes.push(h('pre', null, h('code', null, part.replace(/^\n|\n$/g, ''))));
      return;
    }
    let text = index % 2 === 1 ? `\`\`\`${part}` : part;
    // The block already breaks the line, so drop the newline next to it.
    if (index > 0 && isFenced(index - 1)) text = text.replace(/^\n/, '');
    if (isFenced(index + 1)) text = text.replace(/\n$/, '');
    nodes.push(inline(text));
  });
  return nodes;
}

// -------------------------------------------------------------------- theme

function renderTheme() {
  const saved = store('shoal.theme');
  const mode = saved === 'light' || saved === 'dark' ? saved : 'auto';
  if (mode === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  const btn = $('themeBtn');
  btn.textContent = { auto: '◐', light: '☀', dark: '☾' }[mode];
  btn.title = `Theme: ${mode}`;
  btn.setAttribute('aria-label', `Theme: ${mode}. Click to change.`);
}

function cycleTheme() {
  const saved = store('shoal.theme');
  store('shoal.theme', saved === 'light' ? 'dark' : saved === 'dark' ? null : 'light');
  renderTheme();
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
  $('shell').hidden = true;
  $('auth').hidden = false;
  document.title = 'Shoal';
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
  state.me = null;
  clearTimeout(state.reconnectTimer);
  state.socket?.close();
  state.socket = null;
  state.connected = false;
  state.everConnected = false;
  for (const map of [state.spaces, state.dms, state.members, state.messages, state.typing]) map.clear();
  state.online.clear();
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
  state.spaces = new Map(data.spaces.map((space) => [space.id, space]));
  state.dms = new Map(data.dms.map((dm) => [dm.roomId, dm]));
  for (const dm of data.dms) {
    if (dm.user.online) state.online.add(dm.user.id);
    else state.online.delete(dm.user.id);
  }
}

async function enter() {
  applyMe(await api('GET', '/me'));
  $('auth').hidden = true;
  $('shell').hidden = false;
  renderTheme();
  route();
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
    for (const member of members) {
      if (member.online) state.online.add(member.id);
      else state.online.delete(member.id);
    }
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
  return { list: [], hasMore: false, loaded: false, loadingOlder: false, deleted: new Set(), edits: new Map(), reactions: new Map() };
}

function merge(target, incoming) {
  const byId = new Map(target.list.map((message) => [message.id, message]));
  for (const message of incoming) {
    if (target.deleted.has(message.id)) continue;
    const edit = target.edits.get(message.id);
    const newest = edit && (edit.editedAt ?? 0) > (message.editedAt ?? 0) ? edit : message;
    const current = byId.get(message.id);
    if (!current || (newest.editedAt ?? 0) >= (current.editedAt ?? 0)) byId.set(message.id, newest);
  }
  for (const [id, reactions] of target.reactions) {
    const message = byId.get(id);
    if (message) message.reactions = reactions;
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
  if (!room || (!force && room.unread === 0)) return;
  room.unread = 0;
  renderNav();
  if (last) api('POST', `/rooms/${roomId}/read`, { lastReadId: last.id }).catch(() => {});
}

// ------------------------------------------------------------------ routing

const lastRooms = (() => {
  try {
    return JSON.parse(store('shoal.lastRooms') ?? '{}') ?? {};
  } catch {
    return {};
  }
})();

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  if (parts[0] === 's') return { kind: 'space', spaceId: Number(parts[1]), roomId: parts[2] === 'r' ? Number(parts[3]) : null };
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

  let view = 'space';
  let spaceId = null;
  let roomId = null;

  if (target.kind === 'dm' || (target.kind === 'home' && state.spaces.size === 0 && state.dms.size > 0)) {
    view = 'dm';
    roomId = state.dms.has(target.roomId) ? target.roomId : null;
  } else {
    const space = (target.kind === 'space' && state.spaces.get(target.spaceId))
      || state.spaces.get(state.spaceId)
      || state.spaces.values().next().value;
    if (space) {
      spaceId = space.id;
      const room = space.rooms.find((item) => item.id === target.roomId)
        ?? space.rooms.find((item) => item.id === lastRooms[space.id])
        ?? space.rooms[0];
      roomId = room?.id ?? null;
    }
  }

  const canonical = view === 'dm'
    ? (roomId ? `#/dm/${roomId}` : '#/dm')
    : spaceId ? `#/s/${spaceId}${roomId ? `/r/${roomId}` : ''}` : '#/';
  if (location.hash !== canonical) history.replaceState(null, '', canonical);

  const changed = state.view !== view || state.spaceId !== spaceId || state.roomId !== roomId;
  state.view = view;
  state.spaceId = spaceId;
  state.roomId = roomId;
  if (changed) {
    state.editing = null;
    $('jumpBtn').hidden = true;
    $('shell').classList.remove('nav-open', 'members-open');
  }
  if (view === 'space' && roomId) {
    lastRooms[spaceId] = roomId;
    store('shoal.lastRooms', JSON.stringify(lastRooms));
  }

  renderAll({ bottom: changed });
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
}

function renderNav() {
  renderTabs();
  renderSidebar();
  const unread = [...state.dms.values()].reduce((sum, dm) => sum + dm.unread, 0)
    + [...state.spaces.values()].reduce((sum, space) => sum + space.rooms.reduce((n, room) => n + room.unread, 0), 0);
  document.title = unread > 0 ? `(${unread}) Shoal` : 'Shoal';
}

function renderUser() {
  fill($('userBtn'), avatar(state.me, 'small'), h('span', null, state.me.displayName));
}

function tab(label, href, active, unread) {
  return h('a', { class: `tab${active ? ' active' : ''}`, href, 'aria-current': active ? 'page' : null },
    h('span', null, label),
    unread > 0 && h('span', { class: 'badge', 'aria-label': `${unread} unread` }, unread > 99 ? '99+' : unread));
}

function renderTabs() {
  const dmUnread = [...state.dms.values()].reduce((sum, dm) => sum + dm.unread, 0);
  fill($('spaceTabs'), 
    tab('Messages', '#/dm', state.view === 'dm', dmUnread),
    ...[...state.spaces.values()].map((space) => tab(
      space.name,
      `#/s/${space.id}`,
      state.view === 'space' && state.spaceId === space.id,
      space.rooms.reduce((sum, room) => sum + room.unread, 0),
    )),
    h('button', { class: 'tab add', type: 'button', title: 'Create or join a space', 'aria-label': 'Create or join a space', onclick: openAddSpace }, '+'),
  );
}

function renderSidebar() {
  const side = $('sidebar');
  if (state.view === 'dm') {
    const dms = [...state.dms.values()];
    fill(side, 
      h('div', { class: 'side-head' }, h('h2', null, 'Messages')),
      h('div', { class: 'side-label' }, 'Direct messages'),
      dms.length === 0 && h('p', { class: 'side-hint' }, 'No conversations yet. Pick someone from a space\'s member list to message them.'),
      dms.map((dm) => h('a', {
        class: `room-link${dm.roomId === state.roomId ? ' active' : ''}${dm.unread ? ' unread' : ''}`,
        href: `#/dm/${dm.roomId}`,
      },
        avatar(dm.user, 'small'),
        h('span', { class: 'name' }, dm.user.displayName),
        dm.unread > 0 && h('span', { class: 'badge' }, dm.unread > 99 ? '99+' : dm.unread))),
    );
    return;
  }

  const space = activeSpace();
  if (!space) {
    fill(side, 
      h('div', { class: 'side-head' }, h('h2', null, 'Welcome')),
      h('p', { class: 'side-hint' }, 'You are not in any spaces yet.'),
      h('button', { class: 'btn primary', type: 'button', onclick: openAddSpace }, 'Create or join a space'),
    );
    return;
  }

  const admin = RANK[space.role] >= RANK.admin;
  fill(side, 
    h('div', { class: 'side-head' },
      h('h2', { title: space.name }, space.name),
      h('button', { class: 'icon-btn', type: 'button', title: 'Space settings', 'aria-label': 'Space settings', onclick: () => openSpaceSettings(space) }, '⚙')),
    h('div', { class: 'side-label' },
      'Rooms',
      admin && h('button', { class: 'icon-btn', type: 'button', title: 'New room', 'aria-label': 'New room', onclick: () => openRoomDialog(space) }, '+')),
    space.rooms.map((room) => h('a', {
      class: `room-link${room.id === state.roomId ? ' active' : ''}${room.unread ? ' unread' : ''}`,
      href: `#/s/${space.id}/r/${room.id}`,
    },
      h('span', { class: 'glyph', 'aria-hidden': 'true' }, '≈'),
      h('span', { class: 'name' }, room.name),
      room.unread > 0 && h('span', { class: 'badge' }, room.unread > 99 ? '99+' : room.unread),
      admin && h('button', {
        class: 'icon-btn', type: 'button', title: 'Edit room', 'aria-label': `Edit room ${room.name}`,
        onclick: (event) => { event.preventDefault(); openRoomDialog(space, room); },
      }, '✎'))),
  );
}

function renderHead() {
  const head = $('roomHead');
  const input = $('composerInput');
  const composer = $('composer');
  const dm = state.view === 'dm' ? state.dms.get(state.roomId) : null;
  const room = state.view === 'space' ? activeSpace()?.rooms.find((item) => item.id === state.roomId) : null;

  composer.hidden = !dm && !room;
  if (dm) {
    fill(head, 
      avatar(dm.user, 'small'),
      h('h2', null, dm.user.displayName),
      h('span', { class: 'topic' }, `@${dm.user.username} · ${state.online.has(dm.user.id) ? 'online' : 'offline'}`),
    );
    input.placeholder = `Message ${dm.user.displayName}`;
  } else if (room) {
    fill(head, 
      h('h2', null, `≈ ${room.name}`),
      h('span', { class: 'topic', title: room.topic }, room.topic),
      h('button', {
        class: 'icon-btn mid-only', type: 'button', 'aria-label': 'Show members', title: 'Members',
        onclick: () => $('shell').classList.toggle('members-open'),
      }, '☷'),
    );
    input.placeholder = `Message ≈ ${room.name}`;
  } else {
    fill(head, h('h2', null, state.view === 'dm' ? 'Messages' : 'Shoal'));
  }
}

function renderMembers() {
  const panel = $('members');
  const space = activeSpace();
  panel.hidden = !space;
  if (!space) return;
  const members = state.members.get(space.id);
  if (!members) {
    fill(panel, h('div', { class: 'side-label' }, 'Members'), h('p', { class: 'side-hint' }, 'Loading…'));
    return;
  }
  const row = (member, online) => h('button', {
    class: `member${online ? '' : ' offline'}`, type: 'button', onclick: () => openMember(space, member),
  },
    avatar(member, 'small'),
    h('span', { class: 'name' }, member.displayName),
    member.role !== 'member' && h('span', { class: 'role-tag' }, member.role));
  const online = members.filter((member) => state.online.has(member.id));
  const offline = members.filter((member) => !state.online.has(member.id));
  fill(panel, 
    h('div', { class: 'side-label' }, `Online — ${online.length}`),
    online.map((member) => row(member, true)),
    offline.length > 0 && h('div', { class: 'side-label' }, `Offline — ${offline.length}`),
    offline.map((member) => row(member, false)),
  );
}

const atBottom = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 48;

function renderMessages({ bottom = false, keepOffset = false } = {}) {
  const box = $('messages');
  const roomId = state.roomId;
  const previous = { height: box.scrollHeight, top: box.scrollTop, bottom: atBottom(box) };
  const editorFocused = document.activeElement?.closest?.('.msg-edit') !== undefined && document.activeElement?.closest?.('.msg-edit') !== null;

  const nodes = [];
  const target = state.messages.get(roomId);
  const dm = state.view === 'dm' ? state.dms.get(roomId) : null;
  const room = state.view === 'space' ? activeSpace()?.rooms.find((item) => item.id === roomId) : null;

  if (!roomId) {
    nodes.push(state.view === 'dm'
      ? h('div', { class: 'empty' }, h('h3', null, 'Your direct messages'), h('p', null, 'Choose a conversation on the left.'))
      : h('div', { class: 'empty' },
        h('h3', null, 'Welcome to Shoal'),
        h('p', null, 'Create a space for your people, or join one with an invite link.'),
        h('button', { class: 'btn primary', type: 'button', onclick: openAddSpace }, 'Create or join a space')));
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
      nodes.push(h('div', { class: 'intro' },
        h('h3', null, dm ? dm.user.displayName : `≈ ${room?.name ?? ''}`),
        h('p', null, dm ? `This is the start of your conversation with ${dm.user.displayName}.` : 'This is the start of the room.')));
    }
    let before = null;
    for (const message of target.list) {
      const newDay = !before || dayKey(before.createdAt) !== dayKey(message.createdAt);
      if (newDay) nodes.push(h('div', { class: 'day', role: 'separator' }, dayLabel(message.createdAt)));
      const grouped = !newDay && before.author.id === message.author.id && message.createdAt - before.createdAt < GROUP_WINDOW_MS;
      nodes.push(messageNode(message, grouped));
      before = message;
    }
  }

  fill(box, nodes);
  if (bottom || (previous.bottom && !keepOffset)) box.scrollTop = box.scrollHeight;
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

function messageNode(message, grouped) {
  const mine = message.author.id === state.me.id;
  const space = activeSpace();
  const canDelete = mine || (space && RANK[space.role] >= RANK.admin);
  const time = timeFormat.format(message.createdAt);
  const editing = state.editing?.id === message.id;

  const body = editing
    ? editorNode(message)
    : h('div', { class: 'msg-body' }, format(message.body), message.editedAt && h('span', { class: 'edited' }, '(edited)'));

  const reactions = message.reactions.length > 0 && h('div', { class: 'reactions' },
    message.reactions.map((reaction) => {
      const reacted = reaction.userIds.includes(state.me.id);
      return h('button', {
        class: `reaction${reacted ? ' mine' : ''}`,
        type: 'button',
        'aria-pressed': String(reacted),
        'aria-label': `${reaction.emoji} ${reaction.userIds.length}, ${reacted ? 'remove your reaction' : 'add your reaction'}`,
        onclick: () => react(message, reaction.emoji, !reacted),
      }, reaction.emoji, h('span', null, reaction.userIds.length));
    }));

  const picker = h('div', { class: 'picker', hidden: true },
    EMOJI.map((emoji) => h('button', {
      class: 'icon-btn', type: 'button', 'aria-label': `React with ${emoji}`,
      onclick: () => {
        const reacted = message.reactions.some((reaction) => reaction.emoji === emoji && reaction.userIds.includes(state.me.id));
        react(message, emoji, !reacted);
      },
    }, emoji)));
  const actions = h('div', { class: 'msg-actions' },
    picker,
    h('button', {
      class: 'icon-btn', type: 'button', title: 'Add reaction', 'aria-label': 'Add reaction',
      onclick: () => {
        picker.hidden = !picker.hidden;
        actions.classList.toggle('open', !picker.hidden);
      },
    }, '☺'),
    mine && h('button', { class: 'icon-btn', type: 'button', title: 'Edit', 'aria-label': 'Edit message', onclick: () => startEdit(message) }, '✎'),
    canDelete && h('button', { class: 'icon-btn', type: 'button', title: 'Delete', 'aria-label': 'Delete message', onclick: () => deleteMessage(message) }, '🗑'));

  return h('article', { class: `msg${grouped ? ' grouped' : ''}`, dataset: { id: message.id } },
    grouped ? h('span', { class: 'stamp' }, time.replace(/\s?[AP]M$/i, '')) : avatar(message.author),
    h('div', null,
      !grouped && h('div', { class: 'msg-head' },
        h('span', { class: 'who' }, message.author.displayName),
        h('time', { datetime: new Date(message.createdAt).toISOString() }, time)),
      body,
      reactions),
    !editing && actions);
}

function editorNode(message) {
  const input = h('textarea', {
    rows: '2', maxlength: '4000', 'aria-label': 'Edit message', value: state.editing.draft,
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
  if (!body || !roomId) return;
  input.value = '';
  resizeComposer();
  try {
    const { message } = await api('POST', `/rooms/${roomId}/messages`, { body });
    addMessage(message);
  } catch (err) {
    toast(err.message);
    if (state.roomId === roomId && !input.value) {
      input.value = body;
      resizeComposer();
    }
  }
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
  if (!body) return deleteMessage(message);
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

function clearTyping(roomId, userId) {
  const room = state.typing.get(roomId);
  const entry = room?.get(userId);
  if (!entry) return;
  clearTimeout(entry.timer);
  room.delete(userId);
  if (state.roomId === roomId) renderTyping();
}

// ------------------------------------------------------------------ dialogs

function openDialog(title, build) {
  const dialog = $('dialog');
  const body = h('div', { class: 'dialog-body' });
  const close = () => { if (dialog.open) dialog.close(); };
  fill(dialog, 
    h('div', { class: 'dialog-head' },
      h('h2', null, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: close }, '✕')),
    body,
  );
  build(body, close);
  if (!dialog.open) dialog.showModal();
  return close;
}

/** Resolves true when the action is confirmed, false when the dialog is dismissed. */
function confirmDialog(title, text, actionLabel) {
  return new Promise((resolve) => {
    const dialog = $('dialog');
    let answer = false;
    const close = openDialog(title, (body, done) => {
      body.append(
        h('p', null, text),
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', onclick: done }, 'Cancel'),
          h('button', { class: 'btn danger', type: 'button', onclick: () => { answer = true; done(); } }, actionLabel)),
      );
    });
    dialog.addEventListener('close', () => resolve(answer), { once: true });
    void close;
  });
}

/** A small form inside a dialog. onSubmit gets the field values; throwing shows the error. */
function formNode(fields, submitLabel, onSubmit) {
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
      inputs[field.name] = h('input', {
        maxlength: field.max, placeholder: field.placeholder, value: field.value ?? '',
        autocomplete: 'off', spellcheck: 'false',
      });
      return h('label', null, field.label, inputs[field.name]);
    }),
    error,
    h('div', { class: 'row end' }, submit));
  queueMicrotask(() => Object.values(inputs)[0]?.focus());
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
      }),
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

function openSpaceSettings(space) {
  openDialog(space.name, (body, close) => {
    const admin = RANK[space.role] >= RANK.admin;
    const linkInput = h('input', { readonly: true, 'aria-label': 'Invite link', placeholder: 'No link yet' });
    const copy = h('button', {
      class: 'btn', type: 'button', disabled: true,
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(linkInput.value);
          toast('Invite link copied.');
        } catch {
          linkInput.select();
          toast('Press Ctrl/Cmd+C to copy.');
        }
      },
    }, 'Copy');

    if (admin) {
      body.append(
        formNode([{ name: 'name', label: 'Space name', max: 50, value: space.name }], 'Rename', async ({ name }) => {
          await api('PATCH', `/spaces/${space.id}`, { name });
          close();
        }),
        h('hr'),
      );
    }
    body.append(
      h('h3', null, 'Invite people'),
      h('p', { class: 'muted' }, 'Anyone with the link can join. Links last 7 days.'),
      h('div', { class: 'row' }, linkInput, copy),
      h('div', { class: 'row end' },
        h('button', {
          class: 'btn primary', type: 'button',
          onclick: async () => {
            try {
              const { invite } = await api('POST', `/spaces/${space.id}/invites`);
              linkInput.value = `${location.origin}/#/invite/${invite.code}`;
              copy.disabled = false;
              linkInput.select();
            } catch (err) {
              toast(err.message);
            }
          },
        }, 'Create invite link')),
      h('hr'),
      space.role === 'owner'
        ? h('button', {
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
        }, 'Delete space')
        : h('button', {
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
    );
  });
}

function openRoomDialog(space, room = null) {
  openDialog(room ? `Edit ≈ ${room.name}` : 'New room', (body, close) => {
    body.append(formNode([
      { name: 'name', label: 'Name', max: 32, value: room?.name, placeholder: 'field-notes' },
      { name: 'topic', label: 'Topic (optional)', max: 200, value: room?.topic, placeholder: 'What this room is for' },
    ], room ? 'Save' : 'Create room', async ({ name, topic }) => {
      if (room) {
        await api('PATCH', `/rooms/${room.id}`, { name, topic });
        close();
      } else {
        const { room: created } = await api('POST', `/spaces/${space.id}/rooms`, { name, topic });
        upsertRoom(created);
        close();
        navigate(`#/s/${space.id}/r/${created.id}`);
      }
    }));
    if (room && space.rooms.length > 1) {
      body.append(h('hr'), h('button', {
        class: 'btn danger', type: 'button',
        onclick: async () => {
          if (!(await confirmDialog(`Delete ≈ ${room.name}?`, 'The room and all of its messages will be gone for good.', 'Delete room'))) return;
          try {
            await api('DELETE', `/rooms/${room.id}`);
            removeRoom(space.id, room.id);
          } catch (err) {
            toast(err.message);
          }
        },
      }, 'Delete room'));
    }
  });
}

function openMember(space, member) {
  openDialog('Member', (body, close) => {
    const me = member.id === state.me.id;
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
    const setRole = (role) => api('PATCH', `/spaces/${space.id}/members/${member.id}`, { role }).then(close);

    body.append(h('div', { class: 'profile' },
      avatar(member, 'large'),
      h('div', null,
        h('h3', null, member.displayName),
        h('p', { class: 'muted' }, `@${member.username} · ${member.role}${state.online.has(member.id) ? ' · online' : ''}`))));

    if (me) {
      body.append(h('p', { class: 'muted' }, 'This is you.'));
      return;
    }
    body.append(act('Send a message', async () => {
      const { dm } = await api('POST', '/dms', { userId: member.id });
      addDm(dm);
      close();
      navigate(`#/dm/${dm.roomId}`);
    }));
    if (space.role === 'owner') {
      body.append(
        member.role === 'admin' ? act('Remove admin role', () => setRole('member')) : act('Make admin', () => setRole('admin')),
        act('Transfer ownership', async () => {
          if (await confirmDialog('Transfer ownership', `${member.displayName} will own ${space.name}. You will stay on as an admin.`, 'Transfer')) {
            await api('PATCH', `/spaces/${space.id}/members/${member.id}`, { role: 'owner' });
          }
        }, true),
      );
    }
    if (RANK[space.role] >= RANK.admin && RANK[space.role] > RANK[member.role]) {
      body.append(act('Remove from space', async () => {
        if (await confirmDialog('Remove member', `${member.displayName} will be removed from ${space.name}.`, 'Remove')) {
          await api('DELETE', `/spaces/${space.id}/members/${member.id}`);
        }
      }, true));
    }
  });
}

function openProfile() {
  openDialog('Your profile', (body, close) => {
    body.append(
      h('div', { class: 'profile' },
        avatar(state.me, 'large'),
        h('div', null, h('h3', null, state.me.displayName), h('p', { class: 'muted' }, `@${state.me.username}`))),
      formNode([{ name: 'displayName', label: 'Display name', max: 32, value: state.me.displayName }], 'Save', async ({ displayName }) => {
        const { user } = await api('PATCH', '/me', { displayName });
        applyUser(user);
        close();
      }),
      h('hr'),
      h('button', { class: 'btn', type: 'button', onclick: signOut }, 'Sign out'),
    );
  });
}

// ------------------------------------------------------- local state changes

function upsertRoom(room) {
  const space = state.spaces.get(room.spaceId);
  if (!space) return;
  const current = space.rooms.find((item) => item.id === room.id);
  if (current) Object.assign(current, { name: room.name, topic: room.topic, position: room.position });
  else space.rooms.push({ ...room, unread: room.unread ?? 0 });
  space.rooms.sort((a, b) => a.position - b.position || a.id - b.id);
}

function removeRoom(spaceId, roomId) {
  const space = state.spaces.get(spaceId);
  if (!space) return;
  space.rooms = space.rooms.filter((room) => room.id !== roomId);
  state.messages.delete(roomId);
  state.typing.delete(roomId);
  if ($('dialog').open) $('dialog').close();
  route();
}

function removeSpace(spaceId) {
  const space = state.spaces.get(spaceId);
  if (!space) return;
  for (const room of space.rooms) {
    state.messages.delete(room.id);
    state.typing.delete(room.id);
  }
  state.spaces.delete(spaceId);
  state.members.delete(spaceId);
  if (state.spaceId === spaceId && $('dialog').open) $('dialog').close();
  route();
}

function addDm(dm) {
  if (!state.dms.has(dm.roomId)) state.dms.set(dm.roomId, dm);
  if (dm.user.online) state.online.add(dm.user.id);
}

/** Applies a changed display name everywhere it is shown. */
function applyUser(user) {
  if (state.me.id === user.id) state.me = { ...state.me, ...user };
  for (const members of state.members.values()) {
    for (const member of members) if (member.id === user.id) member.displayName = user.displayName;
  }
  for (const dm of state.dms.values()) if (dm.user.id === user.id) dm.user.displayName = user.displayName;
  for (const target of state.messages.values()) {
    for (const message of target.list) if (message.author.id === user.id) message.author.displayName = user.displayName;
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
  switch (event.type) {
    case 'hello': {
      state.connected = true;
      state.retries = 0;
      $('banner').hidden = true;
      resync({ messages: state.everConnected });
      state.everConnected = true;
      break;
    }
    case 'message.new': {
      const { message } = event;
      const room = findRoom(message.roomId);
      if (!room) break;
      clearTyping(message.roomId, message.author.id);
      addMessage(message);
      if (message.author.id === state.me.id) break;
      const visible = state.roomId === message.roomId && document.hasFocus() && state.messages.get(message.roomId)?.loaded;
      if (visible) {
        markRead(message.roomId, true);
      } else {
        room.unread += 1;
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
    case 'room.new':
    case 'room.update':
      upsertRoom(event.room);
      renderNav();
      renderHead();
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
      if (event.member.online) state.online.add(event.member.id);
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
    case 'member.update': {
      const space = state.spaces.get(event.spaceId);
      if (!space) break;
      if (event.member.id === state.me.id) space.role = event.member.role;
      const current = state.members.get(event.spaceId)?.find((member) => member.id === event.member.id);
      if (current) current.role = event.member.role;
      if (state.spaceId === event.spaceId) renderAll();
      break;
    }
    case 'presence':
      if (event.online) state.online.add(event.userId);
      else state.online.delete(event.userId);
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

function wire() {
  $('authForm').addEventListener('submit', submitAuth);
  $('authSwitch').addEventListener('click', () => {
    registering = !registering;
    renderAuthMode();
  });
  $('themeBtn').addEventListener('click', cycleTheme);
  $('userBtn').addEventListener('click', openProfile);
  $('menuBtn').addEventListener('click', () => $('shell').classList.toggle('nav-open'));
  $('scrim').addEventListener('click', () => $('shell').classList.remove('nav-open', 'members-open'));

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
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('input', () => {
    resizeComposer();
    const now = Date.now();
    if (input.value.trim() && state.roomId && state.connected && now - state.lastTypingSent > 3000) {
      state.lastTypingSent = now;
      state.socket.send(JSON.stringify({ type: 'typing', roomId: state.roomId }));
    }
  });

  const box = $('messages');
  box.addEventListener('scroll', () => {
    if (atBottom(box)) $('jumpBtn').hidden = true;
    if (box.scrollTop < 120 && state.roomId) loadOlder(state.roomId);
  });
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
  renderTheme();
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
