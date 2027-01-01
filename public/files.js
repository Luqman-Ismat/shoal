// Uploads and the way attached files are shown.

import { h, fill, icon } from './dom.js';
import { fileUrl, fileSize, describeFile, inGallery } from './filetypes.js';

export { fileUrl, fileSize };

/** The pixel size of a picture, so its place can be kept before it loads. */
async function imageSize(file) {
  if (!file.type.startsWith('image/') || typeof createImageBitmap !== 'function') return null;
  try {
    const bitmap = await createImageBitmap(file);
    const size = { w: bitmap.width, h: bitmap.height };
    bitmap.close();
    return size;
  } catch {
    return null;
  }
}

/** Sends a file as it is: nothing is resized or recompressed. Resolves with the stored file. */
export async function uploadFile(file) {
  const size = await imageSize(file);
  const query = new URLSearchParams({ name: file.name || 'file' });
  if (size) {
    query.set('w', String(size.w));
    query.set('h', String(size.h));
  }
  let res;
  try {
    res = await fetch(`/api/files?${query}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
  } catch {
    throw new Error('Could not reach the server.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `Upload failed (${res.status}).`), { status: res.status });
  return data.file;
}

const MAX_W = 420;
const MAX_H = 320;

// The file each attachment in the page stands for, so a picture can find the
// other pictures of its message when it is opened.
const shown = new WeakMap();

/** Opens the viewer on a file. The viewer is only fetched the first time something is opened. */
async function view(file, node, opener = null) {
  const box = node.closest('.attachments');
  const group = box && inGallery(file) ? [...box.children].map((el) => shown.get(el)).filter((other) => other && inGallery(other)) : [];
  try {
    const { openViewer } = await import('./viewer.js');
    openViewer(file, { group: group.includes(file) ? group : [file], opener });
  } catch {
    // The viewer could not be fetched: the browser can still show or save the file itself.
    window.open(fileUrl(file.token), '_blank', 'noopener');
  }
}

/** The parts of a file card: what it is, its name and size, and the ways to get at it. */
function cardParts(file, node, { note = null, open = true } = {}) {
  const about = describeFile(file);
  const url = fileUrl(file.token);
  return [
    h('span', { class: 'doc-icon' }, icon(about.icon)),
    h('span', { class: 'doc-text' },
      h('span', { class: 'file-name', title: file.name }, file.name),
      h('span', { class: 'doc-meta' }, note ?? `${about.label} \u00b7 ${fileSize(file.size)}`)),
    open && about.view && h('button', { class: 'btn doc-open', type: 'button', 'aria-label': `Open ${file.name}`, onclick: (event) => view(file, node, event.currentTarget) }, 'Open'),
    h('a', { class: 'icon-btn doc-get', href: url, download: file.name, 'aria-label': `Download ${file.name}`, title: 'Download' }, icon('download')),
  ];
}

/**
 * When a browser cannot play a sound or a video, the player gives way to a plain
 * card with the download. The node itself stays: the app keeps hold of it.
 */
function playerFailed(node, file, what) {
  node.className = 'attachment file doc';
  fill(node, cardParts(file, node, { note: `This ${what} cannot be played in this browser`, open: false }));
}

/** One attached file: a picture, a player, or a card with the ways to open and download it. */
export function attachmentNode(file, { onLoad } = {}) {
  const url = fileUrl(file.token);
  let node;
  if (file.kind === 'image') {
    const img = h('img', { src: url, alt: file.name, loading: 'lazy', onload: onLoad });
    if (file.width && file.height) {
      // Keep the picture's place before it loads, so the log does not jump.
      const scale = Math.min(1, MAX_W / file.width, MAX_H / file.height);
      img.width = Math.round(file.width * scale);
      img.height = Math.round(file.height * scale);
    }
    // A plain click opens the picture here; with a modifier key the link opens it in a tab as before.
    node = h('a', {
      class: 'attachment image', href: url, target: '_blank', rel: 'noopener', title: file.name, 'aria-label': `Open picture ${file.name}`,
      onclick: (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        view(file, node, node);
      },
    }, img);
  } else if (file.kind === 'video') {
    node = h('div', { class: 'media-box' });
    const video = h('video', {
      class: 'attachment video', src: url, controls: true, preload: 'metadata', title: file.name, onloadedmetadata: onLoad,
      onerror: () => playerFailed(node, file, 'video'),
    });
    fill(node, video, h('button', {
      class: 'icon-btn media-open', type: 'button', 'aria-label': `Open video ${file.name} larger`, title: 'Open larger',
      onclick: (event) => {
        video.pause();
        view(file, node, event.currentTarget);
      },
    }, icon('expand')));
  } else if (file.kind === 'audio') {
    node = h('div', { class: 'attachment audio' });
    fill(node,
      h('span', { class: 'file-name' }, file.name),
      h('audio', { src: url, controls: true, preload: 'none', onerror: () => playerFailed(node, file, 'sound') }));
  } else {
    node = h('div', { class: 'attachment file doc' });
    fill(node, cardParts(file, node));
  }
  shown.set(node, file);
  return node;
}

const PREVIEW_W = 360;
const PREVIEW_H = 200;

/**
 * What a link in a message points at: the site, the page's title and
 * description, and its picture. The picture comes from this server, which
 * fetched it once, so looking at a preview tells the linked site nothing.
 */
export function previewNode(preview, { onLoad } = {}) {
  const link = { href: preview.url, target: '_blank', rel: 'noopener noreferrer' };
  let picture = null;
  if (preview.image) {
    const img = h('img', { src: fileUrl(preview.image.token), alt: '', loading: 'lazy', onload: onLoad });
    if (preview.image.width && preview.image.height) {
      const scale = Math.min(1, PREVIEW_W / preview.image.width, PREVIEW_H / preview.image.height);
      img.width = Math.round(preview.image.width * scale);
      img.height = Math.round(preview.image.height * scale);
    }
    // The title is the link; the picture repeats it for the mouse only.
    picture = h('a', { ...link, class: 'preview-image', tabindex: '-1', 'aria-hidden': 'true' }, img);
  }
  return h('div', { class: 'preview' },
    h('div', { class: 'preview-text' },
      preview.site && h('span', { class: 'preview-site' }, preview.site),
      h('a', { ...link, class: 'preview-title' }, preview.title || preview.url),
      preview.description && h('p', { class: 'preview-desc' }, preview.description)),
    picture);
}
