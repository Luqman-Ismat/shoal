import { DatabaseSync } from 'node:sqlite';

// Version 1 of the schema. Later changes are in MIGRATIONS below.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  pass_hash     TEXT NOT NULL,
  pass_salt     TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS spaces (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  owner_id    INTEGER NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  space_id   INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);

CREATE TABLE IF NOT EXISTS invites (
  code        TEXT PRIMARY KEY,
  space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  uses        INTEGER NOT NULL DEFAULT 0
);

-- A room with a NULL space_id is a direct-message room; its people are in dm_members.
CREATE TABLE IF NOT EXISTS rooms (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id    INTEGER REFERENCES spaces(id) ON DELETE CASCADE,
  name        TEXT NOT NULL DEFAULT '',
  topic       TEXT NOT NULL DEFAULT '',
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rooms_space ON rooms(space_id);

CREATE TABLE IF NOT EXISTS dm_members (
  room_id  INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS dm_members_user ON dm_members(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id     INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  author_id   INTEGER NOT NULL REFERENCES users(id),
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  edited_at   INTEGER
);
CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, id);

CREATE TABLE IF NOT EXISTS reactions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS read_state (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id       INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  last_read_id  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, room_id)
);
`;

// Each entry takes the database from one version to the next. SCHEMA above is
// version 1; never edit a migration that has shipped, add a new one.
const MIGRATIONS = [
  // 2: profiles, files, replies, pins, mentions, slow mode, moderation
  `
ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN pronouns TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN accent TEXT;
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'online';
ALTER TABLE users ADD COLUMN status_text TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN status_emoji TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN avatar TEXT;
ALTER TABLE users ADD COLUMN banner TEXT;
ALTER TABLE users ADD COLUMN look TEXT NOT NULL DEFAULT '';

ALTER TABLE rooms ADD COLUMN slow_seconds INTEGER NOT NULL DEFAULT 0;

ALTER TABLE messages ADD COLUMN reply_to INTEGER REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN pinned_at INTEGER;
ALTER TABLE messages ADD COLUMN mentions_all INTEGER NOT NULL DEFAULT 0;
CREATE INDEX messages_pinned ON messages(room_id, pinned_at) WHERE pinned_at IS NOT NULL;

ALTER TABLE members ADD COLUMN muted_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE invites ADD COLUMN max_uses INTEGER NOT NULL DEFAULT 0;

CREATE TABLE mentions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX mentions_user ON mentions(user_id);

CREATE TABLE bans (
  space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_by   INTEGER NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE audit_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id        INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  actor_id        INTEGER NOT NULL,
  action          TEXT NOT NULL,
  target_user_id  INTEGER,
  detail          TEXT NOT NULL DEFAULT '{}',
  created_at      INTEGER NOT NULL
);
CREATE INDEX audit_space ON audit_log(space_id, id);

-- An uploaded file. It belongs to a message once it is attached to one.
CREATE TABLE files (
  token       TEXT PRIMARY KEY,
  owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'file')),
  size        INTEGER NOT NULL,
  width       INTEGER,
  height      INTEGER,
  message_id  INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX files_message ON files(message_id);
`,
  // 3: custom roles and permissions, categories, threads, notification levels, favourites
  `
-- What everyone in the space may do. 63 = see, send, react, attach, start threads, invite.
ALTER TABLE spaces ADD COLUMN everyone_perms INTEGER NOT NULL DEFAULT 63;

-- A higher position stands above a lower one.
CREATE TABLE roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT,
  perms       INTEGER NOT NULL DEFAULT 0,
  position    INTEGER NOT NULL,
  hoist       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX roles_space ON roles(space_id, position);

CREATE TABLE member_roles (
  space_id  INTEGER NOT NULL,
  user_id   INTEGER NOT NULL,
  role_id   INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (space_id, user_id, role_id),
  FOREIGN KEY (space_id, user_id) REFERENCES members(space_id, user_id) ON DELETE CASCADE
);
CREATE INDEX member_roles_role ON member_roles(role_id);

-- What one room grants or takes away. role_id 0 stands for everyone.
CREATE TABLE room_overrides (
  room_id  INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  role_id  INTEGER NOT NULL DEFAULT 0,
  allow    INTEGER NOT NULL DEFAULT 0,
  deny     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, role_id)
);

CREATE TABLE categories (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id  INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  position  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX categories_space ON categories(space_id, position);
ALTER TABLE rooms ADD COLUMN category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;

-- A thread is a room that hangs off a message in another room.
ALTER TABLE rooms ADD COLUMN parent_id INTEGER REFERENCES rooms(id) ON DELETE CASCADE;
ALTER TABLE rooms ADD COLUMN root_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE rooms ADD COLUMN created_by INTEGER;
ALTER TABLE rooms ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX rooms_thread_root ON rooms(root_message_id) WHERE root_message_id IS NOT NULL;
CREATE INDEX rooms_parent ON rooms(parent_id) WHERE parent_id IS NOT NULL;

-- People hear about a thread only once they follow it.
CREATE TABLE thread_follows (
  room_id  INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX thread_follows_user ON thread_follows(user_id);

-- How loudly a space or a room may call for someone's attention.
CREATE TABLE notify (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL CHECK (scope IN ('space', 'room')),
  target_id  INTEGER NOT NULL,
  level      TEXT NOT NULL CHECK (level IN ('all', 'mentions', 'none')),
  PRIMARY KEY (user_id, scope, target_id)
);

CREATE TABLE favourites (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id     INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, room_id)
);

CREATE INDEX messages_author ON messages(author_id, id);
`,
  // 4: custom emoji, polls, link previews
  `
-- A custom emoji is a small picture with a name. It belongs to a space.
CREATE TABLE emoji (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  file        TEXT NOT NULL,
  created_by  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX emoji_name ON emoji(space_id, name);
CREATE INDEX emoji_file ON emoji(file);

-- Which custom emoji a message shows, under the name the message wrote it with.
CREATE TABLE message_emoji (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  emoji_id    INTEGER NOT NULL REFERENCES emoji(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, name)
);
CREATE INDEX message_emoji_emoji ON message_emoji(emoji_id);

-- A poll rides on a message.
CREATE TABLE polls (
  message_id  INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  question    TEXT NOT NULL,
  multiple    INTEGER NOT NULL DEFAULT 0,
  closes_at   INTEGER,
  closed_at   INTEGER
);
CREATE TABLE poll_options (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id  INTEGER NOT NULL REFERENCES polls(message_id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  label       TEXT NOT NULL
);
CREATE INDEX poll_options_message ON poll_options(message_id, position);
CREATE TABLE poll_votes (
  option_id   INTEGER NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (option_id, user_id)
);
CREATE INDEX poll_votes_user ON poll_votes(user_id);

-- What a link in a message points at: read once by the server, then kept.
CREATE TABLE previews (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id   INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  url          TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  site         TEXT NOT NULL DEFAULT '',
  image        TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX previews_message ON previews(message_id);
CREATE INDEX previews_image ON previews(image) WHERE image IS NOT NULL;
ALTER TABLE messages ADD COLUMN no_previews INTEGER NOT NULL DEFAULT 0;
`,
  // 5: voice rooms. A room is for text, or for voice with its own text chat.
  `
ALTER TABLE rooms ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
-- Everyone who could already take part may join voice and share a camera or screen (131072 + 262144).
UPDATE spaces SET everyone_perms = everyone_perms | 393216 WHERE everyone_perms & 2;
`,
  // 6: topics. A thread can have one of its messages marked as the answer.
  `
ALTER TABLE rooms ADD COLUMN answer_id INTEGER;
`,
  // 7: commands. A space connects MCP servers, and their tools are run from its rooms.
  // A message that carries a command's answer says so in "via".
  `
CREATE TABLE connections (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  secret      TEXT NOT NULL DEFAULT '',
  enabled     INTEGER NOT NULL DEFAULT 1,
  era         TEXT NOT NULL DEFAULT '',
  roles       TEXT NOT NULL DEFAULT '[]',
  tools       TEXT NOT NULL DEFAULT '[]',
  off         TEXT NOT NULL DEFAULT '[]',
  checked_at  INTEGER NOT NULL DEFAULT 0,
  created_by  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX connections_space ON connections(space_id);
ALTER TABLE messages ADD COLUMN via TEXT;
-- Everyone who could already take part may use commands (1048576).
UPDATE spaces SET everyone_perms = everyone_perms | 1048576 WHERE everyone_perms & 2;
`,
  // 8: what a command is sent besides what is typed ("fills"), and timers that run a command and post its answer.
  `
ALTER TABLE connections ADD COLUMN fills TEXT NOT NULL DEFAULT '{}';
CREATE TABLE timers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id       INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  connection_id  INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  room_id        INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  owner_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool           TEXT NOT NULL,
  args           TEXT NOT NULL DEFAULT '{}',
  every_s        INTEGER NOT NULL,
  next_at        INTEGER NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  only_changes   INTEGER NOT NULL DEFAULT 0,
  last_hash      TEXT NOT NULL DEFAULT '',
  last_at        INTEGER NOT NULL DEFAULT 0,
  fails          INTEGER NOT NULL DEFAULT 0,
  note           TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL
);
CREATE INDEX timers_space ON timers(space_id);
CREATE INDEX timers_due ON timers(enabled, next_at);
-- Everyone who may use commands may run the ones a manager lets read the room (2097152).
UPDATE spaces SET everyone_perms = everyone_perms | 2097152 WHERE everyone_perms & 1048576;
`,
  // 9: the command servers that are built in (the music player) are on in every space, unless a space switches one off.
  `
CREATE TABLE builtins_off (
  space_id  INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  PRIMARY KEY (space_id, name)
) WITHOUT ROWID;
`,
];

/**
 * Opens (and if needed creates) the database. Everything is synchronous:
 * node:sqlite runs in-process, which keeps transactions trivially correct.
 */
export function openDb(file) {
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA busy_timeout = 5000');
  if (file !== ':memory:') raw.exec('PRAGMA journal_mode = WAL');
  raw.exec(SCHEMA);
  const version = Math.max(1, raw.prepare('PRAGMA user_version').get().user_version);
  for (let next = version; next <= MIGRATIONS.length; next += 1) {
    raw.exec('BEGIN IMMEDIATE');
    try {
      raw.exec(MIGRATIONS[next - 1]);
      raw.exec(`PRAGMA user_version = ${next + 1}`);
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    }
  }

  const cache = new Map();
  const stmt = (sql) => {
    let prepared = cache.get(sql);
    if (!prepared) {
      prepared = raw.prepare(sql);
      cache.set(sql, prepared);
    }
    return prepared;
  };

  return {
    get: (sql, ...params) => stmt(sql).get(...params),
    all: (sql, ...params) => stmt(sql).all(...params),
    run: (sql, ...params) => stmt(sql).run(...params),
    /** For SQL whose text varies (IN lists): prepared once, not cached. */
    allUncached: (sql, ...params) => raw.prepare(sql).all(...params),
    /** Runs fn inside a transaction. fn must be synchronous. */
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    close() {
      cache.clear();
      raw.close();
    },
  };
}
