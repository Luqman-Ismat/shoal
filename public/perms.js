// What a member may do, as bits. This file is used by the web client and by the
// server (server/access.js imports it), so both always agree on the answer.

export const P = {
  VIEW: 1 << 0,
  SEND: 1 << 1,
  REACT: 1 << 2,
  ATTACH: 1 << 3,
  THREADS: 1 << 4,
  INVITE: 1 << 5,
  MENTION_ALL: 1 << 6,
  PIN: 1 << 7,
  MANAGE_MESSAGES: 1 << 8,
  TIMEOUT: 1 << 9,
  KICK: 1 << 10,
  BAN: 1 << 11,
  MANAGE_ROOMS: 1 << 12,
  MANAGE_ROLES: 1 << 13,
  MANAGE_SPACE: 1 << 14,
  ADMIN: 1 << 15,
  MANAGE_EMOJI: 1 << 16,
  CONNECT: 1 << 17,
  VIDEO: 1 << 18,
  VOICE_MODERATE: 1 << 19,
  COMMANDS: 1 << 20,
  COMMANDS_READ: 1 << 21,
};

export const ALL = (1 << 22) - 1;

/** What everyone in a new space may do. */
export const DEFAULT_EVERYONE = P.VIEW | P.SEND | P.REACT | P.ATTACH | P.THREADS | P.INVITE | P.CONNECT | P.VIDEO | P.COMMANDS | P.COMMANDS_READ;

/** The permissions one room may grant or take away. The rest belong to the whole space. */
export const ROOM_BITS = P.VIEW | P.SEND | P.REACT | P.ATTACH | P.THREADS | P.MENTION_ALL | P.PIN | P.MANAGE_MESSAGES | P.CONNECT | P.VIDEO | P.COMMANDS | P.COMMANDS_READ;

/** What both people in a direct conversation may do. */
export const DM_PERMS = P.VIEW | P.SEND | P.REACT | P.ATTACH | P.PIN | P.CONNECT | P.VIDEO;

/** In the order they are shown. `room: true` marks the ones a single room can override. */
export const PERMISSIONS = [
  { bit: P.VIEW, key: 'view', label: 'See rooms', hint: 'Read rooms and their history.', room: true },
  { bit: P.SEND, key: 'send', label: 'Send messages', hint: 'Post in rooms and threads.', room: true },
  { bit: P.REACT, key: 'react', label: 'Add reactions', hint: 'React to messages with emoji.', room: true },
  { bit: P.ATTACH, key: 'attach', label: 'Attach files', hint: 'Send pictures, video, audio and other files.', room: true },
  { bit: P.THREADS, key: 'threads', label: 'Start threads', hint: 'Open a side conversation on a message.', room: true },
  { bit: P.CONNECT, key: 'connect', label: 'Join voice', hint: 'Join voice in a room, talk and listen. Take it away in one room to make that room text only.', room: true },
  { bit: P.VIDEO, key: 'video', label: 'Share camera and screen', hint: 'Turn on a camera or share a screen in a call.', room: true },
  { bit: P.COMMANDS, key: 'commands', label: 'Use commands', hint: 'Run the commands of the servers this space has connected.', room: true },
  { bit: P.COMMANDS_READ, key: 'commandsRead', label: 'Let commands read the room', hint: 'Run the commands that are sent the recent messages of the room. Which commands those are is set where the server is connected.', room: true },
  { bit: P.INVITE, key: 'invite', label: 'Invite people', hint: 'Make invite links.' },
  { bit: P.MENTION_ALL, key: 'mentionAll', label: 'Call on everyone', hint: 'Use @everyone and @here.', room: true },
  { bit: P.PIN, key: 'pin', label: 'Pin messages', hint: 'Pin and unpin messages.', room: true },
  { bit: P.MANAGE_MESSAGES, key: 'manageMessages', label: 'Manage messages', hint: 'Delete other people\'s messages, close and delete threads, and post through slow mode.', room: true },
  { bit: P.TIMEOUT, key: 'timeout', label: 'Time people out', hint: 'Stop a member posting for a while.' },
  { bit: P.VOICE_MODERATE, key: 'voiceModerate', label: 'Moderate voice', hint: 'Silence people in a call and take them out of it.' },
  { bit: P.KICK, key: 'kick', label: 'Remove people', hint: 'Remove a member. They can come back with an invite.' },
  { bit: P.BAN, key: 'ban', label: 'Ban people', hint: 'Remove someone and stop them coming back.' },
  { bit: P.MANAGE_ROOMS, key: 'manageRooms', label: 'Manage rooms', hint: 'Create, edit, arrange and delete rooms and categories.' },
  { bit: P.MANAGE_EMOJI, key: 'manageEmoji', label: 'Manage emoji', hint: 'Add, rename and remove the custom emoji of this space.' },
  { bit: P.MANAGE_ROLES, key: 'manageRoles', label: 'Manage roles', hint: 'Create and edit roles below their own, give them to people, and set room permissions.' },
  { bit: P.MANAGE_SPACE, key: 'manageSpace', label: 'Manage the space', hint: 'Rename the space, see and revoke invites, read the audit log, connect servers for commands, say what commands may read, set timers.' },
  { bit: P.ADMIN, key: 'admin', label: 'Administrator', hint: 'Everything, in every room. Room permissions cannot take it away.' },
];

export const has = (perms, bit) => (perms & bit) === bit;

/**
 * What a member may do across a space.
 * member: { role: 'owner' | 'admin' | 'member', roles: [roleId] }
 * space:  { everyone: bits, roles: [{ id, permissions, position }] }
 */
export function spacePerms(member, space) {
  if (member.role === 'owner' || member.role === 'admin') return ALL;
  let perms = space.everyone;
  for (const role of space.roles) {
    if (member.roles.includes(role.id)) perms |= role.permissions;
  }
  return has(perms, P.ADMIN) ? ALL : perms;
}

/**
 * What a member may do in one room. overrides: [{ roleId, allow, deny }], where
 * roleId 0 stands for everyone. Everyone's override applies first, then the
 * member's roles together: among roles, an allow wins over a deny.
 * Someone who cannot see a room can do nothing in it.
 */
export function roomPerms(member, space, overrides = []) {
  let perms = spacePerms(member, space);
  if (perms === ALL) return ALL;
  const everyone = overrides.find((entry) => entry.roleId === 0);
  if (everyone) perms = (perms & ~everyone.deny) | everyone.allow;
  let allow = 0;
  let deny = 0;
  for (const entry of overrides) {
    if (entry.roleId !== 0 && member.roles.includes(entry.roleId)) {
      allow |= entry.allow;
      deny |= entry.deny;
    }
  }
  perms = (perms & ~deny) | allow;
  return has(perms, P.VIEW) ? perms : 0;
}

/** Standing in a space. You can only act on people and roles that stand below you. */
export function rank(member, space) {
  if (member.role === 'owner') return 1e9;
  if (member.role === 'admin') return 1e8;
  let top = 0;
  for (const role of space.roles) {
    if (role.position > top && member.roles.includes(role.id)) top = role.position;
  }
  return top;
}
