import { HttpError } from './http.js';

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

export function roomName(value) {
  if (typeof value !== 'string') throw bad('invalid_room_name', 'Room name must be text.');
  const cleaned = value.normalize('NFC').replace(NAME_JUNK, '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(cleaned)) {
    throw bad('invalid_room_name', 'Room names are 1 to 32 letters, numbers, hyphens or underscores, starting with a letter or number.');
  }
  return cleaned;
}

export function topic(value) {
  if (typeof value !== 'string') throw bad('invalid_topic', 'Topic must be text.');
  const cleaned = value.normalize('NFC').replace(NAME_JUNK, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length > 200) throw bad('invalid_topic', 'Topics can be at most 200 characters.');
  return cleaned;
}

export function messageBody(value) {
  if (typeof value !== 'string') throw bad('invalid_message', 'Message must be text.');
  const cleaned = value.normalize('NFC').replace(/\r\n?/g, '\n').replace(BODY_JUNK, '').trim();
  if (cleaned.length < 1) throw bad('invalid_message', 'Message cannot be empty.');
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
