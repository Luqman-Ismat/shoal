// Uploads and the way attached files are shown.

import { h } from './dom.js';

export const fileUrl = (token) => `/api/files/${token}`;

export function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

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

/** One attached file: a picture, a player, or a link to download it. */
export function attachmentNode(file, { onLoad } = {}) {
  const url = fileUrl(file.token);
  if (file.kind === 'image') {
    const img = h('img', { src: url, alt: file.name, loading: 'lazy', onload: onLoad });
    if (file.width && file.height) {
      // Keep the picture's place before it loads, so the log does not jump.
      const scale = Math.min(1, MAX_W / file.width, MAX_H / file.height);
      img.width = Math.round(file.width * scale);
      img.height = Math.round(file.height * scale);
    }
    return h('a', { class: 'attachment image', href: url, target: '_blank', rel: 'noopener', title: file.name }, img);
  }
  if (file.kind === 'video') {
    return h('video', { class: 'attachment video', src: url, controls: true, preload: 'metadata', title: file.name, onloadedmetadata: onLoad });
  }
  if (file.kind === 'audio') {
    return h('div', { class: 'attachment audio' },
      h('span', { class: 'file-name' }, file.name),
      h('audio', { src: url, controls: true, preload: 'none' }));
  }
  return h('a', { class: 'attachment file', href: url, download: file.name },
    h('span', { class: 'file-name' }, file.name),
    h('span', { class: 'file-size' }, fileSize(file.size)));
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
