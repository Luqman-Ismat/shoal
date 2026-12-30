// Link previews: when a message carries a link, the server reads the page once
// and keeps its title, description and picture with the message. The picture is
// stored here, so readers never contact the linked site themselves. All the
// fetching goes through server/fetch.js, which refuses anything that is not
// the public internet. The author, or whoever manages messages, can remove a
// message's previews; the operator can turn the feature off.

import { safeFetch, readPage, decodeText } from './fetch.js';
import { sniff, imageSize } from './files.js';

const LINK = /https?:\/\/[^\s<>]*[^\s<>.,;:!?)\]}'"]/g;
const PER_MESSAGE = 3;
const PAGE_BYTES = 512 * 1024;
const IMAGE_BYTES = 3 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const AT_ONCE = 4;
const WAITING_MAX = 100;
const REMEMBER_MS = 10 * 60 * 1000;
const REMEMBER_MAX = 200;
const USER_AGENT = 'Mozilla/5.0 (compatible; Harmonize link preview)';

/** The links a message shows as links: not the ones inside code or hidden text. The first few, each once. */
export function linksIn(body) {
  const plain = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ').replace(/\|\|[^|\n]+\|\|/g, ' ');
  return [...new Set(plain.match(LINK) ?? [])].slice(0, PER_MESSAGE);
}

export function createPreviews({ db, files, hub, marks, config, withinLimit, loadMessage, roomAudience, ROOM_COLS, HttpError }) {
  const enabled = config.linkPreviews;
  const unsafeLocal = config.previewsUnsafeLocal;
  const stopper = new AbortController();
  const waiting = [];
  const pages = new Map(); // url -> { at, page }: what a page said, kept for a while
  let active = 0;
  let stopped = false;

  /** messageId -> its previews, in the order the links appear. */
  function forMessages(messageIds) {
    const byMessage = new Map();
    if (messageIds.length === 0) return byMessage;
    const rows = db.allUncached(
      `SELECT p.message_id AS messageId, p.url, p.title, p.description, p.site, p.image, f.width, f.height
       FROM previews p LEFT JOIN files f ON f.token = p.image
       WHERE p.message_id IN (${marks(messageIds)}) ORDER BY p.id`,
      ...messageIds,
    );
    for (const row of rows) {
      const preview = {
        url: row.url, title: row.title, description: row.description, site: row.site,
        image: row.image ? { token: row.image, width: row.width, height: row.height } : null,
      };
      const list = byMessage.get(row.messageId);
      if (list) list.push(preview);
      else byMessage.set(row.messageId, [preview]);
    }
    return byMessage;
  }

  /** The stored pictures of a message's previews, to delete with the message. */
  const images = (messageId) => db.all('SELECT image FROM previews WHERE message_id = ? AND image IS NOT NULL', messageId).map((row) => row.image);

  /** Removes the previews of links a message no longer carries. */
  function prune(messageId, keep) {
    const rows = db.all('SELECT id, url, image FROM previews WHERE message_id = ?', messageId);
    const gone = rows.filter((row) => !keep.includes(row.url));
    for (const row of gone) db.run('DELETE FROM previews WHERE id = ?', row.id);
    files.remove(gone.map((row) => row.image).filter(Boolean));
    return rows.filter((row) => keep.includes(row.url)).map((row) => row.url);
  }

  function announce(messageId) {
    const room = db.get(`SELECT ${ROOM_COLS} FROM rooms WHERE id = (SELECT room_id FROM messages WHERE id = ?)`, messageId);
    if (room) hub.send(roomAudience(room), { type: 'message.edit', message: loadMessage(messageId) });
  }

  /** What a page says about itself, fetched at most once in a while. */
  async function look(url) {
    const known = pages.get(url);
    if (known && Date.now() - known.at < REMEMBER_MS) return known.page;
    const res = await safeFetch(url, {
      maxBytes: PAGE_BYTES, truncate: true, unsafeLocal, signal: stopper.signal, userAgent: USER_AGENT,
      accept: 'text/html,application/xhtml+xml;q=0.9',
      accepts: (type) => type === 'text/html' || type === 'application/xhtml+xml',
    });
    const page = res ? readPage(decodeText(res.body, res.charset), res.url) : null;
    if (page?.image) {
      // The picture's address may be written relative to the page.
      try {
        page.image = new URL(page.image, res.url).href;
      } catch {
        page.image = null;
      }
    }
    if (stopper.signal.aborted) return null;
    if (pages.size >= REMEMBER_MAX) pages.delete(pages.keys().next().value);
    pages.set(url, { at: Date.now(), page });
    return page;
  }

  async function picture(page) {
    if (!page.image) return null;
    const res = await safeFetch(page.image, {
      maxBytes: IMAGE_BYTES, truncate: false, unsafeLocal, signal: stopper.signal, userAgent: USER_AGENT,
      accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif',
      accepts: (type) => type.startsWith('image/'),
    });
    // What it is comes from its bytes, as with any file.
    if (!res || !IMAGE_TYPES.has(sniff(res.body.subarray(0, 16)).type)) return null;
    return res.body;
  }

  async function work(job) {
    let added = false;
    for (const url of job.urls) {
      const page = await look(url);
      if (stopped || !page) continue;
      const bytes = await picture(page);
      if (stopped) return;
      // The message may have been edited or deleted while the page was being read.
      const now = db.get('SELECT body, author_id AS authorId, no_previews AS off FROM messages WHERE id = ?', job.messageId);
      if (!now || now.off || !linksIn(now.body).includes(url)) continue;
      if (db.get('SELECT 1 AS ok FROM previews WHERE message_id = ? AND url = ?', job.messageId, url)) continue;
      let token = null;
      if (bytes) {
        const size = imageSize(bytes) ?? (page.width && page.height ? { width: page.width, height: page.height } : { width: null, height: null });
        token = files.put(bytes, { ownerId: now.authorId, name: 'preview', ...size }).token;
      }
      db.run('INSERT INTO previews (message_id, url, title, description, site, image, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        job.messageId, url, page.title, page.description, page.site, token, Date.now());
      added = true;
    }
    if (added && !stopped) announce(job.messageId);
  }

  function pump() {
    while (!stopped && active < AT_ONCE && waiting.length > 0) {
      const job = waiting.shift();
      active += 1;
      work(job).catch((err) => { if (!stopped) config.log.error(err); }).finally(() => {
        active -= 1;
        pump();
      });
    }
  }

  /**
   * Brings a message's previews in line with its text: drops the ones whose
   * link is gone, and reads the pages of new links in the background. Call it
   * after the message is saved and before it is sent out.
   */
  function sync(messageId, authorId, body) {
    const off = !enabled || db.get('SELECT no_previews AS off FROM messages WHERE id = ?', messageId)?.off === 1;
    const urls = off ? [] : linksIn(body);
    const have = prune(messageId, urls);
    const missing = urls.filter((url) => !have.includes(url));
    if (missing.length === 0 || stopped || waiting.length >= WAITING_MAX) return;
    if (!withinLimit(`preview:${authorId}`, 20, 60_000)) return;
    waiting.push({ messageId, urls: missing });
    pump();
  }

  function stop() {
    stopped = true;
    waiting.length = 0;
    stopper.abort();
  }

  function routes(kit) {
    const { route, v, P, has, messageAccess } = kit;

    // Takes the previews off a message for good: editing it later does not bring them back.
    route('DELETE', '/messages/:id/previews', (ctx) => {
      const { message, room, perms } = messageAccess(ctx.user.id, v.id(ctx.params.id));
      const moderator = Boolean(room.spaceId) && has(perms, P.MANAGE_MESSAGES);
      if (message.authorId !== ctx.user.id && !moderator) throw new HttpError(403, 'forbidden', 'You cannot change that message.');
      db.run('UPDATE messages SET no_previews = 1 WHERE id = ?', message.id);
      prune(message.id, []);
      const updated = loadMessage(message.id);
      hub.send(roomAudience(room), { type: 'message.edit', message: updated });
      return { message: updated };
    });
  }

  return { forMessages, images, sync, stop, routes, enabled };
}
