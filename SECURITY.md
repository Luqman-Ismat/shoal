# Security

This page says what a Harmonize server keeps, what it sends to other machines, what protects it, and what it does not do yet. It describes the code as it is. If you find a place where the code and this page disagree, that is a problem worth reporting.

## Who you are trusting

Harmonize has no company behind a server and no central service. Whoever runs a server holds its data and can read all of it. If you run it yourself, that is you. If you use someone else's server, you are trusting that person the way you would trust anyone who runs a chat server for you.

The code is open, under the MIT license. It has one dependency, `ws`, and no build step, so what runs is what you can read.

## What the server stores

Everything is in one folder, the data folder. See [docs/HOSTING.md](docs/HOSTING.md#backups) for what is in it.

- **Accounts**: a username, a display name, and a password that is stored only as a scrypt hash with a salt of its own. A profile if you fill one in: picture, banner, colour, pronouns, a few words, a status. Your saved look. No email address, phone number or real name is asked for.
- **Sessions**: for each sign-in, a SHA-256 hash of its random token, and when it runs out, which is 30 days after sign-in. The token itself is only in your browser's cookie.
- **What you write**: messages, edits (the latest text and the time of the edit), reactions, polls and votes, pins, topics. As plain text in the database.
- **What you upload**: files, as they are, under random names.
- **Where you have read up to** in each room, your notification levels and your favourites, so that unread counts work.
- **Spaces**: rooms, roles, permissions, invites, bans, timeouts, and an audit log of moderation that is kept for 90 days.
- **Link previews**: the title, description and picture of a linked page.
- **Commands**: the address of each connected MCP server and, if one was entered, its token. The token is kept as it is, because the server has to send it.

Deleting a message removes it and its files from the server. Backups you made earlier still hold it.

What is not stored: network addresses, what you typed and did not send, who is typing, who is online, and anything said or shown in a call. Those are kept in memory only as long as they are needed, or never reach the server at all. When `ALLOW_FROM` refuses an address, the address is printed once to the server's own output, for the first 50 different addresses, so that whoever runs it can see why someone cannot get in.

## What it sends to other machines

Nothing by default about you or the server: no usage statistics, no crash reports, no check for updates, no licence check. The web client loads its scripts, styles and fonts from your server only, and the Content-Security-Policy forbids anything else.

The server contacts another machine in exactly two cases, and both can be turned off:

- **Link previews.** When a message has a link, the server fetches that page once to read its title, description and picture. The linked site sees the server's address, not the reader's. `LINK_PREVIEWS=off` stops it.
- **Commands.** When someone runs a command, the server sends what was typed into its form to the MCP server that a manager of the space connected. A manager can also let one input carry the last messages of the room, which is shown before anyone runs it. `MCP=off` removes commands.

In a call, browsers send sound and picture to each other directly and encrypted (WebRTC). The server passes connection offers between people in the same room and answers "what is my address?" on its STUN port. People in a call can learn each other's network address, as in any direct call, unless you set `ICE_RELAY_ONLY=1` with a relay of your own.

## What protects it

**Who may connect**

- `ALLOW_FROM` refuses every address outside a list (`local`, `lan`, `tailnet`, or ranges you name) with a plain `403`, for every request and every realtime connection, before anything else is looked at. The STUN port gives such addresses no answer. An IPv4 address written as IPv6 is judged as the IPv4 address.
- By default the server listens on `127.0.0.1` only. `--lan` and `--tailnet` open it to those networks and set the matching list.
- `REGISTRATION=closed` stops new accounts.
- When it starts, the server says who can reach it and warns in one line if other machines can while sign-up is open or there is no HTTPS.

**Accounts and sessions**

- Passwords are hashed with scrypt and a salt for each account. A sign-in attempt for a name that does not exist costs the same time as one for a name that does.
- Session tokens are random, stored only as hashes, and sent in an `HttpOnly`, `SameSite=Lax` cookie, which is also `Secure` whenever the server speaks HTTPS or `SECURE_COOKIES=1` is set.
- Signing in, signing up, messages, reactions, uploads, searches, invites and commands are rate limited by address or by account.

**Requests**

- Requests that change anything must come from the same origin, and so must realtime connections. That is the protection against other sites acting as you.
- The server sends a strict Content-Security-Policy, `nosniff`, and forbids other sites from framing it. The client never puts anyone's text into the page as HTML.
- Custom CSS in a look only applies in the browser of the person who put it there, and cannot load anything from another site.

**Files**

- An uploaded file is typed by its first bytes, never by its name or what the sender says. Only pictures, video and audio are shown in the page. Everything else, HTML and SVG included, is only offered as a download.
- Files are served to signed-in people only, under random names, with `nosniff` and a sandboxing policy of their own. So are a server's own ping pictures and sounds, which are also typed by their bytes.

**Rooms and roles**

- A space or room you are not in, or may not see, answers `404`, the same as one that does not exist.
- Nobody can grant a permission they do not hold, change a role at or above their own, or act on a person at or above their own rank.
- Taking someone out of a call and room permissions are enforced by the server. A moderator's "silence" is carried out by each person's browser, so it holds against the normal client and not against a changed one.

**Fetching addresses other people chose**

- For link previews and commands the server only contacts public addresses, checked after the name is looked up and connected to exactly as checked. It will not reach this machine or your private network, unless you set `MCP_ALLOW_LOCAL=1` for commands. There are limits on size and time, no cookies are sent, and for commands no redirects are followed.
- A command's answer is shown as text. A posted answer calls on nobody and gets no link preview.

**HTTPS**

- With `TLS_CERT` and `TLS_KEY` the server speaks HTTPS itself and answers no plain HTTP on that port. Otherwise put a proxy that speaks HTTPS in front. [docs/HOSTING.md](docs/HOSTING.md#https) shows both, and the two ways on a Tailscale network.

## What it does not do yet

- **No end to end encryption of messages.** Messages and files are readable by the server, and are stored as plain text in the data folder. Whoever runs the server, or gets hold of the folder or a backup of it, can read them. Only calls are encrypted between the people in them.
- **No two-factor sign-in.** A password is all that protects an account.
- **No way to change or reset a password, to see or end your other sessions, or to delete your account** from inside the app. A session ends when you sign out or after 30 days.
- **No encryption of the data folder.** Use an encrypted disk if the machine could be taken.
- **No outside security review** has been done.
- **No lockout after wrong passwords** beyond the rate limit of ten sign-in attempts a minute from one address.
- **No `Strict-Transport-Security` header.** A browser that was sent to the plain HTTP address will not be moved to HTTPS by itself.
- **`ALLOW_FROM` is a filter on addresses, not a proof of who someone is.** Behind `TRUST_PROXY=1` it believes the proxy. In a container it sees the addresses Docker gives it.
- **Tokens for connected command servers are stored as they are** in the database.
- **Calls show network addresses.** Without a relay of your own and `ICE_RELAY_ONLY=1`, people in a call can learn each other's network address.
- **One process, one machine.** Rate limits and presence are kept in memory, so run one server for one data folder.

## Reporting a problem

If you find something that lets a person read, change or break what they should not be able to, please report it privately first, so that it can be fixed before it is widely known:

- If the repository you got Harmonize from has private reporting turned on, use "Report a vulnerability" under its Security tab.
- Otherwise write to its maintainers directly, and not in a public issue.

Say what you found, how to make it happen, and which version or commit you used. A problem in how a particular server is set up should go to whoever runs that server.

Ordinary bugs with no security side belong in the public issue tracker.
