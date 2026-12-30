// Polls: asking one, and the way a poll is shown and answered in a message.

import { h, fill, appendAll, icon } from './dom.js';

const LASTS = [[0, 'Until I close it'], [3600, '1 hour'], [14400, '4 hours'], [86400, '1 day'], [259200, '3 days'], [604800, '1 week'], [1209600, '2 weeks'], [2592000, '30 days']];
const MAX_OPTIONS = 10;
const stamp = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Whether a poll takes no more votes. A poll with an end time closes by itself. */
export const pollClosed = (poll, now = Date.now()) => poll.closed || poll.closedAt !== null || (poll.closesAt !== null && poll.closesAt <= now);

/** The dialog that asks a poll in a room. */
export function openPollComposer(ctx, roomId) {
  const { api, openDialog } = ctx;
  openDialog('Ask a poll', (body, close) => {
    const question = h('input', { maxlength: '300', required: true, 'aria-label': 'Question', placeholder: 'What do you want to ask?' });
    const answers = h('div', { class: 'poll-answers' });
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const multiple = h('input', { type: 'checkbox' });
    const lasts = h('select', { 'aria-label': 'How long the poll stays open' }, LASTS.map(([value, label]) => h('option', { value: String(value) }, label)));
    const more = h('button', { class: 'btn', type: 'button', onclick: () => { addAnswer(); answers.lastElementChild.querySelector('input').focus(); } }, 'Add an answer');
    const send = h('button', { class: 'btn primary', type: 'submit' }, 'Ask');

    const renumber = () => {
      const rows = [...answers.children];
      rows.forEach((row, index) => {
        const input = row.querySelector('input');
        input.setAttribute('aria-label', `Answer ${index + 1}`);
        input.placeholder = `Answer ${index + 1}`;
        row.querySelector('button').disabled = rows.length <= 2;
      });
      more.disabled = rows.length >= MAX_OPTIONS;
    };
    function addAnswer() {
      if (answers.children.length >= MAX_OPTIONS) return;
      const row = h('div', { class: 'row' },
        h('input', { maxlength: '100' }),
        h('button', { class: 'icon-btn', type: 'button', title: 'Remove this answer', 'aria-label': 'Remove this answer', onclick: () => { row.remove(); renumber(); } }, icon('close')));
      answers.append(row);
      renumber();
    }
    addAnswer();
    addAnswer();

    const form = h('form', {
      class: 'form',
      onsubmit: async (event) => {
        event.preventDefault();
        error.hidden = true;
        const options = [...answers.querySelectorAll('input')].map((input) => input.value.trim()).filter(Boolean);
        const fail = (message) => {
          error.textContent = message;
          error.hidden = false;
        };
        if (!question.value.trim()) return fail('Write the question first.');
        if (options.length < 2) return fail('A poll needs at least two answers.');
        if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) return fail('Each answer must be different.');
        send.disabled = true;
        try {
          const { message } = await api('POST', `/rooms/${roomId}/messages`, {
            poll: { question: question.value, options, multiple: multiple.checked, closesIn: Number(lasts.value) },
          });
          ctx.addMessage(message);
          close();
        } catch (err) {
          fail(err.message);
          send.disabled = false;
        }
        return undefined;
      },
    },
    h('label', null, 'Question', question),
    h('fieldset', { class: 'plain' }, h('legend', null, 'Answers'), answers, h('div', { class: 'row' }, more)),
    h('label', { class: 'perm' }, multiple, h('span', null, 'People may pick more than one answer')),
    h('label', null, 'Stays open', lasts),
    h('p', { class: 'muted' }, 'Everyone who can read this room can vote, and everyone can see who voted for what.'),
    error,
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: close }, 'Cancel'), send));
    body.append(form);
    question.focus();
  });
}

/** Who voted for what. */
function openVoters(ctx, poll) {
  ctx.openDialog(poll.question, (body) => {
    appendAll(body, poll.options.map((option) => h('section', { class: 'poll-voters' },
      h('h3', null, `${option.label} · ${option.userIds.length}`),
      option.userIds.length > 0
        ? h('ul', null, option.userIds.map((userId) => h('li', null, ctx.nameOf(userId))))
        : h('p', { class: 'muted' }, 'Nobody yet.'))));
  });
}

/**
 * A poll inside a message. Every answer is a button that shows its share as a
 * number and a bar; your own picks carry a tick and the words "your pick".
 */
export function pollNode(ctx, message, { canClose = false } = {}) {
  const { poll } = message;
  const me = ctx.state.me.id;
  const closed = pollClosed(poll);
  const voters = new Set(poll.options.flatMap((option) => option.userIds));
  const mine = poll.options.filter((option) => option.userIds.includes(me)).map((option) => option.id);
  const box = h('div', { class: `poll${closed ? ' closed' : ''}` });

  const vote = async (optionId) => {
    const picked = mine.includes(optionId);
    const options = poll.multiple
      ? (picked ? mine.filter((id) => id !== optionId) : [...mine, optionId])
      : (picked ? [] : [optionId]);
    for (const button of box.querySelectorAll('.poll-option')) button.disabled = true;
    try {
      const { poll: updated } = await ctx.api('PUT', `/messages/${message.id}/poll/votes`, { options });
      ctx.applyPoll(message.roomId, message.id, updated);
    } catch (err) {
      ctx.toast(err.message);
      ctx.redraw();
    }
  };

  const options = poll.options.map((option) => {
    const count = option.userIds.length;
    const share = voters.size === 0 ? 0 : Math.round((count / voters.size) * 100);
    const picked = mine.includes(option.id);
    const fillBar = h('span', { class: 'poll-fill', 'aria-hidden': 'true' });
    fillBar.style.width = `${share}%`;
    return h('button', {
      class: `poll-option${picked ? ' mine' : ''}`, type: 'button', disabled: closed, 'aria-pressed': String(picked),
      'aria-label': `${option.label}: ${count === 1 ? '1 vote' : `${count} votes`}, ${share} percent${picked ? ', your pick' : ''}`,
      onclick: () => vote(option.id),
    },
    fillBar,
    h('span', { class: 'poll-label' }, picked && icon('check'), option.label),
    h('span', { class: 'poll-count' }, picked && h('span', { class: 'poll-own' }, 'Your pick'), `${count} · ${share}%`));
  });

  const state = closed
    ? (poll.closedAt !== null ? `Closed ${stamp.format(poll.closedAt)}` : `Closed ${stamp.format(poll.closesAt)}`)
    : (poll.closesAt !== null ? `Open until ${stamp.format(poll.closesAt)}` : 'Open');
  fill(box,
    h('div', { class: 'poll-question' }, poll.question),
    h('div', { class: 'poll-options', role: 'group', 'aria-label': poll.question }, options),
    h('div', { class: 'poll-foot' },
      h('span', null, `${voters.size === 1 ? '1 person has' : `${voters.size} people have`} voted · ${state}${closed ? '' : poll.multiple ? ' · Pick any' : ' · Pick one'}`),
      voters.size > 0 && h('button', { class: 'link', type: 'button', onclick: () => openVoters(ctx, poll) }, 'Who voted'),
      canClose && !closed && h('button', {
        class: 'link', type: 'button',
        onclick: async () => {
          if (!(await ctx.confirmDialog('Close this poll?', 'Nobody will be able to vote or change their vote, and it cannot be opened again.', 'Close poll'))) return;
          try {
            const { poll: updated } = await ctx.api('POST', `/messages/${message.id}/poll/close`);
            ctx.applyPoll(message.roomId, message.id, updated);
          } catch (err) {
            ctx.toast(err.message);
          }
        },
      }, 'Close poll')));
  return box;
}
