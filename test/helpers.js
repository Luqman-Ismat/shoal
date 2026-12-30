import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';

/** Starts a server on a free port with an in-memory database. */
export async function startServer(options = {}) {
  // Tests never reach out to the internet: link previews are on only where a test asks for them.
  const app = createApp({ rateLimit: false, linkPreviews: false, log: { error() {} }, ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const { port } = app.server.address();
  return { app, port, base: `http://127.0.0.1:${port}`, close: () => app.close() };
}

/** A signed-in (or anonymous) API client that keeps its session cookie. */
export class Client {
  cookie = '';
  sockets = [];

  constructor(server) {
    this.server = server;
  }

  async request(method, path, body, headers = {}) {
    const res = await fetch(`${this.server.base}/api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const setCookie = res.headers.getSetCookie();
    if (setCookie.length) {
      this.lastSetCookie = setCookie[0];
      const pair = setCookie[0].split(';')[0];
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const data = await res.json().catch(() => null);
    return { status: res.status, body: data, headers: res.headers };
  }

  get = (path) => this.request('GET', path);
  post = (path, body) => this.request('POST', path, body);
  patch = (path, body) => this.request('PATCH', path, body);
  put = (path, body) => this.request('PUT', path, body);
  del = (path) => this.request('DELETE', path);

  /** Uploads raw bytes as a file. `query` carries the name and, for pictures, the size. */
  async upload(bytes, { name = 'file.bin', type = 'application/octet-stream', query = '' } = {}) {
    const res = await fetch(`${this.server.base}/api/files?name=${encodeURIComponent(name)}${query}`, {
      method: 'POST',
      headers: { 'Content-Type': type, ...(this.cookie ? { Cookie: this.cookie } : {}) },
      body: bytes,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  /** Fetches a file as bytes, with its response headers. */
  async download(token, headers = {}) {
    const res = await fetch(`${this.server.base}/api/files/${token}`, { headers: { ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers } });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  }

  /** Opens a realtime connection and resolves once the server has said hello. */
  async connect(headers = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${this.server.port}/ws`, { headers: { Cookie: this.cookie, ...headers } });
    const events = [];
    const waiters = new Set();
    ws.on('message', (data) => {
      const event = JSON.parse(data.toString());
      events.push(event);
      for (const waiter of [...waiters]) waiter();
    });

    /** Resolves with the first event (past or future) matching the predicate. */
    const waitFor = (match, timeout = 2000) =>
      new Promise((resolve, reject) => {
        let seen = 0;
        const check = () => {
          for (; seen < events.length; seen++) {
            if (match(events[seen])) {
              waiters.delete(check);
              clearTimeout(timer);
              resolve(events[seen]);
              return;
            }
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for an event. Saw: ${events.map((e) => e.type).join(', ') || 'nothing'}`));
        }, timeout);
        waiters.add(check);
        check();
      });

    const socket = { ws, events, waitFor, send: (event) => ws.send(JSON.stringify(event)), close: () => ws.close() };
    this.sockets.push(socket);
    await new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('unexpected-response', (_, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
      waitFor((event) => event.type === 'hello').then(resolve, reject);
    });
    return socket;
  }
}

let counter = 0;

/** Registers a fresh account and returns its client; client.user is the account. */
export async function signUp(server, name = `user${++counter}`) {
  const client = new Client(server);
  const res = await client.post('/register', { username: name, password: 'a-test-password', displayName: name });
  if (res.status !== 201) throw new Error(`sign-up failed: ${JSON.stringify(res.body)}`);
  client.user = res.body.user;
  return client;
}

/** Creates a space owned by `owner` and joins the other clients through an invite. */
export async function makeSpace(owner, members = [], name = 'Test space') {
  const space = (await owner.post('/spaces', { name })).body.space;
  if (members.length) {
    const { code } = (await owner.post(`/spaces/${space.id}/invites`)).body.invite;
    for (const member of members) await member.post(`/invites/${code}/join`);
  }
  return space;
}

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
