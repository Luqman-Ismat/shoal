import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;

const port = Number(env.PORT ?? 4517);
const host = env.HOST ?? '127.0.0.1';
const dataDir = path.resolve(env.DATA_DIR ?? path.join(root, 'data'));

const maxUploadMb = Number(env.MAX_UPLOAD_MB ?? 100);
if (!Number.isFinite(maxUploadMb) || maxUploadMb <= 0) {
  console.error(`MAX_UPLOAD_MB must be a number above 0, got "${env.MAX_UPLOAD_MB}".`);
  process.exit(1);
}

const maxEmoji = Number(env.MAX_EMOJI ?? 500);
if (!Number.isInteger(maxEmoji) || maxEmoji < 0) {
  console.error(`MAX_EMOJI must be a whole number, 0 or more, got "${env.MAX_EMOJI}".`);
  process.exit(1);
}

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be a number from 0 to 65535, got "${env.PORT}".`);
  process.exit(1);
}

fs.mkdirSync(dataDir, { recursive: true });

const app = createApp({
  dbPath: path.join(dataDir, 'harmonize.db'),
  secureCookies: env.SECURE_COOKIES === '1',
  trustProxy: env.TRUST_PROXY === '1',
  registration: env.REGISTRATION === 'closed' ? 'closed' : 'open',
  maxUploadBytes: Math.floor(maxUploadMb * 1024 * 1024),
  maxEmoji,
  linkPreviews: env.LINK_PREVIEWS !== 'off',
});

app.server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : err);
  process.exit(1);
});

app.server.listen(port, host, () => {
  const shown = host.includes(':') ? `[${host}]` : host;
  console.log(`Harmonize is running at http://${shown}:${app.server.address().port}`);
  console.log(`Data is stored in ${dataDir}`);
});

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.close().then(() => process.exit(0));
  });
}
