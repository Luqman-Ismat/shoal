// What a space's admins see in its settings: invite links, banned people and
// the audit log. Each part loads when it is opened.

import { h, fill } from './dom.js';

const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export const INVITE_USES = [[0, 'No limit'], [1, '1 use'], [5, '5 uses'], [10, '10 uses'], [25, '25 uses'], [100, '100 uses']];
export const INVITE_LASTS = [[1800, '30 minutes'], [3600, '1 hour'], [86400, '1 day'], [604800, '7 days'], [2592000, '30 days'], [0, 'Never expires']];

export function duration(seconds) {
  if (seconds < 60) return `${seconds} seconds`;
  if (seconds < 3600) return seconds === 60 ? '1 minute' : `${Math.round(seconds / 60)} minutes`;
  if (seconds < 86400) return seconds === 3600 ? '1 hour' : `${Math.round(seconds / 3600)} hours`;
  return seconds === 86400 ? '1 day' : `${Math.round(seconds / 86400)} days`;
}

const name = (person) => (person ? person.displayName : 'someone who has left');

/** One audit entry as a sentence. */
function sentence(entry) {
  const { action, detail = {}, target } = entry;
  const room = detail.room ? `≈ ${detail.room}` : 'a room';
  switch (action) {
    case 'space.update': return `renamed the space to ${detail.name}`;
    case 'member.role': return detail.role === 'owner' ? `handed ownership to ${name(target)}` : `made ${name(target)} ${detail.role === 'admin' ? 'an admin' : 'a member'}`;
    case 'member.kick': return `removed ${name(target)}`;
    case 'member.ban': return `banned ${name(target)}${detail.reason ? `: ${detail.reason}` : ''}`;
    case 'member.unban': return `lifted the ban on ${name(target)}`;
    case 'member.timeout': return `timed out ${name(target)} for ${duration(detail.seconds ?? 0)}`;
    case 'member.timeout.end': return `ended the timeout of ${name(target)}`;
    case 'room.create': return `created ${detail.kind === 'voice' ? 'the voice room ' : ''}${room}`;
    case 'voice.silence': return `silenced ${name(target)} in ${room}`;
    case 'voice.unsilence': return `let ${name(target)} speak again in ${room}`;
    case 'voice.disconnect': return `took ${name(target)} out of the call in ${room}`;
    case 'room.update': return `changed ${room}`;
    case 'room.delete': return `deleted ${room}`;
    case 'message.delete': return `deleted a message by ${name(target)} in ${room}`;
    case 'message.pin': return `pinned a message by ${name(target)} in ${room}`;
    case 'message.unpin': return `unpinned a message by ${name(target)} in ${room}`;
    case 'role.create': return `created the role ${detail.role}`;
    case 'role.update': return detail.role === 'everyone' ? 'changed what everyone may do' : `changed the role ${detail.role}`;
    case 'role.delete': return `deleted the role ${detail.role}`;
    case 'role.order': return 'changed the order of the roles';
    case 'member.roles': return [
      detail.added?.length ? `gave ${name(target)} ${detail.added.join(', ')}` : '',
      detail.removed?.length ? `took ${detail.removed.join(', ')} from ${name(target)}` : '',
    ].filter(Boolean).join(' and ') || `changed the roles of ${name(target)}`;
    case 'room.permissions': return `changed who may do what in ${room}`;
    case 'room.arrange': return 'rearranged the rooms';
    case 'category.create': return `created the category ${detail.category}`;
    case 'category.update': return `renamed a category to ${detail.category}`;
    case 'category.delete': return `deleted the category ${detail.category}`;
    case 'emoji.create': return `added the emoji :${detail.emoji}:`;
    case 'emoji.update': return `renamed the emoji :${detail.was}: to :${detail.emoji}:`;
    case 'emoji.delete': return `removed the emoji :${detail.emoji}:`;
    case 'connection.add': return `connected the server ${detail.name} (${detail.host}) for commands`;
    case 'connection.update': return `changed the connected server ${detail.name}`;
    case 'connection.remove': return `disconnected the server ${detail.name}`;
    case 'builtin.switch': return detail.enabled ? `switched on ${detail.name}, which is built in` : `switched off ${detail.name}, which is built in`;
    case 'connection.reads': return detail.tools?.length
      ? `let these commands of ${detail.name} read the room they are run in: ${detail.tools.map((tool) => `/${tool}`).join(', ')}`
      : `stopped the commands of ${detail.name} reading rooms`;
    case 'timer.add': return `set a timer for /${detail.tool} of ${detail.server} in \u2248 ${detail.room}`;
    case 'timer.update': return detail.enabled ? `changed or started the timer for /${detail.tool}` : `stopped the timer for /${detail.tool}`;
    case 'timer.remove': return `removed the timer for /${detail.tool}`;
    case 'poll.close': return `closed a poll by ${name(target)} in ${room}`;
    default: return action;
  }
}

/** A part that fetches its content the first time it is opened. */
function section(title, load) {
  const body = h('div', { class: 'section-body' });
  let loaded = false;
  const refresh = async () => {
    fill(body, h('p', { class: 'muted' }, 'Loading…'));
    try {
      fill(body, await load(refresh));
    } catch (err) {
      fill(body, h('p', { class: 'form-error', role: 'alert' }, err.message));
    }
  };
  return h('details', {
    class: 'section',
    ontoggle: (event) => {
      if (event.target.open && !loaded) {
        loaded = true;
        refresh();
      }
    },
  }, h('summary', null, title), body);
}

export function adminSections({ space, api, toast, show = { invites: true, bans: true, audit: true } }) {
  const act = (label, run, refresh) => h('button', {
    class: 'btn mini', type: 'button',
    onclick: async (event) => {
      event.target.disabled = true;
      try {
        await run();
        await refresh();
      } catch (err) {
        event.target.disabled = false;
        toast(err.message);
      }
    },
  }, label);

  const invites = section('Invite links', async (refresh) => {
    const { invites: list } = await api('GET', `/spaces/${space.id}/invites`);
    if (list.length === 0) return h('p', { class: 'muted' }, 'No invite links are open.');
    return list.map((invite) => h('div', { class: 'entry' },
      h('div', null,
        h('code', null, invite.code),
        h('p', { class: 'muted' },
          `${invite.uses}${invite.maxUses ? ` of ${invite.maxUses}` : ''} ${invite.uses === 1 && !invite.maxUses ? 'use' : 'uses'} · `,
          invite.expiresAt === null ? 'never expires' : `until ${when.format(invite.expiresAt)}`)),
      act('Revoke', () => api('DELETE', `/invites/${invite.code}`), refresh)));
  });

  const bans = section('Banned people', async (refresh) => {
    const { bans: list } = await api('GET', `/spaces/${space.id}/bans`);
    if (list.length === 0) return h('p', { class: 'muted' }, 'Nobody is banned.');
    return list.map((ban) => h('div', { class: 'entry' },
      h('div', null,
        h('strong', null, ban.user.displayName), ` @${ban.user.username}`,
        h('p', { class: 'muted' }, `${when.format(ban.createdAt)}${ban.reason ? ` · ${ban.reason}` : ''}`)),
      act('Lift ban', () => api('DELETE', `/spaces/${space.id}/bans/${ban.user.id}`), refresh)));
  });

  const audit = section('Audit log', async () => {
    const list = h('div', { class: 'audit' });
    const more = h('button', { class: 'btn mini', type: 'button', hidden: true }, 'Earlier entries');
    let before = null;
    const page = async () => {
      const data = await api('GET', `/spaces/${space.id}/audit${before ? `?before=${before}` : ''}`);
      for (const entry of data.entries) {
        list.append(h('p', { class: 'audit-entry' },
          h('time', { datetime: new Date(entry.createdAt).toISOString() }, when.format(entry.createdAt)),
          h('span', null, h('strong', null, name(entry.actor)), ` ${sentence(entry)}`)));
      }
      before = data.entries.at(-1)?.id ?? before;
      more.hidden = !data.hasMore;
      if (!before) list.append(h('p', { class: 'muted' }, 'Nothing has been recorded yet.'));
    };
    more.addEventListener('click', () => page().catch((err) => toast(err.message)));
    await page();
    return [list, more];
  });

  return [show.invites && invites, show.bans && bans, show.audit && audit].filter(Boolean);
}
