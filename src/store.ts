import { createHash } from 'node:crypto';
import { commitmentHash } from './commit.ts';
import { type Context, type Game, GameError, type Outcome } from './game.ts';
import type { Json } from './json.ts';
import { Rng, type RngState, seedState } from './rng.ts';

export const SEED_ID = 'tapis.seed';

export interface Secret {
  value: Json;
  salt: string;
  hash: string;       // the commitment to it
  revealed: boolean;
  shown: number[];    // seats it was opened to
  born: number;       // the version that brought it
}

// The whole table state. Plain JSON, so it can be persisted and replayed.
export interface Store<S = Json> {
  version: number;
  finished: boolean;
  now: number;
  seats: number;
  gameNumber: number;
  options: Record<string, string>;
  game: S;
  rng: RngState;
  deadlines: Record<string, number>;
  secrets: Record<string, Secret>;
  retired: string[]; // ids of forgotten secrets
  // Forgotten by the last event. If one was opened in that same event, whoever
  // it was opened to still has to hear of it.
  parting: Record<string, Secret>;
  hidden: number;  // how many ids hide() has given out
  outcome: Outcome | null;
}

export type Event =
  | { type: 'act'; at: number; seat: number; action: string; args: Json }
  | { type: 'expire'; at: number; id: string };

// Salts for game commitments come from the seed, so they are unguessable
// while the seed is secret and checkable once it is revealed.
function derivedSalt(seedHex: string, id: string): string {
  return createHash('sha256').update('tapis-salt\0').update(seedHex).update('\0').update(id).digest('hex').slice(0, 32);
}

function newSecret(value: Json, salt: string, born: number): Secret {
  return { value, salt, hash: commitmentHash(salt, value), revealed: false, shown: [], born };
}

function makeContext(store: Store<unknown>, rng: Rng): Context {
  const seed = store.secrets[SEED_ID].value as string;
  const find = (id: string): Secret => {
    if (id === SEED_ID || !Object.hasOwn(store.secrets, id)) throw new Error(`no secret ${id}`);
    return store.secrets[id];
  };
  const drop = (id: string): void => {
    store.parting[id] = store.secrets[id];
    delete store.secrets[id];
    if (!id.startsWith('tapis.')) store.retired.push(id); // the engine never repeats its own
  };
  const hide = (values: Json[]): string[] =>
    values.map((value) => {
      const id = `tapis.card${++store.hidden}`;
      store.secrets[id] = newSecret(value, derivedSalt(seed, id), store.version);
      return id;
    });
  return {
    seats: store.seats,
    gameNumber: store.gameNumber,
    options: store.options,
    now: store.now,
    rng,
    setDeadline(id, inMs) {
      if (!(inMs >= 0)) throw new RangeError('deadline must not be in the past');
      store.deadlines[id] = store.now + inMs;
    },
    clearDeadline(id) {
      delete store.deadlines[id];
    },
    deadline: (id) => store.deadlines[id] ?? null,
    commit(id, value) {
      if (id.startsWith('tapis.')) throw new Error('the tapis. prefix is reserved');
      if (store.retired.includes(id)) throw new Error(`secret ${id} was used before`);
      if (id in store.secrets) throw new Error(`secret ${id} already committed`);
      store.secrets[id] = newSecret(value, derivedSalt(seed, id), store.version);
    },
    show(id, seat) {
      if (!Number.isInteger(seat) || seat < 0 || seat >= store.seats) throw new RangeError(`no seat ${seat}`);
      const { shown } = find(id);
      if (!shown.includes(seat)) shown.push(seat);
    },
    reveal(id) {
      find(id).revealed = true;
    },
    secret: (id) => find(id).value,
    forget(id) {
      find(id);
      drop(id);
    },
    hide,
    shuffle(ids) {
      if (new Set(ids).size !== ids.length) throw new Error('the same card twice');
      const values = ids.map((id) => find(id).value);
      ids.forEach(drop);
      return hide(rng.shuffle(values));
    },
  };
}

function settle<S>(game: Game<S>, store: Store<S>): Store<S> {
  const outcome = game.outcome(store.game);
  if (outcome) {
    store.finished = true;
    store.outcome = outcome;
    store.deadlines = {};
    if (!game.keepSeed) store.secrets[SEED_ID].revealed = true;
  }
  return store;
}

export function presets(game: Game<any>): Record<string, string> {
  return Object.fromEntries((game.options ?? []).map((o) => [o.id, o.preset ?? o.choices[0].value]));
}

export function createStore<S>(
  game: Game<S>,
  seats: number,
  seedHex: string,
  seedSalt: string,
  at: number,
  gameNumber = 1,
  version = 1,
  options: Record<string, string> = presets(game),
): Store<S> {
  if (seats < game.minSeats || seats > game.maxSeats) throw new RangeError(`${game.id} seats ${game.minSeats}-${game.maxSeats}`);
  const store: Store<unknown> = {
    version,
    finished: false,
    now: at,
    seats,
    gameNumber,
    options: { ...options },
    game: null,
    rng: seedState(seedHex),
    deadlines: {},
    secrets: { [SEED_ID]: newSecret(seedHex, seedSalt, version) },
    retired: [],
    parting: {},
    hidden: 0,
    outcome: null,
  };
  const rng = new Rng(store.rng);
  store.game = game.setup(makeContext(store, rng));
  store.rng = rng.state();
  return settle(game, store as Store<S>);
}

// The reducer. Returns a new store, never touches the old one, and throws
// GameError when the event is rejected.
export function reduce<S>(game: Game<S>, prev: Store<S>, event: Event): Store<S> {
  if (prev.finished) throw new GameError('game is over');
  const store = structuredClone(prev);
  store.now = Math.max(prev.now, event.at);
  store.parting = {};
  store.version = prev.version + 1;
  const rng = new Rng(store.rng);
  const ctx = makeContext(store as Store<unknown>, rng);
  if (event.type === 'act') {
    if (!Number.isInteger(event.seat) || event.seat < 0 || event.seat >= store.seats) throw new GameError('no such seat');
    store.game = game.act(store.game, { seat: event.seat, action: event.action, args: event.args }, ctx);
  } else {
    if (!(event.id in store.deadlines)) throw new GameError(`no deadline ${event.id}`);
    if (store.deadlines[event.id] > event.at) throw new GameError(`deadline ${event.id} not due`);
    delete store.deadlines[event.id];
    if (!game.expire) throw new GameError(`${game.id} has no expire handler`);
    store.game = game.expire(store.game, event.id, ctx);
  }
  store.rng = rng.state();
  return settle(game, store);
}

export function commitmentsOf(store: Store<unknown>): { id: string; hash: string }[] {
  return Object.entries(store.secrets).map(([id, s]) => ({ id, hash: s.hash }));
}
