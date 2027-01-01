import { HttpError } from './http.js';
import { ALL } from '../public/perms.js';

const bad = (code, message) => new HttpError(400, code, message);

// Control characters, plus invisible and direction-overriding characters that
// let one name impersonate another.
const NAME_JUNK = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const BODY_JUNK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function name(value, code, label, max) {
  if (typeof value !== 'string') throw bad(code, `${label} must be text.`);
  const cleaned = value.normalize('NFC').replace(NAME_JUNK, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 1 || cleaned.length > max) throw bad(code, `${label} must be 1 to ${max} characters.`);
  return cleaned;
}

export function id(value) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9]\d{0,14}$/.test(text)) throw new HttpError(404, 'not_found', 'Not found.');
  return Number(text);
}

export function username(value) {
  if (typeof value !== 'string') throw bad('invalid_username', 'Username must be text.');
  const cleaned = value.trim().toLowerCase();
  if (!/^[a-z0-9_.]{2,32}$/.test(cleaned)) {
    throw bad('invalid_username', 'Usernames are 2 to 32 characters: letters, numbers, dots and underscores.');
  }
  // These two are how a message calls on the whole room.
  if (cleaned === 'everyone' || cleaned === 'here') throw bad('invalid_username', 'That username is reserved.');
  return cleaned;
}

export function password(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) {
    throw bad('invalid_password', 'Passwords must be 8 to 200 characters.');
  }
  return value;
}

export const displayName = (value) => name(value, 'invalid_display_name', 'Display name', 32);
export const spaceName = (value) => name(value, 'invalid_space_name', 'Space name', 50);

export function roomKind(value) {
  if (value !== 'text' && value !== 'voice') throw new HttpError(400, 'invalid_kind', 'kind must be "text" or "voice".');
  return value;
}

export function roomName(value) {
  if (typeof value !== 'string') throw bad('invalid_room_name', 'Room name must be text.');
  const cleaned = value.normalize('NFC').replace(NAME_JUNK, '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(cleaned)) {
    throw bad('invalid_room_name', 'Room names are 1 to 32 letters, numbers, hyphens or underscores, starting with a letter or number.');
  }
  return cleaned;
}

export function topic(value) {
  if (typeof value !== 'string') throw bad('invalid_topic', "A room's description must be text.");
  const cleaned = value.normalize('NFC').replace(NAME_JUNK, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length > 200) throw bad('invalid_topic', 'A room\'s description can be at most 200 characters.');
  return cleaned;
}

/** A message with files attached may have no text. */
export function messageBody(value, { allowEmpty = false } = {}) {
  if (allowEmpty && (value === undefined || value === null)) return '';
  if (typeof value !== 'string') throw bad('invalid_message', 'Message must be text.');
  const cleaned = value.normalize('NFC').replace(/\r\n?/g, '\n').replace(BODY_JUNK, '').trim();
  if (cleaned.length < 1 && !allowEmpty) throw bad('invalid_message', 'Message cannot be empty.');
  if (cleaned.length > 4000) throw bad('invalid_message', 'Messages can be at most 4000 characters.');
  return cleaned;
}

const EMOJI = /^\p{Extended_Pictographic}(?:\u200d\p{Extended_Pictographic}|\ufe0f|[\u{1F3FB}-\u{1F3FF}])*$/u;

export function emoji(value) {
  if (typeof value !== 'string' || value.length > 16 || !EMOJI.test(value)) {
    throw bad('invalid_emoji', 'That is not an emoji.');
  }
  return value;
}

export function role(value) {
  if (value !== 'member' && value !== 'admin' && value !== 'owner') {
    throw bad('invalid_role', 'Role must be member, admin or owner.');
  }
  return value;
}

/** One line of optional text: cleaned like a name, but it may be empty. */
function line(value, code, label, max) {
  if (typeof value !== 'string') throw bad(code, `${label} must be text.`);
  const cleaned = value.normalize('NFC').replace(NAME_JUNK, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length > max) throw bad(code, `${label} can be at most ${max} characters.`);
  return cleaned;
}

export const pronouns = (value) => line(value, 'invalid_pronouns', 'Pronouns', 40);
export const statusText = (value) => line(value, 'invalid_status', 'Status', 128);
export const reason = (value) => (value === undefined || value === null ? '' : line(value, 'invalid_reason', 'Reason', 300));

export function bio(value) {
  if (typeof value !== 'string') throw bad('invalid_bio', 'Bio must be text.');
  const cleaned = value.normalize('NFC').replace(/\r\n?/g, '\n').replace(BODY_JUNK, '').trim();
  if (cleaned.length > 300) throw bad('invalid_bio', 'A bio can be at most 300 characters.');
  return cleaned;
}

export function accent(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw bad('invalid_colour', 'Colours are written like #12a574.');
  return value.toLowerCase();
}

export function status(value) {
  if (value !== 'online' && value !== 'idle' && value !== 'dnd' && value !== 'invisible') {
    throw bad('invalid_status', 'Status must be online, idle, dnd or invisible.');
  }
  return value;
}

export const optionalEmoji = (value) => (value === '' || value === null ? '' : emoji(value));

/** A look is kept as it was sent; the client checks every option when it applies one. */
export function look(value) {
  if (value === null) return '';
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('invalid_look', 'A look must be an object.');
  const text = JSON.stringify(value);
  if (text.length > 24_000) throw bad('invalid_look', 'That look is too large to save.');
  return text;
}

export function fileToken(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new HttpError(404, 'not_found', 'File not found.');
  return value;
}

export function fileTokens(value, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max || value.some((token) => typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token))) {
    throw bad('invalid_file', `Attach at most ${max} uploaded files.`);
  }
  return [...new Set(value)];
}

/** The name a file is shown and downloaded under. Never used as a path on the server. */
export function fileName(value) {
  const cleaned = String(value ?? '').normalize('NFC').replace(NAME_JUNK, '').replace(/[\\/]/g, '_').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, 200) || 'file';
}

export function intIn(value, min, max, code, label) {
  if (!Number.isInteger(value) || value < min || value > max) throw bad(code, `${label} must be a whole number from ${min} to ${max}.`);
  return value;
}

export function searchQuery(value) {
  const cleaned = typeof value === 'string' ? value.normalize('NFC').replace(BODY_JUNK, '').trim() : '';
  if (cleaned.length < 2 || cleaned.length > 100) throw bad('invalid_query', 'Search for 2 to 100 characters.');
  return cleaned;
}

export const roleName = (value) => name(value, 'invalid_role_name', 'Role name', 32);
export const categoryName = (value) => name(value, 'invalid_category_name', 'Category name', 40);
export const threadName = (value) => name(value, 'invalid_thread_name', 'Thread name', 80);

/** A set of permissions, as the bits in public/perms.js. */
export function perms(value) {
  if (!Number.isInteger(value) || value < 0 || value > ALL) throw bad('invalid_permissions', `Permissions must be a whole number from 0 to ${ALL}.`);
  return value;
}

export function notifyLevel(value) {
  if (value !== 'all' && value !== 'mentions' && value !== 'none') throw bad('invalid_level', 'Level must be all, mentions or none.');
  return value;
}

/** A list of distinct ids, for example the roles someone should hold. */
export function idList(value, max, code, label) {
  if (!Array.isArray(value) || value.length > max || value.some((item) => !Number.isInteger(item) || item < 1)) {
    throw bad(code, `${label} must be a list of at most ${max} ids.`);
  }
  if (new Set(value).size !== value.length) throw bad(code, `${label} must not repeat an id.`);
  return value;
}

/** The name of a custom emoji, as it is written between colons. It starts with a letter, so 12:30:45 is never one. */
export function emojiName(value) {
  const cleaned = typeof value === 'string' ? value.trim().toLowerCase().replace(/^:|:$/g, '') : '';
  if (!/^[a-z][a-z0-9_]{1,31}$/.test(cleaned)) {
    throw bad('invalid_emoji_name', 'Emoji names are 2 to 32 letters, numbers or underscores, starting with a letter.');
  }
  return cleaned;
}

/** What a reaction is made with: an emoji character, or a custom emoji written as a colon and its id. */
export function reactionKey(value) {
  if (typeof value === 'string' && /^:[1-9]\d{0,14}$/.test(value)) return { key: value, customId: Number(value.slice(1)) };
  return { key: emoji(value), customId: null };
}

const POLL_LASTS_MAX = 366 * 24 * 60 * 60;

/** A poll as it is asked: a question, 2 to 10 different answers, and how it runs. */
export function poll(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad('invalid_poll', 'A poll needs a question and its answers.');
  const question = name(value.question, 'invalid_poll', 'The question', 300);
  if (!Array.isArray(value.options) || value.options.length < 2 || value.options.length > 10) {
    throw bad('invalid_poll', 'A poll has 2 to 10 answers.');
  }
  const options = value.options.map((option) => name(option, 'invalid_poll', 'Each answer', 100));
  if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
    throw bad('invalid_poll', 'Each answer must be different.');
  }
  if (value.multiple !== undefined && typeof value.multiple !== 'boolean') throw bad('invalid_poll', 'multiple must be true or false.');
  const closesIn = value.closesIn === undefined || value.closesIn === null ? 0 : value.closesIn;
  if (!Number.isInteger(closesIn) || closesIn < 0 || closesIn > POLL_LASTS_MAX || (closesIn > 0 && closesIn < 60)) {
    throw bad('invalid_poll', `closesIn is 0 for a poll that stays open, or 60 to ${POLL_LASTS_MAX} seconds.`);
  }
  return { question, options, multiple: value.multiple === true, closesIn };
}
