// What an attached file is, in words, and which viewer (if any) can show it.
// Pure functions: nothing here touches the page.

export const fileUrl = (token) => `/api/files/${token}`;

export function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** The part of a name after its last dot, in lower case. */
export function extension(name) {
  const at = String(name ?? '').lastIndexOf('.');
  return at > 0 ? String(name).slice(at + 1).toLowerCase() : '';
}

const TYPE_WORDS = {
  'image/png': 'PNG picture', 'image/jpeg': 'JPEG picture', 'image/gif': 'GIF picture', 'image/webp': 'WebP picture',
  'image/avif': 'AVIF picture', 'image/bmp': 'BMP picture', 'image/x-icon': 'Icon', 'image/svg+xml': 'SVG picture',
  'image/tiff': 'TIFF picture', 'image/heic': 'HEIC picture', 'image/jxl': 'JPEG XL picture',
  'video/mp4': 'MP4 video', 'video/quicktime': 'QuickTime video', 'video/webm': 'WebM video',
  'video/x-matroska': 'Matroska video', 'video/ogg': 'Ogg video',
  'audio/mpeg': 'MP3 audio', 'audio/mp4': 'M4A audio', 'audio/aac': 'AAC audio', 'audio/ogg': 'Ogg audio',
  'audio/webm': 'WebM audio', 'audio/x-matroska': 'Matroska audio', 'audio/wav': 'WAV audio', 'audio/flac': 'FLAC audio',
  'application/pdf': 'PDF document', 'application/zip': 'Zip archive',
};

const EXT_WORDS = {
  pdf: 'PDF document', docx: 'Word document', doc: 'Word 97 document', xlsx: 'Excel workbook', xlsm: 'Excel workbook',
  xls: 'Excel 97 workbook', pptx: 'PowerPoint slides', csv: 'CSV table', tsv: 'TSV table', txt: 'Text file',
  md: 'Markdown file', json: 'JSON file', log: 'Log file', zip: 'Zip archive', svg: 'SVG picture',
  tif: 'TIFF picture', tiff: 'TIFF picture', heic: 'HEIC picture', heif: 'HEIC picture', jxl: 'JPEG XL picture',
  opus: 'Opus audio', m4v: 'M4V video', mkv: 'Matroska video', mov: 'QuickTime video',
};

// Files that are text all the way through, by the end of their name. They are
// only ever shown as plain text, so it does no harm for the list to be long.
const PROSE = new Set(['txt', 'md', 'markdown', 'log', 'rst', 'text', 'srt', 'vtt']);
const CODE = new Set([
  'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'xml', 'html', 'htm', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp',
  'cs', 'php', 'pl', 'lua', 'r', 'sql', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'diff', 'patch', 'tex', 'gradle',
  'properties', 'gitignore', 'dockerfile', 'makefile', 'vue', 'svelte', 'dart', 'ex', 'exs', 'erl', 'hs', 'clj', 'scala',
]);

const UNKNOWN = 'application/octet-stream';

/**
 * Describes a stored file: { view, label, icon, prose }.
 *
 * `view` names the viewer that opens it, or is null when it can only be downloaded:
 *   picture   a picture every browser draws (shown through <img> only, SVG included)
 *   tiff      a TIFF picture: drawn by the browser where it can, decoded here where it cannot
 *   rare      a picture only some browsers draw (HEIC, JPEG XL): tried, else offered as a download
 *   video, audio, pdf, docx, xlsx, csv, text
 *
 * The server works a file's type out from its bytes. The end of the name is only a hint
 * for what the bytes cannot say: which kind of zip this is, and that plain text is text.
 * A file stored before the server knew a type (it says "octet-stream") goes by its name,
 * and the viewer then checks the bytes itself.
 */
export function describeFile(file) {
  const type = file.type || UNKNOWN;
  const ext = extension(file.name);
  const loose = type === UNKNOWN;
  const words = (fallback) => TYPE_WORDS[type] ?? fallback;

  if (file.kind === 'image') return { view: 'picture', label: words('Picture'), icon: 'picture' };
  if (file.kind === 'video') return { view: 'video', label: ext === 'm4v' ? 'M4V video' : words('Video'), icon: 'film' };
  if (file.kind === 'audio') return { view: 'audio', label: ext === 'opus' ? 'Opus audio' : words('Audio'), icon: 'voice' };

  if (type === 'application/pdf' || (loose && ext === 'pdf')) return { view: 'pdf', label: 'PDF document', icon: 'doc' };
  if (type === 'image/svg+xml' || (loose && ext === 'svg')) return { view: 'picture', label: 'SVG picture', icon: 'picture' };
  if (type === 'image/tiff' || (loose && (ext === 'tif' || ext === 'tiff'))) return { view: 'tiff', label: 'TIFF picture', icon: 'picture' };
  if (type === 'image/heic' || (loose && (ext === 'heic' || ext === 'heif'))) return { view: 'rare', label: 'HEIC picture', icon: 'picture' };
  if (type === 'image/jxl' || (loose && ext === 'jxl')) return { view: 'rare', label: 'JPEG XL picture', icon: 'picture' };
  if (type === 'application/zip' || loose) {
    if (ext === 'docx') return { view: 'docx', label: 'Word document', icon: 'doc' };
    if (ext === 'xlsx' || ext === 'xlsm') return { view: 'xlsx', label: 'Excel workbook', icon: 'sheet' };
  }
  if (loose) {
    if (ext === 'csv' || ext === 'tsv') return { view: 'csv', label: EXT_WORDS[ext], icon: 'sheet' };
    if (PROSE.has(ext)) return { view: 'text', label: EXT_WORDS[ext] ?? 'Text file', icon: 'doc', prose: true };
    if (CODE.has(ext)) return { view: 'text', label: EXT_WORDS[ext] ?? `${ext.toUpperCase()} file`, icon: 'doc', prose: false };
  }
  const label = words(null) && type !== 'application/zip' ? words(null) : EXT_WORDS[ext] ?? (type === 'application/zip' ? 'Zip archive' : ext && ext.length <= 8 ? `${ext.toUpperCase()} file` : 'File');
  return { view: null, label, icon: 'file' };
}

/** True for what the lightbox steps through: the pictures and videos of one message. */
export const inGallery = (file) => ['picture', 'tiff', 'rare', 'video'].includes(describeFile(file).view);
