# Harmonize

A small, self-hostable, open source community chat server. One Node process, one SQLite file, no build step.

- **Spaces** for communities, each with its own **rooms** in **categories** you arrange
- **Custom roles** with 22 permissions, a colour and an order, and **room permissions**: private rooms, read-only rooms, or any permission set role by role
- **Threads**: every room holds titled conversations beside its running chat. A thread stays findable, you follow only the ones you care about, and one reply can be marked as **the answer**
- **Catch up**: the page you open on. Every conversation with something new, with its latest messages and a box to answer in, so most of it never needs opening. On a wide window the list stands on the left and the conversation you pick opens beside it
- **Panes**: up to two more places open beside the main one, and a call in a pane of its own, so nothing has to be left to look at something else
- **Spaces are tabs**: Catch up and every space you are in stand in one row of tabs, along the top or the bottom, as in a browser. Drag them into your own order
- **Rooms beside the page**: the rooms of the space you are on stand in a list on the left or the right, your choice, and the tabs and the list can be flipped independently
- **A dock that is you**: your picture floats over the page wherever you drag it. Press it and it opens out of its own corner into your status, the controls of the call you are in, what is waiting for you, your conversations, and the layout. What arrives for you shows on it for a few seconds, with a count on your picture
- **Sections you arrange**: the rooms, the panes, the call and the people stand in a row in the order you give them, by dragging a section's handle
- **Notification levels** per space and per room, where "nothing" means no badge and no count at all
- **Go to** (Ctrl or Cmd and K): type a few letters to reach any room, thread or person
- **Direct messages** in a view of their own, opened from your dock: your conversations in a list with the last thing said, the ones you keep at the top, a field to find a person, and beside the conversation who you are talking with and the spaces you share. Any of them can turn into a call
- **Every room is for writing and for voice.** There are no voice rooms and no text rooms: press **Join voice** in a room's head and you are in voice there, with camera and screen sharing, while its chat, threads and pins stay where they were. The same button becomes **Mute** and **Leave**, in the same place. The people in voice stand in one row at the top of the chat. Anyone in the call can **ping** a shared screen: hold on the picture and a wheel of eight opens (Danger, Push, On my way, All in, Assist me, Need vision, Enemy missing, Enemy vision); drag towards one and everyone sees and hears it on that spot. Sound and picture go straight from browser to browser, encrypted, and never through the server
- **Yours to run**: on one machine, on your local network (`npm run start:lan`) or on your Tailscale network (`npm run start:tailnet`), with a list of who may connect at all and HTTPS without a proxy. See [docs/HOSTING.md](docs/HOSTING.md) and [SECURITY.md](SECURITY.md)
- **Realtime** everything over WebSocket: messages, edits, deletions, reactions, typing notices, presence
- **Replies**, **pinned messages**, **@mentions** with their own unread count
- **Search** in a room, a space or everywhere you can read, filtered by author, date, kind of attachment, pins and mentions
- **Your words are yours**: any room can be saved as one text file by anyone who can read it
- **Files open in place**: PDF, Word (.docx), Excel (.xlsx) and CSV open in a viewer inside the page, pictures of every common format open in a lightbox with zoom, and video and sound play where they are sent. Anything else is sent as it is and offered as a download. See [Viewing files](#viewing-files)
- **Custom emoji**: each space adds its own, still or animated, written as `:name:` in messages and usable as reactions, in that space and in every other space its members are in
- **Polls**: one answer or several, an end time or none, results and voters in the open
- **Link previews**: the title, description and picture of a linked page, fetched once by the server so that reading a room never contacts the linked site
- **Commands instead of bots**: connect an MCP server by its address and each tool it offers becomes a command. Type `/` in a room, fill in the form the tool describes, read the answer, and post it if you want. A manager can let a command read the room it is run in, and set a timer that runs one and posts its answer; both are shown to everyone. No bot account, no token to hand round, no code to write
- **Profiles**: picture, banner, colour, pronouns, a few words about you, status (online, away, do not disturb, invisible) and a custom status
- **Moderation**: timeouts, bans, slow mode, an audit log, invite links with a use limit and an expiry you choose
- Any emoji as a reaction, and formatting: `**bold**`, `*italic*`, `__underline__`, `~~strike~~`, `||spoiler||`, `` `code` ``, fenced code blocks, `> quotes`, `# headings`, lists and links
- A **look editor**: tone, colours, a drawn background or a photo of your own behind the page, the cursor follower, corners, type, density and your own CSS, saved with your account
- Works on phones, where the tabs scroll sideways, your dock stands at their end and opens as a sheet, and the rooms are one press away

**Nothing is behind a payment.** There are no paid tiers, boosts or perks. The limits that exist (upload size, message length, people in a call) are set by whoever runs the server, for everyone alike.

Not built yet: forum rooms, stickers, hosted scripts and webhooks, and more. The [feature map](#feature-map) lists what exists and what does not.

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
| `HOST`           | `127.0.0.1` | Address to listen on. Set by the mode: 127.0.0.1, or 0.0.0.0 with `--lan`, or this machine's Tailscale address with `--tailnet`. |
| `MODE`           | `local`     | `local`, `lan` or `tailnet`: where to listen and who may connect. The same as `--local`, `--lan`, `--tailnet`. `HOST` and `ALLOW_FROM` win over it. |
| `ALLOW_FROM`     | set by the mode, else `any` | Who may connect at all: `local`, `lan`, `tailnet`, `any`, or a comma list of those and of ranges such as `192.168.1.0/24`. Everyone else gets a plain `403`. |
| `TLS_CERT`, `TLS_KEY` | none   | Paths to a certificate and its key in PEM form. Harmonize then speaks HTTPS itself and keeps its cookie to HTTPS. |
| `DATA_DIR`       | `./data`    | Folder for the database file `harmonize.db` and the uploaded files in `files/`. Back this folder up. |
| `MAX_UPLOAD_MB`  | `100`       | The largest file anyone may upload, in megabytes. It is the same for every account. |
| `REGISTRATION`   | `open`      | Set to `closed` to stop new sign-ups once your people have accounts. |
| `MAX_EMOJI`      | `500`       | How many custom emoji one space may have. It is the same for every space. |
| `LINK_PREVIEWS`  | on          | Set to `off` to stop the server fetching linked pages. Links still work; they just get no preview. |
| `MCP`            | on          | Set to `off` to remove commands: no server can be connected and none is contacted. See [Commands](#commands). |
| `MCP_ALLOW_LOCAL` | off        | Set to `1` to let spaces connect MCP servers on this machine or your own network, over `http` too. Only for a server whose members you trust with that network. |
| `MAX_VOICE`      | `12`        | How many people the call in one room holds, from 2 to 50. See [Voice and video](#voice-and-video). |
| `STUN_PORT`      | `3478` or off | UDP port of the built in STUN server, or `off`. It is on by default when `HOST` is not a loopback address or `TRUST_PROXY=1`, and off otherwise. |
| `STUN_HOST`      | `0.0.0.0`   | Address the STUN server listens on. |
| `ICE_SERVERS`    | none        | Extra STUN or TURN servers for calls, as JSON: `[{"urls":"turn:turn.example.org:3478","username":"u","credential":"p"}]`. |
| `ICE_RELAY_ONLY` | off         | Set to `1` to send every call through your TURN server, so people in a call never learn each other's address. Needs a TURN server in `ICE_SERVERS`. |
| `SECURE_COOKIES` | off         | Set to `1` when served over HTTPS so the session cookie is HTTPS-only. |
| `TRUST_PROXY`    | off         | Set to `1` behind a reverse proxy so Harmonize reads `X-Forwarded-For` and `X-Forwarded-Host`. |

### Running it at home

Three modes cover most homes and groups, and each sets both where the server listens and who may connect at all:

- `npm start`: this machine only.
- `npm run start:lan`: every machine on your local network, and nobody from outside it, even if the router forwards the port by mistake.
- `npm run start:tailnet`: only devices on your [Tailscale](https://tailscale.com) network, wherever they are. Nothing is opened to the internet.

When it starts, the server prints the addresses people can use, who may connect, and a warning if sign-up is open to other machines or HTTPS is missing. Browsers only allow the microphone and camera on `localhost` or over HTTPS, so for calls from other machines give it a certificate with `TLS_CERT` and `TLS_KEY`. [docs/HOSTING.md](docs/HOSTING.md) walks through each mode, certificates on a LAN and a tailnet, a container, backups and updating.

### Running on the internet

Put Harmonize behind a reverse proxy that terminates HTTPS (Caddy, nginx, a tunnel), and set `SECURE_COOKIES=1` and `TRUST_PROXY=1`. The proxy must pass WebSocket upgrades on `/ws` and either keep the original `Host` header or send `X-Forwarded-Host`; Harmonize rejects requests whose `Origin` does not match, which is its cross-site request protection.

Only set `TRUST_PROXY=1` when a proxy you control is in front. Without one, clients could forge those headers.

### Commands

Other chat platforms make you register a bot, keep it running, and hand it a token that can read everything. Harmonize asks for one thing: the address of an [MCP](https://modelcontextprotocol.io) server. Thousands of services already publish one, and writing your own takes a few lines in any language.

- **Connecting.** In a space's settings, under Commands, someone who may manage the space enters a name, the server's address and, if the server wants one, a token. Harmonize asks the server which tools it has, and each becomes a command. A connection can be kept to some roles, and single tools can be turned off.
- **Running.** Anyone with the "Use commands" permission types `/` in a room and picks a command. Its form is built from what the tool says it takes: text, numbers, switches, choices, lists. The answer comes back to that person alone, who may post it. A posted answer is their message, marked with the command and what was entered, and it cannot be edited afterwards.
- **What the other server sees.** Only what was typed into the form, sent by the Harmonize server. Not who ran it, not the room, not a single message, unless a manager grants more (below). Browsers never contact it.
- **Reading the room.** Someone who manages the space can set a plain text input of a command to be filled in for the person: with the last 50 messages of the room it is run in (one line a message, up to 12,000 characters), with the room's name, or with the runner's name. That is how a summarising or searching tool written for no chat app at all gets its text. It is granted input by input, never to a whole server, and it is done in the open: the form says what goes along before anyone presses Run, the space's settings list every command that reads rooms for all members, the grant is written in the audit log, and a posted answer says "read the room". Running such a command needs the "Let commands read the room" permission, so one room can refuse while other commands still work there.
- **Timers.** Someone who manages the space can have a command run again and again in a room, every 5 minutes to every 30 days, and post each answer there, or only the answers that differ from the last. A timer is no bot: it posts as the person who set it, marked "on a timer", and holds no rights of its own. Each time it runs, that person must still be allowed to do the same by hand, or it stops and says why. Answers that report a problem are not posted, and five failures in a row stop it. Whoever starts a stopped timer takes it over. Every member sees the timers of the rooms they can see. Turns missed while the server was down are not made up.
- **What it cannot do.** A posted answer calls on nobody, even if it says `@everyone`, and gets no link previews. A command cannot post by its own choice, react, read more than its room, or do anything when nobody ran it and no timer is set.
- **Limits**, the same for everyone: 10 connections and 10 timers a space, 100 tools a connection, 10 runs a minute per person, 20 seconds per run, answers up to 20,000 characters. Pictures, sound and files in an answer are counted but not shown yet.

Harmonize speaks MCP over Streamable HTTP in both forms: the current one (2026-07-28), where every request stands alone, and the older one with a handshake and a session (2025-06-18 and before). It finds out which a server speaks and remembers. Servers that ask a question back, or that need a browser sign-in (OAuth), are not supported yet; a fixed token is.

### Music

Every room can play music to the people in its call, with nothing to connect and no bot to invite. It is a built in MCP server named Music, so it works through the same commands as any connected server, and it runs inside Harmonize: nothing is sent to or fetched from anywhere else.

- **Commands.** `/play`, `/queue`, `/skip`, `/pause`, `/resume`, `/stop` and `/nowplaying`, in every room of every space, with the same forms as other commands. `/play` starts something now and keeps the rest of the queue; `/queue` adds to the end. Running them needs "Use commands", and changing the music needs "Join voice" in that room. Run in a thread, they play in the thread's room.
- **In the room.** While music plays, the room's voice strip shows a row with the track, who added it, Pause or Resume, Skip, and Queue, which lists what follows and lets you add more. In the window that holds your call the row also has your own volume and Mute, kept on the device. People who are not in voice see what plays and hear nothing.
- **Two kinds of track.** Four stations (Low Tide, Night Shift, Glass Stairs, Ember Room) are made in each browser as they play, from a seed and the shared clock, so everyone hears the same notes; there are no sound files and no recordings. A station plays until it is skipped, or for the minutes you give it. The other kind is an audio file someone posted in the room or one of its threads: each listener plays it from this server, from the same place in it. Play only what you have the right to play to the people in the room.
- **How it stays together.** The server keeps the queue, the playing track and when it started by its own clock, and sends no sound. Each browser in the call plays from that clock. The music is mixed with the call: it is silent while you are deafened and goes to the speakers you chose for calls.
- **When it ends.** A queue holds up to 50 tracks and lives in memory: it ends when the room is deleted, when the server restarts, and when nobody has been in voice there for ten minutes.
- **Switching it off.** Someone who manages a space can switch Music off for that space under Commands, Connected servers, Built in. That is written in the audit log. A built in command cannot be put on a timer. With `MCP=off` the commands are gone and the row in the room still works.

### Voice and video

Calls are made by the browsers themselves. Each browser sends its sound and picture directly to every other browser in the room, encrypted between them (WebRTC). The server only keeps the list of who is in which room and passes their connection offers along. What that means for running a server:

- **HTTPS is required.** Browsers hand out microphones, cameras and screens only on HTTPS pages, or on `localhost`. Over plain HTTP people can join and listen, and nothing more.
- **Open UDP port 3478** to the server. Harmonize answers STUN there itself: a browser asks "what address do you see me at?" and uses the answer to reach the others. No outside service is contacted. A reverse proxy does not carry UDP, so the port has to be reachable directly.
- **Some networks need a relay.** Strict firewalls and some mobile networks do not let two browsers reach each other at all. Run a TURN server such as [coturn](https://github.com/coturn/coturn) and name it in `ICE_SERVERS`. Its username and password are sent to every signed-in person, so give it credentials of its own.
- **Calls are for small groups.** Everyone sends to everyone, so each person's upload grows with the room. Voice is comfortable up to the default of 12 people; with cameras on, about 6. `MAX_VOICE` sets the cap. Larger rooms need a media server, which Harmonize does not have yet.
- **People in a call can learn each other's network address**, as in any direct call. `ICE_RELAY_ONLY=1` sends everything through your TURN server instead, at the cost of its bandwidth.

**Pictures and sounds for pings.** Pings are drawn with Harmonize's own icons and sound with a few notes. A server can use its own instead: in a `pings` folder beside the database, put a picture named after the ping (`danger`, `push`, `omw`, `allin`, `assist`, `needvision`, `missing`, `enemyvision`) as `.png`, `.webp` or `.gif` of at most 256 KB, and a sound of the same name as `.wav`, `.ogg` or `.mp3` of at most 3 MB. `tick.wav` is the tick of the wheel. Files are told by their bytes, not their names, and are picked up within a few seconds without a restart. Use only pictures and sounds you have the right to give to the people on your server.

### Viewing files

A file in a message is a card with its name, its kind and its size, an Open button and a download button. Open shows it without leaving the page:

- **PDF** in your browser's own PDF viewer, inside the page.
- **Word (.docx)** as a page: headings, paragraphs, lists, tables, links, bold and italic, and the pictures inside it.
- **Excel (.xlsx), CSV and TSV** as a grid with every sheet, number and date formats applied. Pick a cell to read it in full.
- **Pictures** (PNG, JPEG, GIF, WebP, AVIF, SVG, BMP, ICO and TIFF everywhere; HEIC and JPEG XL where your browser can draw them) in a lightbox: zoom, drag to move, and step through the other pictures of the conversation.
- **Video and sound** play in the message, in every container your browser can play.
- **Text and code** files show their first megabyte.

The readers for Word and Excel are part of Harmonize and run in your browser; nothing is sent anywhere to be converted. The limits: the old .doc and .xls formats and PowerPoint are offered as downloads only, a sheet shows its first 2,000 rows and 100 columns, formulas show their last saved value, and a file over 64 MB is not drawn. A Word page is a plain reading view, not a copy of the print layout.

## Tests

```bash
npm test
```

The suite starts real servers on free ports with in-memory databases and covers accounts, messages, reactions, unread counts, direct messages, realtime delivery, the HTTP hardening, replies, pins, mentions, search and its filters, slow mode, profiles, uploads, moderation, roles and permissions, room permissions, categories, threads, threads and their answers, the inbox, catching up, notification levels, favourites, room export, custom emoji, polls, link previews and the guard on what the server may fetch, calls (joining in any room, moving, permissions, moderation, passing offers) and the STUN server, the file viewers (how each type is told from its bytes and served, the Word and Excel readers), the ping wheel and a server's own pictures and sounds for it, who may connect (`ALLOW_FROM`), the modes, HTTPS with a certificate the tests make themselves, and what the server says when it starts, commands (connecting, both forms of the protocol, permissions, role limits, what is sent, posting an answer, reading a room, timers and how they stop), music (who may change it, the queue, the clock everyone plays by, the built in commands, and how a player ends with its room), and upgrading an older database. The tests never reach the internet: link previews are tried against a small site, and commands against a small MCP server, that the tests start themselves.

## How it is built

```
server/
  index.js      reads the environment and starts listening
  app.js        every API route and the WebSocket endpoint
  access.js     who may do what: reads roles and room permissions from the database
  roles.js      roles, room permissions, categories and the order of rooms
  threads.js    threads: conversations that hang off a message, and their answers
  inbox.js      catching up, marking read in bulk, notification levels, favourites, room export
  moderation.js bans, timeouts, the audit log, invite management
  voice.js      calls: who is talking in which room, and passing connection offers between them
  music.js      music: the queue and clock of each room, and the built in Music server behind /play and the rest
  stun.js       a small STUN server, so browsers can find a way to each other
  network.js    addresses and ALLOW_FROM: who may connect
  startup.js    modes, the certificate files, what the server says when it starts
  healthcheck.js  asks the local server whether it answers; used by the container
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
  views.js        the catch-up page and a room's list of threads
  dock.js         your dock: where it floats, how it opens, what it shows and what arrives on it
  sections.js     the order of the sections of the page, and arranging them
  resize.js       the splitters between sections, and the sizes they keep
  markdown.js     message text to DOM nodes
  theme.js        the look: applied before first paint
  icons.js        the icon set, generated from the Figma community file
  bg.js           the drawings behind the page
  backdrop.js     places them, keeps your choices and your photo
  look-editor.js  the look editor
  emoji.js        the emoji picker and the custom emoji manager
  polls.js        asking a poll, and a poll inside a message
  voice.js        calls: the connections between browsers, the row of people talking, the stage, the controls
  music.js        music: the row in a room's voice strip, the queue, and the sound (stations made with Web Audio, files played from this server); music.css is its look
  viewer.js       the file viewer: PDF, Word, sheets, text, and the lightbox for pictures
  office.js       reads .docx and .xlsx; zip.js, numfmt.js, tiff.js and filetypes.js are its helpers
  files.js, admin.js, dom.js
test/           node:test suites
```

The only dependency is [`ws`](https://github.com/websockets/ws). SQLite comes from Node itself.

### Security notes

- Passwords are hashed with scrypt and a per-user salt. Session tokens are random, stored only as SHA-256 hashes, and sent in an `HttpOnly`, `SameSite=Lax` cookie.
- State-changing requests must be same-origin, and JSON except for file uploads. WebSocket connections are checked the same way.
- An uploaded file is typed by its first bytes, never by what the sender claims. Only pictures, video, audio and PDF are handed to the browser to show; everything else, HTML included, is only ever offered as a download. Word and Excel files are never opened by the browser: the page reads them itself and draws plain text and tables, so nothing in them runs. Files are served to signed-in people only, under random names, with `nosniff` and a policy of their own that forbids script and loading anything from elsewhere. All but a PDF are sandboxed as well, which is what keeps an SVG opened in its own tab from running the script it may carry; browsers' PDF viewers refuse to load in a sandbox, so a PDF goes without it.
- A room or space you are not in answers `404`, the same as one that does not exist. So does a room your roles do not let you see, and every thread under it.
- Nobody can grant a permission they do not hold, change a role at or above their own, or act on a person at or above their own rank.
- The client never inserts user text as HTML, and the server sends a strict Content-Security-Policy.
- Sign-in, sign-up, messages, reactions, uploads, searches and invites are rate limited per address or account.
- Link previews are the one place the server fetches an address someone else chose. It only fetches `http` and `https` on their usual ports, refuses any name that resolves to a private, loopback, link-local or otherwise non-public address, connects to the very address it checked, checks every redirect the same way (three at most), gives up after 8 seconds, reads at most 512 KB of a page and 3 MB of a picture, sends no cookies, and types the picture by its bytes. Each person may cause 20 fetches a minute. The picture is stored and served by this server, so a reader's browser never contacts the linked site. `LINK_PREVIEWS=off` turns all of it off.
- Sound and picture in a call never reach the server. Browsers encrypt them to each other, and the server sees only who is in a room and the connection offers it passes on, which it does only between people in the same room. A moderator's "silence" is carried out by each person's browser, so it holds against the official client, not against a modified one; taking someone out of the call and room permissions are enforced by the server.
- The STUN server answers one kind of question ("what is my address?") with a reply about as large as the question, and limits how often one address may ask.
- Commands are the other place the server contacts an address someone else chose, and they follow the same rules as link previews: public addresses only, checked after DNS and connected to as checked, `https` only, no redirects followed, a size and time limit on every answer. Only someone who may manage a space can name such an address. A connection's token is kept in the database, sent to that one address only, and never returned by the API. Messages reach another server only where a manager set an input to carry them, the runner may let commands read that room, and the form said so; each message is sent as one line, so nobody can write a line that reads as someone else's. What a server says about its tools, and everything it answers, is shown as text.
- `ALLOW_FROM` refuses every address outside a list before any route runs, for requests, realtime connections and the STUN port. See [SECURITY.md](SECURITY.md) for what is stored, what is sent, and what Harmonize does not do yet.
- Custom emoji are pictures only (PNG, GIF, WebP, JPEG or AVIF, at most 512 KB), typed by their bytes like any upload.
- Custom CSS in a look only ever applies to the browser of the person who wrote or pasted it. The Content-Security-Policy stops it loading anything from another site.

Harmonize runs as a single process and keeps presence and rate limits in memory, so run one instance per database.

## API

All routes are under `/api`, take and return JSON, and need the session cookie unless noted. Errors look like `{ "error": { "code": "...", "message": "..." } }`.

| Route | Purpose |
| ----- | ------- |
| `POST /register`, `POST /login` (no session needed), `POST /logout` | Accounts |
| `GET /me`, `PATCH /me` | Your account, spaces, rooms, unread and mention counts, direct messages, who is talking in each room (`voice`), what browsers need for calls (`rtc`) and the server's limits. Each direct message carries `last`, the newest thing said in it. `pingArt` holds the address of each ping's own picture by kind, and under `sounds` the addresses of its own sounds. `PATCH` takes any of `displayName`, `bio`, `pronouns`, `accent`, `status`, `statusText`, `statusEmoji`, `avatar`, `banner`, `look` |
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
| `GET|POST /rooms/:id/music`, `GET /rooms/:id/music/files` | Music in a room or conversation. `GET` gives `{ music: { roomId, now, enabled, current, queue, paused, startedAt, position }, stations, queueMax }` to anyone who can read the room; a track is `{ id, kind: "station" or "file", title, duration, addedBy, addedAt }`. `POST` needs "Join voice" and takes `{ "action" }`: `play` or `add` with `"station"` (an id from `stations`, and optional `"minutes"`) or `"file"` (the token of an audio file posted where you can read), `skip`, `pause`, `resume`, `stop`, `clear`, `remove` with `"trackId"`, and `length` with `"trackId"` and `"seconds"`, by which a browser says how long a file runs. `files` lists the audio files posted in the room and its threads |
| `GET|POST /rooms/:id/messages`, `PATCH|DELETE /messages/:id` | Messages (`?before=<id>&limit=<1-100>` pages back). `POST` takes `{ "body", "replyTo", "files": [tokens], "poll" }`. A message carries `emoji` (the custom emoji its text uses), `poll` and `previews` |
| `GET|POST /spaces/:id/emoji`, `PATCH|DELETE /emoji/:id` | Custom emoji. `POST` takes `{ "name", "file": token }` with a name of 2 to 32 lowercase letters, numbers or underscores; `PATCH` takes `{ "name" }` |
| `PUT /messages/:id/poll/votes`, `POST /messages/:id/poll/close` | Polls. Ask one with `"poll": { "question", "options": [2 to 10 answers], "multiple", "closesIn": seconds }` on a new message. `PUT` takes `{ "options": [ids] }` and sets your whole vote; an empty list withdraws it |
| `DELETE /messages/:id/previews` | Remove a message's link previews for good (its author, or anyone who may manage messages) |
| `GET|POST /spaces/:id/connections`, `PATCH|DELETE /connections/:id`, `POST /connections/:id/refresh` | Connected MCP servers, for those who manage the space: `{ "name", "url", "secret", "roles": [ids] }`, and on `PATCH` also `"enabled"`, `"off": [tool names]` and `"fills": { tool: { input: "messages" | "room" | "person" } }`. The token is never returned |
| `GET /spaces/:id/commands` | The commands you may run: `servers` of `{ id, name, tools: [{ name, title, description, schema, fills }] }`, where `fills` says which inputs are filled in for you and from what, and the `timers` of the rooms you can see. `builtIn` lists, in the same shape, the servers that are part of Harmonize (Music, with the id `-1`); run their tools the same way |
| `PUT /spaces/:id/builtins/:key` | For those who manage the space: `{ "enabled": false }` switches a built in server (`music`) off for the space, `true` back on. `GET /spaces/:id/connections` lists them under `builtIn` with `enabled` |
| `POST /rooms/:id/timers`, `PATCH|DELETE /timers/:id`, `POST /timers/:id/run` | Timers, for those who manage the space: `{ "connectionId", "tool", "arguments", "every": seconds, "startAt": ms, "onlyChanges" }`. `PATCH` takes `every`, `startAt`, `onlyChanges` and `enabled`; `run` runs it once now |
| `POST /rooms/:id/commands/run`, `POST /rooms/:id/commands/post` | Run with `{ "connectionId", "tool", "arguments" }`; the answer `{ run: { id, text, isError, ... } }` comes to you alone. Post it with `{ "runId" }` within ten minutes |
| `PUT|DELETE /messages/:id/reactions/:emoji` | Reactions. `:emoji` is an emoji character, or `:<id>` for a custom emoji |
| `PUT|DELETE /messages/:id/pin`, `GET /rooms/:id/pins` | Pinned messages |
| `POST /messages/:id/thread`, `GET /rooms/:id/threads`, `GET|PATCH|DELETE /threads/:id`, `PUT|DELETE /threads/:id/follow` | Threads. A thread is read and written like a room, with its own id. `POST` takes an optional `{ "name" }`; `PATCH` takes `{ "name", "closed" }`. Each carries `answerId`, `starterName` and an `excerpt` of its first message |
| `PUT|DELETE /threads/:id/answer` | Mark `{ "messageId" }` in the thread as its answer, or take the mark away. For whoever started the thread, whoever wrote its first message, and people who manage messages |
| `GET /search` | Search with any of `q`, `from=<user id>`, `has=link|file|image|video|audio`, `pinned=1`, `mentions=me`, `since` and `until` (milliseconds), in `room=<id>` (with its threads), `space=<id>`, or everywhere you can read. `before=<id>` pages back |
| `GET /inbox` | Unread messages that call on you, newest first, honouring your notification levels |
| `GET /catchup` | Every conversation with something new for you: `items` of `{ roomId, unread, calls, lastAt, messages }` with the latest three new messages each, what calls on you first, and `rooms` saying where each one is. Quiet rooms are left out; threads count once you follow them |
| `GET /pings/:kind` | This server's own picture for a ping (`danger`, `push`, `omw`, `allin`, `assist`, `needvision`, `missing`, `enemyvision`), where it has one |
| `GET /pings/:kind/sound` | This server's own sound for a ping, or for `tick`, where it has one |
| `POST /spaces/:id/read`, `POST /read` | Mark a whole space, or everything, as read |
| `PUT /spaces/:id/notify`, `PUT /rooms/:id/notify` | `{ "level": "all" | "mentions" | "none" }`; a room takes `null` to follow its space again |
| `PUT|DELETE /rooms/:id/favourite` | Favourite rooms |
| `GET /rooms/:id/export` | The whole room as a Markdown file |
| `POST /files?name=&w=&h=`, `GET /files/:token` | Upload a file as the raw request body, then attach its token to a message or use it as `avatar` or `banner`. Unused uploads are removed after an hour |
| `POST /rooms/:id/read` | Move your read marker |
| `POST /dms` | Open a direct message with `{ "userId": n }` |

Connect a WebSocket to `/ws` with the session cookie to receive events: `message.new`, `message.edit`, `message.delete`, `reaction.update`, `poll.update`, `emoji.new`, `emoji.update`, `emoji.delete`, `room.new`, `room.update`, `room.delete`, `space.update`, `space.delete`, `member.join`, `member.leave`, `member.update`, `space.refresh` (roles, permissions or the arrangement changed: fetch the space again), `thread.new`, `thread.update`, `thread.delete`, `thread.follow`, `thread.unfollow`, `presence`, `typing`, `dm.new`, `user.update`. Send `{ "type": "typing", "roomId": n }` to announce typing.

Voice uses the same connection. Send `voice.join { roomId, muted, deafened }` for any room or direct conversation you may talk in (a thread has no call of its own: its room's call is where its people talk), `voice.state { muted, deafened, video, screen }` when yours changes, `voice.signal { to, data }` to pass a connection offer, answer or route to someone in the same room, `voice.ping { to, kind, x, y }` to mark a spot on the screen someone shares (`kind` is `danger`, `omw`, `assist` or `missing`; `x` and `y` run from 0 to 1 across and down the picture), and `voice.leave`. `voice.state` also takes `pings`, which is `false` when you do not want your screen pinged. The server answers with `voice.joined { roomId, participants }`, sends `voice.update { roomId, participants }` to everyone who can see the room whenever its call changes, delivers `voice.signal { roomId, from, data }`, sends `voice.ping { roomId, from, to, kind, x, y }` to everyone in the call, and sends `voice.left { roomId, reason }` or `voice.error { code, message }` when a call ends for you or cannot start. You are in one call at a time: joining another, or from another device, moves you. Whoever joined later makes the offers. When the music of a room changes, everyone who can see the room is sent `voice.music { roomId, music }`, where `music` is what `GET /rooms/:id/music` gives and `music.now` is the server's clock: a playing track is at `now - startedAt` milliseconds, a paused one at `position`.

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
| 1048576 | Use commands | | 2097152 | Let commands read the room |

A room can allow or deny the first five, plus calling on everyone, pinning, managing messages, joining voice, sharing a camera or screen, using commands and letting them read the room, for everyone or for one role. Everyone's setting is applied first, then the member's roles, where an allow from any role wins. Administrator cannot be taken away by a room. Roles are ordered: people act only on roles and people below their own highest role.

## Layout

A row of tabs, the sections of the page under it, and your dock floating over both. The window is a frame: every section is a sheet in it with the same gap all round, and the tabs stand along its top or bottom edge. Every sheet is filled to its edges: a head, the lines under it and the message box share the sheet's own two edges, with no empty margin held back at the sides. A wide window is also used by more sheets: from about 900 pixels the rooms stand in the row, from about 1500 a room's threads stand beside its chat, and from about 1560 the people stand there too, until you say otherwise. The idea comes from browsers, where everything you have open is a tab, and from code editors, where the tool windows go where each person wants them.

- **You open on Catch up**, not on a room, and it is the first tab. It has the whole window: a title, four figures (unread, mentions, people in voice, spaces), then every conversation with something new since you last read it, what names you and direct messages first. Each is a card with its latest new messages and a box to answer in; answering or "Mark read" takes it off the page. Beside them stand who is in voice now, each with a Join voice button, a card for every space with the rooms that matter most right now, your direct messages and your favourites. With nothing new, those take the whole width. Rooms you set to quiet never appear. The page narrows to a list only when you have opened places beside it yourself.
- **Spaces are tabs.** Catch up comes first, then a tab for each space with its mark, its name, a count of what is waiting there and a sign if you are in a call in it. The tab you are on is a sheet like the page under it, with a short bar on the edge that faces the page. Drag a tab to change the order; press the tab you are on to show or hide its rooms; the plus at the end makes or joins a space. Go to (Ctrl or Cmd and K) stands at the end of the row.
- **Rooms stand beside the page.** The list holds the rooms of the space you are on and nothing else: favourites, rooms, categories that fold, the faces of whoever is talking in a room on that room's own row, and the threads with something new. On a window at least 900 pixels wide it stands in the row until you hide it; on a smaller one a button in the head calls it up. The filter button cuts it down to rooms where something happened.
- **Tabs and rooms flip.** Tabs go along the top or the bottom, rooms on the left or the right, each on its own. Both choices are in your dock under Layout and are kept on your device.
- **A room has tabs in its head: Chat, Threads and Pins.** Threads are conversations with a title: each keeps its replies together and can have one reply marked as the answer. The Threads tab is a table, one row a thread, with its status (open, answered or closed, as a word and a mark), who started it, its replies and when it was last active; a switch turns it into a board with a column for each status. Chat is the room's running conversation for everything that needs no title. A room opens on the tab you used last; before that, on its threads if it has any. Starting a thread posts its first message in the chat, so nobody misses it. In a pane wider than about 1500 pixels the threads stand beside the chat instead of behind a tab.
- **Your dock is you.** It is your picture, with your status on it and a count of what is waiting. It floats above everything: drag it anywhere on the page, the middle included, and it stays exactly where you let go (only the very edge pulls it in), and the lists and the message box keep clear of it. Your picture is the whole dock, edge to edge, not a small circle inside a frame. Press it and it opens out of the corner it is in, with a short animation (none if you asked for less motion): your status, the controls of the call you are in, the conversations waiting for you with "Mark all read", your direct messages, and Go to, Beside, Look, Layout, Sound and Profile. Layout holds the two flips, the dock's corner and "Arrange the sections". Each part is named by a diamond and a small label, and its controls are cells ruled by hairlines, the way the rest of the app is drawn. Profile opens you as others see you (a banner, your picture and name, then a label over each fact) with what you can change beside it. While you are in a call, mute, deafen and leave stay beside your picture.
- **What is for you shows on your dock.** A direct message or a message that names you appears beside your picture for a few seconds, with who said it and how it starts; press it to go there. The count on your picture is everything waiting, and it changes shape and colour when something names you.
- **Direct messages are a view of their own.** "Open messages" in the dock, or any conversation listed there, leaves the spaces: the tabs give way to a bar that says Messages with the way back, the list holds your conversations with the last thing said and when, the ones you keep at the top first, and a field finds a person. Beside the conversation stands who you are talking with: their profile, Call, Pinned and Search, and the spaces you share. The way back returns you to where you were.
- **Panes.** "Open beside" on a room or a thread puts it in a pane next to the main one; up to two fit, as far as the window is wide enough. The tabs and the list act on the pane you used last, which is marked with a ring. Each pane keeps its own place, scroll and draft. A side pane is the app again in a frame of its own, so each one holds its own connection to the server.
- **Voice happens in the room, not beside it.** Every room has one voice control, always in the same place in its head. It says **Join voice**, with a count when people are already there. Press it and you get a look before you step in: who is inside, a level meter that moves with what your microphone hears, the speakers the room will sound from with a test sound and its own meter, and your camera if you want it on. You pick the microphone, speakers and camera there, can join muted, and nothing reaches anyone until you press Join. Then nothing moves: you stay in the chat, and the control becomes **Mute** and **Leave**. A double click on a room in the list joins its voice at once, with no look first, and the preview can be turned off for good.
- **People in voice are a score, not a grid of tiles.** Once you are in, the top of the chat shows the few people who spoke last as lines: a face, a first name, and the trace of that voice running left as it ages, about half a minute of it. You see who is speaking, who just did and who speaks over whom. Up to four people hold a line; a line changes hands only when someone else speaks, and the one silent for longest gives theirs up. Everyone else is listed under the lines as listening, a face and a first name each, and faces alone once there are more than eight. Small marks say who is muted, not listening, showing a camera or sharing a screen, and anyone can be pressed for their volume and, for moderators, the rest. Before you join, the room shows the same people as a row of faces.
- **The stage follows the pictures.** While there are only voices, no call window opens. When someone turns on a camera or shares a screen, the stage opens beside the chat by itself, and goes again when the last picture ends. Open it or put it away yourself and it stays as you left it for that call. Mute, deafen and leave also stand beside your picture in the dock, wherever you go.
- **A shared screen is laid out as a scene.** The screen is the programme and fills the stage, marked LIVE, with the name of whoever shows it as a lower third. Their camera lies over a corner of it: drag it to another corner and it stays there. Other cameras stand in a row underneath; voices alone stay in the room's own strip. **Grid** in the call controls shows everyone the same size instead, and pressing any picture still shows it large.
- **You can see where people are in voice.** In the room list, a room with people in it carries up to three faces and a count of the rest on its own row, so the list never changes shape as people come and go, and every row has a Join voice button under the pointer. Catch up lists "In voice now": every room and conversation with people in it, across all your spaces, each with a Join voice button.
- **A room for text only** is made in the room's permissions: take "Join voice" away from everyone there.
- **People are a section.** The members of a space stand beside the conversation where there is room next to everything else that is open; where there is not, they slide over the page when called and go away again. On a window at least 1560 pixels wide they stand open until you close them.
- **Every pane has three buttons at the start of its head**, in the place a Mac window has them. The first closes the pane: the pane beside it moves in, and closing the last one takes you back to Catch up. The second puts the pane away: it becomes a small tab at the end of the row of tabs, kept on your device, and pressing that brings it back (a right click lets it go). The third fills the window with that pane alone; press it again or press Escape to put it back in its place. A phone shows one pane at a time, so the buttons are left out there.
- **Sections go where you want them.** The rooms, the main pane, the side panes, the call and the people can stand in any order. Once more than one is open, each has a dotted handle in the margin of its head, shown while the pointer is over that head: drag it sideways and the section moves, and the others glide to their new places. "Arrange the sections" in the dock shows every section as a tile to drag, to step left or right with its arrows or the arrow keys, or to close, and offers the ones that are not showing. The order is kept on your device, and "As it came" restores it.
- **Sections are as wide as you make them.** In the gap between any two sections that stand side by side there is a splitter: the rooms, the call, each pane, the people, and the chat and the threads inside a pane. Drag it, or focus it and press the arrow keys, and the two neighbours trade width; a double click gives both their own width back. Sizes are kept on your device.
- **Threads beside the chat can be put away.** On a wide pane the threads of a room stand beside its chat. **Minimise** folds them into a narrow strip at the edge with a count of the open ones, and pressing the strip brings them back.
- **On a phone** there is one section at a time and a call sits above the conversation. The tabs scroll sideways, your picture stands at the end of them and opens as a sheet across the screen, and the rooms open as a page from the button in the head.

The layout was designed against the complaints people most often make about the large hosted chat platforms, gathered from public discussions. Each line is a complaint and what Harmonize does about it.

| Complaint | Here |
| --------- | ---- |
| The interface is redesigned and there is no way back | The look and density are yours and stay yours. Layout choices (tabs on the top or the bottom, rooms on the left or the right, where your dock floats, the order of the tabs and of the sections, open panes, the people, folded categories, "only new") are settings you make, remembered on your device |
| The layout is fixed: the same columns in the same places for everyone | Tabs go on the top or the bottom and rooms on the left or the right, each on its own. Your dock floats wherever you drag it. The rooms, the panes, the call and the people can be put in any order |
| Muting is not quiet: badges and counts keep arriving | Three levels per space and per room. "Nothing" shows no badge, no count and no place on the catch-up page, even when you are named. "Only when called on by name" ignores `@everyone` |
| Too many places to check | One catch-up page for every space, with the new messages themselves on it and a box to answer in, so most rooms never need opening. Mark a room, a space or everything read in one action. The tab title counts only what calls on you |
| Getting around takes many clicks | Go to (Ctrl or Cmd and K) reaches any room, thread or person by typing, and searches messages from the same box |
| Search cannot find what you know is there | Search a room, a space or everything, by author, date range, kind of attachment, pins and mentions. Threads are searched with their room. Each result says where it is and takes you to it |
| Threads are easy to miss and vanish | Threads are a page of every room, not something hidden behind a message. Each shows its title, who started it, its replies and its last activity, and nothing is hidden for being old |
| The same question is asked again because the answer is buried in chat | A question gets a title as a thread, and the reply that settles it is marked as the answer: on the reply, at the head of the thread and in the room's list |
| Looking something up means leaving the conversation you are in | Panes: keep a thread, a room or a direct message open beside the one you are in, and a call in a pane of its own |
| Newcomers meet a wall of rooms | Categories fold, and a folded category still shows the room you are in and any with something new. The filter button in the head of the rooms hides everything else |
| Phones need many taps | Spaces are one row of tabs to swipe through, with your dock at its end; answering from the catch-up page takes no navigation at all |
| Promotions inside the interface | There is nothing to sell, so there are none |
| Paid looks | The look editor is for everyone |
| What you wrote is locked in | Any room exports as a Markdown file. The database is one SQLite file and the code is yours to run |
| Spaces are a strip of icons, each hiding its rooms | Spaces are named tabs with a count of what waits in each, and the catch-up tab shows what is new in all of them at once |
| Direct messages are an afterthought squeezed into the same columns | They are a view of their own: a list with the last thing said, the people you keep at the top, and who you are talking with beside the conversation |
| Sharp, smooth screen sharing is sold | Shared screens go up to 1440p or their own size, at up to 60 frames a second, for everyone. The only limit is each person's connection |
| Controls only appear on hover | Room options are reachable by keyboard and always shown on touch screens; states are marked with a shape or a word as well as a colour |

Not answered yet: public read-only pages that search engines can index, jumping to a date inside a room, blocking people, and a native client.

## Look

The look comes from TEN21 Labs, who make Harmonize: a near-black green page or a pale frost one, tall display type, spaced mono capitals for small labels, hairlines, and a drawn field behind the page. The rules are set in `public/style.css`:

- Nothing is glass and nothing is blurred. Every section is a see-through sheet: a tint of the page colour with a hairline round it, so the drawing or your photo shows through every pane. What floats over the page is a raised solid surface, so it reads over anything.
- Every pop-up is the same object: one surface, one hairline, one shadow and one corner, a head with a diamond, the title in the display face and a rule under it, and one way of arriving. Dialogs, the sheet at the side, the file viewer, the sign-in card, the open dock and a list called up over the page are the large ones; notices, the tools of a message and the bar of the stage are the small ones.
- Status is told by shape and by movement as well as colour: a disc with a ring going out from it is here, a crescent that rocks is away, a disc with a bar across is not to be disturbed, a dashed ring that turns is hidden, an empty ring is gone.
- Things arrive, they do not appear: a pop-up comes up from just under its place, a room you go to rises in and after a change of space its list comes a row at a time, a section that opens slides from its own side, and what you press gives under the pointer. All of it is off when the system or your look asks for less motion.
- Groups of controls are ruled like a drawing: cells divided by hairlines, a diamond and a spaced mono label for the name of each part. The dock, a profile and the lines of people in voice all use it.
- One green does the interactive work. An olive light marks what is waiting for you, or a control that is switched away from its usual state, such as a muted microphone. Red is only for danger.
- Colour is never the only sign of a state: the room you are in has a bar at its edge, a muted microphone has a struck-through icon and the word, someone speaking gets a mark as well as a ring.
- Two tones, Dark and Frost. Dark is the built in one; you can pick Frost or follow your system.
- Controls keep to one small set of shapes: a solid button for the one main action of a view, a tinted one, an outlined one and a plain one; a grouped row of tabs with the one you are on raised; capsules for counts and chips; filled fields with a ring when you are in them. Under the pointer a control gains a faint layer, pressed it sinks a little, and the keyboard's focus draws a ring.
- Presence is told by shape as well as colour: a dot is here, a half is away, a bar is busy, a ring is gone.
- Motion is quick with a small overshoot, and is off when your system asks for reduced motion.

**Behind the page** there is a drawing that the pointer stirs (Lattice, Plan, Streets, Threads or Dots), or nothing, or a photo of your own. A photo is made smaller, kept in this browser only and never sent to the server, one for each tone, and dimmed with the page colour as much as you say so text stays readable; with a photo, the sheets let a little of it through. The drawing shows in the frame between the sheets and behind all of Catch up.

**The cursor follower** is a crosshair with small ticks that follows a mouse or trackpad over the whole window. It stands exactly under the pointer with no lag: it is a few elements moved by the browser's compositor on each pointer event, not a drawing that eases towards the pointer. While it shows it is the pointer: the system's own cursor is hidden, and the diamond says what the system's would. It fills over something to press, becomes a bar over text, a double point on an edge that drags, and dips while a button is held. It stays above dialogs and full screen pictures. It never takes a click. On touch screens, with less motion, or switched off under Look, the system's own cursor is used as usual.

The drawings are `public/bg.js`, taken from the TEN21 Labs website; `public/backdrop.js` places them, moves the follower and keeps your choices.

**Icons** are in `public/icons.js`, generated from the "Icons" page of the Figma community file "MCP Apps for Claude" by Anthropic (CC BY 4.0). The set has no struck-through icons, so "off" states (microphone, camera, sound, notifications) are the same icon with a line across it, and a few marks the set lacks (the ping wheel, the emoji face) are drawn by hand in `public/dom.js`.

Type is Big Shoulders for names and figures, IBM Plex Sans for text and IBM Plex Mono for labels. The font files are in `public/fonts`, cut down to Latin letters. Other scripts fall back to your system font.

The logo files and how to use them are in [`public/brand`](public/brand/README.md).

### Making it yours

**Look**, in your dock, opens the editor. Everything changes as you move it:

- Six starting points: TEN21 (the built in look), Sheet, Mono, Plum, Harbour and Terminal
- Tone, the three working colours, and the page and text colour of each tone
- The background: a drawing and how strongly it shows, or your photo and how much it is dimmed, and the cursor follower
- Corners from square to round, and the avatar shape
- Text size, spacing, both typefaces, and motion
- Your own CSS, for anything the controls do not reach

A look is a small piece of JSON. **Copy look** puts it on the clipboard so you can hand it to someone, and they paste it in to wear it. It is kept in your browser and with your account, so it follows you when you sign in elsewhere. Colours that would be hard to read on your page are nudged until they can be. The background and the photo are kept on the device, not in the look.

## Feature map

Harmonize is measured against the features of the large hosted chat platforms, with one rule: nothing is sold. Where those platforms charge for quality or size, Harmonize has no tier at all.

| Area | Works today | Not built yet |
| ---- | ----------- | ------------- |
| Communities | Spaces, rooms that each hold chat and a call, with threads, categories and room order, read-only rooms for announcements, private rooms, invite links with use limits and expiry, ownership transfer | Stage rooms, cross-posting announcements, discovery, templates, welcome screen, vanity links |
| Roles | Owner, admin, custom roles with colours, an order and 22 permissions, roles shown as groups in the member list, per-room permissions for everyone or one role | Role icons, permissions for one person in one room, per-category permissions |
| Messaging | Text up to 4,000 characters, edits, deletes, replies, pins, mentions, `@everyone` and `@here` for admins, any emoji as a reaction, custom emoji (animated too, and usable in your other spaces), polls, link previews, files of any type, formatting, spoilers, search, search with filters, typing notices, unread and mention counts, room export | Stickers, anonymous polls, embedded players for linked video, forwarding, voice messages, scheduled events in chat |
| Threads | Titled threads in every room beside its chat, a thread from any message, marking a reply as the answer, following, closing and reopening, a list per room with open and answered filters | Tags, public pages for answered threads |
| Voice and video | A call in every room, in the same place as its chat, calls in direct messages with a ring, who is in voice shown in the chat, on the room's row and on Catch up, camera, screen sharing with its sound, pings on a shared screen, a large view for one picture, full screen, speaking marks, mute and deafen, volume and mute for each person, choice of microphone, speakers and camera, echo and noise controls, listening without a microphone, rejoining after a lost connection, silencing and removal by moderators, music for a room's call with a queue (built in stations, and audio files posted in the room) | Stage rooms, soundboard, music from other sites, push to talk, recording, virtual backgrounds, a media server for large calls, pings drawn over the sharer's own screen outside the browser |
| People | Profiles with picture, banner, colour, pronouns and bio, status and custom status, invisible mode, direct messages | Friends and friend requests, blocking, group direct messages, per-space profiles, notes |
| Safety | Timeouts, kicks, bans with reasons, slow mode, audit log, rate limits | Automatic moderation rules, verification levels, reports, raid protection, age-restricted rooms |
| Community tools | | Scheduled events, onboarding, rules screening, server insights |
| For developers | The HTTP API and WebSocket events above. Commands: any MCP server, connected by its address, becomes slash commands with forms; inputs filled from the room where a manager grants it; timers that run a command and post its answer | Scripts and apps hosted inside Harmonize, commands that answer with pictures or react to what is said, webhooks, MCP servers that need a browser sign-in, interactive message parts |
| Settings | The look editor, saved to your account. Notification levels per space and room, favourites, the catch-up page, panes side by side, tabs and rooms on the side you choose, a dock you place, sections in the order you choose, Go to with Ctrl or Cmd and K | Desktop notifications, more keyboard shortcuts, languages, dragging the line between two panes to resize them, the layout saved to your account instead of the device |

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

- Public read-only pages for answered threads, switched on room by room and off by default
- A desktop overlay that draws pings over a game being shared
- Resizing panes by dragging the line between them, and keeping the layout with your account
- Tags for threads, stickers
- Jump to a date in a room
- Friends, blocking and group direct messages
- Commands that answer with pictures and files, and timers at a time of day that follows the clock change
- Scripts and small apps hosted and run inside Harmonize, in a sandbox, for what no MCP server covers
- Webhooks
- Push to talk, and a media server option for calls larger than a small group
- Desktop notifications
- Password reset and account deletion

## Contributing

Issues and pull requests are welcome. Please run `npm test` before sending a change, and add a test for any behavior you add or fix.

## License

The code is [MIT](LICENSE). The fonts in `public/fonts` are under the [SIL Open Font License 1.1](public/fonts/OFL.txt). The icons in `public/icons.js` are from [MCP Apps for Claude](https://www.figma.com/community/file/1597641111449594397/mcp-apps-for-claude), a Figma community file by Anthropic, used under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). They are not under the MIT licence. The drawings are unchanged; when shown, some are mirrored, rotated or struck through with a line.
