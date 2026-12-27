import { randomBytes } from 'node:crypto';
import { ADMIT_ACTION, CLEAR_ACTION, CLEAR_AFTER_MS, LEAVE_ACTION, LOBBY_ACTION, OPEN_ACTION, OPTION_ACTION, START_ACTION } from './actions.ts';
import { type PatchOp, diff } from './diff.ts';
import { type Game, GameError, type Outcome } from './game.ts';
import { canonicalJson, type Json } from './json.ts';
import { type Event, type Store, commitmentsOf, createStore, presets, reduce } from './store.ts';

export type Phase = 'waiting' | 'playing' | 'finished';
export type Scene = { snapshot: Json } | { patch: PatchOp[] };

export interface SeatInfo {
  seat: number;
  name: string;
  connected: boolean;
  open: boolean; // its player is gone; anyone may join it mid-game
  left: boolean; // walked away after the game; dropped when the next one starts
  asked: boolean; // somebody says this seat is theirs and waits for a yes
  moved: boolean; // its player came back that way, on another device or address
}

export interface Update {
  gameNumber: number; // 0 before the first game; a new number means the scenes start over
  seat: number | null; // the watcher's own seat, null for a spectator
  claim: number | null; // the seat it has asked for, until that is answered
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
  tableScreens: number;
  options: Record<string, string>; // chosen for the next game, or for the one going on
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
  onChange?: () => void;        // something worth saving has changed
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
  since: number;      // when it was last connected, or joined
  requestId: string;  // the join call that made it
  open: boolean;
  left: boolean;
  moved: boolean;
  claim: Claim | null;
}

interface Claim {
  token: string;      // becomes the seat's when they are let in
  watchers: number;
}

interface Watcher {
  tableScreen: boolean;
  seat: Seat | null;
  claim: Claim | null;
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
  options?: Record<string, string>;
  events: Event[];
}

// A table as plain JSON, to go on with after the host has been restarted. It
// holds every secret and every seat token.
export interface SavedTable {
  format: 1;
  id: string;
  gameId: string;
  gameVersion: string;
  target: number;
  seats: { name: string; token: string; requestId: string; open: boolean; left: boolean; moved?: boolean }[];
  store: Store<unknown> | null;
  seed: string;
  seedSalt: string;
  startedAt: number;
  gameNumber: number;
  version: number;
  options?: Record<string, string>;
  events: Event[];
  at: number;
}

export class Table<S = Json> {
  readonly id: string;
  readonly game: Game<S>;
  readonly target: number;
  #clock: Clock;
  #lag = 0; // time the host was down; the table's clock stood still
  #onChange: () => void;
  #entropy: (bytes: number) => string;
  #seats: Seat[] = [];
  #store: Store<S> | null = null;
  #seed = '';
  #seedSalt = '';
  #startedAt = 0;
  #gameNumber = 0;
  #version = 0; // survives a cleared table, so versions never repeat
  #options: Record<string, string>;
  #events: Event[] = [];
  #watchers = new Set<Watcher>();
  #timers: unknown[] = [];
  #closed = false;
  // The global scene of `store`, and how to get there from earlier ones. Most
  // watchers are at the same one, so it is worked out once for all of them.
  #shared: { store: Store<S> | null; scene: Json; from: Map<Json, Scene | undefined> } = { store: null, scene: null, from: new Map() };

  constructor(game: Game<S>, opts: TableOptions = {}) {
    this.game = game;
    this.#options = presets(game);
    this.#clock = opts.clock ?? systemClock;
    this.#onChange = opts.onChange ?? (() => {});
    this.#entropy = opts.entropy ?? ((n) => randomBytes(n).toString('hex'));
    this.id = opts.id ?? this.#entropy(8);
    this.target = opts.seats ?? game.maxSeats;
    if (this.target < game.minSeats || this.target > game.maxSeats) {
      throw new RangeError(`${game.id} takes ${game.minSeats}-${game.maxSeats} seats`);
    }
  }

  #now(): number {
    return this.#clock.now() - this.#lag;
  }

  save(): SavedTable {
    return structuredClone({
      format: 1,
      id: this.id,
      gameId: this.game.id,
      gameVersion: this.game.version,
      target: this.target,
      seats: this.#seats.map(({ name, token, requestId, open, left, moved }) => ({ name, token, requestId, open, left, moved })),
      store: this.#store,
      seed: this.#seed,
      seedSalt: this.#seedSalt,
      startedAt: this.#startedAt,
      gameNumber: this.#gameNumber,
      version: this.version,
      options: this.#options,
      events: this.#events,
      at: this.#now(),
    });
  }

  // Goes on where save() left off. Deadlines have as long to run as they had
  // then, and players come back with the tokens they have.
  static restore<S>(game: Game<S>, saved: SavedTable, opts: Omit<TableOptions, 'id' | 'seats'> = {}): Table<S> {
    if (saved.format !== 1) throw new Error(`cannot read a saved table of format ${String(saved.format)}`);
    if (saved.gameId !== game.id || saved.gameVersion !== game.version) {
      throw new Error(`saved by ${saved.gameId} version ${saved.gameVersion}, this is ${game.id} version ${game.version}`);
    }
    const s = structuredClone(saved);
    const t = new Table(game, { ...opts, id: s.id, seats: s.target });
    t.#lag = t.#clock.now() - s.at;
    t.#seats = s.seats.map((x) => ({ ...x, moved: !!x.moved, claim: null, watchers: 0, since: t.#now() }));
    t.#store = s.store as Store<S> | null;
    if (t.#store) t.#store.options ??= presets(game); // saved before there were any
    t.#seed = s.seed;
    t.#seedSalt = s.seedSalt;
    t.#startedAt = s.startedAt;
    t.#gameNumber = s.gameNumber;
    t.#version = s.version;
    Object.assign(t.#options, s.options);
    t.#events = s.events;
    t.#afterChange();
    return t;
  }

  get phase(): Phase {
    if (!this.#store) return 'waiting';
    return this.#store.finished ? 'finished' : 'playing';
  }

  get version(): number {
    return this.#store?.version ?? this.#version;
  }

  get store(): Readonly<Store<S>> | null {
    return this.#store;
  }

  seats(): SeatInfo[] {
    return this.#seats.map((s, seat) => ({ seat, name: s.name, connected: s.watchers > 0, open: s.open, left: s.left, asked: !!s.claim, moved: s.moved }));
  }

  // Only once finished: before that the seed is still secret. For a game with
  // keepSeed it stays so, and the record is for the host alone.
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
      options: { ...(this.#store as Store<S>).options },
      events: structuredClone(this.#events),
    };
  }

  #seatOf(token: string): number {
    if (!token) return -1;
    return this.#seats.findIndex((s) => s.token === token && !s.left);
  }

  // requestId makes joining safe to repeat: when the reply got lost, the same
  // id returns the seat taken the first time instead of a second one.
  join(name: string, token = '', requestId = ''): { seat: number; token: string } {
    const again = requestId ? this.#seats.find((s) => s.requestId === requestId && !s.left) : undefined;
    if (again && !token) token = again.token;
    if (token) {
      const seat = this.#seatOf(token);
      if (seat < 0) throw new UnknownToken();
      this.#dismiss(this.#seats[seat]);
      if (name) this.#seats[seat].name = name;
      this.#seats[seat].open = false;
      this.#broadcast();
      return { seat, token };
    }
    if (this.phase === 'playing') return this.#takeOpenSeat(name, requestId);
    if (this.#seats.filter((s) => !s.left).length >= this.target) throw new GameError('table is full');
    const seat = this.#seats.length;
    const fresh = this.#newSeat(name || `seat ${seat}`, requestId);
    this.#seats.push(fresh);
    if (this.phase === 'waiting' && this.#seats.length === this.target && !this.game.options?.length) this.#start();
    else this.#broadcast();
    return { seat, token: fresh.token };
  }

  #newSeat(name: string, requestId: string): Seat {
    return { name, token: this.#entropy(16), watchers: 0, since: this.#now(), requestId, open: false, left: false, moved: false, claim: null };
  }

  // For a player whose browser does not know the seat any more: it was closed
  // for good, or the host is at another address now, and a page's storage
  // belongs to an address. The seat has to be empty. If others are at the table
  // one of them has to say yes, since whoever sits there sees that hand; until
  // then the token only watches.
  // The name says who the caller meant, since seats close up between games.
  claim(seat: number, name = ''): { seat: number; token: string; waiting: boolean } {
    const s = this.#seats[seat];
    if (!Number.isInteger(seat) || !s || s.left) throw new GameError('no such seat');
    if (name && name !== s.name) throw new GameError('the seats have changed; look again');
    if (s.watchers > 0) throw new GameError(`${s.name} is still connected`);
    if (s.claim?.watchers) throw new GameError(`somebody is already asking for the seat of ${s.name}`);
    const claim: Claim = { token: this.#entropy(16), watchers: 0 };
    s.claim = claim;
    const waiting = !s.open && this.#hasCompany(s);
    if (!waiting) this.#admit(s, claim);
    this.#broadcast();
    return { seat, token: claim.token, waiting };
  }

  // Is somebody there who may answer for this seat? Whoever sat down after a
  // game has no say about the seats of that game.
  #hasCompany(s: Seat): boolean {
    return this.#seats.some((x, i) => x !== s && x.watchers > 0 && this.#mayAnswer(i));
  }

  #mayAnswer(seat: number): boolean {
    return !this.#store || seat < this.#store.seats;
  }

  #admit(s: Seat, claim: Claim): void {
    s.token = claim.token;
    s.requestId = ''; // or it would fetch the new token
    s.claim = null;
    s.open = false;
    s.moved = true;
    for (const w of this.#watchers) {
      if (w.claim !== claim) continue;
      w.claim = null;
      w.seat = s;
      s.watchers++;
    }
  }

  // The seat's own token turned up, or somebody said no.
  #dismiss(s: Seat): void {
    for (const w of this.#watchers) if (w.claim && w.claim === s.claim) w.claim = null;
    s.claim = null;
  }

  #takeOpenSeat(name: string, requestId: string): { seat: number; token: string } {
    const seat = this.#seats.findIndex((s) => s.open);
    if (seat < 0) throw new GameError('game already started; watch as a spectator');
    const old = this.#seats[seat];
    const fresh = this.#newSeat(name || old.name, requestId);
    this.#seats[seat] = fresh;
    for (const w of this.#watchers) if (w.seat === old) this.#unseat(w);
    this.#dismiss(old);
    this.#broadcast();
    return { seat, token: fresh.token };
  }

  #unseat(w: Watcher): void {
    w.seat = null;
    w.local = undefined;
  }

  #leave(seat: number): undefined {
    const s = this.#seats[seat];
    for (const w of this.#watchers) if (w.seat === s) this.#unseat(w);
    this.#dismiss(s);
    s.watchers = 0;
    // After a game the result still refers to seat numbers, so the seat stays
    // in place until the next game renumbers them.
    if (this.phase === 'finished') s.left = true;
    else this.#seats.splice(seat, 1);
    this.#broadcast();
  }

  #start(): string | undefined {
    const seats = this.#seats.filter((s) => !s.left);
    const seed = this.#entropy(16);
    const seedSalt = this.#entropy(16);
    const startedAt = this.#now();
    let store: Store<S>;
    try {
      store = createStore(this.game, seats.length, seed, seedSalt, startedAt, this.#gameNumber + 1, this.version + 1, this.#options);
    } catch (e) {
      // A bug in the game. The table stays as it was.
      console.error(e);
      this.#broadcast();
      return 'the game failed to start';
    }
    for (const s of seats) s.moved = false;
    this.#seats = seats;
    this.#seed = seed;
    this.#seedSalt = seedSalt;
    this.#startedAt = startedAt;
    this.#gameNumber++;
    this.#events = [];
    this.#store = store;
    this.#afterChange();
  }

  // Whoever has walked away is gone now, and the seats close up.
  #lobby(): void {
    this.#version = this.version;
    this.#store = null;
    this.#seats = this.#seats.filter((s) => !s.left);
    for (const s of this.#seats) s.moved = false;
    this.#afterChange();
  }

  #choose(args: Json): string | undefined {
    const a = args as { id?: string; value?: string } | null;
    const option = this.game.options?.find((o) => o.id === a?.id);
    const choice = option?.choices.find((c) => c.value === a?.value);
    if (!option || !choice) return 'no such option';
    this.#options[option.id] = choice.value;
    this.#broadcast();
  }

  #clear(caller: Seat | null): string | undefined {
    const others = this.#seats.filter((s) => s !== caller && !s.left);
    const recent = others.find((s) => s.watchers > 0 || this.#now() - s.since < CLEAR_AFTER_MS);
    if (recent) return `${recent.name} ${recent.watchers > 0 ? 'is still connected' : 'was here a moment ago'}`;
    for (const w of this.#watchers) if (w.seat && w.seat !== caller) this.#unseat(w);
    for (const s of this.#seats) this.#dismiss(s);
    this.#version = this.version;
    this.#store = null;
    this.#seats = caller ? [caller] : [];
    this.#options = presets(this.game);
    this.#afterChange();
  }

  act(token: string, action: string, args: Json, expectedVersion = 0): ActResult {
    const seat = this.#seatOf(token);
    const refuse = (error: string): ActResult => ({ accepted: false, error, version: this.version });
    const done = (error?: string): ActResult => (error ? refuse(error) : { accepted: true, version: this.version });
    if (action === CLEAR_ACTION && (seat >= 0 || !token)) return done(this.#clear(this.#seats[seat] ?? null));
    if (seat < 0) return refuse('unknown seat token');
    // Somebody plays here after all.
    if (this.#seats[seat].claim) {
      this.#dismiss(this.#seats[seat]);
      this.#broadcast();
    }
    if (action === START_ACTION) {
      if (this.phase === 'playing') return refuse('already started');
      if (this.#seats.filter((s) => !s.left).length < this.game.minSeats) return refuse('not enough players');
      const seen = args as { phase?: string; options?: Json } | null;
      if (seen?.phase !== undefined && seen.phase !== this.phase) return refuse('stale: somebody was faster');
      if (seen?.options !== undefined && canonicalJson(seen.options) !== canonicalJson(this.#options)) return refuse('stale: somebody has just chosen something else');
      return done(this.#start());
    }
    if (action === LOBBY_ACTION) {
      if (this.phase === 'playing') return refuse('the game is still running');
      if (this.phase === 'finished') this.#lobby();
      return done();
    }
    if (action === OPTION_ACTION) {
      if (this.phase === 'playing') return refuse('the game is still running');
      return done(this.#choose(args));
    }
    if (action === LEAVE_ACTION) {
      if (this.phase === 'playing') return refuse('the game is still running');
      return done(this.#leave(seat));
    }
    if (action === OPEN_ACTION) {
      const a = (typeof args === 'number' ? { seat: args } : args) as { seat?: number; name?: string; phase?: string } | null;
      const n = a?.seat as number;
      const target = this.#seats[n];
      if (!Number.isInteger(n) || !target) return refuse('no such seat');
      if ((a?.name ?? target.name) !== target.name || (a?.phase ?? this.phase) !== this.phase) return refuse('stale: the seats have changed');
      if (target.watchers > 0) return refuse(`${target.name} is still connected`);
      if (this.phase !== 'playing') return done(this.#leave(n));
      target.open = true;
      this.#broadcast();
      return done();
    }
    if (action === ADMIT_ACTION) {
      // Seats close up in the lobby, so the name says who was meant.
      const a = args as { seat?: number; name?: string; yes?: boolean } | null;
      const target = this.#seats[a?.seat as number];
      if (!this.#mayAnswer(seat)) return refuse('you have no part in this game');
      if (!target?.claim || (a?.name !== undefined && a.name !== target.name)) return refuse('nobody is asking for that seat any more');
      if (a?.yes === true) this.#admit(target, target.claim);
      else this.#dismiss(target);
      this.#broadcast();
      return done();
    }
    if (!this.#store) return { accepted: false, error: 'game has not started', version: this.version };
    if (expectedVersion && expectedVersion !== this.#store.version) {
      return { accepted: false, error: `stale: table is at version ${this.#store.version}`, version: this.#store.version };
    }
    return this.#dispatch({ type: 'act', at: this.#now(), seat, action, args });
  }

  #dispatch(event: Event): ActResult {
    const store = this.#store as Store<S>;
    try {
      this.#store = reduce(this.game, store, event);
    } catch (e) {
      if (!(e instanceof GameError)) console.error(e);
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
        const delay = Math.min(Math.max(0, at - this.#now()), 0x7fffffff);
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
    if (due - this.#now() > 50) {
      this.#timers.push(this.#clock.setTimer(() => this.#fire(id), Math.min(due - this.#now(), 0x7fffffff)));
      return;
    }
    const at = Math.max(this.#now(), due);
    const r = this.#dispatch({ type: 'expire', at, id });
    // A game that refuses its own deadline is broken. Do not re-arm here: the
    // deadline is already due, so that would spin. The next change retries it.
    if (!r.accepted) console.error(`${this.game.id}: deadline ${id} was refused: ${r.error}`);
  }

  // `tableScreen` is the watcher's own word for it, and gives it no rights.
  watch(token: string, send: (u: Update) => void, tableScreen = false): () => void {
    let seat: Seat | null = null;
    let claim: Claim | null = null;
    if (token) {
      const i = this.#seatOf(token);
      claim = this.#seats.find((s) => s.claim?.token === token)?.claim ?? null;
      if (i < 0 && !claim) throw new UnknownToken();
      if (claim) claim.watchers++;
      else {
        seat = this.#seats[i];
        this.#dismiss(seat);
        seat.watchers++;
        seat.open = false;
      }
    }
    const w: Watcher = { tableScreen, seat, claim, send, gameNumber: this.#gameNumber, commitments: new Set(), reveals: new Set() };
    this.#watchers.add(w);
    this.#broadcast();
    return () => {
      if (!this.#watchers.delete(w)) return;
      if (w.claim && !--w.claim.watchers) {
        const asked = this.#seats.find((s) => s.claim === w.claim);
        if (asked) asked.claim = null;
      }
      if (w.seat) {
        w.seat.watchers--;
        w.seat.since = this.#now();
      }
      // Nobody is left to answer.
      for (const s of this.#seats) if (s.claim?.watchers && !this.#hasCompany(s)) this.#admit(s, s.claim);
      this.#broadcast();
    };
  }

  #broadcast(): void {
    this.#onChange();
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
      claim: w.claim ? this.#seats.findIndex((s) => s.claim === w.claim) : null,
      now: this.#now(),
      version: this.version,
      phase: this.phase,
      commitments: [],
      reveals: [],
      deadlines: [],
      outcome: store?.outcome ?? null,
      seats: this.seats(),
      tableScreens: [...this.#watchers].filter((x) => x.tableScreen).length,
      options: { ...(this.phase === 'playing' ? (store as Store<S>).options : this.#options) },
    };
    if (!store) return u;
    const scene = (prev: Json | undefined, next: Json): [Scene | undefined, Json] => {
      if (prev === undefined) return [{ snapshot: next }, next];
      const ops = diff(prev, next);
      return [ops.length ? { patch: ops } : undefined, next];
    };
    if (this.#shared.store !== store) this.#shared = { store, scene: this.game.globalScene(store.game), from: new Map() };
    const { scene: now, from } = this.#shared;
    if (w.global === undefined) [u.global, w.global] = scene(undefined, now);
    else {
      if (w.global !== now && !from.has(w.global)) from.set(w.global, scene(w.global, now)[0]);
      u.global = w.global === now ? undefined : from.get(w.global);
      w.global = now;
    }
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
    for (const [id, s] of [...Object.entries(store.secrets), ...Object.entries(store.parting)]) {
      if ((s.revealed || (seat !== null && s.shown.includes(seat))) && !w.reveals.has(id)) {
        if (!w.commitments.has(id)) {
          // Dropped before this watcher came: without the commitment, seen
          // earlier, it proves nothing. One made and dropped in the same step
          // brings its commitment along.
          if (s.born !== store.version) continue;
          w.commitments.add(id);
          u.commitments.push({ id, hash: s.hash });
        }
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
  let store = createStore(game, rec.seats, rec.seed, rec.seedSalt, rec.startedAt, rec.gameNumber, 1, { ...presets(game), ...rec.options });
  for (const e of rec.events) store = reduce(game, store, e);
  return store;
}
