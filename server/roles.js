// Custom roles, what everyone may do, per-room permissions, and how rooms are
// arranged into categories. `kit` is the set of helpers the main app shares.

const MAX_ROLES = 100;
const MAX_CATEGORIES = 50;

export function registerRoles(kit) {
  const { db, hub, route, v, HttpError, P, ALL, ROOM_BITS, has, acl, allow, spaceAccess, roomAccess, spaceMemberIds, memberView, audit } = kit;

  /** Permissions and layout reach every room, so members are told to load the space again. */
  const refresh = (spaceId, userIds = spaceMemberIds(spaceId)) => hub.send(userIds, { type: 'space.refresh', spaceId });

  const ROLE_COLS = 'id, space_id AS spaceId, name, color, perms AS permissions, position, hoist';
  const shapeRole = (row) => ({ id: row.id, name: row.name, color: row.color, permissions: row.permissions, position: row.position, hoist: row.hoist === 1 });

  const forbidden = (message) => new HttpError(403, 'forbidden', message);

  /** Nobody hands out, or takes away, a permission they do not hold themselves. */
  function requireHeld(actor, bits) {
    if (actor.perms !== ALL && (bits & ~actor.perms) !== 0) {
      throw forbidden('You can only change permissions that you hold yourself.');
    }
  }

  function managing(ctx, spaceId) {
    const actor = spaceAccess(ctx.user.id, spaceId);
    allow(actor.perms, P.MANAGE_ROLES);
    return actor;
  }

  /** The role in the address, for someone who may manage it. */
  function managedRole(ctx) {
    const role = db.get(`SELECT ${ROLE_COLS} FROM roles WHERE id = ?`, v.id(ctx.params.id));
    if (!role) throw new HttpError(404, 'not_found', 'Role not found.');
    let actor;
    try {
      actor = managing(ctx, role.spaceId);
    } catch (err) {
      if (err.status === 404) throw new HttpError(404, 'not_found', 'Role not found.');
      throw err;
    }
    if (actor.rank <= role.position) throw forbidden('You can only manage roles below your own.');
    return { role, actor };
  }

  // -- roles

  route('POST', '/spaces/:id/roles', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const actor = managing(ctx, spaceId);
    if (actor.rank < 1) throw forbidden('You can only manage roles below your own.');
    const body = await ctx.json();
    const name = v.roleName(body.name);
    const color = body.color === undefined ? null : v.accent(body.color);
    const permissions = body.permissions === undefined ? 0 : v.perms(body.permissions);
    requireHeld(actor, permissions);
    if (db.get('SELECT COUNT(*) AS n FROM roles WHERE space_id = ?', spaceId).n >= MAX_ROLES) {
      throw new HttpError(409, 'too_many_roles', 'This space has too many roles.');
    }
    // A new role starts at the bottom, below every role there is.
    const id = db.tx(() => {
      db.run('UPDATE roles SET position = position + 1 WHERE space_id = ?', spaceId);
      return db.run('INSERT INTO roles (space_id, name, color, perms, position, hoist, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
        spaceId, name, color, permissions, body.hoist === true ? 1 : 0, Date.now()).lastInsertRowid;
    });
    audit(spaceId, ctx.user.id, 'role.create', null, { role: name });
    refresh(spaceId);
    ctx.status = 201;
    return { role: shapeRole(db.get(`SELECT ${ROLE_COLS} FROM roles WHERE id = ?`, id)) };
  });

  route('PATCH', '/roles/:id', async (ctx) => {
    const { role, actor } = managedRole(ctx);
    const body = await ctx.json();
    const name = body.name === undefined ? role.name : v.roleName(body.name);
    const color = body.color === undefined ? role.color : v.accent(body.color);
    const permissions = body.permissions === undefined ? role.permissions : v.perms(body.permissions);
    const hoist = body.hoist === undefined ? role.hoist : (body.hoist === true ? 1 : 0);
    requireHeld(actor, role.permissions ^ permissions);
    db.run('UPDATE roles SET name = ?, color = ?, perms = ?, hoist = ? WHERE id = ?', name, color, permissions, hoist, role.id);
    audit(role.spaceId, ctx.user.id, 'role.update', null, { role: name });
    refresh(role.spaceId);
    return { role: shapeRole(db.get(`SELECT ${ROLE_COLS} FROM roles WHERE id = ?`, role.id)) };
  });

  route('DELETE', '/roles/:id', (ctx) => {
    const { role } = managedRole(ctx);
    db.tx(() => {
      db.run('DELETE FROM room_overrides WHERE role_id = ?', role.id);
      db.run('DELETE FROM roles WHERE id = ?', role.id); // nobody holds it any more
      db.run('UPDATE roles SET position = position - 1 WHERE space_id = ? AND position > ?', role.spaceId, role.position);
    });
    audit(role.spaceId, ctx.user.id, 'role.delete', null, { role: role.name });
    refresh(role.spaceId);
    return { ok: true };
  });

  // The whole order at once, highest first.
  route('PUT', '/spaces/:id/roles/order', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const actor = managing(ctx, spaceId);
    const order = v.idList((await ctx.json()).roles, MAX_ROLES, 'invalid_order', 'roles');
    const current = db.all('SELECT id, position FROM roles WHERE space_id = ?', spaceId);
    if (order.length !== current.length || current.some((role) => !order.includes(role.id))) {
      throw new HttpError(400, 'invalid_order', 'List every role in the space exactly once.');
    }
    const next = new Map(order.map((id, index) => [id, order.length - index]));
    for (const role of current) {
      const position = next.get(role.id);
      if (position !== role.position && (role.position >= actor.rank || position >= actor.rank)) {
        throw forbidden('You can only move roles that are below your own, and only below your own.');
      }
    }
    db.tx(() => {
      for (const [id, position] of next) db.run('UPDATE roles SET position = ? WHERE id = ?', position, id);
    });
    audit(spaceId, ctx.user.id, 'role.order');
    refresh(spaceId);
    return { ok: true };
  });

  // The roles one member holds, all at once.
  route('PUT', '/spaces/:id/members/:userId/roles', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const targetId = v.id(ctx.params.userId);
    const actor = managing(ctx, spaceId);
    const target = acl.member(spaceId, targetId);
    if (!target) throw new HttpError(404, 'not_found', 'Member not found.');
    const wanted = v.idList((await ctx.json()).roles, MAX_ROLES, 'invalid_roles', 'roles');
    const known = new Map(actor.rules.roles.map((role) => [role.id, role]));
    if (wanted.some((id) => !known.has(id))) throw new HttpError(400, 'invalid_roles', 'One of those roles is not in this space.');

    const added = wanted.filter((id) => !target.roles.includes(id));
    const removed = target.roles.filter((id) => !wanted.includes(id));
    for (const id of [...added, ...removed]) {
      if (known.get(id).position >= actor.rank) throw forbidden('You can only give and take roles below your own.');
    }
    db.tx(() => {
      for (const id of removed) db.run('DELETE FROM member_roles WHERE space_id = ? AND user_id = ? AND role_id = ?', spaceId, targetId, id);
      for (const id of added) db.run('INSERT INTO member_roles (space_id, user_id, role_id) VALUES (?, ?, ?)', spaceId, targetId, id);
    });
    if (added.length || removed.length) {
      const names = (list) => list.map((id) => known.get(id).name);
      audit(spaceId, ctx.user.id, 'member.roles', targetId, { added: names(added), removed: names(removed) });
    }
    const member = memberView(spaceId, targetId);
    hub.send(spaceMemberIds(spaceId), { type: 'member.update', spaceId, member });
    refresh(spaceId, [targetId]); // what they can see may have changed
    return { member };
  });

  // What everyone in the space may do, with no role at all.
  route('PUT', '/spaces/:id/everyone', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    const actor = managing(ctx, spaceId);
    const permissions = v.perms((await ctx.json()).permissions);
    if (has(permissions, P.ADMIN)) throw new HttpError(400, 'invalid_permissions', 'Everyone cannot be an administrator. Make a role for that.');
    requireHeld(actor, actor.rules.everyone ^ permissions);
    db.run('UPDATE spaces SET everyone_perms = ? WHERE id = ?', permissions, spaceId);
    audit(spaceId, ctx.user.id, 'role.update', null, { role: 'everyone' });
    refresh(spaceId);
    return { everyone: permissions };
  });

  // -- what one room grants or takes away, per role. roleId 0 stands for everyone.

  route('PUT', '/rooms/:id/overrides', async (ctx) => {
    const { room } = roomAccess(ctx.user.id, v.id(ctx.params.id));
    if (!room.spaceId || room.parentId) throw new HttpError(400, 'not_a_room', 'Only rooms of a space have permissions of their own.');
    const actor = managing(ctx, room.spaceId);
    const list = (await ctx.json()).overrides;
    if (!Array.isArray(list) || list.length > MAX_ROLES + 1) throw new HttpError(400, 'invalid_overrides', 'overrides must be a list.');

    const positions = new Map(actor.rules.roles.map((role) => [role.id, role.position]));
    const next = new Map();
    for (const entry of list) {
      const roleId = entry?.roleId;
      if (roleId !== 0 && !positions.has(roleId)) throw new HttpError(400, 'invalid_overrides', 'One of those roles is not in this space.');
      if (next.has(roleId)) throw new HttpError(400, 'invalid_overrides', 'Each role can appear once.');
      const allowBits = v.perms(entry.allow ?? 0) & ROOM_BITS;
      const denyBits = v.perms(entry.deny ?? 0) & ROOM_BITS;
      if (allowBits & denyBits) throw new HttpError(400, 'invalid_overrides', 'A permission cannot be both allowed and denied.');
      if (allowBits || denyBits) next.set(roleId, { allow: allowBits, deny: denyBits });
    }
    const before = new Map(acl.overrides(room).map((entry) => [entry.roleId, entry]));
    let changed = 0;
    for (const roleId of new Set([...before.keys(), ...next.keys()])) {
      const was = before.get(roleId) ?? { allow: 0, deny: 0 };
      const now = next.get(roleId) ?? { allow: 0, deny: 0 };
      const bits = (was.allow ^ now.allow) | (was.deny ^ now.deny);
      if (bits && roleId !== 0 && positions.get(roleId) >= actor.rank) throw forbidden('You can only set permissions for roles below your own.');
      changed |= bits;
    }
    requireHeld(actor, changed);
    db.tx(() => {
      db.run('DELETE FROM room_overrides WHERE room_id = ?', room.id);
      for (const [roleId, entry] of next) {
        db.run('INSERT INTO room_overrides (room_id, role_id, allow, deny) VALUES (?, ?, ?, ?)', room.id, roleId, entry.allow, entry.deny);
      }
    });
    if (changed) audit(room.spaceId, ctx.user.id, 'room.permissions', null, { room: room.name });
    refresh(room.spaceId);
    return { overrides: acl.overrides(room) };
  });

  // -- categories and the order of rooms

  function managedCategory(ctx) {
    const category = db.get('SELECT id, space_id AS spaceId, name, position FROM categories WHERE id = ?', v.id(ctx.params.id));
    const member = category && acl.member(category.spaceId, ctx.user.id);
    if (!member) throw new HttpError(404, 'not_found', 'Category not found.');
    allow(acl.inSpace(category.spaceId, member), P.MANAGE_ROOMS);
    return category;
  }

  route('POST', '/spaces/:id/categories', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    allow(spaceAccess(ctx.user.id, spaceId).perms, P.MANAGE_ROOMS);
    const name = v.categoryName((await ctx.json()).name);
    const stats = db.get('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS last FROM categories WHERE space_id = ?', spaceId);
    if (stats.n >= MAX_CATEGORIES) throw new HttpError(409, 'too_many_categories', 'This space has too many categories.');
    const id = db.run('INSERT INTO categories (space_id, name, position) VALUES (?, ?, ?)', spaceId, name, stats.last + 1).lastInsertRowid;
    audit(spaceId, ctx.user.id, 'category.create', null, { category: name });
    refresh(spaceId);
    ctx.status = 201;
    return { category: { id, name, position: stats.last + 1 } };
  });

  route('PATCH', '/categories/:id', async (ctx) => {
    const category = managedCategory(ctx);
    const name = v.categoryName((await ctx.json()).name);
    db.run('UPDATE categories SET name = ? WHERE id = ?', name, category.id);
    audit(category.spaceId, ctx.user.id, 'category.update', null, { category: name });
    refresh(category.spaceId);
    return { category: { id: category.id, name, position: category.position } };
  });

  // Its rooms stay, outside any category.
  route('DELETE', '/categories/:id', (ctx) => {
    const category = managedCategory(ctx);
    db.run('DELETE FROM categories WHERE id = ?', category.id);
    audit(category.spaceId, ctx.user.id, 'category.delete', null, { category: category.name });
    refresh(category.spaceId);
    return { ok: true };
  });

  // The whole arrangement at once: categories in order, and rooms in order with the category each sits in.
  route('PUT', '/spaces/:id/layout', async (ctx) => {
    const spaceId = v.id(ctx.params.id);
    allow(spaceAccess(ctx.user.id, spaceId).perms, P.MANAGE_ROOMS);
    const body = await ctx.json(64 * 1024);
    const invalid = (message) => new HttpError(400, 'invalid_layout', message);
    const categories = v.idList(body.categories, MAX_CATEGORIES, 'invalid_layout', 'categories');
    const known = db.all('SELECT id FROM categories WHERE space_id = ?', spaceId).map((row) => row.id);
    if (categories.length !== known.length || known.some((id) => !categories.includes(id))) {
      throw invalid('List every category in the space exactly once.');
    }
    if (!Array.isArray(body.rooms)) throw invalid('rooms must be a list.');
    const rooms = db.all('SELECT id FROM rooms WHERE space_id = ? AND parent_id IS NULL', spaceId).map((row) => row.id);
    const placed = new Set();
    for (const entry of body.rooms) {
      if (!rooms.includes(entry?.id) || placed.has(entry.id)) throw invalid('List every room in the space exactly once.');
      if (entry.categoryId !== null && !known.includes(entry.categoryId)) throw invalid('One of those categories is not in this space.');
      placed.add(entry.id);
    }
    if (placed.size !== rooms.length) throw invalid('List every room in the space exactly once.');
    db.tx(() => {
      categories.forEach((id, index) => db.run('UPDATE categories SET position = ? WHERE id = ?', index, id));
      body.rooms.forEach((entry, index) => db.run('UPDATE rooms SET position = ?, category_id = ? WHERE id = ?', index, entry.categoryId, entry.id));
    });
    audit(spaceId, ctx.user.id, 'room.arrange');
    refresh(spaceId);
    return { ok: true };
  });
}
