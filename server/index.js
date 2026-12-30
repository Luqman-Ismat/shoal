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

const maxVoice = Number(env.MAX_VOICE ?? 12);
if (!Number.isInteger(maxVoice) || maxVoice < 2 || maxVoice > 50) {
  console.error(`MAX_VOICE must be a whole number from 2 to 50, got "${env.MAX_VOICE}".`);
  process.exit(1);
}

// The built in STUN server helps browsers on different networks reach each other. It is on
// when the server is set up for other machines, and off when it only serves this one.
const reachable = env.TRUST_PROXY === '1' || !['127.0.0.1', '::1', 'localhost'].includes(host);
const stunSetting = env.STUN_PORT ?? (reachable ? '3478' : 'off');
const stunPort = stunSetting === 'off' ? null : Number(stunSetting);
if (stunPort !== null && (!Number.isInteger(stunPort) || stunPort < 1 || stunPort > 65535)) {
  console.error(`STUN_PORT must be a number from 1 to 65535, or "off", got "${env.STUN_PORT}".`);
  process.exit(1);
}

let iceServers = [];
if (env.ICE_SERVERS) {
  try {
    iceServers = JSON.parse(env.ICE_SERVERS);
    const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 500;
    const good = Array.isArray(iceServers) && iceServers.length <= 8 && iceServers.every((server) =>
      server && typeof server === 'object'
      && (text(server.urls) || (Array.isArray(server.urls) && server.urls.length > 0 && server.urls.every(text)))
      && (server.username === undefined || text(server.username))
      && (server.credential === undefined || text(server.credential)));
    if (!good) throw new Error('bad shape');
    iceServers = iceServers.map(({ urls, username, credential }) => ({ urls, username, credential }));
  } catch {
    console.error('ICE_SERVERS must be a JSON list such as [{"urls":"turn:turn.example.org:3478","username":"u","credential":"p"}].');
    process.exit(1);
  }
}

const iceRelayOnly = env.ICE_RELAY_ONLY === '1';
if (iceRelayOnly && !iceServers.some((server) => [server.urls].flat().some((url) => /^turns?:/.test(url)))) {
  console.error('ICE_RELAY_ONLY=1 needs a TURN server in ICE_SERVERS, or no call could connect.');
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
  maxVoice,
  stunPort,
  stunHost: env.STUN_HOST ?? (host.includes(':') && reachable ? host : '0.0.0.0'),
  iceServers,
  iceRelayOnly,
});

app.server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : err);
  process.exit(1);
});

app.server.listen(port, host, () => {
  const shown = host.includes(':') ? `[${host}]` : host;
  console.log(`Harmonize is running at http://${shown}:${app.server.address().port}`);
  console.log(`Data is stored in ${dataDir}`);
  if (stunPort !== null) console.log(`Voice: the built in STUN server uses UDP port ${stunPort}`);
});

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.close().then(() => process.exit(0));
  });
}
