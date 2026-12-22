import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flow, type Game, type Json, Table, ViewTracker } from '../src/index.ts';

type Log = { log: string[] };
const say = (text: string): flow.Effect => ({ type: 'say', text });

const handlers: flow.Handlers<Log, null> = {
  say: (s, e) => void s.log.push(e.text as string),
  both: (_s, e, io) => io.first(say(`${e.name}1`), say(`${e.name}2`)),
  around(s, _e, io) {
    s.log.push(`step ${io.step}`);
    if (io.step === 2) return;
    io.first({ type: 'both', name: `in${io.step}-` });
    io.resume();
  },
  vote(s, e, io) {
    if (io.step === 0) return io.ask(...(e.seats as number[]).map((seat) => ({ seat, kind: 'vote', options: ['yes', 'no'], fallback: [1] })));
    s.log.push(`votes ${io.answers.flat().join()}`);
    io.first(say('counted'));
  },
  help: (s, e) => void s.log.push(`seat ${e.seat} helps with ${e.picks}`),
  forever: (_s, _e, io) => io.first({ type: 'forever' }),
  confused: (_s, _e, io) => (io.ask({ seat: 0, kind: 'x', options: [1] }), io.first(say('no'))),
};

// Every run starts from JSON text: nothing may live outside the state.
function run(s: Log, f: flow.Flow): { s: Log; f: flow.Flow; done: boolean } {
  const copy = JSON.parse(JSON.stringify({ s, f })) as { s: Log; f: flow.Flow };
  return { ...copy, done: flow.run(copy.s, copy.f, handlers, null) };
}

test('effects nest: what a card sets off happens before what was already waiting', () => {
  const f = flow.newFlow();
  flow.push(f, { type: 'both', name: 'a' }, { type: 'around' }, say('end'));
  const r = run({ log: [] }, f);
  assert.equal(r.done, true);
  assert.deepEqual(r.s.log, ['a1', 'a2', 'step 0', 'in0-1', 'in0-2', 'step 1', 'in1-1', 'in1-2', 'step 2', 'end']);
});

test('players decide at once: nobody sees an answer before the last is in', () => {
  const start = flow.newFlow();
  flow.push(start, { type: 'vote', seats: [0, 1, 2] }, say('after'));
  let r = run({ log: [] }, start);
  assert.equal(r.done, false);
  assert.deepEqual(flow.waitingFor(r.f), [0, 1, 2]);
  assert.deepEqual(flow.questionsFor(r.f, 1), [{ id: 2, kind: 'vote', options: ['yes', 'no'], min: 1, max: 1, about: null, optional: false }]);
  flow.answer(r.f, 2, 3, [0]);
  r = run(r.s, r.f);
  assert.deepEqual(r.s.log, []);
  assert.deepEqual(flow.waitingFor(r.f), [0, 1]);
  assert.throws(() => flow.answer(r.f, 2, 3, [1]), /settled/, 'no second thoughts');
  assert.throws(() => flow.answer(r.f, 0, 2, [1]), /nobody asked/, "nor somebody else's question");
  for (const bad of [null, [], [2], [-1], [0.5], [0, 1], ['0'], 0]) assert.throws(() => flow.answer(r.f, 0, 1, bad), { name: 'GameError' });
  flow.answer(r.f, 0, 1, [1]);
  flow.giveUp(r.f);
  r = run(r.s, r.f);
  assert.equal(r.done, true);
  assert.deepEqual(r.s.log, ['votes no,no,yes', 'counted', 'after'], 'in the order asked, with the fallback for seat 1');
});

test('an invitation holds nothing up, cuts in when it is answered, and can be taken back', () => {
  const start = flow.newFlow();
  const id = flow.invite(start, { seat: 1, kind: 'help', options: ['rope', 'lamp'], min: 1 }, 'help');
  const other = flow.invite(start, { seat: 2, kind: 'help', options: ['oil'] }, 'help');
  flow.push(start, { type: 'vote', seats: [0] }, say('after'));
  let r = run({ log: [] }, start);
  assert.deepEqual(flow.waitingFor(r.f), [0], 'only the vote is waited for');
  flow.answer(r.f, 1, id, [1]);
  r = run(r.s, r.f);
  assert.equal(r.done, false);
  assert.deepEqual(r.s.log, ['seat 1 helps with lamp'], 'in the middle of the question to seat 0');
  flow.withdraw(r.f, (q) => q.kind === 'help');
  assert.throws(() => flow.answer(r.f, 2, other, [0]), /settled/);
  flow.withdraw(r.f, () => true);
  assert.deepEqual(flow.waitingFor(r.f), [0], 'withdraw() leaves real questions alone');
  flow.answer(r.f, 0, 3, [0]);
  r = run(r.s, r.f);
  assert.deepEqual(r.s.log.slice(1), ['votes yes', 'counted', 'after']);
});

test('mistakes in a game are errors, not a hung table', () => {
  const f = flow.newFlow();
  flow.push(f, { type: 'forever' });
  assert.throws(() => run({ log: [] }, f), /never end/);
  const g = flow.newFlow();
  flow.push(g, { type: 'nobody' });
  assert.throws(() => run({ log: [] }, g), /no handler for effect nobody/);
  const h = flow.newFlow();
  flow.push(h, { type: 'confused' });
  assert.throws(() => run({ log: [] }, h), /same step/);
  assert.throws(() => flow.invite(flow.newFlow(), { seat: 0, kind: 'x', options: [], min: 1 }, 'help'), /0 options/);
});

test('hidden cards: unknown to all until shown, and lost from sight after a shuffle', () => {
  const faces = ['ant', 'bee', 'cat', 'dog'];
  const game: Game<{ pile: string[] }> = {
    id: 'pile',
    version: '1',
    minSeats: 2,
    maxSeats: 2,
    setup: (ctx) => ({ pile: ctx.hide(faces) }),
    act(s, { seat, action, args }, ctx) {
      if (action === 'look') ctx.show(s.pile[args as number], seat);
      if (action === 'turn') ctx.reveal(s.pile[args as number]);
      if (action === 'shuffle') s.pile = ctx.shuffle(s.pile);
      return s;
    },
    globalScene: (s) => ({ pile: s.pile }),
    outcome: () => null,
  };
  const table = new Table(game, { seats: 2 });
  const [a, b] = [table.join('a').token, table.join('b').token];
  const views = [new ViewTracker(), new ViewTracker()];
  const wire: string[] = [];
  table.watch(a, (u) => void views[0].apply(u));
  table.watch(b, (u) => (wire.push(JSON.stringify(u)), void views[1].apply(u)));
  const pile = () => (views[0].view.global as { pile: string[] }).pile;
  const sees = (seat: number) => pile().map((id) => views[seat].view.revealed.get(id) ?? null) as Json[];
  assert.deepEqual(sees(0), [null, null, null, null]);
  table.act(a, 'look', 2);
  assert.deepEqual(sees(0), [null, null, 'cat', null]);
  assert.deepEqual(sees(1), [null, null, null, null]);
  assert.ok(!faces.some((f) => wire.join().includes(`"${f}"`)), 'no face has reached the other phone');
  table.act(b, 'turn', 0);
  assert.deepEqual(sees(0), ['ant', null, 'cat', null]);
  assert.deepEqual(sees(1), ['ant', null, null, null]);
  const before = pile();
  table.act(a, 'shuffle', null);
  assert.equal(new Set([...before, ...pile()]).size, 8, 'every id is new');
  assert.deepEqual(sees(0), [null, null, null, null], 'and nobody can follow a card');
  for (let i = 0; i < 4; i++) table.act(a, 'turn', i);
  assert.deepEqual([...sees(1)].sort(), faces);
});

test('a card opened and dropped in one step is still opened to everybody', () => {
  const game: Game<{ hand: string[] }> = {
    id: 'play',
    version: '1',
    minSeats: 1,
    maxSeats: 1,
    setup: (ctx) => ({ hand: ctx.hide(['ant', 'bee']) }),
    act(s, i, ctx) {
      if (i.action === 'flash') {
        const [fly] = ctx.hide(['fly']);
        ctx.reveal(fly);
        ctx.forget(fly);
        return s;
      }
      if (i.action === 'peek') {
        const [gnu] = ctx.hide(['gnu']);
        ctx.show(gnu, 0);
        s.hand = ctx.shuffle([gnu]);
        return s;
      }
      const id = s.hand.shift() as string;
      ctx.reveal(id);
      ctx.forget(id);
      return s;
    },
    globalScene: (s) => ({ hand: s.hand }),
    outcome: () => null,
  };
  const table = new Table(game, { seats: 1 });
  const token = table.join('a').token;
  const v = new ViewTracker();
  table.watch('', (u) => void v.apply(u));
  const [first] = (v.view.global as { hand: string[] }).hand;
  table.act(token, 'play', null);
  assert.equal(v.view.revealed.get(first), 'ant', 'and its value was checked against the commitment');
  assert.deepEqual(Object.keys(table.store?.secrets ?? {}).length, 2);
  table.act(token, 'play', null);
  // Made, opened and dropped in one step: the commitment comes along.
  assert.equal(table.act(token, 'flash', null).accepted, true);
  assert.equal([...v.view.revealed.values()].at(-1), 'fly');
  // Shown and shuffled away in one step: the player still saw it.
  const mine = new ViewTracker();
  table.watch(token, (u) => void mine.apply(u));
  table.act(token, 'peek', null);
  assert.equal([...mine.view.revealed.values()].at(-1), 'gnu');
  // Somebody who comes later never had the commitment, and is told nothing.
  const late = new ViewTracker();
  table.watch('', (u) => void late.apply(u));
  assert.equal(late.view.revealed.size, 0);
});
