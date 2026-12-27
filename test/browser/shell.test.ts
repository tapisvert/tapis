import assert from 'node:assert/strict';
import { connect, createServer, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { type Browser, chromium, type Page } from 'playwright';
import { Host, lanAddresses, Table } from '../../src/index.ts';
import { guess } from '../fixtures.ts';

// Slower turns than the unit tests use: a browser needs time to act.
const game: typeof guess = {
  ...guess,
  setup(ctx) {
    const s = guess.setup(ctx);
    ctx.setDeadline('turn', 60_000);
    return s;
  },
  act(s, input, ctx) {
    const next = guess.act(s, input, ctx);
    if (next.winner === null) ctx.setDeadline('turn', 60_000);
    return next;
  },
};

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser.close());

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

async function setup(seats: number, rules = game) {
  const host = new Host();
  const table = new Table(rules, { id: 'guess', seats });
  host.add(table, { title: 'Guess', module: new URL('./guess-web.ts', import.meta.url) });
  const port = await host.listenWeb(0, '127.0.0.1');
  const errors: string[] = [];
  const phone = async (at = port): Promise<Page> => {
    const page = await (await browser.newContext(PHONE)).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${at}/`);
    return page;
  };
  const join = async (page: Page, name: string) => {
    await page.fill('input[name=name]', name);
    await page.tap('.join button');
    await page.waitForSelector('.join', { state: 'detached' });
  };
  const close = async () => {
    for (const c of browser.contexts()) await c.close();
    await host.close();
    assert.deepEqual(errors, []);
  };
  return { host, table, port, phone, join, close };
}

// Forwards TCP until told to go silent: no data, no close, which is what a
// phone's socket looks like to the host after the screen locks.
async function flakyProxy(to: number) {
  const pairs: [Socket, Socket][] = [];
  let silent = false;
  const server = createServer((a) => {
    const b = connect(to, '127.0.0.1');
    pairs.push([a, b]);
    for (const [x, y] of [[a, b], [b, a]]) {
      x.on('data', (d) => silent || y.write(d));
      x.on('close', () => silent || y.destroy());
      x.on('error', () => {});
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    silence: () => (silent = true),
    restore: () => (silent = false),
    cut: () => pairs.splice(0).forEach((p) => p.forEach((s) => s.destroy())),
    close: () => {
      for (const p of pairs) for (const s of p) s.destroy();
      server.close();
    },
  };
}

const secret = (table: Table<any>) => table.store?.secrets.secret.value as number;

test('three players join, start early, one wins, and they play again', async () => {
  const t = await setup(3);
  try {
    const a = await t.phone();
    const b = await t.phone();
    await t.join(a, 'Ann');
    assert.equal(await a.locator('.start').isVisible(), false, 'one player cannot start a two-player game');
    await t.join(b, '<b>Bob</b>');
    assert.equal(await a.locator('.seat .name').nth(1).textContent(), '<b>Bob</b>', 'a name is text, not markup');
    await a.tap('.start');
    await b.waitForSelector('.guess');
    await a.waitForSelector('.guess');
    assert.match(await a.title(), /^Your turn/);
    assert.equal(await b.title(), 'Guess');
    await b.fill('.guess input', '5');
    await b.tap('.guess button');
    assert.match((await b.locator('.toast').textContent()) ?? '', /not your turn/);
    await a.fill('.guess input', String(secret(t.table)));
    await a.tap('.guess button');
    await b.waitForSelector('text=Ann wins');
    await a.waitForSelector('text=You win!');
    // Bob leaves, Cat takes a place, and the seats close up.
    await b.tap('text=Menu');
    await b.tap('text=Leave the table');
    await b.waitForSelector('text=Join the next game');
    await a.waitForSelector('text=Waiting for players');
    const c = await t.phone();
    await c.tap('text=Join the next game');
    await t.join(c, 'Cat');
    await a.tap('text=Play again');
    await c.waitForSelector('.log:empty', { state: 'attached' });
    assert.equal(t.table.record(), null);
    assert.deepEqual(t.table.seats().map((s) => s.name), ['Ann', 'Cat']);
    assert.equal(await c.locator('.seat .note').last().textContent(), 'you');
  } finally {
    await t.close();
  }
});

test('a phone that goes silent shows as away and comes back to its seat', async () => {
  const t = await setup(2);
  const proxy = await flakyProxy(t.port);
  try {
    const a = await t.phone(proxy.port);
    const b = await t.phone();
    await t.join(a, 'Ann');
    await t.join(b, 'Bob');
    await a.waitForSelector('.guess');
    proxy.silence();
    await b.waitForSelector('.seat.away', { timeout: 15_000 });
    await a.waitForSelector('text=Connection lost', { timeout: 15_000 });
    proxy.restore();
    await a.waitForSelector('text=Connection lost', { state: 'hidden', timeout: 15_000 });
    await b.waitForSelector('.seat.away', { state: 'detached', timeout: 15_000 });
    await a.fill('.guess input', '0');
    await a.tap('.guess button');
    await b.waitForSelector('.log li');
  } finally {
    proxy.close();
    await t.close();
  }
});

test('a reload keeps the seat, a moved seat works elsewhere, and a lost one can be taken over', async () => {
  const t = await setup(2);
  try {
    const a = await t.phone();
    const b = await t.phone();
    await t.join(a, 'Ann');
    await t.join(b, 'Bob');
    await a.waitForSelector('.guess');
    await a.reload();
    await a.waitForSelector('.guess');
    await a.tap('text=Menu');
    await a.tap('text=Move my seat');
    const src = (await a.locator('dialog img').getAttribute('src')) as string;
    const link = new URL(src, 'http://x').searchParams.get('text') as string;
    await a.context().close();
    const a2 = await (await browser.newContext(PHONE)).newPage();
    await a2.goto(link);
    await a2.waitForSelector('.guess');
    assert.ok(!a2.url().includes('seat='), 'the token does not stay in the address bar');
    await a2.context().close();

    b.on('dialog', (d) => void d.accept());
    await b.tap('text=Replace');
    const c = await t.phone();
    await c.tap('text=Take it');
    await t.join(c, 'Cat');
    await c.waitForSelector('.guess');
    await c.fill('.guess input', '0');
    await c.tap('.guess button');
    await b.waitForSelector('.log li');
    assert.deepEqual(t.table.seats().map((s) => s.name), ['Cat', 'Bob']);
    // Ann's phone turns up again: her token is dead, so she watches.
    const a3 = await (await browser.newContext(PHONE)).newPage();
    await a3.goto(link);
    await a3.waitForSelector('.log li');
    assert.equal(await a3.locator('.guess').isVisible(), false);
  } finally {
    await t.close();
  }
});

test('the host is at another address now: the page offers it, and a page that knows nothing takes its seat back', async () => {
  const t = await setup(2);
  const proxy = await flakyProxy(t.port);
  try {
    const a = await t.phone(proxy.port);
    const b = await t.phone();
    await t.join(a, 'Ann');
    await t.join(b, 'Bob');
    await a.waitForSelector('.guess');
    // Same browser, other address: nothing is stored for it, so it is a stranger.
    const a2 = await a.context().newPage();
    await a2.goto(`http://localhost:${t.port}/`);
    await a2.waitForSelector('text=You are watching');
    proxy.close();
    await a2.tap('text=I am Ann');
    await a2.waitForSelector('text=let you in as Ann');
    assert.equal(await a2.locator('.guess').isVisible(), false);
    await b.tap('text=No >> nth=-1');
    await a2.waitForSelector('text=/Not this time/');
    await a2.tap('text=I am Ann');
    await b.waitForSelector('text=Somebody says they are Ann');
    await b.tap('text=Let them in');
    await a2.waitForSelector('.guess');
    await b.waitForSelector('text=Ann is back, on another device');
    await a2.fill('.guess input', '0');
    await a2.tap('.guess button');
    await b.waitForSelector('.log li');
    await a2.reload();
    await a2.waitForSelector('.guess');
    // Everybody is gone and has forgotten: no need to ask anybody.
    await a2.context().close();
    await b.context().close();
    const c = await t.phone();
    await c.tap('text=I am Bob');
    await c.waitForSelector('text=Welcome back, Bob');
  } finally {
    proxy.close();
    await t.close();
  }
});

test('a page that lost the host links to its other addresses and brings the seat along', async () => {
  const host = new Host();
  const table = new Table(game, { id: 'guess', seats: 2 });
  host.add(table, { title: 'Guess', module: new URL('./guess-web.ts', import.meta.url) });
  const port = await host.listenWeb(0, '0.0.0.0');
  const lan = await lanAddresses();
  const page = await (await browser.newContext(PHONE)).newPage();
  try {
    if (!lan.length) return;
    const proxy = await flakyProxy(port);
    await page.goto(`http://127.0.0.1:${proxy.port}/`);
    await page.fill('input[name=name]', 'Ann');
    await page.tap('.join button');
    await page.waitForSelector('text=You are in');
    proxy.close();
    const link = page.locator('.strip a').first();
    await link.waitFor({ timeout: 10_000 });
    assert.ok(((await link.getAttribute('href')) as string).startsWith(`http://${lan[0]}:${port}/t/guess/#seat=`));
    await link.tap();
    await page.waitForSelector('text=You are in');
    assert.deepEqual(table.seats().map((s) => [s.name, s.connected]), [['Ann', true]]);
  } finally {
    await page.context().close();
    await host.close();
  }
});

test('tapping Join twice takes one seat', async () => {
  const t = await setup(2);
  try {
    const a = await t.phone();
    await a.fill('input[name=name]', 'Ann');
    await a.evaluate(() => {
      const form = document.querySelector('form') as HTMLFormElement;
      for (let i = 0; i < 3; i++) form.requestSubmit();
    });
    await a.waitForSelector('text=You are in');
    assert.deepEqual(t.table.seats().map((s) => s.name), ['Ann']);
  } finally {
    await t.close();
  }
});

test('a tab with a dead seat takes up the seat its neighbour joined since', async () => {
  const t = await setup(3);
  const proxy = await flakyProxy(t.port);
  try {
    const a = await t.phone(proxy.port);
    await t.join(a, 'Ann');
    const b = await a.context().newPage();
    await b.goto(a.url());
    await b.waitForSelector('text=You are in');
    await a.tap('text=Menu');
    await a.tap('text=Leave the table');
    await b.waitForSelector('.join');
    await t.join(a, 'Ann again');
    const stored = () => a.evaluate(() => localStorage.getItem('tapis.guess.'));
    const token = await stored();
    proxy.cut();
    await b.waitForSelector('text=You are in');
    assert.equal(await stored(), token);
    assert.equal(t.table.seats().length, 1);
  } finally {
    proxy.close();
    await t.close();
  }
});

test('a newcomer can clear a table whose players went home', async () => {
  const t = await setup(2);
  try {
    const [a, b] = [await t.phone(), await t.phone()];
    await t.join(a, 'Ann');
    await t.join(b, 'Bob');
    await b.waitForSelector('.guess');
    await a.context().close();
    await b.context().close();
    const c = await t.phone();
    c.on('dialog', (d) => void d.accept());
    await c.tap('text=Start afresh');
    assert.match((await c.locator('.toast').textContent()) ?? '', /a moment ago/);
    // Let the minute pass without sitting through it.
    const now = Date.now;
    Date.now = () => now() + 61_000;
    try {
      await c.tap('text=Start afresh');
      await c.waitForSelector('.join');
    } finally {
      Date.now = now;
    }
    await t.join(c, 'Cat');
    await c.waitForSelector('text=You are in');
    assert.deepEqual(t.table.seats().map((s) => s.name), ['Cat']);
  } finally {
    await t.close();
  }
});

test('the big screen: players are told it is there, and fingers do not zoom it', async () => {
  const t = await setup(2);
  try {
    const a = await t.phone();
    const zoom = async (p: Page) => {
      const cdp = await p.context().newCDPSession(p);
      const fingers = (type: 'touchStart' | 'touchMove' | 'touchEnd', apart: number) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: apart ? [{ x: 180 - apart, y: 300, id: 1 }, { x: 180 + apart, y: 300, id: 2 }] : [] });
      await fingers('touchStart', 30);
      for (let k = 30; k < 150; k += 8) await fingers('touchMove', k);
      await fingers('touchEnd', 0);
      await p.waitForTimeout(200);
      return p.evaluate(() => visualViewport?.scale ?? 0);
    };
    const big = await t.phone();
    await big.goto(`http://127.0.0.1:${t.port}/t/guess/table`);
    await big.waitForSelector('text=Scan to play');
    assert.equal(await zoom(big), 1);
    const other = await zoom(a);
    assert.ok(other > 1.2, `the gesture works where it is allowed: ${other}`);
    let screens = -1;
    t.table.watch('', (u) => (screens = u.tableScreens));
    assert.equal(screens, 1);
    await big.context().close();
    await a.waitForTimeout(300);
    assert.equal(screens, 0);
  } finally {
    await t.close();
  }
});

test('the screen stays on: a silent video covers the page and plays, also after the page was hidden', async () => {
  const t = await setup(2);
  try {
    const page = await (await browser.newContext(PHONE)).newPage();
    // Plain http on a LAN has no wake lock, localhost has.
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'wakeLock', { get: () => undefined }));
    await page.goto(`http://127.0.0.1:${t.port}/`);
    const film = page.locator('video.awake');
    await film.waitFor({ state: 'attached' });
    const playing = () => page.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && !v.paused && v.currentTime > 0;
    });
    await playing();
    assert.deepEqual(await film.boundingBox(), { x: 0, y: 0, ...PHONE.viewport });
    await film.evaluate((v: HTMLVideoElement) => v.pause());
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await playing();
  } finally {
    await t.close();
  }
});

test('a module that does not arrive: the page says so and loads again until it does', async () => {
  const t = await setup(2);
  try {
    const page = await (await browser.newContext(PHONE)).newPage();
    // The wifi is still settling: two loads lose one module each, and once the
    // host does not answer at all.
    let lost = 0;
    let down = 0;
    await page.route('**/engine/web/dom.ts', (r) => (lost++ < 2 ? r.abort('internetdisconnected') : r.continue()));
    await page.route('**/t/guess/', (r) => (r.request().resourceType() === 'fetch' && down++ === 0 ? r.abort('internetdisconnected') : r.continue()));
    await page.goto(`http://127.0.0.1:${t.port}/`);
    await page.waitForSelector('text=/did not load completely/');
    await page.waitForSelector('.join', { timeout: 15_000 });
    assert.ok(lost === 3 && down >= 2, `${lost} ${down}`);
    assert.equal(await page.evaluate(() => sessionStorage.length), 0);
  } finally {
    await t.close();
  }
});

test('from the end of a game back to the lobby, where the next one is chosen', async () => {
  const t = await setup(3, {
    ...game,
    options: [{ id: 'level', title: 'How hard', choices: [{ value: 'easy', title: 'Easy', text: 'for a start' }, { value: 'hard', title: 'Hard' }] }],
  });
  try {
    const [a, b, big] = [await t.phone(), await t.phone(), await t.phone()];
    await big.goto(`http://127.0.0.1:${t.port}/t/guess/table`);
    await big.waitForSelector('.option >> text=Easy');
    await t.join(a, 'Ann');
    await t.join(b, 'Bob');
    await a.tap('text="Start with 2 players"');
    await b.waitForSelector('.guess');
    await a.fill('.guess input', String(secret(t.table)));
    await a.tap('.guess button');
    await b.waitForSelector('text=Ann wins');
    // Bob goes back, and Ann's screen goes with him.
    await b.tap('text=Back to the lobby');
    await a.waitForSelector('text=You are in');
    await big.waitForSelector('text=Scan to play');
    assert.equal(await a.locator('.invite').isVisible(), false, 'the code is on the big screen');
    const c = await t.phone();
    await t.join(c, 'Cat');
    await c.tap('[role=radio] >> text="Hard"');
    await a.waitForSelector('[aria-checked=true] >> text="Hard"');
    await big.waitForSelector('.option >> text="Hard"');
    assert.equal(await big.locator('.option button').count(), 0);
    assert.equal(t.table.phase, 'waiting', 'three of three, and it waits');
    await a.tap('text="Start with 3 players"');
    await c.waitForSelector('.guess');
    assert.deepEqual(t.table.store?.options, { level: 'hard' });
  } finally {
    await t.close();
  }
});

test('two seats, back in the lobby: the table is full and can still be started', async () => {
  const t = await setup(2);
  try {
    const [a, b] = [await t.phone(), await t.phone()];
    await t.join(a, 'Ann');
    await t.join(b, 'Bob');
    await a.fill('.guess input', String(secret(t.table)));
    await a.tap('.guess button');
    await a.tap('text=Back to the lobby');
    await b.tap('text="Start with 2 players"');
    await a.waitForSelector('.log:empty', { state: 'attached' });
  } finally {
    await t.close();
  }
});

test('a full lobby offers no seat to a newcomer, and a tap on an option outlives somebody joining', async () => {
  const t = await setup(2, { ...game, options: [{ id: 'level', title: 'How hard', choices: [{ value: 'easy', title: 'Easy' }, { value: 'hard', title: 'Hard' }] }] });
  try {
    const [a, big, late] = [await t.phone(), await t.phone(), await t.phone()];
    await big.goto(`http://127.0.0.1:${t.port}/t/guess/table`);
    await t.join(a, 'Ann');
    const box = await a.locator('[role=radio] >> text="Hard"').boundingBox();
    assert.ok(box);
    await a.mouse.move(box.x + 5, box.y + 5);
    await a.mouse.down();
    t.table.join('Bob');
    await late.waitForSelector('text=The table is full');
    await a.mouse.up();
    await big.waitForSelector('.option >> text="Hard"');
    await big.waitForSelector('text=Everybody is here');
    assert.deepEqual(await Promise.all(['.join input', '.join > button >> nth=0', '.afresh'].map((s) => late.locator(s).isVisible())), [false, false, false]);
    // Two taps on Start at the same moment: nobody is told off.
    await a.evaluate(() => {
      const b = document.querySelector('.start') as HTMLButtonElement;
      b.click();
      b.click();
    });
    await a.waitForSelector('.guess');
    await a.waitForTimeout(200);
    assert.equal(await a.locator('.toast').count(), 0);
  } finally {
    await t.close();
  }
});
