// Starting up: which mode was asked for and what it means for the settings,
// the certificate files for HTTPS, and what the server says once it listens.
// index.js reads the environment and prints; the deciding happens here, so it
// can be tested without starting anything.

import crypto from 'node:crypto';
import fs from 'node:fs';
import tls from 'node:tls';
import { addressKind, addressText, allows, isLoopback, onlyLocal, ownAddresses, tailscaleAddress } from './network.js';

export const MODES = ['local', 'lan', 'tailnet'];

export const USAGE = `Usage: node server/index.js [--local | --lan | --tailnet]

  --local     this machine only (the default)
  --lan       every machine on your local network
  --tailnet   every machine on your Tailscale network

Settings are environment variables: PORT, HOST, DATA_DIR, ALLOW_FROM, TLS_CERT, TLS_KEY,
REGISTRATION and more. docs/HOSTING.md explains them.`;

/**
 * The mode asked for: --local, --lan or --tailnet on the command line, else MODE, else local.
 * Throws on anything it does not know.
 */
export function readMode(args = [], env = {}) {
  const asked = [];
  for (const arg of args) {
    if (!arg.startsWith('--') || !MODES.includes(arg.slice(2))) {
      throw new Error(`Unknown option "${arg}". Use --local, --lan or --tailnet.`);
    }
    asked.push(arg.slice(2));
  }
  const chosen = [...new Set(asked)];
  if (chosen.length > 1) throw new Error(`Choose one mode, not ${chosen.map((mode) => `--${mode}`).join(' and ')}.`);
  if (chosen.length === 1) return chosen[0];
  if (env.MODE === undefined || env.MODE === '') return 'local';
  const mode = String(env.MODE).trim().toLowerCase();
  if (!MODES.includes(mode)) throw new Error(`MODE must be local, lan or tailnet, got "${env.MODE}".`);
  return mode;
}

/**
 * What a mode means: the address to listen on and who may connect.
 *
 *   local    listens on 127.0.0.1; whoever reaches it may connect, which is this machine
 *   lan      listens on every IPv4 address; this machine and private networks may connect
 *   tailnet  listens on this machine's Tailscale address only; this machine and the tailnet may connect
 *
 * HOST and ALLOW_FROM, where they are set, win over the mode. Returns { mode, host, allowFrom },
 * `allowFrom` as the text parseAllowFrom reads. Throws when tailnet mode finds no Tailscale address.
 */
export function modeSettings(mode, env = {}, interfaces = {}) {
  const hostSet = env.HOST !== undefined && env.HOST !== '';
  let host = '127.0.0.1';
  let allowFrom = 'any';
  if (mode === 'lan') {
    host = '0.0.0.0';
    allowFrom = 'lan';
  } else if (mode === 'tailnet') {
    allowFrom = 'tailnet';
    if (!hostSet) {
      host = tailscaleAddress(interfaces);
      if (!host) {
        throw new Error('No Tailscale address was found on this machine. Start Tailscale and sign in (tailscale up), then start Harmonize again. To listen on another address, set HOST.');
      }
    }
  }
  return { mode, host: hostSet ? env.HOST : host, allowFrom: env.ALLOW_FROM ?? allowFrom };
}

const WHY = { ENOENT: 'there is no such file', EACCES: 'this account may not read it', EPERM: 'this account may not read it', EISDIR: 'it is a folder, not a file' };

/**
 * Reads the certificate and key that TLS_CERT and TLS_KEY name, both in PEM form. Returns null
 * when neither is set, else { cert, key, names }: `names` are the names the certificate is for.
 * Throws with a message that says which file is wrong and why.
 */
export function loadTls(certPath, keyPath) {
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    throw new Error(`HTTPS needs both TLS_CERT and TLS_KEY, and only ${certPath ? 'TLS_CERT' : 'TLS_KEY'} is set.`);
  }
  const read = (name, file) => {
    try {
      return fs.readFileSync(file);
    } catch (err) {
      throw new Error(`${name} could not be read: ${file} (${WHY[err.code] ?? err.code ?? err.message}).`);
    }
  };
  const cert = read('TLS_CERT', certPath);
  const key = read('TLS_KEY', keyPath);
  let names = [];
  try {
    names = (new crypto.X509Certificate(cert).subjectAltName ?? '').split(',')
      .map((entry) => /^\s*DNS:(.+)$/.exec(entry)?.[1].trim())
      .filter((name) => name && /^[a-z0-9.-]+$/i.test(name));
  } catch {
    throw new Error(`TLS_CERT is not a certificate in PEM form: ${certPath}. It should begin with "-----BEGIN CERTIFICATE-----".`);
  }
  try {
    tls.createSecureContext({ cert, key });
  } catch (err) {
    throw new Error(`TLS_KEY does not work with TLS_CERT (${err.message}). TLS_KEY must be the private key of that certificate, in PEM form and without a passphrase: ${keyPath}`);
  }
  return { cert, key, names };
}

const LABELS = { lan: 'Your network', tailnet: 'Tailscale', public: 'Internet' };

/**
 * What the server says once it is listening, as lines: the addresses people can use, who may
 * connect, whether sign-up is open, and one warning when other machines can reach it with
 * sign-up open or without HTTPS.
 *
 * info: { mode, host, port, https, names, allowFrom (as parseAllowFrom returns it), registration,
 *         trustProxy, secureCookies, interfaces, dataDir, stunPort, container, colour }
 */
export function startupLines(info) {
  const { host, port, allowFrom } = info;
  const scheme = info.https ? 'https' : 'http';
  const usual = info.https ? 443 : 80;
  const url = (name) => `${scheme}://${name.includes(':') ? `[${name}]` : name}${port === usual ? '' : `:${port}`}`;
  const loopback = host === 'localhost' || isLoopback(host);
  const everywhere = host === '0.0.0.0' || host === '::';
  const paint = (code, text) => (info.colour ? `\u001b[${code}m${text}\u001b[0m` : text);

  const rows = [];
  if (info.container) {
    rows.push(['Address', `${scheme} on the address and port this container is published on`]);
  } else {
    if (loopback) rows.push(['This machine', url(addressText(host) ?? host)]);
    else if (everywhere) rows.push(['This machine', url('127.0.0.1')]);
    const others = everywhere
      ? ownAddresses(info.interfaces).filter((entry) => host === '::' || entry.family === 4)
      : loopback ? [] : [{ address: addressText(host) ?? host, kind: addressKind(host) ?? 'lan' }];
    // An address of this machine is shown only if the machines next to it may connect.
    for (const entry of others) {
      if (allows(allowFrom, entry.address)) rows.push([LABELS[entry.kind] ?? 'Address', url(entry.address)]);
    }
    for (const name of (info.https ? info.names ?? [] : []).filter((entry) => !entry.includes('*')).slice(0, 3)) {
      rows.push(['By name', url(name)]);
    }
  }
  if (info.trustProxy) rows.push(['Behind a proxy', 'people use the address of your proxy']);

  const alone = loopback && !info.trustProxy && !info.container;
  const shutOut = alone && !allows(allowFrom, host === 'localhost' ? '127.0.0.1' : host);
  rows.push(['Who may connect', shutOut ? `nobody: it listens on ${host} only, and ALLOW_FROM=${allowFrom.text} leaves this machine out`
    : alone ? `this machine only (it listens on ${host})`
      : `${allowFrom.said} (ALLOW_FROM=${allowFrom.text})`]);
  rows.push(['New accounts', info.registration === 'open' ? 'open: anyone who can connect may sign up' : 'closed: nobody new can sign up']);
  rows.push(['Data', info.dataDir]);
  if (info.stunPort) rows.push(['Calls', `UDP port ${info.stunPort}, so browsers on different networks can find each other`]);

  const reachable = !alone && !onlyLocal(allowFrom);
  const open = info.registration === 'open';
  const plain = !info.https && !info.secureCookies;
  let warning = null;
  if (reachable && open && plain) {
    warning = 'Other machines can reach this server, sign-up is open and there is no HTTPS: anyone who connects can make an account, and browsers allow calls only on HTTPS or localhost.';
  } else if (reachable && open) {
    warning = 'Other machines can reach this server and sign-up is open: anyone who connects can make an account. Set REGISTRATION=closed once your people are in.';
  } else if (reachable && plain) {
    warning = 'Other machines reach this server without HTTPS, so they get text chat only: browsers allow the microphone, camera and screen sharing only on HTTPS or localhost.';
  }

  const width = Math.max(...rows.map(([label]) => label.length)) + 3;
  const headline = alone ? 'Harmonize is running.'
    : info.mode === 'lan' ? 'Harmonize is running for your local network.'
      : info.mode === 'tailnet' ? 'Harmonize is running for your tailnet.'
        : 'Harmonize is running.';
  return [
    paint('1', headline),
    '',
    ...rows.map(([label, value]) => `  ${paint('2', label.padEnd(width))}${value}`),
    ...(warning ? ['', `  ${paint('33', `Warning: ${warning}`)} See docs/HOSTING.md.`] : []),
    '',
  ];
}
