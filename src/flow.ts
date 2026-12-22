import { GameError } from './game.ts';
import type { Json } from './json.ts';

// An effect stack: cards that set off other cards, with questions to players
// on the way. A reducer cannot wait for an answer, so what is still to happen
// is data in the game's state: a stack of effects, and the questions that are
// open. Nothing here is a closure, so a table survives being saved, and a
// replay goes the same way.
//
//   state.flow = newFlow();
//   push(state.flow, { type: 'storm', strength: 2 });
//   run(state, state.flow, handlers, ctx);     // until done or somebody is asked
//   answer(state.flow, seat, id, picks); run(...)
export type Effect = { type: string } & { [key: string]: Json };

interface Frame {
  effect: Effect;
  step: number;           // how often its handler has run
  waiting: number[];      // questions it asked, in order
  answers: Json[][];      // picks, in the same order, once all are in
}

export interface Question {
  id: number;
  seat: number;
  kind: string;           // for the page: which question this is
  options: Json[];        // what can be picked; only this seat sees them
  min: number;            // how many to pick
  max: number;
  fallback: number[];     // picked for somebody who runs out of time
  then: string | null;    // see invite()
  about: Json;            // anything else the page needs, as private as the options
}

export interface Flow {
  stack: Frame[];         // the last one is on top
  questions: Question[];
  answered: { [id: string]: Json[] }; // kept back until all of a frame's are in
  serial: number;
}

export function newFlow(): Flow {
  return { stack: [], questions: [], answered: {}, serial: 1 };
}

export interface Ask {
  seat: number;
  kind: string;
  options: Json[];
  min?: number;           // default 1
  max?: number;           // default: min
  fallback?: number[];    // default: the first `min` options
  about?: Json;
}

// What a handler can do besides changing the state.
export interface Io<C> {
  readonly ctx: C;
  readonly step: number;       // 0 the first time, then 1, 2, ... after ask() or resume()
  readonly answers: Json[][];  // one list of picks per question of the last ask()
  // Put effects on top of the stack, the first to happen first. They run as
  // soon as this handler returns, before anything that was already waiting.
  first(...effects: Effect[]): void;
  // Ask players and come back to this effect when every one has answered. No
  // answer is visible before the last is in, so they can decide at once.
  ask(...questions: Ask[]): void;
  // Come back to this effect after the ones given to first() are done.
  resume(): void;
}

export type Handlers<S, C> = { [type: string]: (state: S, effect: Effect, io: Io<C>) => void };

const LIMIT = 10_000;

export function push(flow: Flow, ...effects: Effect[]): void {
  for (const effect of effects.toReversed()) flow.stack.push({ effect, step: 0, waiting: [], answers: [] });
}

function pose(flow: Flow, a: Ask, then: string | null): number {
  const min = a.min ?? 1;
  const max = a.max ?? min;
  if (a.options.length < min) throw new Error(`question ${a.kind}: ${a.options.length} options, ${min} to pick`);
  const fallback = a.fallback ?? Array.from({ length: min }, (_, i) => i);
  const q: Question = { id: flow.serial++, seat: a.seat, kind: a.kind, options: a.options, min, max, fallback, then, about: a.about ?? null };
  check(q, fallback);
  flow.questions.push(q);
  return q.id;
}

// A question that holds nothing up, like offering help: play goes on, and an
// effect of type `then` happens when it is answered. The effect carries
// { seat, picks, about }. withdraw() takes such a question back.
export function invite(flow: Flow, ask: Ask, then: string): number {
  return pose(flow, ask, then);
}

export function withdraw(flow: Flow, which: (q: Question) => boolean): void {
  flow.questions = flow.questions.filter((q) => !(q.then !== null && which(q)));
}

function check(q: Question, picks: unknown): asserts picks is number[] {
  if (!Array.isArray(picks) || picks.length < q.min || picks.length > q.max) {
    throw new GameError(q.min === q.max ? `pick ${q.min}` : `pick ${q.min} to ${q.max}`);
  }
  if (new Set(picks).size !== picks.length) throw new GameError('pick each option once');
  for (const p of picks) if (!Number.isInteger(p) || p < 0 || p >= q.options.length) throw new GameError('no such option');
}

// Takes a player's answer: the positions of the picked options.
export function answer(flow: Flow, seat: number, id: number, picks: unknown): void {
  const q = flow.questions.find((x) => x.id === id);
  if (!q || q.seat !== seat) throw new GameError('nobody asked you that, or it is settled');
  check(q, picks);
  flow.questions = flow.questions.filter((x) => x !== q);
  const picked = picks.map((p) => q.options[p]);
  if (q.then !== null) push(flow, { type: q.then, seat, picks: picked, about: q.about });
  else flow.answered[id] = picked;
}

// Answers for players who ran out of time.
export function giveUp(flow: Flow, which: (q: Question) => boolean = () => true): void {
  for (const q of flow.questions.filter((x) => x.then === null && which(x))) answer(flow, q.seat, q.id, q.fallback);
}

// Forget everything that was still to happen, for when the game is over.
export function clear(flow: Flow): void {
  flow.stack = [];
  flow.questions = [];
  flow.answered = {};
}

// Is somebody holding things up?
export function blocked(flow: Flow): boolean {
  return flow.questions.some((q) => q.then === null);
}

export function idle(flow: Flow): boolean {
  return flow.stack.length === 0;
}

// Works the stack down until it is empty (true) or has to wait for somebody
// (false).
export function run<S, C>(state: S, flow: Flow, handlers: Handlers<S, C>, ctx: C): boolean {
  for (let n = 0; ; n++) {
    if (n > LIMIT) throw new Error('the effects never end');
    // An answered invitation may have landed on top of a frame that waits.
    const frame = flow.stack.at(-1);
    if (!frame) return true;
    if (frame.waiting.length) {
      if (!frame.waiting.every((id) => String(id) in flow.answered)) return false;
      frame.answers = frame.waiting.map((id) => flow.answered[id]);
      for (const id of frame.waiting) delete flow.answered[id];
      frame.waiting = [];
    }
    const handler = handlers[frame.effect.type];
    if (!handler) throw new Error(`no handler for effect ${frame.effect.type}`);
    flow.stack.pop();
    const next: Effect[] = [];
    let asks: Ask[] = [];
    let resume = false;
    handler(state, frame.effect, {
      ctx,
      step: frame.step,
      answers: frame.answers,
      first: (...e) => void next.push(...e),
      ask: (...q) => {
        if (!q.length) throw new Error('ask() without a question');
        asks = asks.concat(q);
      },
      resume: () => void (resume = true),
    });
    if (asks.length && next.length) throw new Error(`${frame.effect.type}: ask() and first() in the same step`);
    if (asks.length || resume) {
      flow.stack.push({ effect: frame.effect, step: frame.step + 1, waiting: asks.map((a) => pose(flow, a, null)), answers: [] });
    }
    push(flow, ...next);
  }
}

// What the player in `seat` may see of the open questions, for localScene().
export function questionsFor(flow: Flow, seat: number): Json {
  return flow.questions
    .filter((q) => q.seat === seat)
    .map(({ id, kind, options, min, max, about, then }) => ({ id, kind, options, min, max, about, optional: then !== null }));
}

// Who is being waited for, for globalScene(). The questions stay private.
export function waitingFor(flow: Flow): number[] {
  return [...new Set(flow.questions.filter((q) => q.then === null).map((q) => q.seat))].sort((a, b) => a - b);
}
