// Who may do what. The arithmetic lives in public/perms.js, which the web client
// uses too; this file feeds it from the database.

import { P, ALL, DM_PERMS, ROOM_BITS, DEFAULT_EVERYONE, has, spacePerms, roomPerms, rank } from '../public/perms.js';

export { P, ALL, DM_PERMS, ROOM_BITS, DEFAULT_EVERYONE, has };

export function createAccess(db) {
  /** The parts of a space that permissions are worked out from. */
  function spaceRules(spaceId) {
    const space = db.get('SELECT everyone_perms AS everyone FROM spaces WHERE id = ?', spaceId);
    return {
      everyone: space.everyone,
      roles: db.all(
        'SELECT id, name, color, perms AS permissions, position, hoist FROM roles WHERE space_id = ? ORDER BY position DESC, id',
        spaceId,
      ).map((role) => ({ ...role, hoist: role.hoist === 1 })),
    };
  }

  /** Someone's membership of a space with the roles they hold, or undefined. */
  function member(spaceId, userId) {
    const row = db.get('SELECT role, muted_until AS mutedUntil FROM members WHERE space_id = ? AND user_id = ?', spaceId, userId);
    if (!row) return undefined;
    row.roles = db.all('SELECT role_id AS id FROM member_roles WHERE space_id = ? AND user_id = ?', spaceId, userId).map((r) => r.id);
    return row;
  }

  /** Every member of a space, with their roles. */
  function members(spaceId) {
    const byUser = new Map();
    for (const row of db.all('SELECT user_id AS userId, role FROM members WHERE space_id = ?', spaceId)) {
      byUser.set(row.userId, { userId: row.userId, role: row.role, roles: [] });
    }
    for (const row of db.all('SELECT user_id AS userId, role_id AS roleId FROM member_roles WHERE space_id = ?', spaceId)) {
      byUser.get(row.userId)?.roles.push(row.roleId);
    }
    return [...byUser.values()];
  }

  /** A thread takes its permissions from the room it hangs off. */
  const ruleRoomId = (room) => room.parentId ?? room.id;

  const overrides = (room) =>
    db.all('SELECT role_id AS roleId, allow, deny FROM room_overrides WHERE room_id = ? ORDER BY role_id', ruleRoomId(room));

  const inSpace = (spaceId, who, rules = spaceRules(spaceId)) => spacePerms(who, rules);
  const inRoom = (room, who, rules = spaceRules(room.spaceId)) => roomPerms(who, rules, overrides(room));
  const rankOf = (spaceId, who, rules = spaceRules(spaceId)) => rank(who, rules);

  /** The ids of the members who can see a room of a space. */
  function viewers(room) {
    const rules = spaceRules(room.spaceId);
    const list = overrides(room);
    const everyone = members(room.spaceId);
    if (list.length === 0 && has(rules.everyone, P.VIEW)) return everyone.map((who) => who.userId);
    return everyone.filter((who) => has(roomPerms(who, rules, list), P.VIEW)).map((who) => who.userId);
  }

  /** What someone may do in each room of a space (threads aside), and each room's overrides. */
  function roomPermsMap(spaceId, who, rules = spaceRules(spaceId)) {
    const bySpace = new Map();
    for (const row of db.all(
      `SELECT o.room_id AS roomId, o.role_id AS roleId, o.allow, o.deny FROM room_overrides o
       JOIN rooms r ON r.id = o.room_id WHERE r.space_id = ? ORDER BY o.role_id`, spaceId)) {
      const entry = { roleId: row.roleId, allow: row.allow, deny: row.deny };
      if (bySpace.has(row.roomId)) bySpace.get(row.roomId).push(entry);
      else bySpace.set(row.roomId, [entry]);
    }
    const perms = new Map();
    for (const room of db.all('SELECT id FROM rooms WHERE space_id = ? AND parent_id IS NULL', spaceId)) {
      perms.set(room.id, roomPerms(who, rules, bySpace.get(room.id) ?? []));
    }
    return { perms, overrides: bySpace };
  }

  return { spaceRules, member, members, overrides, inSpace, inRoom, rankOf, viewers, roomPermsMap };
}
