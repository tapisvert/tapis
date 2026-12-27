import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIT_ACTION, CLEAR_ACTION, CLEAR_AFTER_MS, LEAVE_ACTION, OPEN_ACTION, replay, START_ACTION, Table, type Update, ViewTracker } from '../src/index.ts';
import { UnknownToken } from '../src/table.ts';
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
  const base = { version: 1, phase: 'playing' as const, deadlines: [], outcome: null, seats: [], gameNumber: 1, seat: null, claim: null, tableScreens: 0, options: {}, now: 0 };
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

test('a seat whose token is lost: taken back at once by somebody alone, with a yes when others are there', () => {
  const { t: table } = setup(3);
  const [a, b] = [table.join('Ann').token, table.join('Bob').token];
  const watch = (token: string) => {
    const seen: Update[] = [];
    return { stop: table.watch(token, (u) => void seen.push(u)), last: () => seen.at(-1) as Update };
  };
  table.act(a, START_ACTION, null);
  const ann = watch(a);
  assert.throws(() => table.claim(0), /still connected/);
  assert.throws(() => table.claim(7), /no such seat/);
  ann.stop();
  // Nobody else is there to ask.
  const alone = table.claim(0);
  assert.equal(alone.waiting, false);
  assert.throws(() => table.watch(a, () => {}), UnknownToken);
  const ann2 = watch(alone.token);
  assert.equal(ann2.last().seat, 0);
  assert.equal(ann2.last().seats[0].moved, true);
  // Bob comes back while Ann is at the table: he sees no hand before her yes.
  const asked = table.claim(1);
  assert.equal(asked.waiting, true);
  const bob = watch(asked.token);
  assert.equal(ann2.last().seats[1].asked, true);
  assert.deepEqual([bob.last().seat, bob.last().local], [null, undefined]);
  assert.match(table.act(asked.token, 'guess', 1).error as string, /unknown seat token/);
  assert.throws(() => table.claim(1), /already asking/);
  assert.equal(table.act(alone.token, ADMIT_ACTION, { seat: 1, yes: true }).accepted, true);
  assert.equal(bob.last().seat, 1);
  assert.ok(bob.last().local);
  assert.equal(table.seats()[1].connected, true);
  assert.throws(() => table.watch(b, () => {}), UnknownToken);
  // A no, a claim given up, and a seat whose own phone turns up again.
  bob.stop();
  const no = watch(table.claim(1).token);
  table.act(alone.token, ADMIT_ACTION, { seat: 1, yes: false });
  assert.deepEqual([no.last().seat, no.last().seats[1].asked], [null, false]);
  assert.match(table.act(alone.token, ADMIT_ACTION, { seat: 1, yes: true }).error as string, /nobody is asking/);
  watch(table.claim(1).token).stop();
  assert.equal(table.seats()[1].asked, false);
  const late = table.claim(1);
  const thief = watch(late.token);
  watch(asked.token);
  assert.equal(thief.last().seats[1].asked, false);
  assert.throws(() => table.watch(late.token, () => {}), UnknownToken);
});

test('claims: who may answer, and what becomes of one when people come and go', () => {
  const table = new Table({ ...guess, maxSeats: 4 }, { seats: 4, clock: new FakeClock(), entropy: counterEntropy() });
  const [ann, bob] = ['Ann', 'Bob'].map((n) => table.join(n, '', `join ${n}`).token);
  const last = new Map<string, Update>();
  const watch = (token: string) => table.watch(token, (u) => void last.set(token, u));
  // In the lobby seats close up, and the claim goes along.
  const cy = table.join('Cy').token;
  const stop = watch(cy);
  watch(table.claim(1).token);
  const asked = [...last.keys()].at(-1) as string;
  assert.equal(last.get(asked)?.claim, 1);
  table.act(ann, LEAVE_ACTION, null);
  assert.equal(last.get(asked)?.claim, 0);
  assert.match(table.act(cy, ADMIT_ACTION, { seat: 0, name: 'Ann', yes: true }).error as string, /nobody is asking/);
  // The owner plays on without watching: the claim is void.
  table.act(bob, START_ACTION, null);
  assert.deepEqual([last.get(asked)?.claim, last.get(asked)?.seat], [null, null]);
  // The last one who could answer goes away: nobody is left to ask.
  const again = table.claim(0);
  assert.equal(again.waiting, true);
  watch(again.token);
  stop();
  assert.equal(last.get(again.token)?.seat, 0);
  // The join call of the old device does not fetch the new token.
  assert.throws(() => table.join('', '', 'join Bob'), /already started/);
  // Whoever sits down after the game has no say about its seats.
  const store = table.store as unknown as { secrets: { secret: { value: number } }; game: { turn: number } };
  const turn = store.game.turn;
  assert.ok(table.act([again.token, cy][turn], 'guess', store.secrets.secret.value).accepted);
  assert.equal(table.phase, 'finished');
  watch(cy);
  const eve = table.join('Eve').token;
  const seat = table.seats().findIndex((s) => s.name === 'Bob');
  assert.equal(table.seats()[seat].connected, true);
  table.act(again.token, LEAVE_ACTION, null);
  assert.match(table.act(eve, ADMIT_ACTION, { seat, yes: true }).error as string, /no part in this game/);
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

test('repeating a join with the same request id returns the same seat', () => {
  const { table } = seated([], 2);
  const a = table.join('a', '', 'r1');
  assert.deepEqual(table.join('a', '', 'r1'), a);
  const b = table.join('b', '', 'r2');
  assert.equal(b.seat, 1);
  assert.equal(table.phase, 'playing');
  assert.deepEqual(table.join('b', '', 'r2'), b, 'also when that join started the game');
});

test('a table is cleared only once everybody else has been gone for a while', () => {
  const { clock, table, tokens } = seated(['a', 'b'], 2);
  const stop = [table.watch(tokens[0], () => {}), table.watch(tokens[1], () => {})];
  const views: Update[] = [];
  table.watch('', (u) => views.push(u));
  assert.match(table.act('', CLEAR_ACTION, null).error as string, /a is still connected/);
  assert.match(table.act('bogus', CLEAR_ACTION, null).error as string, /unknown seat token/);
  stop[0]();
  clock.advance(CLEAR_AFTER_MS - 1);
  assert.match(table.act(tokens[1], CLEAR_ACTION, null).error as string, /a moment ago/);
  clock.advance(1);
  const version = table.version;
  assert.equal(table.act(tokens[1], CLEAR_ACTION, null).accepted, true, 'the player who stayed may clear it');
  assert.equal(table.phase, 'waiting');
  assert.deepEqual(table.seats().map((s) => s.name), ['b']);
  assert.throws(() => table.join('', tokens[0]), /unknown seat token/);
  assert.equal(views.at(-1)?.phase, 'waiting');
  table.join('c');
  assert.equal(table.phase, 'playing');
  assert.ok(table.version > version);
  assert.ok('snapshot' in (views.at(-1)?.global as object));
  stop[1]();
  clock.advance(CLEAR_AFTER_MS);
  assert.equal(table.act('', CLEAR_ACTION, null).accepted, true, 'and so may a newcomer once nobody is left');
  assert.deepEqual(table.seats(), []);
  const at = clock.t;
  clock.advance(5000);
  assert.equal(clock.t, at + 5000, 'the old game stopped its clock');
});

test('an absent player can be dropped between games', () => {
  const { table, tokens } = seated(['a', 'b']);
  const stop = table.watch(tokens[0], () => {});
  assert.match(table.act(tokens[1], OPEN_ACTION, 0).error as string, /still connected/);
  stop();
  assert.equal(table.act(tokens[1], OPEN_ACTION, 0).accepted, true);
  assert.deepEqual(table.seats().map((s) => s.name), ['b']);
});

test('a game that fails to start leaves the finished one and its seats alone', (t) => {
  t.mock.method(console, 'error', () => {});
  let broken = false;
  const flaky: typeof guess = {
    ...guess,
    setup(ctx) {
      if (broken) throw new Error('bug');
      return guess.setup(ctx);
    },
    localScene: (s, seat) => ({ seat, notes: s.notes[seat] }),
  };
  const table = new Table(flaky, { id: 't', seats: 3, clock: new FakeClock(), entropy: counterEntropy() });
  const [a, b] = ['a', 'b', 'c'].map((n) => table.join(n).token);
  const seen: Update[] = [];
  table.watch(b, (u) => seen.push(u));
  table.act(a, 'guess', secret(table));
  table.act(a, LEAVE_ACTION, null);
  broken = true;
  assert.match(table.act(b, START_ACTION, null).error as string, /failed to start/);
  assert.equal(seen.at(-1)?.seat, 1);
  assert.equal(seen.at(-1)?.local, undefined, 'nobody is shown another hand');
  broken = false;
  assert.equal(table.act(b, START_ACTION, null).accepted, true);
  assert.equal(seen.at(-1)?.seat, 0);
});

test('a secret shown to one seat reaches that seat only, and checks against its commitment', (t) => {
  const { table, tokens } = seated(['a', 'b'], 2);
  const [a, b, spectator] = [new ViewTracker(), new ViewTracker(), new ViewTracker()];
  table.watch(tokens[0], (u) => a.apply(u));
  table.watch(tokens[1], (u) => b.apply(u));
  table.watch('', (u) => spectator.apply(u));
  assert.equal(table.act(tokens[1], 'peek', null).accepted, true);
  assert.equal(b.view.revealed.get('secret'), secret(table));
  assert.equal(a.view.revealed.size, 0);
  assert.equal(spectator.view.revealed.size, 0);
  // A second device of the same player gets it too.
  const late = new ViewTracker();
  table.watch(tokens[1], (u) => late.apply(u));
  assert.equal(late.view.revealed.get('secret'), secret(table));
  table.act(tokens[0], 'forget', null);
  assert.equal(table.store?.secrets.secret, undefined);
  t.mock.method(console, 'error', () => {});
  const again = seated(['a', 'b'], 2);
  assert.match(again.table.act(again.tokens[0], 'forget', 5).error as string, /used before/, 'watchers would go on trusting the old hash');
});

test('keepSeed: the seed and unopened secrets stay closed after the game', () => {
  const quiet: typeof guess = { ...guess, keepSeed: true, act: (s, i, ctx) => (i.action === 'win' ? { ...s, winner: i.seat } : guess.act(s, i, ctx)) };
  const table = new Table(quiet, { id: 't', seats: 2, clock: new FakeClock(), entropy: counterEntropy() });
  const token = table.join('a').token;
  table.join('b');
  const v = new ViewTracker();
  table.watch(token, (u) => v.apply(u));
  table.act(token, 'win', null);
  assert.equal(v.view.phase, 'finished');
  assert.deepEqual([...v.view.commitments.keys()].sort(), ['secret', 'tapis.seed']);
  assert.equal(v.view.revealed.size, 0);
});

test('a saved table goes on after a restart: same seats, same secrets, same time left', () => {
  const { clock, table, tokens } = seated(['a', 'b'], 2);
  table.act(tokens[0], 'note', 'mine');
  table.act(tokens[1], 'peek', null);
  clock.advance(400);
  const file = JSON.stringify(table.save());
  const number = secret(table);
  table.close();
  // The host is down for an hour. The turn had 600 ms left, and still has.
  clock.advance(3_600_000);
  let changes = 0;
  const again = Table.restore(guess, JSON.parse(file), { clock, onChange: () => changes++ });
  assert.equal(again.phase, 'playing');
  const a = new ViewTracker();
  const b = new ViewTracker();
  again.watch(tokens[0], (u) => void a.apply(u));
  again.watch(tokens[1], (u) => void b.apply(u));
  assert.deepEqual(a.view.local, { notes: ['mine'] });
  assert.equal(b.view.revealed.get('secret'), number);
  assert.equal(a.view.deadlines[0].at - a.view.now, 600);
  clock.advance(599);
  assert.equal((again.store?.game as { turn: number }).turn, 0);
  clock.advance(1);
  assert.equal((again.store?.game as { turn: number }).turn, 1);
  const before = changes;
  assert.equal(again.act(tokens[1], 'guess', number).accepted, true);
  assert.ok(changes > before);
  // The record runs across the interruption.
  const record = again.record();
  assert.deepEqual(record?.events.map((e) => e.type), ['act', 'act', 'expire', 'act']);
  assert.deepEqual(replay(guess, record as never).game, again.store?.game);
  assert.throws(() => Table.restore({ ...guess, version: '2' }, JSON.parse(file)), /version 1, this is guess version 2/);
});

test('everybody is told whether a screen for all of them is there, and it has no rights', () => {
  const { table, tokens } = seated(['Ann'], 2);
  const seen: number[] = [];
  table.watch(tokens[0], (u) => seen.push(u.tableScreens));
  const leave = table.watch('', () => {}, true);
  table.watch('', () => {});
  leave();
  assert.deepEqual(seen, [0, 1, 1, 0]);
});

const levels: typeof guess = {
  ...guess,
  options: [{ id: 'level', title: 'How hard', choices: [{ value: 'easy', title: 'Easy' }, { value: 'hard', title: 'Hard' }] }],
  setup(ctx) {
    const s = guess.setup(ctx);
    s.notes[0].push(ctx.options.level);
    return s;
  },
};

test('back to the lobby: seats stay, the next game takes what was chosen there, and its record knows it', () => {
  let i = 0;
  const table = new Table(levels, { id: 't', seats: 3, clock: new FakeClock(), entropy: (n) => (i++).toString(16).padStart(n * 2, '0') });
  const [a, b] = ['Ann', 'Bob'].map((n) => table.join(n).token);
  const seen = new ViewTracker();
  table.watch(a, (u) => seen.apply(u));
  const ok = (r: { accepted: boolean; error?: string }) => assert.ok(r.accepted, r.error);
  const no = (r: { accepted: boolean; error?: string }, why: RegExp) => assert.match((assert.equal(r.accepted, false), r.error as string), why);
  assert.deepEqual(seen.view.options, { level: 'easy' });
  no(table.act('', 'tapis.option', { id: 'level', value: 'hard' }), /unknown seat/);
  no(table.act(b, 'tapis.option', { id: 'level', value: 'impossible' }), /no such option/);
  no(table.act(b, 'tapis.option', { id: '__proto__', value: 'x' }), /no such option/);
  ok(table.act(a, 'tapis.start', { phase: 'waiting', options: { level: 'easy' } }));
  no(table.act(b, 'tapis.lobby', null), /still running/);
  no(table.act(b, 'tapis.option', { id: 'level', value: 'hard' }), /still running/);
  ok(table.act(a, 'guess', secret(table)));
  const first = table.record();
  assert.deepEqual(first?.options, { level: 'easy' });

  // Bob walks away after the game, Cat has sat down, and Ann goes back.
  ok(table.act(b, 'tapis.leave', null));
  const c = table.join('Cat').token;
  no(table.act('', 'tapis.lobby', null), /unknown seat/);
  ok(table.act(a, 'tapis.lobby', null));
  ok(table.act(c, 'tapis.lobby', null)); // both tapped it
  assert.equal(table.phase, 'waiting');
  assert.deepEqual(table.seats().map((s) => s.name), ['Ann', 'Cat']);
  no(table.act(c, 'tapis.start', { phase: 'finished' }), /stale/); // "Play again" from the old page
  ok(table.act(c, 'tapis.option', { id: 'level', value: 'hard' }));
  assert.deepEqual(seen.view.options, { level: 'hard' });
  no(table.act(a, 'tapis.start', { phase: 'waiting', options: { level: 'easy' } }), /stale/);
  const version = table.version;
  // A table that is full waits all the same, since there is something to choose.
  table.join('Dan');
  assert.equal(table.phase, 'waiting');
  ok(table.act(a, 'tapis.start', { phase: 'waiting', options: { level: 'hard' } }));
  assert.ok(table.version > version);
  assert.equal(seen.view.gameNumber, 2);
  assert.deepEqual((seen.view.local as { notes: string[] }).notes, ['hard']);

  // What was chosen survives a restart of the host, and a replay.
  const again = Table.restore(levels, JSON.parse(JSON.stringify(table.save())), { clock: new FakeClock() });
  ok(again.act(a, 'guess', secret(again)));
  const rec = again.record();
  assert.deepEqual(rec?.options, { level: 'hard' });
  assert.deepEqual((replay(levels, rec as never).game as { notes: string[][] }).notes[0], ['hard']);
  assert.deepEqual((replay(levels, first as never).game as { notes: string[][] }).notes[0], ['easy']);
});

test('a page that is behind means a person, and never removes or becomes whoever has that number now', () => {
  const { table, tokens } = seated(['Ann', 'Bob', 'Cat']);
  const [a, b] = tokens;
  const no = (r: { accepted: boolean; error?: string }) => assert.match(r.error ?? 'it went through', /^stale/);
  assert.ok(table.act(a, 'guess', secret(table)).accepted);
  assert.ok(table.act(a, 'tapis.leave', null).accepted);
  assert.ok(table.act(b, 'tapis.lobby', null).accepted);
  const names = () => table.seats().map((s) => s.name);
  assert.deepEqual(names(), ['Bob', 'Cat']);
  no(table.act(b, 'tapis.open', { seat: 1, name: 'Bob', phase: 'finished' }));
  no(table.act(b, 'tapis.open', { seat: 1, name: 'Cat', phase: 'playing' }));
  assert.throws(() => table.claim(1, 'Bob'), /seats have changed/);
  assert.deepEqual(names(), ['Bob', 'Cat']);
  assert.ok(table.act(b, 'tapis.open', { seat: 1, name: 'Cat', phase: 'waiting' }).accepted);
  assert.deepEqual(names(), ['Bob']);
});
