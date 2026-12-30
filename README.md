# Shoal

A small, self-hostable, open source community chat server. One Node process, one SQLite file, no build step.

- **Spaces** for communities, each with its own **rooms**, members and roles (owner, admin, member)
- **Direct messages** between people who share a space
- **Realtime** everything over WebSocket: messages, edits, deletions, reactions, typing notices, presence
- Unread counts, message history paging, lightweight formatting (`**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, fenced code blocks, links)
- Invite links that expire after 7 days
- Light and dark themes, works on phones

Not included yet: voice and video, file uploads, threads, search, email verification, password reset. See [Roadmap](#roadmap).

## Quick start

Requires Node.js 22.13 or newer.

```bash
npm install
```

```bash
npm start
```

Open http://127.0.0.1:4517, create an account, create a space, and share its invite link.

## Configuration

Set these environment variables before `npm start`.

| Variable         | Default     | What it does |
| ---------------- | ----------- | ------------ |
| `PORT`           | `4517`      | Port to listen on. |
| `HOST`           | `127.0.0.1` | Address to listen on. Use `0.0.0.0` to accept connections from other machines. |
| `DATA_DIR`       | `./data`    | Folder for the database file `shoal.db`. Back this folder up. |
| `REGISTRATION`   | `open`      | Set to `closed` to stop new sign-ups once your people have accounts. |
| `SECURE_COOKIES` | off         | Set to `1` when served over HTTPS so the session cookie is HTTPS-only. |
| `TRUST_PROXY`    | off         | Set to `1` behind a reverse proxy so Shoal reads `X-Forwarded-For` and `X-Forwarded-Host`. |

### Running on the internet

Put Shoal behind a reverse proxy that terminates HTTPS (Caddy, nginx, a tunnel), and set `SECURE_COOKIES=1` and `TRUST_PROXY=1`. The proxy must pass WebSocket upgrades on `/ws` and either keep the original `Host` header or send `X-Forwarded-Host`; Shoal rejects requests whose `Origin` does not match, which is its cross-site request protection.

Only set `TRUST_PROXY=1` when a proxy you control is in front. Without one, clients could forge those headers.

## Tests

```bash
npm test
```

The suite starts real servers on free ports with in-memory databases and covers accounts, permissions, messages, reactions, unread counts, direct messages, realtime delivery and the HTTP hardening.

## How it is built

```
server/
  index.js      reads the environment and starts listening
  app.js        every API route and the WebSocket endpoint
  db.js         schema and a thin wrapper around node:sqlite
  hub.js        live connections per user, event fan-out
  http.js       router, JSON body reading, static files
  auth.js       password hashing (scrypt), session and invite tokens
  validate.js   input rules
  ratelimit.js  in-memory rate limits
public/         the web client: plain HTML, CSS and one JavaScript module
test/           node:test suites
```

The only dependency is [`ws`](https://github.com/websockets/ws). SQLite comes from Node itself.

### Security notes

- Passwords are hashed with scrypt and a per-user salt. Session tokens are random, stored only as SHA-256 hashes, and sent in an `HttpOnly`, `SameSite=Lax` cookie.
- State-changing requests must be JSON and same-origin. WebSocket connections are checked the same way.
- A room or space you are not in answers `404`, the same as one that does not exist.
- The client never inserts user text as HTML, and the server sends a strict Content-Security-Policy.
- Sign-in, sign-up, messages, reactions and invites are rate limited per address or account.

Shoal runs as a single process and keeps presence and rate limits in memory, so run one instance per database.

## API

All routes are under `/api`, take and return JSON, and need the session cookie unless noted. Errors look like `{ "error": { "code": "...", "message": "..." } }`.

| Route | Purpose |
| ----- | ------- |
| `POST /register`, `POST /login` (no session needed), `POST /logout` | Accounts |
| `GET /me`, `PATCH /me` | Your profile, spaces, rooms, unread counts and direct messages |
| `POST /spaces`, `GET|PATCH|DELETE /spaces/:id`, `POST /spaces/:id/leave` | Spaces |
| `POST /spaces/:id/invites`, `GET /invites/:code`, `POST /invites/:code/join` | Invites |
| `PATCH|DELETE /spaces/:id/members/:userId` | Change a role, transfer ownership, remove a member |
| `POST /spaces/:id/rooms`, `PATCH|DELETE /rooms/:id` | Rooms |
| `GET|POST /rooms/:id/messages`, `PATCH|DELETE /messages/:id` | Messages (`?before=<id>&limit=<1-100>` pages back) |
| `PUT|DELETE /messages/:id/reactions/:emoji` | Reactions |
| `POST /rooms/:id/read` | Move your read marker |
| `POST /dms` | Open a direct message with `{ "userId": n }` |

Connect a WebSocket to `/ws` with the session cookie to receive events: `message.new`, `message.edit`, `message.delete`, `reaction.update`, `room.new`, `room.update`, `room.delete`, `space.update`, `space.delete`, `member.join`, `member.leave`, `member.update`, `presence`, `typing`, `dm.new`, `user.update`. Send `{ "type": "typing", "roomId": n }` to announce typing.

## Roadmap

- File and image uploads
- Voice rooms (WebRTC)
- Message search and threads
- Password reset and account deletion
- Per-room permissions

## Contributing

Issues and pull requests are welcome. Please run `npm test` before sending a change, and add a test for any behavior you add or fix.

## License

[MIT](LICENSE)
