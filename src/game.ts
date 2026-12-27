import type { Json } from './json.ts';
import type { Rng } from './rng.ts';

export interface Outcome {
  winners: number[];  // several can win together; nobody when all lost to the game
  draw: boolean;
}

// What a game's reducer may ask of the engine. Everything here is recorded in
// the store, so a game replays exactly from its seed and its event log.
export interface Context {
  readonly seats: number;
  readonly gameNumber: number; // 1 for the first game at this table, then counting up; use it to rotate who starts
  readonly options: Readonly<Record<string, string>>; // what was chosen, by the option's id
  readonly now: number;      // ms, the time of the event being reduced
  readonly rng: Rng;
  setDeadline(id: string, inMs: number): void;
  clearDeadline(id: string): void;
  deadline(id: string): number | null; // when it falls due, null when not set
  // Hold a value the players may not see yet; its hash goes out at once. An id
  // is good for one secret per game, also after forget().
  commit(id: string, value: Json): void;
  // Open a secret to one seat. That player's client can check it against the
  // commitment; everybody else learns nothing, not even that it happened.
  show(id: string, seat: number): void;
  // Open it to everybody.
  reveal(id: string): void;
  secret(id: string): Json;
  // Drop a secret that is finished with, opened or not. One that is opened and
  // dropped in the same step still reaches those it was opened to.
  forget(id: string): void;
  // Face-down cards. hide() commits each value under a new id and returns the
  // ids. Keep only the ids in the state and the scenes: a face then reaches a
  // page only through show() or reveal(), and a card nobody has looked at is
  // unknown to everybody at the table.
  hide(values: Json[]): string[];
  // Shuffles hidden cards and gives each a new id, so that somebody who has
  // seen one cannot follow it. The old ids are gone.
  shuffle(ids: string[]): string[];
}

// Something the players choose in the lobby, before a game. The first choice
// counts until somebody takes another, unless `preset` names one.
export interface Option {
  id: string;
  title: string;
  choices: { value: string; title: string; text?: string }[];
  preset?: string;
}

export interface ActInput {
  seat: number;
  action: string;
  args: Json;
}

// A game is a set of pure functions over its own state S. act() and expire()
// receive a private copy of the state and may mutate it or return a new one.
// Rejecting an action means throwing a GameError.
export interface Game<S = Json> {
  id: string;
  version: string;
  minSeats: number;
  maxSeats: number;
  // With options a full table waits in the lobby until somebody starts it.
  options?: Option[];
  // Normally the seed is opened when the game ends, so everybody can replay it
  // and check the host. That also opens every secret the game never opened. Set
  // this when those have to stay hidden, like a folded poker hand.
  keepSeed?: boolean;
  setup(ctx: Context): S;
  act(state: S, input: ActInput, ctx: Context): S;
  expire?(state: S, deadlineId: string, ctx: Context): S;
  globalScene(state: S): Json;
  localScene?(state: S, seat: number): Json;
  outcome(state: S): Outcome | null;
}

export class GameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GameError';
  }
}
