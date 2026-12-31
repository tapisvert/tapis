# tapis design

tapis runs board games. A host keeps the authoritative state of each table,
players act through a small gRPC service, and every client, a browser page, a
phone, a terminal or a program, sees the same stream of scene updates.

It is a rewrite of [papan](https://github.com/grumpycoders/papan). It keeps the
game model and drops the framework around it.

## Kept from papan

- **Server-authoritative.** Clients do not compute game state. They send an
  action; the host runs the game's reducer and publishes the result.
- **Reducers over a store.** papan wrapped each game in a redux store whose
  reducer called the game's `transition()`. tapis keeps that shape without
  redux: `reduce(game, store, event)` is a pure function returning a new store
  or throwing `GameError`. The store is plain JSON.
- **Scenes.** A game exposes a global scene everyone sees, spectators
  included, and a local scene per seat. papan's code only ever built the
  public scene (`getPublicScene`, plus an unused `getTemporaryScene`); the
  per-player scene was in its design notes. tapis implements both.
- **The PRNG lives in the store.** papan stored the seedrandom state in the
  store and advanced it on each step, so a game replays from its seed. tapis
  does the same with SHA-256 in counter mode, seed and position as plain JSON:
  a small statistical generator could be worked out from the cards that have
  been seen.
- **Deadlines are data.** A reducer calls `ctx.setDeadline(id, ms)`; the
  absolute time is written to `store.deadlines`. When it falls due the host
  dispatches an `expire` event, which goes through the reducer like any other.
  Timers are not game logic, so a replay needs no clock.
- **Deltas.** papan sent deep-diff output wrapped in its own protobuf. tapis
  sends JSON Patch (RFC 6902), which every language already has a library for.
  The first update to a watcher is a snapshot; later ones patch the previous
  scene, and a scene that did not change is omitted.

Dropped: Polymer, the IRC-style lobby mesh, the auth
providers, the WebTorrent client layer. papan's game-server `Action` message
was empty ("To be defined") and its `PRNG.range()` throws on every call (the
argument check tests `typeof max === 'number'` where it means `!==`), so dice
and shuffles did not work there; those parts are designed fresh.

## What is new

### Seat tokens

`Join` returns a seat number and a 128-bit seat token. Acting for a seat and
reading its local scene both require the token. Joining again with the token
returns the same seat. A phone that slept reconnects that way. papan's
design accepted a username, so anyone typing the same name took the seat.

### Commit-reveal for server-held secrets

The host runs on a player's device (whoever created the table), so a secret only the server knows, a deck order or a hidden code, needs
to be checkable afterwards.

- `ctx.commit(id, value)` stores a secret. Every watcher immediately receives
  `sha256(salt || canonical_json(value))`.
- `ctx.reveal(id)` publishes the salt and value; clients check them against
  the commitment and reject a mismatch.
- At start the engine commits to the game seed itself (`tapis.seed`). Game
  salts are derived from the seed, so they are unguessable while it is secret.
- At the end the seed is revealed and `Table.record()` returns the seed, the
  start time and the event log. `replay(game, record)` re-runs the game and
  throws if any recorded event is rejected, which is what a log edited after
  the fact produces.

- `ctx.show(id, seat)` opens a secret to one seat. A card game commits every
  card on its own, shows each player theirs, and each phone checks what it was
  dealt against the commitment everybody received before the first bet.
- Opening the seed at the end opens every secret with it, folded poker hands
  included. A game sets `keepSeed` when those have to stay hidden. Its players
  can then check that each card they saw was fixed before the betting, but not
  that the deck was shuffled fairly; for that, players would have to
  contribute to the seed.

### Hidden cards, effects and questions

`ctx.hide()` is commit-reveal for whole decks: it returns ids that stand for
the cards everywhere in the state, and a face travels only as an opened secret.
[`src/flow.ts`](../src/flow.ts) is an effect stack for games in which cards set
off other cards and ask players on the way. It is a library over the game's
own state, and a game that does not need it ignores it. What they are for, and
what is still missing for a big co-operative card game, is in
[deck-builder.md](deck-builder.md).

### A table outlives its host process

`table.save()` returns everything as JSON, tokens and secrets included, and
`Table.restore()` goes on from there. The table has its own clock, which stands
still while the host is down, so nobody runs out of time and the event log
stays in order. `hostMain()` keeps the file in `~/.tapis`, readable by its
owner only, and deletes it when the game ends.

### gRPC is the interface

[`proto/tapis.proto`](../proto/tapis.proto) is the contract. It has four calls:

| RPC | Does |
| --- | --- |
| `Describe` | game id and version, seat range, who sits where, phase |
| `Join` | takes or reclaims a seat, returns the seat token |
| `Watch` | server stream of `Update`: version, phase, global and local scene, new commitments and reveals, current deadlines, outcome, seats |
| `Act` | runs an action for a seat; optional `expected_version` rejects a stale move |

Game data crosses the wire as JSON text inside the protobuf messages. The
engine does not know any game's schema, and JSON is what every client reads.
Actions are unary calls, so a client can be `grpcurl` and a shell loop.

## The game interface

```ts
interface Game<S> {
  id: string; version: string; minSeats: number; maxSeats: number;
  setup(ctx: Context): S;
  act(state: S, input: { seat; action; args }, ctx: Context): S;  // throw GameError to reject
  expire?(state: S, deadlineId: string, ctx: Context): S;
  globalScene(state: S): Json;
  localScene?(state: S, seat: number): Json;
  outcome(state: S): Outcome | null;
}
```

`Context` gives the seat count, the event time, the seeded `Rng`, deadlines and
secrets. A reducer receives its own copy of the state, so mutating it is safe:
a rejected action leaves the store exactly as it was.

A table starts when its target seat count has joined, or earlier when a seated
player sends `tapis.start` with at least `minSeats` present. After a game the
same action starts the next one with the same seats: `ctx.gameNumber` counts
them, so a game can rotate who begins, and each has its own seed and record.
A game may name
`options`, such as how hard it is; any player chooses among them with
`tapis.option`, and `setup()` reads them from `ctx.options`. `tapis.lobby` goes
from a finished game back to the lobby, where everybody still has their seat,
others can sit down and the options can be changed. Every player may start,
choose and go back: they sit in one room, and the host's owner is no better
placed to decide. Between games a player gives up a seat with `tapis.leave`. During a game a
seat whose player has disconnected can be opened with `tapis.open`, and the
next person to join takes it over, hand included; the old token works until
somebody does. A player whose device has lost the token claims the seat instead
(`claim_seat` in `Join`). It has to be empty. Alone at the table they get it at
once; otherwise one of the others answers with `tapis.admit`, because whoever
sits there sees that hand. Until the yes the new token only watches, and after
it the old one is void. A newcomer can empty a table with `tapis.clear` once all its
players have been gone for a minute. A `Join` whose reply got lost can be
repeated with the same `request_id` without taking a second seat.

## Layers

```
 game package        pure reducers: setup / act / expire / scenes / outcome
 ------------------------------------------------------------------------
 engine (Table)      store, seats and tokens, deadlines, commit-reveal, diffs
 ------------------------------------------------------------------------
 host                tapis.v1.Table over gRPC, plus a websocket gateway
                     carrying the same messages for plain browsers
 ------------------------------------------------------------------------
 lobby / discovery   finding a host, listing its tables, creating one
 transport           gRPC over HTTP/2 for native clients; a websocket for
                     browsers; TCP on a LAN today
```

The engine stops at the host: give it an address and it serves. papan never got
past a typed URL: its proof of concept played a full game of tic-tac-toe across
two laptops that way, and the SSDP and UPnP discovery it planned was never
built. A bare `host:port`, with a QR code of it on the global scene, is still
the floor tapis keeps, for browsers and for networks where discovery does not
get through. Lobbies and getting game packages to a phone are new work with
their own interface.

## Discovery

`advertise(host)` makes a listening host discoverable and `discover(ms)` returns
the hosts found, each with an address, a gRPC port and its tables' ids and
games ([`src/discovery.ts`](../src/discovery.ts)). A game calls `advertise()`
on its host; a client picks the tables of its own game out of the answers.

The mechanism is SSDP, through
[node-ssdp](https://github.com/diversario/node-ssdp):

- The asker searches (`M-SEARCH` to `239.255.255.250:1900`) on every interface
  for the service type `urn:tapisvert:service:table:1`, with TTL 1, and repeats
  the search every half second until the time is up, because wifi loses
  multicast.
- Each host answers the asker alone. `LOCATION` is `tapis://address:port/`, the
  address being the host's on the network it shares with the asker, and
  `X-TAPIS-TABLES` is the list of tables, as URL-encoded JSON.
- The asker lists each `USN`, one per host, once.
- A `TAPIS_DISCOVERY_CHANNEL` is part of the service type:
  `urn:tapisvert:service:table-20001:1`.
- A host also announces itself every ten seconds and says goodbye when it
  stops, as SSDP does. `discover()` does not rely on either: only an answer to
  its search counts, so a host that was killed is not found.
- node-ssdp reads the addresses when it starts, so `advertise()` restarts it
  when they change.

This is SSDP and not the rest of UPnP: there is no description document to
fetch, and what a client needs is in the answer.

Why node-ssdp: it is plain JavaScript with one small dependency, and it takes
care of the sockets on several interfaces.

- **A format of our own** over multicast can include loopback, which node-ssdp
  leaves out. It is about as long, but the sockets and group memberships are
  then ours to maintain.
- **mDNS / DNS-SD** is what other software browses most. It needs a responder:
  either a native one (Avahi, Bonjour, Android's NSD), which plain Node cannot
  call without a native module, or a JavaScript one speaking DNS on port 5353
  beside the system's. Worth revisiting if such software has to find hosts.

Limits:

- Loopback is left out. A host that listens on 127.0.0.1 only is not
  discoverable, even on its own machine, and a machine without a network finds
  nothing. Both are acceptable given the intended use of tapis.
- It stays on one network segment. Guest wifis and access points that isolate
  clients, and most VPNs, do not carry it; `host:port` does.
- A firewall on the host has to let UDP 1900 in as well as the gRPC port.
- Android drops incoming multicast unless an app holds a `MulticastLock`. Node
  running there can ask, and is found only if the app around it holds one.
- Answers are not authenticated. Anybody on the network can claim to be a
  table.
- A browser page cannot do any of this, so phones keep the QR code.

## Devices and clients

Two kinds of client sit at a table. A rich client is the tapis app on a
laptop, a tablet or a phone: Node or Electron, able to open sockets and accept
connections. A plain client is a browser tab. In papan the capable device served the web client over HTTP and
bridged each browser to the game server through socket.io
(`src/server/main-node.js`), or through Electron IPC for its own window
(`src/server/main-electron.js`); both paths drove the same Node-side gRPC
client (`src/server/game/client.js`). A richer client spoke gRPC directly.

tapis has no fixed host device. Whichever rich client creates a table hosts
it. With ten people, four on rich clients and six on browsers, one rich client
creates the game and hosts it, the six browsers join through its websocket
gateway, and the other three rich clients play over gRPC and help deliver the
game's files. Every rich client is a potential host and a seeder.

A browser cannot speak raw gRPC: page scripts get no access to HTTP/2 framing
or trailers, and a page cannot accept connections at all. So the tapis host
has two front doors onto the same tables:

- **gRPC**, `tapis.v1.Table` as specified above, for native clients, other
  hosts and scripts.
- **A websocket gateway** for plain browsers, carrying the messages of
  `tapis.proto` one per websocket message in the protobuf JSON mapping.
  `ClientFrame` and `HostFrame` in the same file wrap them. JSON because every
  browser reads it without a library and the scenes inside are JSON anyway.
  Both doors call the same `TableService`, so the two cannot drift apart.
  The same HTTP port serves the page.

### The browser client

The engine brings a shell, `src/web/shell.ts`: joining, the seat token in
`localStorage`, reconnecting, who sits where, starting and restarting, the QR
code. A game brings one module exporting `mount(root, table)`, which draws the
scenes and sends actions. The host serves both as plain ES modules with an
import map, so there is no bundler, and a game can import its own rules in the
page to know which moves to offer.

Storage belongs to an address, so when the host's address changes under a game,
after a VPN comes up or the wifi changes, a page opened at the new one knows
nothing. The host prints the new address. A page that is still open links to the
host's other addresses and hands its token over after the `#`; anybody else
claims their seat. Of the machine's own addresses the host prints a real one
first, tunnels and container bridges after those, and a self-assigned 169.254
address only when there is no other.

`/t/<table>/` is a player's page and `/t/<table>/table` the screen in the
middle that everybody sees.

A LAN page is plain http, which costs some browser features: no
`crypto.subtle` (the engine carries its own SHA-256 to check reveals), no wake
lock (a faint video over the whole page keeps the screen on instead, see
`src/web/awake.ts`) and no service worker. The host answers only to addresses and local
names, so a web page elsewhere cannot point its own domain at it and pass for
the same origin. A phone whose screen locks loses its socket
without a close event on either side. The host therefore pings every five
seconds and shows a silent player as away, and the page probes the host when
it becomes visible again and reconnects. Deadlines are shown on the host's
clock, which every update carries, because a phone's own can be minutes off.

A game's presentation, the web components that draw its scenes, also has to
reach a phone without a web server per game. papan fetched game packages over
WebTorrent (`src/client/web-torrent.js`), and tapis keeps that: the host and
the other rich clients seed the package, and browsers join the swarm. A browser
peer only talks WebRTC, which needs a tracker to find peers and a signalling
channel to connect them, so the host's gateway does both: it is the WebTorrent
tracker for its tables' packages and relays WebRTC signalling between
browsers. No outside tracker is involved. Sending the package straight down the
gateway channel stays as the fallback when there is no other seeder. How a
browser loads code it received this way is open.

Packages are content-addressed by their torrent infohash, so any cached copy
can be verified and pinned to a version. A rich client that joined a table can
keep the package and host that game at a later gathering, so an open game
spreads through the rooms it is played in. A package declares whether it may
be redistributed. One that may not is still played by everyone at the table,
but it is cached only for that game and only a client that owns it can host
it.

## Out of scope

The lobby and transport layer gets its own design.

## Ladder

Each game forces one engine piece:

1. connect 4: the core loop, a native terminal client
2. bulls and cows: a server-held secret under commit-reveal
3. dots-and-boxes: a player moving again, turn order owned by the reducer
4. Texas hold'em: three or more seats, phones beside a tablet, timers,
   reconnecting by seat token
5. a deck-building co-op: cards no player has seen, coordination between local
   scenes mid-turn, an effect stack. The engine side is worked out in
   [deck-builder.md](deck-builder.md) with a smaller game, lamplight

## Running

```
npm install
npm test
```

Tests run TypeScript directly under Node's type stripping (Node 22.18 or
later). `npm run build` emits `dist/` for packages that depend on tapis.
