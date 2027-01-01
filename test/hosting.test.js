// Running it yourself: who may connect, the modes, HTTPS without a proxy, and
// what the server says when it starts. Everything here listens on loopback
// only and reaches nothing outside this machine.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import {
  addressBytes, addressText, addressKind, parseAllowFrom, allows, onlyLocal, ownAddresses, tailscaleAddress,
} from '../server/network.js';
import { readMode, modeSettings, loadTls, startupLines } from '../server/startup.js';
import { startStun } from '../server/stun.js';
import { startServer, signUp, Client, pause } from './helpers.js';

/** For assert.throws: the error's own message matches. */
const saying = (pattern) => (err) => err instanceof Error && pattern.test(err.message);
const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'index.js');

// ------------------------------------------------------------ a throwaway certificate

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const whole = (number) => der(0x02, Buffer.from([number]));
const when = (date) => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`, 'latin1'));
const named = (name) => seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(name)))));
const pem = (label, bytes) => `-----BEGIN ${label}-----\n${bytes.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

/** A self-signed certificate for localhost and 127.0.0.1, made here from nothing, good for an hour. */
function selfSigned() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signedWith = seq(oid('2a8648ce3d040302')); // ECDSA with SHA-256
  const names = seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])));
  const extensions = der(0xa3, seq(seq(oid('551d11'), der(0x04, names)))); // the names it is for
  const body = seq(
    der(0xa0, whole(2)), whole(1), signedWith, named('Harmonize test'),
    seq(when(new Date(Date.now() - 60_000)), when(new Date(Date.now() + 3_600_000))),
    named('Harmonize test'), publicKey.export({ type: 'spki', format: 'der' }), extensions,
  );
  const signature = crypto.sign('sha256', body, privateKey);
  return {
    cert: pem('CERTIFICATE', seq(body, signedWith, der(0x03, Buffer.from([0]), signature))),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

/** One HTTPS request that trusts only the given certificate. */
function secureGet(port, pathname, { ca, headers = {}, method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path: pathname, method, ca, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Tries to open a realtime connection; resolves with the HTTP status it was refused with, or 101 when it opened. */
function upgrade(address, headers = {}, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(address, { headers, ...options });
    ws.once('open', () => { ws.close(); resolve(101); });
    ws.once('unexpected-response', (_, res) => { res.resume(); resolve(res.statusCode); });
    ws.once('error', reject);
  });
}

// ------------------------------------------------------------ addresses

describe('reading addresses', () => {
  test('IPv4, IPv6 in its spellings, zones and brackets', () => {
    const same = (a, b) => assert.deepEqual([...addressBytes(a)], [...addressBytes(b)], `${a} and ${b}`);
    same('192.168.1.5', '::ffff:192.168.1.5');
    same('192.168.1.5', '::ffff:c0a8:105');
    same('192.168.1.5', '0:0:0:0:0:ffff:192.168.1.5');
    same('::1', '0:0:0:0:0:0:0:1');
    same('::1', '[::1]');
    same('fe80::1%en0', 'fe80::1');
    same('FD7A:115C:A1E0::1', 'fd7a:115c:a1e0:0:0:0:0:1');
    same('2001:db8::', '2001:db8:0:0:0:0:0:0');
    same('::', '0:0:0:0:0:0:0:0');
    same('64:ff9b::1.2.3.4', '64:ff9b::102:304');
    assert.equal(addressText('::ffff:10.1.2.3'), '10.1.2.3');
    assert.equal(addressText('2001:0db8:0000:0000:0001:0000:0000:0001'), '2001:db8::1:0:0:1');
    assert.equal(addressText('fe80::1%en0'), 'fe80::1');
    assert.equal(addressText('1:0:0:2:0:0:0:3'), '1:0:0:2::3');
  });

  test('what is not an address is not read as one', () => {
    for (const text of [
      '', ' ', 'unknown', 'localhost', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1.2.3.256', '1.2.3.-4', '1.2.3.4:80', '1e1.2.3.4',
      ':', ':::', ':1:2', '1::2::3', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::8', 'g::1', '12345::', '::ffff:1.2.3', '1.2.3.4::',
      '%en0', '[::1', '192.168.1.0/24', '::1/128', '0x7f.0.0.1', '2130706433', 'a'.repeat(200),
    ]) {
      assert.equal(addressBytes(text), null, JSON.stringify(text));
    }
    for (const value of [undefined, null, 5, {}, ['127.0.0.1']]) assert.equal(addressBytes(value), null);
    assert.equal(addressText('nonsense'), null);
    assert.equal(addressKind('nonsense'), null);
  });

  test('what sort of address it is', () => {
    const kinds = {
      loopback: ['127.0.0.1', '127.255.255.254', '::1', '::ffff:127.0.0.1'],
      tailnet: ['100.64.0.0', '100.100.100.100', '100.127.255.255', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ab12:4843:cd96:625b:e014', '::ffff:100.101.102.103'],
      lan: ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.10.10', 'fe80::1', 'fc00::1', 'fd00::1', 'fd7a:115c:a1e1::1'],
      public: ['8.8.8.8', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '192.169.0.1', '11.0.0.1', '2001:db8::1', '::', '0.0.0.0', 'fec0::1'],
    };
    for (const [kind, list] of Object.entries(kinds)) {
      for (const address of list) assert.equal(addressKind(address), kind, address);
    }
  });
});

describe('ALLOW_FROM: who may connect', () => {
  const lets = (setting, address) => allows(parseAllowFrom(setting), address);

  test('nothing set, and any, let everyone in', () => {
    for (const setting of [undefined, null, 'any', 'ANY', ' any ', 'lan,any', '10.0.0.0/8, any']) {
      const allowFrom = parseAllowFrom(setting);
      assert.equal(allowFrom.any, true);
      assert.equal(allowFrom.text, 'any');
      for (const address of ['127.0.0.1', '8.8.8.8', '2001:db8::1', 'unknown', '']) assert.equal(allows(allowFrom, address), true);
    }
  });

  test('local: this machine and nothing else', () => {
    for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1']) assert.equal(lets('local', address), true, address);
    for (const address of ['10.0.0.1', '192.168.1.5', '100.100.100.100', '8.8.8.8', 'fe80::1', '::', '::2', '128.0.0.1', '126.255.255.255', '0.0.0.0']) {
      assert.equal(lets('local', address), false, address);
    }
    assert.equal(onlyLocal(parseAllowFrom('local')), true);
    assert.equal(onlyLocal(parseAllowFrom('127.0.0.1, ::1')), true);
    assert.equal(onlyLocal(parseAllowFrom('lan')), false);
    assert.equal(onlyLocal(parseAllowFrom('local,10.0.0.0/8')), false);
    assert.equal(onlyLocal(parseAllowFrom('any')), false);
  });

  test('lan: this machine, private and link-local addresses, in IPv4 and IPv6', () => {
    const inside = [
      '127.0.0.1', '::1', '10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255',
      '169.254.0.1', 'fe80::abcd', 'febf::1', 'fc00::1', 'fdff:ffff::1', 'fe80::1%en0',
      '::ffff:192.168.1.5', '::ffff:c0a8:105', '::ffff:10.9.8.7',
    ];
    const outside = [
      '9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '169.253.0.1', '169.255.0.1',
      '100.64.0.1', '100.100.100.100', '8.8.8.8', '1.1.1.1', '2001:db8::1', 'fec0::1', 'fbff::1', 'fe00::1', '::ffff:8.8.8.8', '::ffff:808:808',
    ];
    for (const address of inside) assert.equal(lets('lan', address), true, address);
    for (const address of outside) assert.equal(lets('lan', address), false, address);
  });

  test('tailnet: this machine and Tailscale addresses', () => {
    const inside = ['127.0.0.1', '::1', '100.64.0.0', '100.64.0.1', '100.101.102.103', '100.127.255.255', 'fd7a:115c:a1e0::', 'fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff', '::ffff:100.64.0.1'];
    const outside = ['100.63.255.255', '100.128.0.0', '192.168.1.5', '10.0.0.1', '8.8.8.8', 'fd7a:115c:a1e1::1', 'fd7a:115c:a1df:ffff::1', 'fd00::1', 'fe80::1', '2001:db8::1'];
    for (const address of inside) assert.equal(lets('tailnet', address), true, address);
    for (const address of outside) assert.equal(lets('tailnet', address), false, address);
  });

  test('ranges, single addresses, and lists that mix them with the words', () => {
    assert.equal(lets('192.168.1.0/24', '192.168.1.255'), true);
    assert.equal(lets('192.168.1.0/24', '192.168.2.0'), false);
    assert.equal(lets('192.168.1.0/24', '127.0.0.1'), false, 'a list of ranges does not let this machine in unless it says so');
    assert.equal(lets('192.168.1.77/24', '192.168.1.3'), true, 'what lies past the length is ignored');
    assert.equal(parseAllowFrom('192.168.1.77/24').text, '192.168.1.0/24');
    assert.equal(lets('203.0.113.9', '203.0.113.9'), true);
    assert.equal(lets('203.0.113.9', '203.0.113.10'), false);
    assert.equal(lets('203.0.113.9/32', '::ffff:203.0.113.9'), true);
    assert.equal(lets('10.0.0.0/9', '10.127.255.255'), true);
    assert.equal(lets('10.0.0.0/9', '10.128.0.0'), false);
    assert.equal(lets('0.0.0.0/0', '8.8.8.8'), true);
    assert.equal(lets('0.0.0.0/0', '2001:db8::1'), false, 'every IPv4 address is not every address');
    assert.equal(lets('::/0', '8.8.8.8'), true);
    assert.equal(lets('2001:db8::/32', '2001:db8:ffff::1'), true);
    assert.equal(lets('2001:db8::/32', '2001:db9::1'), false);
    assert.equal(lets('2001:db8::1', '2001:db8::1'), true);
    assert.equal(lets('2001:db8::1', '2001:db8::2'), false);
    assert.equal(lets('fd00::/7', 'fc00::1'), true);
    assert.equal(lets('::ffff:10.0.0.0/104', '10.200.0.1'), true, 'a range written as mapped IPv6 holds for the IPv4 address');

    const mixed = parseAllowFrom(' Local , 192.168.1.0/24,tailnet, 2001:db8::/32 ');
    assert.equal(mixed.text, 'local,192.168.1.0/24,tailnet,2001:db8::/32');
    for (const address of ['127.0.0.1', '192.168.1.9', '100.100.1.1', '2001:db8::5']) assert.equal(allows(mixed, address), true, address);
    for (const address of ['192.168.2.9', '10.0.0.1', '8.8.8.8', '2001:db9::5']) assert.equal(allows(mixed, address), false, address);
    assert.equal(parseAllowFrom('lan,lan,LAN').text, 'lan');
  });

  test('text that is not an address may never connect, except under any', () => {
    for (const address of ['', 'unknown', 'localhost', '192.168.1', '192.168.1.5, 10.0.0.1', '192.168.1.5 evil', '127.0.0.1\r\nX: y', undefined, null, 7]) {
      for (const setting of ['local', 'lan', 'tailnet', '0.0.0.0/0,::/0']) assert.equal(lets(setting, address), false, `${setting} ${address}`);
    }
  });

  test('in plain words', () => {
    assert.equal(parseAllowFrom(undefined).said, 'anyone who can reach it');
    assert.equal(parseAllowFrom('local').said, 'this machine only');
    assert.equal(parseAllowFrom('lan').said, 'this machine and your local network');
    assert.equal(parseAllowFrom('tailnet').said, 'this machine and your tailnet');
    assert.equal(parseAllowFrom('lan,tailnet').said, 'this machine, your local network and your tailnet');
    assert.equal(parseAllowFrom('192.168.1.0/24').said, '192.168.1.0/24 only');
    assert.equal(parseAllowFrom('local,10.0.0.0/8').said, 'this machine and 10.0.0.0/8');
  });

  test('a list that cannot be read is an error that says what is wrong', () => {
    const bad = {
      '': /empty/,
      ' ': /empty/,
      ',': /empty/,
      'lan,,local': /empty entry/,
      'lan,': /empty entry/,
      wan: /"wan" is not an address/,
      'lan wan': /"lan wan" is not an address/,
      'localhost': /"localhost" is not an address/,
      '192.168.1': /"192.168.1" is not an address/,
      '192.168.1.0/33': /from 0 to 32/,
      '192.168.1.0/-1': /bad length/,
      '192.168.1.0/': /bad length/,
      '192.168.1.0/24/8': /bad length/,
      '192.168.1.0/2.5': /bad length/,
      '192.168.1.0/ 24': /bad length/,
      '192.168.1.0/1e1': /bad length/,
      'fd00::/129': /from 0 to 128/,
      'fe80::1%en0/64': /not an address/,
      '300.1.1.1/8': /not an address/,
      '10.0.0.0/8;192.168.0.0/16': /bad length|not an address/,
      '10.0.0.0/8 192.168.0.0/16': /bad length|not an address/,
      '*': /not an address/,
      'all': /not an address/,
    };
    for (const [setting, message] of Object.entries(bad)) {
      assert.throws(() => parseAllowFrom(setting), (err) => err instanceof Error && /^ALLOW_FROM/.test(err.message) && message.test(err.message), JSON.stringify(setting));
    }
    assert.throws(() => parseAllowFrom(5), /ALLOW_FROM must be text/);
    assert.throws(() => parseAllowFrom(Array(70).fill('10.0.0.1').join(',')), /more than 64/);
    assert.throws(() => createApp({ allowFrom: 'lan,wan' }), /ALLOW_FROM: "wan"/, 'a server is never built from a list it cannot read');
  });
});

// ------------------------------------------------------------ modes

const LAPTOP = {
  lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }, { address: '::1', family: 'IPv6', internal: true }],
  en0: [{ address: 'fe80::1c2d:3e4f:5a6b:7c8d', family: 'IPv6', internal: false }, { address: '192.168.1.20', family: 'IPv4', internal: false }],
};
const WITH_TAILSCALE = {
  ...LAPTOP,
  utun4: [{ address: '100.101.102.103', family: 'IPv4', internal: false }, { address: 'fd7a:115c:a1e0::ab12:6667', family: 'IPv6', internal: false }],
};

describe('modes', () => {
  test('the mode comes from the command line, else from MODE, else it is local', () => {
    assert.equal(readMode([], {}), 'local');
    assert.equal(readMode(['--local'], {}), 'local');
    assert.equal(readMode(['--lan'], {}), 'lan');
    assert.equal(readMode(['--tailnet'], {}), 'tailnet');
    assert.equal(readMode([], { MODE: 'lan' }), 'lan');
    assert.equal(readMode([], { MODE: ' Tailnet ' }), 'tailnet');
    assert.equal(readMode([], { MODE: '' }), 'local');
    assert.equal(readMode(['--lan'], { MODE: 'tailnet' }), 'lan', 'the command line wins over MODE');
    assert.equal(readMode(['--lan', '--lan'], {}), 'lan');
    assert.throws(() => readMode(['--lan', '--tailnet'], {}), /Choose one mode, not --lan and --tailnet/);
    assert.throws(() => readMode(['--wan'], {}), /Unknown option "--wan"/);
    assert.throws(() => readMode(['lan'], {}), /Unknown option "lan"/);
    assert.throws(() => readMode([], { MODE: 'wan' }), /MODE must be local, lan or tailnet, got "wan"/);
  });

  test('what each mode sets', () => {
    assert.deepEqual(modeSettings('local', {}, WITH_TAILSCALE), { mode: 'local', host: '127.0.0.1', allowFrom: 'any' });
    assert.deepEqual(modeSettings('lan', {}, WITH_TAILSCALE), { mode: 'lan', host: '0.0.0.0', allowFrom: 'lan' });
    assert.deepEqual(modeSettings('tailnet', {}, WITH_TAILSCALE), { mode: 'tailnet', host: '100.101.102.103', allowFrom: 'tailnet' });
  });

  test('HOST and ALLOW_FROM win over the mode', () => {
    assert.deepEqual(modeSettings('lan', { HOST: '192.168.1.20' }, LAPTOP), { mode: 'lan', host: '192.168.1.20', allowFrom: 'lan' });
    assert.deepEqual(modeSettings('lan', { ALLOW_FROM: '192.168.1.0/24' }, LAPTOP), { mode: 'lan', host: '0.0.0.0', allowFrom: '192.168.1.0/24' });
    assert.deepEqual(modeSettings('local', { HOST: '0.0.0.0', ALLOW_FROM: 'any' }, LAPTOP), { mode: 'local', host: '0.0.0.0', allowFrom: 'any' });
    assert.deepEqual(modeSettings('tailnet', { HOST: '127.0.0.1' }, LAPTOP), { mode: 'tailnet', host: '127.0.0.1', allowFrom: 'tailnet' }, 'with HOST set, no Tailscale address is needed');
    assert.deepEqual(modeSettings('local', { HOST: '' }, LAPTOP), { mode: 'local', host: '127.0.0.1', allowFrom: 'any' }, 'an empty HOST never means every address');
    assert.equal(modeSettings('lan', { ALLOW_FROM: '' }, LAPTOP).allowFrom, '', 'an empty ALLOW_FROM is kept, to be refused when it is read');
  });

  test('tailnet mode finds the Tailscale address, or says to start Tailscale', () => {
    assert.throws(() => modeSettings('tailnet', {}, LAPTOP), /No Tailscale address was found on this machine\. Start Tailscale/);
    assert.throws(() => modeSettings('tailnet', {}, {}), /Start Tailscale/);
    assert.equal(tailscaleAddress(LAPTOP), null);
    assert.equal(tailscaleAddress(WITH_TAILSCALE), '100.101.102.103');
    // IPv6 only, on Linux and on Windows
    assert.equal(tailscaleAddress({ tailscale0: [{ address: 'fd7a:115c:a1e0::1', family: 'IPv6', internal: false }] }), 'fd7a:115c:a1e0::1');
    assert.equal(tailscaleAddress({ Tailscale: [{ address: '100.70.1.2', family: 4, internal: false }] }), '100.70.1.2');
    // an internet provider's own 100.64.0.0/10 address is passed over for the interface that is surely Tailscale
    const carrier = { wwan0: [{ address: '100.72.9.9', family: 'IPv4', internal: false }], ...WITH_TAILSCALE };
    assert.equal(tailscaleAddress(carrier), '100.101.102.103');
    assert.equal(tailscaleAddress({ wwan0: carrier.wwan0 }), '100.72.9.9', 'when it is the only one, it is used');
  });

  test("this machine's addresses, for showing", () => {
    assert.deepEqual(ownAddresses(WITH_TAILSCALE), [
      { address: '192.168.1.20', family: 4, kind: 'lan', name: 'en0' },
      { address: '100.101.102.103', family: 4, kind: 'tailnet', name: 'utun4' },
      { address: 'fd7a:115c:a1e0::ab12:6667', family: 6, kind: 'tailnet', name: 'utun4' },
    ]);
    assert.deepEqual(ownAddresses({}), []);
    assert.deepEqual(ownAddresses({ odd: [{ address: 'nonsense', family: 'IPv4', internal: false }], none: undefined }), []);
  });
});

// ------------------------------------------------------------ what it says when it starts

describe('what the server says when it starts', () => {
  const said = (over = {}) => startupLines({
    mode: 'local', host: '127.0.0.1', port: 4517, https: false, names: [], allowFrom: parseAllowFrom(over.allow), registration: 'open',
    trustProxy: false, secureCookies: false, interfaces: WITH_TAILSCALE, dataDir: '/srv/harmonize', stunPort: null, container: false, colour: false, ...over,
  });
  const row = (lines, label) => lines.find((line) => line.trim().startsWith(label))?.trim().slice(label.length).trim();
  const warning = (lines) => lines.filter((line) => line.includes('Warning:'));

  test('on this machine only: one address, and no warning', () => {
    const lines = said();
    assert.equal(lines[0], 'Harmonize is running.');
    assert.equal(row(lines, 'This machine'), 'http://127.0.0.1:4517');
    assert.equal(row(lines, 'Who may connect'), 'this machine only (it listens on 127.0.0.1)');
    assert.equal(row(lines, 'New accounts'), 'open: anyone who can connect may sign up');
    assert.equal(row(lines, 'Data'), '/srv/harmonize');
    assert.equal(row(lines, 'Your network'), undefined);
    assert.equal(row(lines, 'Tailscale'), undefined);
    assert.equal(row(lines, 'Calls'), undefined);
    assert.deepEqual(warning(lines), []);
    assert.ok(lines.every((line) => !line.includes('\u001b')), 'no colour codes unless asked');
  });

  test('LAN mode: each address people on the network can use, and the warning in one line', () => {
    const lines = said({ mode: 'lan', host: '0.0.0.0', allow: 'lan', stunPort: 3478 });
    assert.equal(lines[0], 'Harmonize is running for your local network.');
    assert.equal(row(lines, 'This machine'), 'http://127.0.0.1:4517');
    assert.equal(row(lines, 'Your network'), 'http://192.168.1.20:4517');
    assert.equal(row(lines, 'Tailscale'), undefined, 'the tailnet may not connect in LAN mode, so its address is not offered');
    assert.equal(row(lines, 'Who may connect'), 'this machine and your local network (ALLOW_FROM=lan)');
    assert.match(row(lines, 'Calls'), /^UDP port 3478/);
    assert.equal(warning(lines).length, 1);
    assert.match(warning(lines)[0], /sign-up is open and there is no HTTPS/);
  });

  test('the warning names only what is true', () => {
    const lan = { mode: 'lan', host: '0.0.0.0', allow: 'lan' };
    assert.match(warning(said({ ...lan, registration: 'closed' }))[0], /without HTTPS, so they get text chat only/);
    assert.doesNotMatch(warning(said({ ...lan, registration: 'closed' }))[0], /sign-up/);
    assert.match(warning(said({ ...lan, https: true }))[0], /sign-up is open/);
    assert.doesNotMatch(warning(said({ ...lan, https: true }))[0], /HTTPS/);
    assert.deepEqual(warning(said({ ...lan, https: true, registration: 'closed' })), []);
    assert.deepEqual(warning(said({ host: '0.0.0.0', allow: 'local' })), [], 'every address, but only this machine may connect');
    assert.match(row(said({ allow: '10.0.0.0/8' }), 'Who may connect'), /^nobody: it listens on 127\.0\.0\.1 only, and ALLOW_FROM=10\.0\.0\.0\/8 leaves this machine out$/);
    // behind a proxy it is reachable, and SECURE_COOKIES says the proxy speaks HTTPS
    assert.match(warning(said({ trustProxy: true }))[0], /sign-up is open and there is no HTTPS/);
    assert.match(warning(said({ trustProxy: true, secureCookies: true }))[0], /sign-up is open/);
    assert.deepEqual(warning(said({ trustProxy: true, secureCookies: true, registration: 'closed' })), []);
    assert.equal(row(said({ trustProxy: true }), 'Behind a proxy'), 'people use the address of your proxy');
  });

  test('tailnet mode, with and without a certificate', () => {
    const plain = said({ mode: 'tailnet', host: '100.101.102.103', allow: 'tailnet' });
    assert.equal(plain[0], 'Harmonize is running for your tailnet.');
    assert.equal(row(plain, 'This machine'), undefined, 'it listens on the Tailscale address only');
    assert.equal(row(plain, 'Tailscale'), 'http://100.101.102.103:4517');
    assert.equal(row(plain, 'Who may connect'), 'this machine and your tailnet (ALLOW_FROM=tailnet)');

    const secure = said({ mode: 'tailnet', host: '100.101.102.103', allow: 'tailnet', https: true, port: 443, names: ['laptop.tail1234.ts.net', '*.example.org'] });
    assert.equal(row(secure, 'Tailscale'), 'https://100.101.102.103');
    assert.equal(row(secure, 'By name'), 'https://laptop.tail1234.ts.net');
    assert.ok(!secure.some((line) => line.includes('*.example.org')));
  });

  test('every address, IPv6 too, in brackets; a container; closed sign-up; colour', () => {
    const all = said({ host: '::', allow: 'any' });
    assert.deepEqual(all.filter((line) => line.includes('http')).map((line) => line.trim().split(/\s{2,}/)), [
      ['This machine', 'http://127.0.0.1:4517'],
      ['Your network', 'http://192.168.1.20:4517'],
      ['Tailscale', 'http://100.101.102.103:4517'],
      ['Tailscale', 'http://[fd7a:115c:a1e0::ab12:6667]:4517'],
    ]);
    assert.equal(row(all, 'Who may connect'), 'anyone who can reach it (ALLOW_FROM=any)');
    assert.equal(row(said({ host: '::1' }), 'This machine'), 'http://[::1]:4517');

    const boxed = said({ host: '0.0.0.0', container: true, registration: 'closed' });
    assert.match(row(boxed, 'Address'), /the address and port this container is published on/);
    assert.ok(!boxed.some((line) => line.includes('192.168.1.20')));
    assert.equal(row(boxed, 'New accounts'), 'closed: nobody new can sign up');

    const painted = said({ mode: 'lan', host: '0.0.0.0', allow: 'lan', colour: true });
    assert.ok(painted[0].startsWith('\u001b[1m'));
    assert.ok(warning(painted)[0].includes('\u001b[33m'));
  });
});

// ------------------------------------------------------------ the server refusing

describe('a server that lets only some addresses connect', () => {
  test('an address outside the list gets a short plain 403 on every route, and nothing else', async () => {
    // loopback is not in this list, and every test connects from loopback
    const server = await startServer({ allowFrom: '10.0.0.0/8', log: { error() {}, info() {} } });
    try {
      for (const pathname of ['/', '/style.css', '/api/me', '/api/register', '/api/no/such/route', '/ws', '/%zz']) {
        const res = await fetch(`${server.base}${pathname}`);
        assert.equal(res.status, 403, pathname);
        assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
        assert.equal(await res.text(), 'This server does not accept connections from your address.\n');
        assert.equal(res.headers.get('set-cookie'), null);
        assert.equal(res.headers.get('content-security-policy'), null);
      }
      // nothing is done for it: an account cannot be made
      const made = await fetch(`${server.base}/api/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'outsider', password: 'a-test-password', displayName: 'Outsider' }),
      });
      assert.equal(made.status, 403);
      assert.equal(await upgrade(`ws://127.0.0.1:${server.port}/ws`), 403);
      assert.equal(await upgrade(`ws://127.0.0.1:${server.port}/anything`), 403);
    } finally {
      await server.close();
    }
  });

  test('refusals are written to the log once for each address', async () => {
    const lines = [];
    const server = await startServer({ allowFrom: '10.0.0.0/8', log: { error() {}, info: (line) => lines.push(line) } });
    try {
      await fetch(`${server.base}/`);
      await fetch(`${server.base}/api/me`);
      assert.deepEqual(lines, ['Refused a connection from 127.0.0.1: ALLOW_FROM=10.0.0.0/8 does not include it.']);
    } finally {
      await server.close();
    }
  });

  test('an address inside the list is served as ever, and its realtime connection opens', async () => {
    for (const allowFrom of ['local', 'lan', 'tailnet', '127.0.0.1', '127.0.0.0/8,::1']) {
      const server = await startServer({ allowFrom });
      try {
        const person = await signUp(server, `inside${allowFrom.length}${Math.round(performance.now())}`);
        assert.equal((await person.get('/me')).status, 200, allowFrom);
        const socket = await person.connect();
        socket.close();
        assert.equal((await fetch(`${server.base}/`)).status, 200);
      } finally {
        await server.close();
      }
    }
  });

  test('without a trusted proxy, a forwarded address is not believed', async () => {
    const server = await startServer({ allowFrom: 'local' });
    try {
      const res = await fetch(`${server.base}/`, { headers: { 'X-Forwarded-For': '8.8.8.8' } });
      assert.equal(res.status, 200, 'the connection itself came from this machine');
    } finally {
      await server.close();
    }
    const strict = await startServer({ allowFrom: '10.0.0.0/8' });
    try {
      const res = await fetch(`${strict.base}/`, { headers: { 'X-Forwarded-For': '10.1.2.3' } });
      assert.equal(res.status, 403, 'nobody gets in by claiming an address');
    } finally {
      await strict.close();
    }
  });

  test('behind a trusted proxy, the forwarded address is the one judged', async () => {
    const server = await startServer({ allowFrom: 'lan', trustProxy: true });
    try {
      const from = (forwarded, pathname = '/api/me') => fetch(`${server.base}${pathname}`, { headers: { 'X-Forwarded-For': forwarded } }).then((res) => res.status);
      // 401 is the server answering: sign in first. 403 is the door.
      assert.equal(await from('192.168.1.9'), 401);
      assert.equal(await from('10.20.30.40'), 401);
      assert.equal(await from('::ffff:192.168.1.9'), 401, 'an IPv4 address written as IPv6 is judged as the IPv4 address');
      assert.equal(await from('fe80::1'), 401);
      assert.equal(await from('8.8.8.8'), 403);
      assert.equal(await from('::ffff:8.8.8.8'), 403);
      assert.equal(await from('100.100.100.100'), 403);
      assert.equal(await from('2001:db8::1'), 403);
      // the last address is the one the proxy itself added
      assert.equal(await from('8.8.8.8, 192.168.1.9'), 401);
      assert.equal(await from('192.168.1.9, 8.8.8.8'), 403);
      assert.equal(await from('not an address'), 403);
      assert.equal(await from('192.168.1.9 evil'), 403);
      assert.equal(await from('8.8.8.8', '/'), 403);
      assert.equal(await from('192.168.1.9', '/'), 200);

      const person = new Client(server);
      const made = await person.request('POST', '/register', { username: 'neighbour', password: 'a-test-password', displayName: 'Neighbour' }, { 'X-Forwarded-For': '192.168.1.9' });
      assert.equal(made.status, 201);
      assert.equal(await upgrade(`ws://127.0.0.1:${server.port}/ws`, { Cookie: person.cookie, 'X-Forwarded-For': '192.168.1.9' }), 101);
      assert.equal(await upgrade(`ws://127.0.0.1:${server.port}/ws`, { Cookie: person.cookie, 'X-Forwarded-For': '8.8.8.8' }), 403);
      assert.equal(await upgrade(`ws://127.0.0.1:${server.port}/ws`, { Cookie: person.cookie, 'X-Forwarded-For': 'nonsense' }), 403);
    } finally {
      await server.close();
    }
  });

  test('the STUN server answers only those who may connect', async () => {
    const request = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), Buffer.from('0123456789ab')]);
    const ask = async (stun) => {
      const socket = dgram.createSocket('udp4');
      const answers = [];
      socket.on('message', (message) => answers.push(message));
      socket.send(request, stun.port, '127.0.0.1');
      for (let i = 0; i < 20 && answers.length === 0; i += 1) await pause(10);
      socket.close();
      return answers.length;
    };
    const open = await startStun({ port: 0, host: '127.0.0.1', allow: (address) => allows(parseAllowFrom('local'), address) });
    const shut = await startStun({ port: 0, host: '127.0.0.1', allow: (address) => allows(parseAllowFrom('10.0.0.0/8'), address) });
    try {
      assert.equal(await ask(open), 1);
      assert.equal(await ask(shut), 0);
    } finally {
      await open.close();
      await shut.close();
    }
  });
});

// ------------------------------------------------------------ HTTPS without a proxy

describe('HTTPS without a proxy', () => {
  let dir;
  let pair;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-tls-'));
    pair = selfSigned();
    fs.writeFileSync(path.join(dir, 'cert.pem'), pair.cert);
    fs.writeFileSync(path.join(dir, 'key.pem'), pair.key);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('the certificate files are read, and the names the certificate is for', () => {
    const files = loadTls(path.join(dir, 'cert.pem'), path.join(dir, 'key.pem'));
    assert.ok(files.cert.includes('BEGIN CERTIFICATE'));
    assert.ok(files.key.includes('PRIVATE KEY'));
    assert.deepEqual(files.names, ['localhost']);
    assert.equal(loadTls(undefined, undefined), null);
    assert.equal(loadTls('', ''), null);
  });

  test('a missing, unreadable or wrong file is an error that names it', () => {
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    assert.throws(() => loadTls(cert, undefined), saying(/HTTPS needs both TLS_CERT and TLS_KEY, and only TLS_CERT is set/));
    assert.throws(() => loadTls('', key), saying(/only TLS_KEY is set/));
    assert.throws(() => loadTls(path.join(dir, 'none.pem'), key), saying(/^TLS_CERT could not be read: .*none\.pem \(there is no such file\)/));
    assert.throws(() => loadTls(cert, path.join(dir, 'none.key')), saying(/^TLS_KEY could not be read: .*none\.key \(there is no such file\)/));
    assert.throws(() => loadTls(dir, key), saying(/^TLS_CERT could not be read: .*\(it is a folder, not a file\)/));
    fs.writeFileSync(path.join(dir, 'locked.pem'), pair.cert, { mode: 0o000 });
    if (process.getuid?.() !== 0 && process.platform !== 'win32') {
      assert.throws(() => loadTls(path.join(dir, 'locked.pem'), key), saying(/^TLS_CERT could not be read: .*\(this account may not read it\)/));
    }
    fs.writeFileSync(path.join(dir, 'words.pem'), 'this is not a certificate');
    assert.throws(() => loadTls(path.join(dir, 'words.pem'), key), saying(/^TLS_CERT is not a certificate in PEM form/));
    assert.throws(() => loadTls(key, key), saying(/^TLS_CERT is not a certificate in PEM form/), 'a key where the certificate should be');
    assert.throws(() => loadTls(cert, path.join(dir, 'words.pem')), saying(/^TLS_KEY does not work with TLS_CERT/));
    assert.throws(() => loadTls(cert, cert), saying(/^TLS_KEY does not work with TLS_CERT/));
    fs.writeFileSync(path.join(dir, 'other.key'), selfSigned().key);
    assert.throws(() => loadTls(cert, path.join(dir, 'other.key')), saying(/^TLS_KEY does not work with TLS_CERT/), 'the key of another certificate');
  });

  test('the server speaks HTTPS itself: pages, the API with an HTTPS-only cookie, and realtime', async () => {
    const server = await startServer({ tls: pair });
    try {
      const page = await secureGet(server.port, '/', { ca: pair.cert });
      assert.equal(page.status, 200);
      assert.match(page.text, /<title>/i);

      const made = await secureGet(server.port, '/api/register', {
        ca: pair.cert, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'secure', password: 'a-test-password', displayName: 'Secure' }),
      });
      assert.equal(made.status, 201);
      const cookie = made.headers['set-cookie'][0];
      assert.match(cookie, /; Secure/, 'the session cookie is kept to HTTPS');
      assert.match(cookie, /; HttpOnly/);

      const me = await secureGet(server.port, '/api/me', { ca: pair.cert, headers: { Cookie: cookie.split(';')[0] } });
      assert.equal(me.status, 200);
      assert.equal(JSON.parse(me.text).user.username, 'secure');

      assert.equal(await upgrade(`wss://127.0.0.1:${server.port}/ws`, { Cookie: cookie.split(';')[0] }, { ca: pair.cert }), 101);
      assert.equal(await upgrade(`wss://127.0.0.1:${server.port}/ws`, {}, { ca: pair.cert }), 401);

      // a client that does not trust this certificate gets nowhere, and plain HTTP is not spoken
      await assert.rejects(secureGet(server.port, '/', {}), /self.signed|certificate|verify/i);
      await assert.rejects(fetch(`http://127.0.0.1:${server.port}/`));
    } finally {
      await server.close();
    }
  });

  test('HTTPS and the list of who may connect work together', async () => {
    const server = await startServer({ tls: pair, allowFrom: '10.0.0.0/8', log: { error() {}, info() {} } });
    try {
      const res = await secureGet(server.port, '/api/me', { ca: pair.cert });
      assert.equal(res.status, 403);
      assert.equal(res.text, 'This server does not accept connections from your address.\n');
      assert.equal(await upgrade(`wss://127.0.0.1:${server.port}/ws`, {}, { ca: pair.cert }), 403);
    } finally {
      await server.close();
    }
  });

  test('without tls the cookie is as before, and secureCookies still turns it on', async () => {
    const plain = await startServer();
    const proxied = await startServer({ secureCookies: true });
    try {
      assert.doesNotMatch((await signUp(plain)).lastSetCookie, /Secure/);
      assert.match((await signUp(proxied)).lastSetCookie, /; Secure/);
    } finally {
      await plain.close();
      await proxied.close();
    }
  });
});

// ------------------------------------------------------------ starting it for real

describe('node server/index.js', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmonize-start-')); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Starts the server as a person would, on loopback and a free port. Resolves once it has spoken or stopped. */
  function start(args, env, until = /Data\s/) {
    const child = spawn(process.execPath, [INDEX, ...args], {
      env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, STUN_PORT: 'off', LINK_PREVIEWS: 'off', NO_COLOR: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    return new Promise((resolve) => {
      const done = (code) => resolve({ code, out, err });
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (until.test(out)) child.kill('SIGTERM');
      });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('exit', done);
      setTimeout(() => child.kill('SIGKILL'), 8000).unref();
    });
  }

  test('a list that cannot be read stops it before anything listens', async () => {
    const { code, out, err } = await start([], { ALLOW_FROM: 'lan,192.168.1.0/40' });
    assert.equal(code, 1);
    assert.equal(out, '');
    assert.match(err, /^ALLOW_FROM: "192\.168\.1\.0\/40" has a bad length after the slash/);
  });

  test('so do an unknown option, an unknown mode, and certificate files that are not there', async () => {
    const [option, mode, cert, half] = await Promise.all([
      start(['--wan'], {}),
      start([], { MODE: 'everywhere' }),
      start([], { TLS_CERT: path.join(dir, 'none.pem'), TLS_KEY: path.join(dir, 'none.key') }),
      start([], { TLS_KEY: path.join(dir, 'none.key') }),
    ]);
    assert.deepEqual([option.code, mode.code, cert.code, half.code], [1, 1, 1, 1]);
    assert.match(option.err, /^Unknown option "--wan"\. Use --local, --lan or --tailnet\./);
    assert.match(mode.err, /^MODE must be local, lan or tailnet, got "everywhere"\./);
    assert.match(cert.err, /^TLS_CERT could not be read: .*none\.pem \(there is no such file\)\./);
    assert.match(half.err, /^HTTPS needs both TLS_CERT and TLS_KEY, and only TLS_KEY is set\./);
  });

  test('it starts, says where it is and who may connect, and stops when told', async () => {
    const { code, out, err } = await start(['--local'], { ALLOW_FROM: 'local', REGISTRATION: 'closed' });
    assert.equal(err, '');
    assert.equal(code, 0);
    assert.match(out, /^Harmonize is running\.\n/);
    assert.match(out, /This machine\s+http:\/\/127\.0\.0\.1:\d+\n/);
    assert.match(out, /Who may connect\s+this machine only \(it listens on 127\.0\.0\.1\)\n/);
    assert.match(out, /New accounts\s+closed: nobody new can sign up\n/);
    assert.doesNotMatch(out, /Warning/);
    assert.doesNotMatch(out, /\u001b/);
  });

  test('with a certificate it says https, and names what the certificate is for', async () => {
    const pair = selfSigned();
    fs.writeFileSync(path.join(dir, 'cert.pem'), pair.cert);
    fs.writeFileSync(path.join(dir, 'key.pem'), pair.key);
    const { code, out, err } = await start([], { TLS_CERT: path.join(dir, 'cert.pem'), TLS_KEY: path.join(dir, 'key.pem') });
    assert.equal(err, '');
    assert.equal(code, 0);
    assert.match(out, /This machine\s+https:\/\/127\.0\.0\.1:\d+\n/);
    assert.match(out, /By name\s+https:\/\/localhost:\d+\n/);
  });
});
