import { randomBytes } from 'node:crypto';
import { LEAVE_ACTION, OPEN_ACTION, START_ACTION } from './actions.ts';
import { type PatchOp, diff } from './diff.ts';
import { type Game, GameError, type Outcome } from './game.ts';
import type { Json } from './json.ts';
import { type Event, type Store, commitmentsOf, createStore, reduce } from './store.ts';

export type Phase = 'waiting' | 'playing' | 'finished';
export type Scene = { snapshot: Json } | { patch: PatchOp[] };

export interface SeatInfo {
  seat: number;
  name: string;
  connected: boolean;
  open: boolean; // its player is gone; anyone may join it mid-game
  left: boolean; // walked away after the game; dropped when the next one starts
}

export interface Update {
  gameNumber: number; // 0 before the first game; a new number means the scenes start over
  seat: number | null; // the watcher's own seat, null for a spectator
  now: number; // host clock, so a client can show deadlines without trusting its own
  version: number;
  phase: Phase;
  global?: Scene;
  local?: Scene;
  commitments: { id: string; hash: string }[];
  reveals: { id: string; salt: string; value: Json }[];
  deadlines: { id: string; at: number }[];
  outcome: Outcome | null;
  seats: SeatInfo[];
}

export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface TableOptions {
  id?: string;
  seats?: number;               // start automatically when this many have joined
  clock?: Clock;
  entropy?: (bytes: number) => string; // hex; tests inject a fixed one
}

export interface ActResult {
  accepted: boolean;
  error?: string;
  version: number;
}

export class UnknownToken extends GameError {
  constructor() {
    super('unknown seat token');
    this.name = 'UnknownToken';
  }
}

interface Seat {
  name: string;
  token: string;
  watchers: number;
  open: boolean;
  left: boolean;
}

interface Watcher {
  seat: Seat | null;
  send: (u: Update) => void;
  gameNumber: number;
  global?: Json;
  local?: Json;
  commitments: Set<string>;
  reveals: Set<string>;
}

// Everything needed to re-run a finished game and check the server played it
// straight: the seed (revealed at the end), its salt, the start time and the
// event log.
export interface Record_ {
  gameId: string;
  gameVersion: string;
  seats: number;
  gameNumber: number;
  seed: string;
  seedSalt: string;
  startedAt: number;
  events: Event[];
}

export class Table<S = Json> {
  readonly id: string;
  readonly game: Game<S>;
  readonly target: number;
  #clock: Clock;
  #entropy: (bytes: number) => string;
  #seats: Seat[] = [];
  #store: Store<S> | null = null;
  #seed = '';
  #seedSalt = '';
  #startedAt = 0;
  #gameNumber = 0;
  #events: Event[] = [];
  #watchers = new Set<Watcher>();
  #timers: unknown[] = [];
  #closed = false;

  constructor(game: Game<S>, opts: TableOptions = {}) {
    this.game = game;
    this.#clock = opts.clock ?? systemClock;
    this.#entropy = opts.entropy ?? ((n) => randomBytes(n).toString('hex'));
    this.id = opts.id ?? this.#entropy(8);
    this.target = opts.seats ?? game.maxSeats;
    if (this.target < game.minSeats || this.target > game.maxSeats) {
      throw new RangeError(`${game.id} takes ${game.minSeats}-${game.maxSeats} seats`);
    }
  }

  get phase(): Phase {
    if (!this.#store) return 'waiting';
    return this.#store.finished ? 'finished' : 'playing';
  }

  get version(): number {
    return this.#store?.version ?? 0;
  }

  get store(): Readonly<Store<S>> | null {
    return this.#store;
  }

  seats(): SeatInfo[] {
    return this.#seats.map((s, seat) => ({ seat, name: s.name, connected: s.watchers > 0, open: s.open, left: s.left }));
  }

  // Only meaningful once finished: before that the seed is still secret.
  record(): Record_ | null {
    if (this.phase !== 'finished') return null;
    return {
      gameId: this.game.id,
      gameVersion: this.game.version,
      seats: (this.#store as Store<S>).seats,
      gameNumber: this.#gameNumber,
      seed: this.#seed,
      seedSalt: this.#seedSalt,
      startedAt: this.#startedAt,
      events: structuredClone(this.#events),
    };
  }

  #seatOf(token: string): number {
    if (!token) return -1;
    return this.#seats.findIndex((s) => s.token === token && !s.left);
  }

  join(name: string, token = ''): { seat: number; token: string } {
    if (token) {
      const seat = this.#seatOf(token);
      if (seat < 0) throw new UnknownToken();
      if (name) this.#seats[seat].name = name;
      this.#seats[seat].open = false;
      this.#broadcast();
      return { seat, token };
    }
    if (this.phase === 'playing') return this.#takeOpenSeat(name);
    if (this.#seats.filter((s) => !s.left).length >= this.target) throw new GameError('table is full');
    const seat = this.#seats.length;
    const fresh = this.#entropy(16);
    this.#seats.push({ name: name || `seat ${seat}`, token: fresh, watchers: 0, open: false, left: false });
    if (this.phase === 'waiting' && this.#seats.length === this.target) this.#start();
    else this.#broadcast();
    return { seat, token: fresh };
  }

  #takeOpenSeat(name: string): { seat: number; token: string } {
    const seat = this.#seats.findIndex((s) => s.open);
    if (seat < 0) throw new GameError('game already started; watch as a spectator');
    const old = this.#seats[seat];
    const token = this.#entropy(16);
    this.#seats[seat] = { name: name || old.name, token, watchers: 0, open: false, left: false };
    for (const w of this.#watchers) if (w.seat === old) this.#unseat(w);
    this.#broadcast();
    return { seat, token };
  }

  #unseat(w: Watcher): void {
    w.seat = null;
    w.local = undefined;
  }

  #leave(seat: number): void {
    const s = this.#seats[seat];
    for (const w of this.#watchers) if (w.seat === s) this.#unseat(w);
    s.watchers = 0;
    // After a game the result still refers to seat numbers, so the seat stays
    // in place until the next game renumbers them.
    if (this.phase === 'finished') s.left = true;
    else this.#seats.splice(seat, 1);
    this.#broadcast();
  }

  #start(): void {
    this.#seats = this.#seats.filter((s) => !s.left);
    const version = this.version + 1;
    this.#gameNumber++;
    this.#events = [];
    this.#seed = this.#entropy(16);
    this.#seedSalt = this.#entropy(16);
    this.#startedAt = this.#clock.now();
    this.#store = createStore(
      this.game,
      this.#seats.length,
      this.#seed,
      this.#seedSalt,
      this.#startedAt,
      this.#gameNumber,
      version,
    );
    this.#afterChange();
  }

  act(token: string, action: string, args: Json, expectedVersion = 0): ActResult {
    const seat = this.#seatOf(token);
    const refuse = (error: string): ActResult => ({ accepted: false, error, version: this.version });
    if (seat < 0) return refuse('unknown seat token');
    if (action === START_ACTION) {
      if (this.phase === 'playing') return refuse('already started');
      if (this.#seats.filter((s) => !s.left).length < this.game.minSeats) return refuse('not enough players');
      this.#start();
      return { accepted: true, version: this.version };
    }
    if (action === LEAVE_ACTION) {
      if (this.phase === 'playing') return refuse('the game is still running');
      this.#leave(seat);
      return { accepted: true, version: this.version };
    }
    if (action === OPEN_ACTION) {
      const target = this.#seats[args as number];
      if (this.phase !== 'playing') return refuse('no game is running');
      if (!Number.isInteger(args) || !target) return refuse('no such seat');
      if (target.watchers > 0) return refuse(`${target.name} is still connected`);
      target.open = true;
      this.#broadcast();
      return { accepted: true, version: this.version };
    }
    if (!this.#store) return { accepted: false, error: 'game has not started', version: 0 };
    if (expectedVersion && expectedVersion !== this.#store.version) {
      return { accepted: false, error: `stale: table is at version ${this.#store.version}`, version: this.#store.version };
    }
    return this.#dispatch({ type: 'act', at: this.#clock.now(), seat, action, args });
  }

  #dispatch(event: Event): ActResult {
    const store = this.#store as Store<S>;
    try {
      this.#store = reduce(this.game, store, event);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return { accepted: false, error, version: store.version };
    }
    this.#events.push(event);
    this.#afterChange();
    return { accepted: true, version: (this.#store as Store<S>).version };
  }

  #afterChange(): void {
    for (const t of this.#timers) this.#clock.clearTimer(t);
    this.#timers = [];
    const store = this.#store;
    if (store && !store.finished && !this.#closed) {
      for (const [id, at] of Object.entries(store.deadlines)) {
        // setTimeout takes at most 2^31 - 1 ms; a longer wait re-arms.
        const delay = Math.min(Math.max(0, at - this.#clock.now()), 0x7fffffff);
        this.#timers.push(this.#clock.setTimer(() => this.#fire(id), delay));
      }
    }
    this.#broadcast();
  }

  // Stops the clock. A game with a deadline running would otherwise keep the
  // process alive for good.
  close(): void {
    this.#closed = true;
    for (const t of this.#timers) this.#clock.clearTimer(t);
    this.#timers = [];
    this.#watchers.clear();
  }

  #fire(id: string): void {
    const store = this.#store;
    if (!store || !(id in store.deadlines)) return;
    const due = store.deadlines[id];
    // A timer may wake a few ms early, which counts as on time.
    if (due - this.#clock.now() > 50) {
      this.#timers.push(this.#clock.setTimer(() => this.#fire(id), Math.min(due - this.#clock.now(), 0x7fffffff)));
      return;
    }
    const at = Math.max(this.#clock.now(), due);
    const r = this.#dispatch({ type: 'expire', at, id });
    // A game that refuses its own deadline is broken. Do not re-arm here: the
    // deadline is already due, so that would spin. The next change retries it.
    if (!r.accepted) console.error(`${this.game.id}: deadline ${id} was refused: ${r.error}`);
  }

  watch(token: string, send: (u: Update) => void): () => void {
    let seat: Seat | null = null;
    if (token) {
      const i = this.#seatOf(token);
      if (i < 0) throw new UnknownToken();
      seat = this.#seats[i];
      seat.watchers++;
      seat.open = false;
    }
    const w: Watcher = { seat, send, gameNumber: this.#gameNumber, commitments: new Set(), reveals: new Set() };
    this.#watchers.add(w);
    this.#broadcast();
    return () => {
      if (!this.#watchers.delete(w)) return;
      if (w.seat) w.seat.watchers--;
      this.#broadcast();
    };
  }

  #broadcast(): void {
    for (const w of this.#watchers) w.send(this.#updateFor(w));
  }

  #updateFor(w: Watcher): Update {
    const store = this.#store;
    if (w.gameNumber !== this.#gameNumber) {
      w.gameNumber = this.#gameNumber;
      w.global = undefined;
      w.local = undefined;
      w.commitments.clear();
      w.reveals.clear();
    }
    const seat = w.seat ? this.#seats.indexOf(w.seat) : null;
    const u: Update = {
      gameNumber: this.#gameNumber,
      seat,
      now: this.#clock.now(),
      version: this.version,
      phase: this.phase,
      commitments: [],
      reveals: [],
      deadlines: [],
      outcome: store?.outcome ?? null,
      seats: this.seats(),
    };
    if (!store) return u;
    const scene = (prev: Json | undefined, next: Json): [Scene | undefined, Json] => {
      if (prev === undefined) return [{ snapshot: next }, next];
      const ops = diff(prev, next);
      return [ops.length ? { patch: ops } : undefined, next];
    };
    [u.global, w.global] = scene(w.global, this.game.globalScene(store.game));
    // Someone who sat down after the game ended has no part in its scenes.
    if (seat !== null && seat < store.seats && this.game.localScene) {
      [u.local, w.local] = scene(w.local, this.game.localScene(store.game, seat));
    }
    for (const c of commitmentsOf(store as Store<unknown>)) {
      if (!w.commitments.has(c.id)) {
        w.commitments.add(c.id);
        u.commitments.push(c);
      }
    }
    for (const [id, s] of Object.entries(store.secrets)) {
      if (s.revealed && !w.reveals.has(id)) {
        w.reveals.add(id);
        u.reveals.push({ id, salt: s.salt, value: s.value });
      }
    }
    u.deadlines = Object.entries(store.deadlines).map(([id, at]) => ({ id, at }));
    return u;
  }
}

// Re-runs a finished game from its record. Throws if any recorded event is
// rejected, which is what a cheating server would produce.
export function replay<S>(game: Game<S>, rec: Record_): Store<S> {
  let store = createStore(game, rec.seats, rec.seed, rec.seedSalt, rec.startedAt, rec.gameNumber);
  for (const e of rec.events) store = reduce(game, store, e);
  return store;
}
