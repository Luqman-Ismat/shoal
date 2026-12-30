# Harmonize

A small, self-hostable, open source community chat server. One Node process, one SQLite file, no build step.

- **Spaces** for communities, each with its own **rooms** in **categories** you arrange
- **Custom roles** with 20 permissions, a colour and an order, and **room permissions**: private rooms, read-only rooms, or any permission set role by role
- **Topics**: every room holds titled conversations beside its running chat. A topic stays findable, you follow only the ones you care about, and one reply can be marked as **the answer**
- **Catch up**: the page you open on. Every conversation with something new, with its latest messages and a box to answer in, so most of it never needs opening
- **Panes**: up to two more places open beside the main one, and a call in a pane of its own, so nothing has to be left to look at something else
- **Notification levels** per space and per room, where "nothing" means no badge and no count at all
- **Go to** (Ctrl or Cmd and K): type a few letters to reach any room, topic or person
- **Direct messages** between people who share a space, which can turn into a call
- **Voice rooms**: drop in and talk, with camera and screen sharing, each with its own chat. Anyone in the call can **ping** a shared screen: hold on the picture, drag towards Danger, On my way, Assist me or Missing, and everyone sees and hears it on that spot. Sound and picture go straight from browser to browser, encrypted, and never through the server
- **Realtime** everything over WebSocket: messages, edits, deletions, reactions, typing notices, presence
- **Replies**, **pinned messages**, **@mentions** with their own unread count
- **Search** in a room, a space or everywhere you can read, filtered by author, date, kind of attachment, pins and mentions
- **Your words are yours**: any room can be saved as one text file by anyone who can read it
- **Files**: pictures, video, audio and anything else, sent as they are, with previews
- **Custom emoji**: each space adds its own, still or animated, written as `:name:` in messages and usable as reactions, in that space and in every other space its members are in
- **Polls**: one answer or several, an end time or none, results and voters in the open
- **Link previews**: the title, description and picture of a linked page, fetched once by the server so that reading a room never contacts the linked site
- **Profiles**: picture, banner, colour, pronouns, a few words about you, status (online, away, do not disturb, invisible) and a custom status
- **Moderation**: timeouts, bans, slow mode, an audit log, invite links with a use limit and an expiry you choose
- Any emoji as a reaction, and formatting: `**bold**`, `*italic*`, `__underline__`, `~~strike~~`, `||spoiler||`, `` `code` ``, fenced code blocks, `> quotes`, `# headings`, lists and links
- A **look editor**: colours, panels, corners, type, density and your own CSS, saved with your account
- Works on phones, with a bottom bar that puts catching up, places, Go to and people under one thumb

**Nothing is behind a payment.** There are no paid tiers, boosts or perks. The limits that exist (upload size, message length, people in a call) are set by whoever runs the server, for everyone alike.

Not built yet: forum rooms, stickers, bots and webhooks, and more. The [feature map](#feature-map) lists what exists and what does not.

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
| `DATA_DIR`       | `./data`    | Folder for the database file `harmonize.db` and the uploaded files in `files/`. Back this folder up. |
| `MAX_UPLOAD_MB`  | `100`       | The largest file anyone may upload, in megabytes. It is the same for every account. |
| `REGISTRATION`   | `open`      | Set to `closed` to stop new sign-ups once your people have accounts. |
| `MAX_EMOJI`      | `500`       | How many custom emoji one space may have. It is the same for every space. |
| `LINK_PREVIEWS`  | on          | Set to `off` to stop the server fetching linked pages. Links still work; they just get no preview. |
| `MAX_VOICE`      | `12`        | How many people one voice room holds, from 2 to 50. See [Voice and video](#voice-and-video). |
| `STUN_PORT`      | `3478` or off | UDP port of the built in STUN server, or `off`. It is on by default when `HOST` is not a loopback address or `TRUST_PROXY=1`, and off otherwise. |
| `STUN_HOST`      | `0.0.0.0`   | Address the STUN server listens on. |
| `ICE_SERVERS`    | none        | Extra STUN or TURN servers for calls, as JSON: `[{"urls":"turn:turn.example.org:3478","username":"u","credential":"p"}]`. |
| `ICE_RELAY_ONLY` | off         | Set to `1` to send every call through your TURN server, so people in a call never learn each other's address. Needs a TURN server in `ICE_SERVERS`. |
| `SECURE_COOKIES` | off         | Set to `1` when served over HTTPS so the session cookie is HTTPS-only. |
| `TRUST_PROXY`    | off         | Set to `1` behind a reverse proxy so Harmonize reads `X-Forwarded-For` and `X-Forwarded-Host`. |

### Running on the internet

Put Harmonize behind a reverse proxy that terminates HTTPS (Caddy, nginx, a tunnel), and set `SECURE_COOKIES=1` and `TRUST_PROXY=1`. The proxy must pass WebSocket upgrades on `/ws` and either keep the original `Host` header or send `X-Forwarded-Host`; Harmonize rejects requests whose `Origin` does not match, which is its cross-site request protection.

Only set `TRUST_PROXY=1` when a proxy you control is in front. Without one, clients could forge those headers.

### Voice and video

Calls are made by the browsers themselves. Each browser sends its sound and picture directly to every other browser in the room, encrypted between them (WebRTC). The server only keeps the list of who is in which room and passes their connection offers along. What that means for running a server:

- **HTTPS is required.** Browsers hand out microphones, cameras and screens only on HTTPS pages, or on `localhost`. Over plain HTTP people can join and listen, and nothing more.
- **Open UDP port 3478** to the server. Harmonize answers STUN there itself: a browser asks "what address do you see me at?" and uses the answer to reach the others. No outside service is contacted. A reverse proxy does not carry UDP, so the port has to be reachable directly.
- **Some networks need a relay.** Strict firewalls and some mobile networks do not let two browsers reach each other at all. Run a TURN server such as [coturn](https://github.com/coturn/coturn) and name it in `ICE_SERVERS`. Its username and password are sent to every signed-in person, so give it credentials of its own.
- **Calls are for small groups.** Everyone sends to everyone, so each person's upload grows with the room. Voice is comfortable up to the default of 12 people; with cameras on, about 6. `MAX_VOICE` sets the cap. Larger rooms need a media server, which Harmonize does not have yet.
- **People in a call can learn each other's network address**, as in any direct call. `ICE_RELAY_ONLY=1` sends everything through your TURN server instead, at the cost of its bandwidth.

**Pictures for pings.** Pings are drawn with Harmonize's own icons. A server can show its own pictures instead: put files named `danger`, `omw`, `assist` and `missing`, as `.png`, `.webp` or `.gif` of at most 256 KB each, in a `pings` folder beside the database. They are picked up within a few seconds, without a restart. Use only pictures you have the right to show to the people on your server.

## Tests

```bash
npm test
```

The suite starts real servers on free ports with in-memory databases and covers accounts, messages, reactions, unread counts, direct messages, realtime delivery, the HTTP hardening, replies, pins, mentions, search and its filters, slow mode, profiles, uploads, moderation, roles and permissions, room permissions, categories, threads, topics and their answers, the inbox, catching up, notification levels, favourites, room export, custom emoji, polls, link previews and the guard on what the server may fetch, voice rooms (joining, moving, permissions, moderation, passing offers, pings and a server's own pictures for them) and the STUN server, and upgrading an older database. The tests never reach the internet: link previews are tried against a small site the test starts itself.

## How it is built

```
server/
  index.js      reads the environment and starts listening
  app.js        every API route and the WebSocket endpoint
  access.js     who may do what: reads roles and room permissions from the database
  roles.js      roles, room permissions, categories and the order of rooms
  threads.js    threads (shown as topics): conversations that hang off a message, and their answers
  inbox.js      catching up, marking read in bulk, notification levels, favourites, room export
  moderation.js bans, timeouts, the audit log, invite management
  voice.js      voice rooms: who is in which, and passing connection offers between them
  stun.js       a small STUN server, so browsers can find a way to each other
  emoji.js      custom emoji: a space's own, linked to the messages that use them
  polls.js      polls: asking, voting, closing
  previews.js   link previews: read in the background, kept with the message
  fetch.js      the only code that fetches from the internet, and its guard
  files.js      uploads: stored on disk, typed by their bytes, served safely
  db.js         schema, migrations and a thin wrapper around node:sqlite
  hub.js        live connections per user, event fan-out
  http.js       router, JSON body reading, static files
  auth.js       password hashing (scrypt), session and invite tokens
  validate.js   input rules
  ratelimit.js  in-memory rate limits
public/         the web client: plain HTML, CSS and a few JavaScript modules
  app.js          state, rendering and realtime
  perms.js        the permission bits and how they combine; the server uses the same file
  roles.js        role and room permission dialogs
  arrange.js      categories and room order
  attention.js    the Go to switcher
  views.js        the catch-up page and a room's list of topics
  markdown.js     message text to DOM nodes
  theme.js        the look: applied before first paint
  look-editor.js  the look editor
  emoji.js        the emoji picker and the custom emoji manager
  polls.js        asking a poll, and a poll inside a message
  voice.js        calls: the connections between browsers, the stage, the controls
  files.js, admin.js, dom.js
test/           node:test suites
```

The only dependency is [`ws`](https://github.com/websockets/ws). SQLite comes from Node itself.

### Security notes

- Passwords are hashed with scrypt and a per-user salt. Session tokens are random, stored only as SHA-256 hashes, and sent in an `HttpOnly`, `SameSite=Lax` cookie.
- State-changing requests must be same-origin, and JSON except for file uploads. WebSocket connections are checked the same way.
- An uploaded file is typed by its first bytes, never by what the sender claims. Only pictures, video and audio are shown in the page; everything else, HTML and SVG included, is only ever offered as a download. Files are served to signed-in people only, under random names, with `nosniff` and a sandboxing policy of their own.
- A room or space you are not in answers `404`, the same as one that does not exist. So does a room your roles do not let you see, and every thread under it.
- Nobody can grant a permission they do not hold, change a role at or above their own, or act on a person at or above their own rank.
- The client never inserts user text as HTML, and the server sends a strict Content-Security-Policy.
- Sign-in, sign-up, messages, reactions, uploads, searches and invites are rate limited per address or account.
- Link previews are the one place the server fetches an address someone else chose. It only fetches `http` and `https` on their usual ports, refuses any name that resolves to a private, loopback, link-local or otherwise non-public address, connects to the very address it checked, checks every redirect the same way (three at most), gives up after 8 seconds, reads at most 512 KB of a page and 3 MB of a picture, sends no cookies, and types the picture by its bytes. Each person may cause 20 fetches a minute. The picture is stored and served by this server, so a reader's browser never contacts the linked site. `LINK_PREVIEWS=off` turns all of it off.
- Sound and picture in a call never reach the server. Browsers encrypt them to each other, and the server sees only who is in a room and the connection offers it passes on, which it does only between people in the same room. A moderator's "silence" is carried out by each person's browser, so it holds against the official client, not against a modified one; taking someone out of the call and room permissions are enforced by the server.
- The STUN server answers one kind of question ("what is my address?") with a reply about as large as the question, and limits how often one address may ask.
- Custom emoji are pictures only (PNG, GIF, WebP, JPEG or AVIF, at most 512 KB), typed by their bytes like any upload.
- Custom CSS in a look only ever applies to the browser of the person who wrote or pasted it. The Content-Security-Policy stops it loading anything from another site.

Harmonize runs as a single process and keeps presence and rate limits in memory, so run one instance per database.

## API

All routes are under `/api`, take and return JSON, and need the session cookie unless noted. Errors look like `{ "error": { "code": "...", "message": "..." } }`.

| Route | Purpose |
| ----- | ------- |
| `POST /register`, `POST /login` (no session needed), `POST /logout` | Accounts |
| `GET /me`, `PATCH /me` | Your account, spaces, rooms, unread and mention counts, direct messages, who is in each voice room (`voice`), what browsers need for calls (`rtc`) and the server's limits. `PATCH` takes any of `displayName`, `bio`, `pronouns`, `accent`, `status`, `statusText`, `statusEmoji`, `avatar`, `banner`, `look` |
| `GET /users/:id` | Someone's profile, if you share a space or a conversation |
| `POST /spaces`, `GET|PATCH|DELETE /spaces/:id`, `POST /spaces/:id/leave` | Spaces |
| `GET|POST /spaces/:id/invites`, `GET|DELETE /invites/:code`, `POST /invites/:code/join` | Invites. `POST` takes `{ "maxUses": 0-100, "expiresIn": seconds }`; `0` means no limit |
| `PATCH|DELETE /spaces/:id/members/:userId` | Make someone an admin or a member, transfer ownership, remove a member |
| `POST /spaces/:id/roles`, `PATCH|DELETE /roles/:id`, `PUT /spaces/:id/roles/order` | Custom roles: `{ "name", "color", "hoist", "permissions" }`. The order is `{ "roles": [ids, highest first] }` |
| `PUT /spaces/:id/members/:userId/roles` | The roles one member holds: `{ "roles": [ids] }` |
| `PUT /spaces/:id/everyone` | What a member may do with no role: `{ "permissions" }` |
| `PUT /rooms/:id/overrides` | What one room grants or takes away: `{ "overrides": [{ "roleId", "allow", "deny" }] }`, where role `0` is everyone |
| `POST /spaces/:id/categories`, `PATCH|DELETE /categories/:id`, `PUT /spaces/:id/layout` | Categories, and the whole arrangement at once: `{ "categories": [ids], "rooms": [{ "id", "categoryId" }] }` |
| `PUT /spaces/:id/members/:userId/timeout` | `{ "seconds": n }` stops a member posting and reacting; `0` ends it |
| `GET /spaces/:id/bans`, `PUT|DELETE /spaces/:id/bans/:userId` | Bans, with an optional `{ "reason" }` |
| `GET /spaces/:id/audit` | What admins did, newest first (`?before=<id>` pages back) |
| `POST /spaces/:id/rooms`, `PATCH|DELETE /rooms/:id` | Rooms: `{ "name", "topic", "categoryId", "kind" }`, where `kind` is `text` or `voice` and is fixed once made. `PATCH` also takes `slowSeconds` |
| `PUT|DELETE /rooms/:id/voice/:userId` | For moderators of voice: `PUT { "silenced": true }` silences someone in a call, `DELETE` takes them out of it |
| `GET|POST /rooms/:id/messages`, `PATCH|DELETE /messages/:id` | Messages (`?before=<id>&limit=<1-100>` pages back). `POST` takes `{ "body", "replyTo", "files": [tokens], "poll" }`. A message carries `emoji` (the custom emoji its text uses), `poll` and `previews` |
| `GET|POST /spaces/:id/emoji`, `PATCH|DELETE /emoji/:id` | Custom emoji. `POST` takes `{ "name", "file": token }` with a name of 2 to 32 lowercase letters, numbers or underscores; `PATCH` takes `{ "name" }` |
| `PUT /messages/:id/poll/votes`, `POST /messages/:id/poll/close` | Polls. Ask one with `"poll": { "question", "options": [2 to 10 answers], "multiple", "closesIn": seconds }` on a new message. `PUT` takes `{ "options": [ids] }` and sets your whole vote; an empty list withdraws it |
| `DELETE /messages/:id/previews` | Remove a message's link previews for good (its author, or anyone who may manage messages) |
| `PUT|DELETE /messages/:id/reactions/:emoji` | Reactions. `:emoji` is an emoji character, or `:<id>` for a custom emoji |
| `PUT|DELETE /messages/:id/pin`, `GET /rooms/:id/pins` | Pinned messages |
| `POST /messages/:id/thread`, `GET /rooms/:id/threads`, `GET|PATCH|DELETE /threads/:id`, `PUT|DELETE /threads/:id/follow` | Threads, which the app shows as topics. A thread is read and written like a room, with its own id. `POST` takes an optional `{ "name" }`; `PATCH` takes `{ "name", "closed" }`. Each carries `answerId`, `starterName` and an `excerpt` of its first message |
| `PUT|DELETE /threads/:id/answer` | Mark `{ "messageId" }` in the thread as its answer, or take the mark away. For whoever started the thread, whoever wrote its first message, and people who manage messages |
| `GET /search` | Search with any of `q`, `from=<user id>`, `has=link|file|image|video|audio`, `pinned=1`, `mentions=me`, `since` and `until` (milliseconds), in `room=<id>` (with its threads), `space=<id>`, or everywhere you can read. `before=<id>` pages back |
| `GET /inbox` | Unread messages that call on you, newest first, honouring your notification levels |
| `GET /catchup` | Every conversation with something new for you: `items` of `{ roomId, unread, calls, lastAt, messages }` with the latest three new messages each, what calls on you first, and `rooms` saying where each one is. Quiet rooms are left out; threads count once you follow them |
| `GET /pings/:kind` | This server's own picture for a ping (`danger`, `omw`, `assist`, `missing`), where it has one |
| `POST /spaces/:id/read`, `POST /read` | Mark a whole space, or everything, as read |
| `PUT /spaces/:id/notify`, `PUT /rooms/:id/notify` | `{ "level": "all" | "mentions" | "none" }`; a room takes `null` to follow its space again |
| `PUT|DELETE /rooms/:id/favourite` | Favourite rooms |
| `GET /rooms/:id/export` | The whole room as a Markdown file |
| `POST /files?name=&w=&h=`, `GET /files/:token` | Upload a file as the raw request body, then attach its token to a message or use it as `avatar` or `banner`. Unused uploads are removed after an hour |
| `POST /rooms/:id/read` | Move your read marker |
| `POST /dms` | Open a direct message with `{ "userId": n }` |

Connect a WebSocket to `/ws` with the session cookie to receive events: `message.new`, `message.edit`, `message.delete`, `reaction.update`, `poll.update`, `emoji.new`, `emoji.update`, `emoji.delete`, `room.new`, `room.update`, `room.delete`, `space.update`, `space.delete`, `member.join`, `member.leave`, `member.update`, `space.refresh` (roles, permissions or the arrangement changed: fetch the space again), `thread.new`, `thread.update`, `thread.delete`, `thread.follow`, `thread.unfollow`, `presence`, `typing`, `dm.new`, `user.update`. Send `{ "type": "typing", "roomId": n }` to announce typing.

Voice uses the same connection. Send `voice.join { roomId, muted, deafened }` for a voice room or a direct conversation, `voice.state { muted, deafened, video, screen }` when yours changes, `voice.signal { to, data }` to pass a connection offer, answer or route to someone in the same room, `voice.ping { to, kind, x, y }` to mark a spot on the screen someone shares (`kind` is `danger`, `omw`, `assist` or `missing`; `x` and `y` run from 0 to 1 across and down the picture), and `voice.leave`. `voice.state` also takes `pings`, which is `false` when you do not want your screen pinged. The server answers with `voice.joined { roomId, participants }`, sends `voice.update { roomId, participants }` to everyone who can see the room whenever its call changes, delivers `voice.signal { roomId, from, data }`, sends `voice.ping { roomId, from, to, kind, x, y }` to everyone in the call, and sends `voice.left { roomId, reason }` or `voice.error { code, message }` when a call ends for you or cannot start. You are in one call at a time: joining another, or from another device, moves you. Whoever joined later makes the offers.

### Permissions

Owner and admin are built in and hold everything. Everyone else starts from what the space gives to all members, and each custom role adds to it.

| Bit | Permission | | Bit | Permission |
| --- | ---------- | - | --- | ---------- |
| 1 | See rooms | | 256 | Manage messages |
| 2 | Send messages | | 512 | Time people out |
| 4 | Add reactions | | 1024 | Remove people |
| 8 | Attach files | | 2048 | Ban people |
| 16 | Start threads | | 4096 | Manage rooms |
| 32 | Invite people | | 8192 | Manage roles |
| 64 | Call on everyone | | 16384 | Manage the space |
| 128 | Pin messages | | 32768 | Administrator |
| 131072 | Join voice | | 65536 | Manage emoji |
| 262144 | Share camera and screen | | 524288 | Moderate voice |

A room can allow or deny the first five, plus calling on everyone, pinning, managing messages, joining voice and sharing a camera or screen, for everyone or for one role. Everyone's setting is applied first, then the member's roles, where an allow from any role wins. Administrator cannot be taken away by a room. Roles are ordered: people act only on roles and people below their own highest role.

## Layout

A bar across the top, and under it panes side by side. There is no permanent column of rooms and no permanent column of people: both are called up when wanted.

- **You open on Catch up**, not on a room. It lists every conversation with something new since you last read it: what names you and direct messages first, then the rest. Each shows its latest new messages and a box to answer in. Answering or "Mark read" takes it off the page. Rooms you set to quiet never appear.
- **A room has two pages: Topics and Chat.** Topics are conversations with a title: each keeps its replies together, shows who started it and when it was last active, and can have one reply marked as the answer. Chat is the room's running conversation for everything that needs no title. A room opens on the page you used last; before that, on its topics if it has any. Starting a topic posts its first message in the chat, so nobody misses it.
- **Places are called up.** The Places button slides the list over the page: favourites, direct messages, then every space with its rooms. Choose a place and it goes away again. Pin it and it stays as a column you can resize. "Only new" cuts it down to rooms where something happened.
- **Panes.** "Open beside" on a room, a topic or a card on the catch-up page puts it in a pane next to the main one; up to two fit, as far as the window is wide enough. The bar and the list act on the pane you used last, which is marked with a line. Each pane keeps its own place, scroll and draft. A side pane is the app again in a frame of its own, so each one holds its own connection to the server.
- **A call is a pane too.** Joining a voice room puts the call beside whatever you have open, and it stays there while you go anywhere else. Put it away and it becomes a strip in the bar with mute, deafen and leave.
- **People are called up.** The members of a space open from the head of a room; in a narrow pane they slide over the conversation.
- **On a phone** there is one pane, a call sits above the conversation, and a bar at the bottom holds catching up, places, Go to and people.

The layout was designed against the complaints people most often make about the large hosted chat platforms, gathered from public discussions. Each line is a complaint and what Harmonize does about it.

| Complaint | Here |
| --------- | ---- |
| The interface is redesigned and there is no way back | The look and density are yours and stay yours. Layout choices (a pinned list of places, open panes, the members panel, folded categories, "only new") are settings you make, remembered on your device |
| Muting is not quiet: badges and counts keep arriving | Three levels per space and per room. "Nothing" shows no badge, no count and no place on the catch-up page, even when you are named. "Only when called on by name" ignores `@everyone` |
| Too many places to check | One catch-up page for every space, with the new messages themselves on it and a box to answer in, so most rooms never need opening. Mark a room, a space or everything read in one action. The tab title counts only what calls on you |
| Getting around takes many clicks | Go to (Ctrl or Cmd and K) reaches any room, topic or person by typing, and searches messages from the same box |
| Search cannot find what you know is there | Search a room, a space or everything, by author, date range, kind of attachment, pins and mentions. Threads are searched with their room. Each result says where it is and takes you to it |
| Threads are easy to miss and vanish | Topics are a page of every room, not something hidden behind a message. Each shows its title, who started it, its replies and its last activity, and nothing is hidden for being old |
| The same question is asked again because the answer is buried in chat | A question gets a title as a topic, and the reply that settles it is marked as the answer: on the reply, at the head of the topic and in the room's list |
| Looking something up means leaving the conversation you are in | Panes: keep a topic, a room or a direct message open beside the one you are in, and a call in a pane of its own |
| Newcomers meet a wall of rooms | Categories fold, and a folded category still shows the room you are in and any with something new. "Only new" hides everything else |
| Phones need many taps | A bottom bar with catching up, places, Go to and people; answering from the catch-up page takes no navigation at all |
| Promotions inside the interface | There is nothing to sell, so there are none |
| Paid looks | The look editor is for everyone |
| What you wrote is locked in | Any room exports as a Markdown file. The database is one SQLite file and the code is yours to run |
| Spaces are a strip of icons, each hiding its rooms | Every space and its rooms are in one list, and the catch-up page shows what is new in all of them at once |
| Sharp, smooth screen sharing is sold | Shared screens go up to 1440p or their own size, at up to 60 frames a second, for everyone. The only limit is each person's connection |
| Controls only appear on hover | Room options are reachable by keyboard and always shown on touch screens; states are marked with a shape or a word as well as a colour |

Not answered yet: public read-only pages that search engines can index, jumping to a date inside a room, blocking people, and a native client.

## Look

The interface is a quiet workbench: solid panels divided by hairlines, with the page showing through only a little. The rules are set in `public/style.css`:

- Panels are plain. Only what really floats over the page is glass: dialogs, menus, toasts and the row of actions on a message. Messages are never glass.
- One green does the interactive work. Gold marks what is waiting for you, or a control that is switched away from its usual state, such as a muted microphone. Red is only for danger.
- Colour is never the only sign of a state: the room you are in has a bar at its edge, a muted microphone has a struck-through icon and the word, someone speaking gets a mark as well as a ring.
- Two tones, light and dark, that follow your system unless you pick one.
- Presence is told by shape as well as colour: a dot is here, a half is away, a bar is busy, a ring is gone.
- Motion is quick with a small overshoot, and is off when your system asks for reduced motion. Glass turns solid when your system asks for less transparency.

Type is Big Shoulders for names and figures, IBM Plex Sans for text and IBM Plex Mono for labels. The font files are in `public/fonts`, cut down to Latin letters. Other scripts fall back to your system font.

The logo files and how to use them are in [`public/brand`](public/brand/README.md).

### Making it yours

**Look**, beside your name at the foot of the list, opens the editor. Everything changes as you move it:

- Seven starting points: Plain (the built in look), Glass (clear panels, frost and glow, for those who want more of it), Sheet, Mono, Plum, Harbour and Terminal
- Tone, the three working colours, and the page and text colour of each tone
- How solid the panels are, and how frosted and how brightly rimmed the glass is, from none at all to a lot
- Corners from square to round, the avatar shape, the backdrop light and grid
- Text size, spacing, both typefaces, and motion
- Your own CSS, for anything the controls do not reach

A look is a small piece of JSON. **Copy look** puts it on the clipboard so you can hand it to someone, and they paste it in to wear it. It is kept in your browser and with your account, so it follows you when you sign in elsewhere. Colours that would be hard to read on your page are nudged until they can be.

## Feature map

Harmonize is measured against the features of the large hosted chat platforms, with one rule: nothing is sold. Where those platforms charge for quality or size, Harmonize has no tier at all.

| Area | Works today | Not built yet |
| ---- | ----------- | ------------- |
| Communities | Spaces, text rooms and voice rooms with topics, categories and room order, read-only rooms for announcements, private rooms, invite links with use limits and expiry, ownership transfer | Stage rooms, cross-posting announcements, discovery, templates, welcome screen, vanity links |
| Roles | Owner, admin, custom roles with colours, an order and 20 permissions, roles shown as groups in the member list, per-room permissions for everyone or one role | Role icons, permissions for one person in one room, per-category permissions |
| Messaging | Text up to 4,000 characters, edits, deletes, replies, pins, mentions, `@everyone` and `@here` for admins, any emoji as a reaction, custom emoji (animated too, and usable in your other spaces), polls, link previews, files of any type, formatting, spoilers, search, search with filters, typing notices, unread and mention counts, room export | Stickers, anonymous polls, embedded players for linked video, forwarding, voice messages, scheduled events in chat |
| Topics | Titled topics in every room beside its chat, a topic from any message, marking a reply as the answer, following, closing and reopening, a list per room with open and answered filters | Tags, public pages for answered topics |
| Voice and video | Voice rooms that keep their own chat, calls in direct messages with a ring, camera, screen sharing with its sound, pings on a shared screen, a large view for one picture, full screen, speaking marks, mute and deafen, volume and mute for each person, choice of microphone, speakers and camera, echo and noise controls, listening without a microphone, rejoining after a lost connection, silencing and removal by moderators | Stage rooms, soundboard, push to talk, recording, virtual backgrounds, a media server for large calls, pings drawn over the sharer's own screen outside the browser |
| People | Profiles with picture, banner, colour, pronouns and bio, status and custom status, invisible mode, direct messages | Friends and friend requests, blocking, group direct messages, per-space profiles, notes |
| Safety | Timeouts, kicks, bans with reasons, slow mode, audit log, rate limits | Automatic moderation rules, verification levels, reports, raid protection, age-restricted rooms |
| Community tools | | Scheduled events, onboarding, rules screening, server insights |
| For developers | The HTTP API and WebSocket events above | Bots, webhooks, slash commands, OAuth apps, interactive message parts |
| Settings | The look editor, saved to your account. Notification levels per space and room, favourites, the catch-up page, panes side by side, Go to with Ctrl or Cmd and K | Desktop notifications, more keyboard shortcuts, languages |

What other platforms sell, and what Harmonize does instead:

| Elsewhere, paid | Here |
| --------------- | ---- |
| Larger uploads | One limit for everyone, set by the server operator with `MAX_UPLOAD_MB` |
| Longer messages | 4,000 characters for everyone |
| Animated pictures and profile banners | GIF and animated WebP pictures and banners for everyone |
| Animated emoji, and a space's emoji used in other spaces | Both, for everyone |
| More emoji slots for a space | One limit for every space, set by the server operator with `MAX_EMOJI` |
| Custom themes | The look editor, for everyone |
| Files recompressed to save space | Files are stored and served exactly as sent |
| Better voice and video quality | Cameras up to 1080p and shared screens up to 1440p or their own size, at up to 60 frames a second, for everyone. The only limit is each person's connection |

## Roadmap

In rough order:

- Public read-only pages for answered topics, switched on room by room and off by default
- A desktop overlay that draws pings over a game being shared
- Tags for topics, stickers
- Jump to a date in a room
- Friends, blocking and group direct messages
- Webhooks and bots
- Push to talk, and a media server option for calls larger than a small group
- Desktop notifications
- Password reset and account deletion

## Contributing

Issues and pull requests are welcome. Please run `npm test` before sending a change, and add a test for any behavior you add or fix.

## License

The code is [MIT](LICENSE). The fonts in `public/fonts` are under the [SIL Open Font License 1.1](public/fonts/OFL.txt).
