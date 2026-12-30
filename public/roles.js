// Roles: what they are, who holds them, and what one room grants or takes away.
// Everything here draws from the space as the server last described it, and
// asks for it again after each change.

import { h, fill, icon, appendAll } from './dom.js';
import { P, ALL, PERMISSIONS, has, spacePerms, rank } from './perms.js';

const meIn = (space) => ({ role: space.role, roles: space.myRoles ?? [] });
const ROOM_PERMISSIONS = PERMISSIONS.filter((perm) => perm.room);

function errorLine() {
  const node = h('p', { class: 'form-error', role: 'alert', hidden: true });
  return {
    node,
    show(err) {
      node.textContent = err.message;
      node.hidden = false;
    },
  };
}

function check(label, checked, { disabled = false, hint = null, onchange = null } = {}) {
  const input = h('input', { type: 'checkbox', disabled });
  input.checked = checked;
  if (onchange) input.addEventListener('change', () => onchange(input.checked));
  return { input, node: h('label', { class: 'perm' }, input, h('span', null, h('strong', null, label), hint && h('small', null, hint))) };
}

/** A checklist of permissions. canChange says which ones this person may tick or untick. */
function permChecks(value, canChange, list = PERMISSIONS) {
  const boxes = list.map((perm) => ({ perm, ...check(perm.label, has(value, perm.bit), { disabled: !canChange(perm.bit), hint: perm.hint }) }));
  return {
    node: h('div', { class: 'perm-list' }, boxes.map((box) => box.node)),
    read: () => boxes.reduce((bits, box) => bits | (box.input.checked ? box.perm.bit : 0), 0),
  };
}

function swatch(color) {
  const dot = h('span', { class: `swatch${color ? '' : ' none'}`, 'aria-hidden': 'true' });
  if (color) dot.style.background = color;
  return dot;
}

/** The roles of a space: their order, and a way in to each. */
export function openRoles(ctx, spaceId) {
  const { api, openDialog, confirmDialog, state, reloadSpace } = ctx;

  const list = () => {
    const space = state.spaces.get(spaceId);
    if (!space) return;
    const myRank = rank(meIn(space), space);
    openDialog(`Roles in ${space.name}`, (body) => {
      const error = errorLine();
      const move = async (index, by) => {
        const order = space.roles.map((role) => role.id);
        [order[index], order[index + by]] = [order[index + by], order[index]];
        try {
          await api('PUT', `/spaces/${spaceId}/roles/order`, { roles: order });
          await reloadSpace(spaceId);
          list();
        } catch (err) {
          error.show(err);
        }
      };
      appendAll(body, [
        h('p', { class: 'muted' }, 'A role adds to what everyone may do. Higher roles stand above lower ones: people can only act on those below them.'),
        h('div', { class: 'role-rows' },
          space.roles.map((role, index) => {
            const mine = myRank > role.position;
            return h('div', { class: 'role-row' },
              swatch(role.color),
              h('span', { class: 'name' }, role.name, role.hoist && h('small', null, 'shown as a group')),
              h('button', {
                class: 'icon-btn', type: 'button', 'aria-label': `Move ${role.name} up`, title: 'Move up',
                disabled: !mine || index === 0 || myRank <= space.roles[index - 1].position, onclick: () => move(index, -1),
              }, icon('up')),
              h('button', {
                class: 'icon-btn', type: 'button', 'aria-label': `Move ${role.name} down`, title: 'Move down',
                disabled: !mine || index === space.roles.length - 1, onclick: () => move(index, 1),
              }, icon('down')),
              h('button', { class: 'btn mini', type: 'button', disabled: !mine, onclick: () => edit(role) }, 'Edit'));
          }),
          h('div', { class: 'role-row' },
            swatch(null),
            h('span', { class: 'name' }, 'Everyone', h('small', null, 'what a member may do with no role at all')),
            h('button', { class: 'btn mini', type: 'button', onclick: () => edit('everyone') }, 'Edit'))),
        error.node,
        h('div', { class: 'row end' },
          h('button', { class: 'btn primary', type: 'button', disabled: myRank < 1, onclick: () => edit(null) }, 'New role')),
      ]);
    });
  };

  // role: one of the space's roles, null for a new one, or 'everyone'.
  const edit = (role) => {
    const space = state.spaces.get(spaceId);
    if (!space) return;
    const everyone = role === 'everyone';
    const held = spacePerms(meIn(space), space);
    openDialog(everyone ? 'What everyone may do' : role ? `Role: ${role.name}` : 'New role', (body) => {
      const error = errorLine();
      const name = h('input', { maxlength: 32, value: everyone ? '' : role?.name ?? '', placeholder: 'Crew', autocomplete: 'off' });
      const colour = h('input', { type: 'color', value: (!everyone && role?.color) || '#2f9e73', 'aria-label': 'Role colour' });
      const coloured = check('Give it a colour', Boolean(!everyone && role?.color), { hint: 'Names of people with this role are drawn in it.' });
      const hoist = check('Show as a group', Boolean(!everyone && role?.hoist), { hint: 'People with this role are listed under its name in the member list.' });
      const perms = permChecks(everyone ? space.everyone : role?.permissions ?? 0,
        (bit) => (held === ALL || has(held, bit)) && !(everyone && bit === P.ADMIN));

      const save = async () => {
        try {
          if (everyone) {
            await api('PUT', `/spaces/${spaceId}/everyone`, { permissions: perms.read() });
          } else {
            const payload = { name: name.value, color: coloured.input.checked ? colour.value : null, hoist: hoist.input.checked, permissions: perms.read() };
            if (role) await api('PATCH', `/roles/${role.id}`, payload);
            else await api('POST', `/spaces/${spaceId}/roles`, payload);
          }
          await reloadSpace(spaceId);
          list();
        } catch (err) {
          error.show(err);
        }
      };

      appendAll(body, [
        !everyone && h('label', null, 'Name', name),
        !everyone && h('div', { class: 'row' }, coloured.node, colour),
        !everyone && hoist.node,
        h('h3', null, everyone ? 'Everyone may' : 'People with this role may also'),
        held !== ALL && h('p', { class: 'muted' }, 'You can only change permissions that you hold yourself.'),
        perms.node,
        error.node,
        h('div', { class: 'row end wrap' },
          h('button', { class: 'btn', type: 'button', onclick: list }, 'Back'),
          !everyone && role && h('button', {
            class: 'btn danger', type: 'button',
            onclick: async () => {
              if (!(await confirmDialog(`Delete the role ${role.name}?`, 'Everyone who holds it loses what it grants.', 'Delete role'))) return edit(role);
              try {
                await api('DELETE', `/roles/${role.id}`);
                await reloadSpace(spaceId);
              } catch (err) {
                ctx.toast(err.message);
              }
              return list();
            },
          }, 'Delete'),
          h('button', { class: 'btn primary', type: 'button', onclick: save }, 'Save')),
      ]);
      if (!everyone && !role) queueMicrotask(() => name.focus());
    });
  };

  list();
}

/** The roles one member holds, as a checklist. Returns null when there is nothing to offer. */
export function memberRolesNode(ctx, space, person, done) {
  if (space.roles.length === 0 || !has(spacePerms(meIn(space), space), P.MANAGE_ROLES)) return null;
  const myRank = rank(meIn(space), space);
  const boxes = space.roles.map((role) => ({ role, ...check(role.name, (person.roles ?? []).includes(role.id), { disabled: myRank <= role.position }) }));
  const error = errorLine();
  return h('div', null,
    h('h3', null, 'Roles'),
    h('div', { class: 'perm-list' }, boxes.map((box) => box.node)),
    error.node,
    h('div', { class: 'row end' }, h('button', {
      class: 'btn', type: 'button',
      onclick: async () => {
        try {
          const { member } = await ctx.api('PUT', `/spaces/${space.id}/members/${person.id}/roles`, {
            roles: boxes.filter((box) => box.input.checked).map((box) => box.role.id),
          });
          done(member);
        } catch (err) {
          error.show(err);
        }
      },
    }, 'Save roles')));
}

/** What one room grants or takes away, role by role. */
export function openRoomPermissions(ctx, spaceId, roomId) {
  const { api, openDialog, state, reloadSpace } = ctx;
  const space = state.spaces.get(spaceId);
  const room = space?.rooms.find((item) => item.id === roomId);
  if (!room) return;
  const draft = new Map((room.overrides ?? []).map((entry) => [entry.roleId, { allow: entry.allow, deny: entry.deny }]));
  const get = (id) => draft.get(id) ?? { allow: 0, deny: 0 };
  const set = (id, bit, how) => {
    const entry = { ...get(id) };
    entry.allow &= ~bit;
    entry.deny &= ~bit;
    if (how === 'allow') entry.allow |= bit;
    if (how === 'deny') entry.deny |= bit;
    draft.set(id, entry);
  };
  const stateOf = (id, bit) => (has(get(id).allow, bit) ? 'allow' : has(get(id).deny, bit) ? 'deny' : 'inherit');
  let target = 0;

  openDialog(`Who may do what in ≈ ${room.name}`, (body, close) => {
    const error = errorLine();

    /** "Only these roles" for one permission: everyone is denied, the ticked roles are allowed. */
    const gate = (bit, title, hint, none) => {
      const on = has(get(0).deny, bit);
      const toggle = check(title, on, {
        hint,
        onchange: (checked) => {
          set(0, bit, checked ? 'deny' : 'inherit');
          if (!checked) for (const role of space.roles) if (stateOf(role.id, bit) === 'allow') set(role.id, bit, 'inherit');
          draw();
        },
      });
      return [
        toggle.node,
        on && (space.roles.length === 0
          ? h('p', { class: 'muted indent' }, none)
          : h('div', { class: 'perm-list indent' }, space.roles.map((role) => check(role.name, stateOf(role.id, bit) === 'allow', {
            onchange: (checked) => {
              set(role.id, bit, checked ? 'allow' : 'inherit');
              draw();
            },
          }).node))),
      ];
    };

    const draw = () => {
      const targets = [{ id: 0, name: 'Everyone' }, ...space.roles];
      const pick = h('select', { 'aria-label': 'Role to set permissions for', onchange: () => { target = Number(pick.value); draw(); } },
        targets.map((item) => h('option', { value: String(item.id) }, item.name)));
      pick.value = String(target);
      const fine = h('details', { class: 'section' },
        h('summary', null, 'Every permission, role by role'),
        h('div', { class: 'section-body' },
          h('label', null, 'For', pick),
          ROOM_PERMISSIONS.map((perm) => {
            const how = h('select', { 'aria-label': perm.label, onchange: () => { set(target, perm.bit, how.value); draw(); } },
              h('option', { value: 'inherit' }, 'As in the space'),
              h('option', { value: 'allow' }, 'Allowed here'),
              h('option', { value: 'deny' }, 'Not allowed here'));
            how.value = stateOf(target, perm.bit);
            return h('label', { class: 'line' }, h('span', null, perm.label), how);
          })));
      fine.open = body.querySelector('details.section')?.open ?? false;
      fill(body,
        h('p', { class: 'muted' }, 'Owners, admins and administrators always see and use every room.'),
        gate(P.VIEW, 'Private room', 'Only the roles you tick can see this room. For everyone else it does not exist.',
          'There are no roles yet, so only owners and admins will see it. Make a role in the space settings first.'),
        gate(P.SEND, 'Read-only room', 'Everyone who sees the room can read it. Only the roles you tick can post.',
          'There are no roles yet, so only owners and admins will be able to post.'),
        fine,
        error.node,
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', onclick: close }, 'Cancel'),
          h('button', {
            class: 'btn primary', type: 'button',
            onclick: async () => {
              try {
                await api('PUT', `/rooms/${roomId}/overrides`, {
                  overrides: [...draft].map(([id, entry]) => ({ roleId: id, allow: entry.allow, deny: entry.deny })),
                });
                await reloadSpace(spaceId);
                close();
              } catch (err) {
                error.show(err);
              }
            },
          }, 'Save')));
    };
    draw();
  });
}
