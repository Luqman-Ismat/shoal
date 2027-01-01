# Running Harmonize yourself

Harmonize is one Node process and one folder of data. This page shows the three ways to run it, how to add HTTPS, and how to look after it.

| You want | Start it with | Who can connect |
| --- | --- | --- |
| Only this machine | `npm start` | This machine |
| The people on your home or office network | `npm run start:lan` | This machine and private network addresses |
| Your own devices and friends, wherever they are | `npm run start:tailnet` | This machine and your Tailscale network |

All three need Node.js 22.13 or newer, and once:

```bash
npm install
```

One thing to know before you choose. **Browsers allow the microphone, the camera and screen sharing only on HTTPS pages, or on `localhost`.** A plain `http://192.168.1.20:4517` address gives other machines text chat only: they can join a call and listen, and nothing more. For calls from other machines, read [HTTPS](#https) after you have it running.

## 1. On this machine only

```bash
npm start
```

Open http://127.0.0.1:4517 and create an account. Nothing outside this machine can connect: the server listens on `127.0.0.1` only. Calls work, because browsers treat `127.0.0.1` and `localhost` as safe.

## 2. On your local network

```bash
npm run start:lan
```

This is the same as `node server/index.js --lan`. It does two things:

- it listens on every IPv4 address of this machine (`HOST=0.0.0.0`), and
- it refuses every address that is not this machine or a private network address (`ALLOW_FROM=lan`). A request from the internet gets a short `403`, even if your router forwards the port by mistake.

When it starts it prints the addresses people can use, such as `http://192.168.1.20:4517`. Give that to the people on your network.

Then:

1. Create your own account first, and your space.
2. When everyone has an account, stop new sign-ups: start with `REGISTRATION=closed`.
3. If your machine has a firewall, allow TCP port 4517, and UDP port 3478 for calls.
4. For calls from other machines, add [HTTPS](#https).

## 3. On your tailnet

[Tailscale](https://tailscale.com) joins your devices into a private network of their own, a tailnet, wherever they are. Nothing is opened to the internet.

1. Install Tailscale on this machine and sign in (`tailscale up`). Do the same on each device that should reach Harmonize, or share this machine with a friend from the Tailscale admin console.
2. Start Harmonize:

   ```bash
   npm run start:tailnet
   ```

This is the same as `node server/index.js --tailnet`. It finds this machine's Tailscale address (one in `100.64.0.0/10` or `fd7a:115c:a1e0::/48`), listens on that address only, and refuses every address outside the tailnet (`ALLOW_FROM=tailnet`). If Tailscale is not running it stops and says so. Harmonize never runs the `tailscale` program itself; it only reads this machine's network addresses.

It prints an address such as `http://100.101.102.103:4517`. That is plain HTTP, so it gives text chat only. For calls, use one of the two ways under [HTTPS on a tailnet](#https-on-a-tailnet).

## HTTPS

Why it matters: without HTTPS, browsers on other machines refuse to hand out the microphone, the camera and the screen. With it, session cookies are also kept to HTTPS.

There are two ways to get it.

**Harmonize speaks HTTPS itself.** Set `TLS_CERT` and `TLS_KEY` to the paths of a certificate and its private key, both PEM files:

```bash
TLS_CERT=/path/to/fullchain.pem TLS_KEY=/path/to/privkey.pem npm run start:lan
```

`TLS_CERT` holds the certificate, followed by any chain. `TLS_KEY` holds the key, without a passphrase. If either file is missing, unreadable or does not fit the other, the server does not start and says which. The files are read once at start, so restart after renewing a certificate. Plain HTTP is not answered on that port.

**A proxy in front speaks HTTPS.** Keep Harmonize on `127.0.0.1` and set `TRUST_PROXY=1` and `SECURE_COOKIES=1`. See [Behind a reverse proxy](#behind-a-reverse-proxy).

### HTTPS on a tailnet

Tailscale can give a machine a real certificate for its name in the tailnet, such as `laptop.tail1234.ts.net`. Turn on MagicDNS and HTTPS certificates in the Tailscale admin console first. Then choose one.

**Way 1: `tailscale serve` in front.** Tailscale holds the certificate and passes requests to a Harmonize that only this machine can reach.

```bash
TRUST_PROXY=1 SECURE_COOKIES=1 ALLOW_FROM=tailnet npm start
```

```bash
tailscale serve --bg 4517
```

Older versions of Tailscale write that command differently; `tailscale serve --help` shows the form yours takes. People open `https://laptop.tail1234.ts.net`. Harmonize listens on `127.0.0.1` only, reads each person's tailnet address from what `tailscale serve` passes on, and with `ALLOW_FROM=tailnet` still refuses any other. `tailscale serve status` shows what is served, and `tailscale serve reset` stops it. Do not use `tailscale funnel` unless you mean to open the server to the whole internet.

**Way 2: `tailscale cert`, and Harmonize speaks HTTPS itself.**

```bash
tailscale cert laptop.tail1234.ts.net
```

This writes `laptop.tail1234.ts.net.crt` and `laptop.tail1234.ts.net.key` into the folder you are in. Then:

```bash
TLS_CERT=laptop.tail1234.ts.net.crt TLS_KEY=laptop.tail1234.ts.net.key npm run start:tailnet
```

People open `https://laptop.tail1234.ts.net:4517`. The address has to be the name, because the certificate is for the name and not for the `100.x` address. These certificates last about three months: run `tailscale cert` again before then and restart Harmonize.

Way 1 is less to look after, since Tailscale renews the certificate. Way 2 has one less program in the path.

### HTTPS on a local network

A certificate has to be one that every device already trusts, or each browser shows a warning. There are two dependable ways:

- Own a domain name, point a name at this machine's private address, and get a certificate for it from a certificate authority by proving you own the domain through DNS. Then use `TLS_CERT` and `TLS_KEY`.
- Make your own certificate authority with a tool such as `mkcert`, install its root certificate on every device, and use the certificate it makes with `TLS_CERT` and `TLS_KEY`.

If that is more than you want, put the devices on a tailnet and use the section above.

### Behind a reverse proxy

On the internet, or wherever you already run Caddy, nginx or a tunnel:

```bash
TRUST_PROXY=1 SECURE_COOKIES=1 npm start
```

The proxy must pass WebSocket upgrades on `/ws`, and either keep the original `Host` header or send `X-Forwarded-Host`. Harmonize refuses requests whose `Origin` does not match the host, which is its protection against cross-site requests.

Only set `TRUST_PROXY=1` when a proxy you control is the only way in. With it, Harmonize believes the `X-Forwarded-For` header, and that includes for `ALLOW_FROM`. Without a proxy in front, anyone could write that header themselves. Keep `HOST` at `127.0.0.1` so that nothing reaches Harmonize except through the proxy.

## Who may connect

`ALLOW_FROM` is a list of who may connect at all. Everyone else gets a plain `403` for every request and every realtime connection, before the server looks at anything else. The built in STUN server does not answer them either.

| `ALLOW_FROM` | Lets in |
| --- | --- |
| `local` | This machine: `127.0.0.0/8` and `::1`. |
| `lan` | This machine, private addresses (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`) and link-local addresses (`169.254.0.0/16`, `fe80::/10`). |
| `tailnet` | This machine and Tailscale addresses: `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. |
| `any` | Everyone. This is what you get when nothing is set and no mode sets it. |
| a list | Words and address ranges with commas between them, such as `local,192.168.1.0/24` or `tailnet,10.8.0.0/24`. A single address is also a range. |

Things worth knowing:

- A list of ranges lets in only those ranges. Add `local` if this machine should still connect.
- An IPv4 address that arrives written as IPv6 (`::ffff:192.168.1.5`) is judged as the IPv4 address.
- `lan` includes `fc00::/7`, and Tailscale's IPv6 addresses lie inside that range. It does not include Tailscale's IPv4 addresses.
- `100.64.0.0/10` is also used by some internet providers for their customers. `tailnet` is a safe list when the server listens on the Tailscale address only, which is what `--tailnet` does.
- A list that cannot be read stops the server at start, with a message that names the bad entry.
- This is a door, not a login. Everyone who gets through it still has to sign in, and can sign up while sign-up is open.

## The modes and the settings behind them

| Mode | Listens on | `ALLOW_FROM` |
| --- | --- | --- |
| `--local` (the default) | `127.0.0.1` | `any`, which here means this machine |
| `--lan` | `0.0.0.0`, every IPv4 address | `lan` |
| `--tailnet` | this machine's Tailscale address | `tailnet` |

`MODE=local`, `MODE=lan` or `MODE=tailnet` does the same as the option. `HOST` and `ALLOW_FROM`, where you set them, win over the mode. For example `HOST=192.168.1.20 npm run start:lan` listens on one address only, and `HOST=:: npm run start:lan` listens on IPv6 as well.

| Variable | Default | What it does |
| --- | --- | --- |
| `MODE` | `local` | `local`, `lan` or `tailnet`. The same as `--local`, `--lan`, `--tailnet`. |
| `HOST` | set by the mode | The address to listen on. |
| `PORT` | `4517` | The port to listen on. |
| `ALLOW_FROM` | set by the mode | Who may connect. See above. |
| `TLS_CERT`, `TLS_KEY` | none | Paths to a certificate and its key, in PEM form. Harmonize then speaks HTTPS itself. |
| `REGISTRATION` | `open` | `closed` stops new sign-ups. |
| `DATA_DIR` | `./data` | The folder everything is kept in. |
| `TRUST_PROXY` | off | `1` behind a reverse proxy you control. |
| `SECURE_COOKIES` | off | `1` when a proxy in front speaks HTTPS. It is on by itself with `TLS_CERT`. |
| `STUN_PORT` | `3478` or off | The UDP port for calls, or `off`. |

The README lists the rest.

## What it says when it starts

```
Harmonize is running for your local network.

  This machine      http://127.0.0.1:4517
  Your network      http://192.168.1.20:4517
  Who may connect   this machine and your local network (ALLOW_FROM=lan)
  New accounts      open: anyone who can connect may sign up
  Data              /home/you/harmonize/data
  Calls             UDP port 3478, so browsers on different networks can find each other

  Warning: Other machines can reach this server, sign-up is open and there is no HTTPS: anyone who connects can make an account, and browsers allow calls only on HTTPS or localhost. See docs/HOSTING.md.
```

Only addresses that people can use are listed: an address of this machine is left out when the machines next to it may not connect. The warning is one line, and it appears only when other machines can reach the server and sign-up is open, or there is no HTTPS, or both.

## The UDP port for calls

Sound and picture in a call go straight from browser to browser, never through the server. To find a way to each other, each browser asks the server one question over UDP: "what address do you see me at?" Harmonize answers that itself on UDP port 3478 (a small STUN server). No outside service is asked.

- The port is on whenever the server is reachable from other machines, and off when it only serves this one. `STUN_PORT` changes the number or turns it `off`.
- Allow UDP 3478 through this machine's firewall. A reverse proxy and `tailscale serve` carry web traffic only, so the port must be reachable directly. On a tailnet it is, at the machine's Tailscale address.
- In `--tailnet` mode the STUN server listens on the Tailscale address only. Behind `tailscale serve` it listens on every address but answers only the addresses `ALLOW_FROM` lets in; set `STUN_HOST` to the Tailscale address to keep it there.
- Some networks let no two browsers reach each other directly. Those need a relay (a TURN server such as coturn) named in `ICE_SERVERS`. The README says more.

## In a container

The repository has a `Dockerfile` and a `compose.yaml`.

```bash
docker compose up -d
```

As written this serves this machine only, at http://127.0.0.1:4517, and keeps its data in a volume named `harmonize-data`.

- **Who can reach it is decided by how the port is published**, in `compose.yaml` under `ports`. Inside a container the server listens on every address, because it cannot see your network. `"127.0.0.1:4517:4517"` is this machine only. `"192.168.1.20:4517:4517"` is one address of your network. `"4517:4517"` is every address this machine has.
- `ALLOW_FROM` still works, but it judges the addresses Docker hands to the container. On Linux those are usually the real ones. With Docker Desktop on a Mac or on Windows every connection looks as if it came from Docker's own private network, so `ALLOW_FROM=lan` lets everyone in there. Rely on `ports`.
- The modes are not for containers: `--tailnet` looks for a Tailscale address inside the container and finds none.
- For calls across networks, publish `3478:3478/udp` and set `STUN_PORT=3478`.
- For HTTPS, mount your certificate folder and set `TLS_CERT` and `TLS_KEY`, or put a proxy in front. Both are sketched in `compose.yaml`.
- The process runs as the unprivileged `node` user, and the image checks its own health by asking the server for a small file.

## Backups

Everything Harmonize keeps is in the data folder (`./data`, or `DATA_DIR`, or the `/data` volume of the container):

| In the folder | What it is |
| --- | --- |
| `harmonize.db` | The database: accounts, spaces, rooms, roles, every message, reactions, polls, settings. |
| `harmonize.db-wal`, `harmonize.db-shm` | Parts of the database while the server runs. They belong with it. |
| `files/` | Every uploaded file, custom emoji and link preview picture, under random names. |
| `pings/` | Only if you made it: your own pictures and sounds for pings. |

To back up:

1. Stop the server (Ctrl and C, or `docker compose stop`). Stopping closes the database cleanly.
2. Copy the whole data folder somewhere safe.
3. Start the server again.

Copying while the server runs can catch the database halfway through a change. If you cannot stop it, copy all three `harmonize.db` files together and expect to lose the last moments.

To restore, stop the server, put the copied folder back in place, and start it.

The folder is not encrypted. Whoever can read it can read every message and file. Keep it, and its backups, where only you can.

## Updating

1. Stop the server.
2. Back up the data folder.
3. Get the new code: `git pull`, or replace the folder and keep `data/`.
4. `npm install`
5. Start it again.

The database upgrades itself the first time a newer version opens it. A database that a newer version has opened may not open in an older one, which is what the backup in step 2 is for.

In a container: `git pull`, then `docker compose build`, then `docker compose up -d`. The volume is kept.

## Before you let more people in

- Sign-up is closed (`REGISTRATION=closed`) unless you want strangers who can connect to make accounts.
- `ALLOW_FROM` names the narrowest group that works.
- There is HTTPS for everyone who is not on this machine.
- The data folder is backed up, and only you can read it.
- You have read [SECURITY.md](../SECURITY.md), which says what Harmonize protects and what it does not do yet.
