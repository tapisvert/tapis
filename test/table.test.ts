import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LEAVE_ACTION, OPEN_ACTION, replay, START_ACTION, Table, type Update, ViewTracker } from '../src/index.ts';
import { counterEntropy, FakeClock, guess } from './fixtures.ts';

function setup(seats = 2) {
  const clock = new FakeClock();
  const t = new Table(guess, { id: 't', seats, clock, entropy: counterEntropy() });
  return { clock, t };
}

test('the game starts when the target seat count joins, not before', () => {
  const { t } = setup(3);
  t.join('a');
  t.join('b');
  assert.equal(t.phase, 'waiting');
  t.join('c');
  assert.equal(t.phase, 'playing');
  assert.throws(() => t.join('d'), /already started/);
});

test('tapis.start starts a table early once minSeats have joined', () => {
  const { t } = setup(3);
  const a = t.join('a');
  assert.equal(t.act(a.token, START_ACTION, null).accepted, false);
  t.join('b');
  assert.equal(t.act(a.token, START_ACTION, null).accepted, true);
  assert.equal(t.phase, 'playing');
  assert.equal(t.store?.seats, 2);
});

test('a seat token is the only way to act for a seat, and rejoining returns the seat', () => {
  const { t } = setup();
  const a = t.join('a');
  const b = t.join('b');
  assert.equal(t.act('', 'guess', 1).error, 'unknown seat token');
  assert.equal(t.act('f'.repeat(32), 'guess', 1).error, 'unknown seat token');
  assert.equal(t.act(b.token, 'guess', 1).error, 'not your turn');
  assert.deepEqual(t.join('', a.token), a);
  assert.throws(() => t.join('', 'nope'), /unknown seat token/);
});

test('rejected actions change nothing; stale expected_version is refused', () => {
  const { t } = setup();
  const a = t.join('a');
  t.join('b');
  const v = t.version;
  const before = structuredClone(t.store);
  assert.equal(t.act(a.token, 'guess', 500).accepted, false);
  assert.equal(t.act(a.token, 'scribble', null).error, 'scribble is never allowed');
  assert.deepEqual(t.store, before);
  assert.equal(t.act(a.token, 'note', 'x', v + 1).accepted, false);
  assert.equal(t.act(a.token, 'note', 'x', v).accepted, true);
  assert.equal(t.version, v + 1);
});

test('watchers get a snapshot then patches; locals are private; spectators get none', () => {
  const { t } = setup();
  const a = t.join('a');
  const b = t.join('b');
  const got: Record<string, Update[]> = { a: [], b: [], spec: [] };
  const views = { a: new ViewTracker(), b: new ViewTracker(), spec: new ViewTracker() };
  for (const [k, tok] of [['a', a.token], ['b', b.token], ['spec', '']] as const) {
    t.watch(tok, (u) => {
      got[k].push(u);
      views[k].apply(u);
    });
  }
  assert.ok(got.a[0].global && 'snapshot' in got.a[0].global);
  t.act(a.token, 'note', 'mine');
  const last = got.a.at(-1) as Update;
  assert.ok(last.local && 'patch' in last.local);
  assert.equal(last.global, undefined, 'global did not change, so no global scene is sent');
  assert.deepEqual(views.a.view.local, { notes: ['mine'] });
  assert.deepEqual(views.b.view.local, { notes: [] });
  assert.equal(views.spec.view.local, null);
  assert.ok(got.spec.every((u) => u.local === undefined));
  assert.deepEqual(views.spec.view.global, views.a.view.global);
});

test('a deadline in the store fires as an expire event and moves the turn', () => {
  const { clock, t } = setup();
  t.join('a');
  t.join('b');
  assert.equal((t.store?.game as any).turn, 0);
  clock.advance(999);
  assert.equal((t.store?.game as any).turn, 0);
  clock.advance(1);
  assert.equal((t.store?.game as any).turn, 1);
  clock.advance(1000);
  assert.equal((t.store?.game as any).turn, 0);
  assert.equal(t.record(), null, 'no record before the end: the seed is secret');
});

test('the secret is committed at start, revealed at the end, and the game replays', () => {
  const { clock, t } = setup();
  const a = t.join('a');
  const b = t.join('b');
  const view = new ViewTracker();
  t.watch('', (u) => view.apply(u));
  assert.ok(view.view.commitments.has('secret'));
  assert.ok(view.view.commitments.has('tapis.seed'));
  assert.equal(view.view.revealed.size, 0);
  // Binary search with both players; the opponent's turns are skipped by timeout.
  let lo = 0;
  let hi = 99;
  clock.advance(10);
  while (t.phase === 'playing') {
    const turn = (t.store?.game as any).turn as number;
    const n = Math.floor((lo + hi) / 2);
    const r = t.act(turn === 0 ? a.token : b.token, 'guess', n);
    assert.ok(r.accepted, r.error);
    const hint = (t.store?.game as any).guesses.at(-1).hint;
    if (hint === 'higher') lo = n + 1;
    if (hint === 'lower') hi = n - 1;
    clock.advance(1500);
  }
  assert.equal(view.view.phase, 'finished');
  assert.ok(view.view.revealed.has('secret'));
  assert.ok(view.view.revealed.has('tapis.seed'));
  const rec = t.record();
  assert.ok(rec && rec.events.some((e) => e.type === 'expire'), 'the log carries expire events');
  assert.deepEqual(replay(guess, rec), t.store);
  // A server that lies about the log is caught by the replay.
  const forged = structuredClone(rec);
  const g = forged.events.find((e) => e.type === 'act' && e.action === 'guess');
  if (g && g.type === 'act') g.seat = 1 - g.seat;
  assert.throws(() => replay(guess, forged), /not your turn/);
});

test('a forged reveal fails the client-side check', () => {
  const v = new ViewTracker();
  const base = { version: 1, phase: 'playing' as const, deadlines: [], outcome: null, seats: [], gameNumber: 1, seat: null, now: 0 };
  v.apply({ ...base, commitments: [{ id: 's', hash: '00'.repeat(32) }], reveals: [] });
  assert.throws(() => v.apply({ ...base, commitments: [], reveals: [{ id: 's', salt: '00', value: 1 }] }), /does not match/);
});

function seated(names: string[], seats = 3) {
  const clock = new FakeClock();
  const table = new Table(guess, { id: 't', seats, clock, entropy: counterEntropy() });
  const tokens = names.map((n) => table.join(n).token);
  return { clock, table, tokens };
}

const secret = (t: Table<any>) => t.store?.secrets.secret.value as number;

test('a second game keeps the seats, counts on, and replays on its own', () => {
  const { table, tokens } = seated(['a', 'b'], 2);
  const seen: Update[] = [];
  const tracker = new ViewTracker();
  table.watch(tokens[1], (u) => {
    seen.push(structuredClone(u));
    tracker.apply(u);
  });
  assert.equal(table.act(tokens[0], 'guess', secret(table)).accepted, true);
  assert.equal(table.phase, 'finished');
  const first = table.record();
  const before = table.version;
  assert.equal(table.act(tokens[1], START_ACTION, null).accepted, true);
  assert.equal(table.phase, 'playing');
  assert.ok(table.version > before, 'versions never repeat');
  const u = seen.at(-1) as Update;
  assert.equal(u.gameNumber, 2);
  assert.ok('snapshot' in (u.global as object), 'scenes restart from a snapshot');
  assert.equal(tracker.view.revealed.size, 0, 'reveals of the first game do not carry over');
  table.act(tokens[0], 'guess', secret(table));
  const second = table.record();
  assert.notEqual(first?.seed, second?.seed);
  assert.equal(second?.events.length, 1);
  assert.deepEqual(replay(guess, second as never).game, table.store?.game);
});

test('leaving: seats close up in the lobby, and at the next start after a game', () => {
  const { table, tokens } = seated(['a', 'b']);
  const seats: (number | null)[] = [];
  table.watch(tokens[1], (u) => seats.push(u.seat));
  assert.equal(table.act(tokens[0], LEAVE_ACTION, null).accepted, true);
  assert.deepEqual(seats, [1, 0]);
  assert.equal(table.act(tokens[0], LEAVE_ACTION, null).accepted, false, 'a token dies with its seat');
  const c = table.join('c').token;
  assert.equal(table.act(c, START_ACTION, null).accepted, true);
  assert.match(table.act(c, LEAVE_ACTION, null).error as string, /still running/);
  table.act(tokens[1], 'guess', secret(table));
  assert.equal(table.act(tokens[1], LEAVE_ACTION, null).accepted, true);
  assert.deepEqual(table.seats().map((s) => [s.name, s.left]), [['b', true], ['c', false]], 'the winner is still named');
  assert.equal(seats.at(-1), null, 'who leaves goes on watching');
  assert.match(table.act(c, START_ACTION, null).error as string, /not enough/);
  table.join('d');
  assert.equal(table.act(c, START_ACTION, null).accepted, true);
  assert.deepEqual(table.seats().map((s) => s.name), ['c', 'd']);
});

test('an absent player can be replaced mid-game, and only an absent one', () => {
  const { table, tokens } = seated(['a', 'b'], 2);
  const stop = table.watch(tokens[0], () => {});
  assert.match(table.act(tokens[1], OPEN_ACTION, 0).error as string, /still connected/);
  assert.throws(() => table.join('c'), /already started/);
  stop();
  assert.equal(table.act(tokens[1], OPEN_ACTION, 7).accepted, false);
  assert.equal(table.act(tokens[1], OPEN_ACTION, 0).accepted, true);
  // Coming back closes the seat again.
  table.watch(tokens[0], () => {})();
  assert.throws(() => table.join('c'), /already started/);
  table.act(tokens[0], 'note', 'mine');
  table.act(tokens[1], OPEN_ACTION, 0);
  const c = table.join('c');
  assert.equal(c.seat, 0);
  const views: Update[] = [];
  table.watch(c.token, (u) => views.push(u));
  assert.deepEqual(views[0].local, { snapshot: { notes: ['mine'] } }, 'the seat comes with its hand');
  assert.throws(() => table.join('', tokens[0]), /unknown seat token/);
});

test('a deadline further away than a timer can hold does not fire early', () => {
  const clock = new FakeClock();
  const longest: number[] = [];
  const setTimer = clock.setTimer.bind(clock);
  clock.setTimer = (fn, ms) => (longest.push(ms), setTimer(fn, ms));
  const month = 30 * 24 * 3600 * 1000;
  const slow: typeof guess = { ...guess, setup: (ctx) => ((s) => (ctx.setDeadline('turn', month), s))(guess.setup(ctx)) };
  const table = new Table(slow, { id: 't', seats: 2, clock, entropy: counterEntropy() });
  table.join('a');
  table.join('b');
  clock.advance(month - 1000);
  assert.equal((table.store?.game as any).turn, 0);
  clock.advance(1000);
  assert.equal((table.store?.game as any).turn, 1);
  assert.ok(Math.max(...longest) <= 0x7fffffff);
});
