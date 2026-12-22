# tapis

A server-authoritative board-game engine. A host runs each table; players
join from the browser on their phones, and a tablet or a TV can show the table
to everybody. Behind the page is a small service
([`proto/tapis.proto`](proto/tapis.proto)) offered over a websocket and over
gRPC, so a client can also be an app, a terminal or a script.

To play something, go to a game:

| | |
| --- | --- |
| [connect4](https://github.com/tapisvert/connect4) | two players |
| [dots-and-boxes](https://github.com/tapisvert/dots-and-boxes) | two to four |
| [holdem](https://github.com/tapisvert/holdem) | Texas hold'em, two to eight, a private hand on each phone |
| [lamplight](https://github.com/tapisvert/lamplight) | one to five together against the night |

A game is a handful of pure functions: `setup`, `act`, an optional `expire`
for deadlines, a global scene, an optional per-seat local scene, and
`outcome`. The engine adds seat tokens, deadlines, a seeded RNG,
commit-reveal for secrets the host holds, face-down cards, an effect stack with
questions to the players, saving and resuming, JSON Patch deltas, and a replayable
record of every finished game.

## Writing a game

The rules are a [`Game`](src/game.ts); the browser side is a module exporting
`mount()`, see [`GameModule`](src/web/shell.ts). The engine's page handles
joining, reconnecting, seats and rematches around it. Then:

```ts
import { hostMain } from '@tapisvert/tapis';

// Reads --web-port and friends, prints the address and a QR code.
await hostMain(myGame, {
  id: 'mygame',
  web: { title: 'My Game', module: new URL('./web.js', import.meta.url) },
});
```

[connect4](https://github.com/tapisvert/connect4) is a complete small example.
Games live in their own repositories. Design notes:
[`docs/design.md`](docs/design.md).

## Working on the engine

```
npm install
npm test
npx playwright install chromium   # once
npm run test:browser
```

Requires Node 22.18 or later. MIT licensed.
