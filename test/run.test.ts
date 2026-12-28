import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TapisClient } from '../src/index.ts';

const HOST = fileURLToPath(new URL('./host.ts', import.meta.url));

async function start(home: string, ...args: string[]) {
  const p = spawn(process.execPath, [HOST, '--bind', '127.0.0.1', '--port', '0', '--web-port', '0', ...args], { env: { ...process.env, TAPIS_HOME: home } });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const exit = new Promise<number | null>((resolve) => p.on('close', resolve));
  const until = async (what: RegExp) => {
    for (let i = 0; i < 400; i++) {
      const m = what.exec(out);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never printed ${what}:\n${out}`);
  };
  return { p, exit, until, out: () => out };
}

test('a host that is killed goes on with the game, its settings and the players tokens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tapis-'));
  try {
    const one = await start(home, '--top', '7');
    const port = (await one.until(/gRPC clients: port (\d+)/))[1];
    const [a, b] = [new TapisClient(`127.0.0.1:${port}`, 'high'), new TapisClient(`127.0.0.1:${port}`, 'high')];
    await a.join('Ann');
    await b.join('Bob');
    assert.equal((await a.act('say', 3)).accepted, true);
    await new Promise((r) => setTimeout(r, 600));
    one.p.kill('SIGKILL');
    await one.exit;
    a.close();
    b.close();
    assert.deepEqual(readdirSync(home), ['high-0.json']);
    if (process.platform !== 'win32') assert.equal(statSync(join(home, 'high-0.json')).mode & 0o777, 0o600, 'it holds the secrets');

    const two = await start(home);
    await two.until(/Going on with the game of Ann, Bob/);
    const port2 = (await two.until(/gRPC clients: port (\d+)/))[1];
    const c = new TapisClient(`127.0.0.1:${port2}`, 'high');
    assert.equal((await c.join('', a.token)).seat, 0);
    assert.match((await c.act('say', 8)).error as string, /up to 7/, 'the settings of the first start');
    // A move right before an ordinary stop is not lost, and a broken option of
    // a new start does not get in the way of the game going on.
    assert.equal((await c.act('say', 5)).accepted, true);
    // Windows has no ordinary stop to send, so the host gets the time to save there.
    if (process.platform === 'win32') await new Promise((r) => setTimeout(r, 600));
    two.p.kill('SIGTERM');
    const code = await two.exit;
    if (process.platform !== 'win32') assert.equal(code, 0);
    c.close();
    const file = JSON.parse(readFileSync(join(home, 'high-0.json'), 'utf8'));
    assert.deepEqual(file.table.store.game.said, [3, 5]);

    // Saved by other rules: a new game, with the options given now.
    writeFileSync(join(home, 'high-0.json'), JSON.stringify({ ...file, table: { ...file.table, gameVersion: '0' } }));
    const three = await start(home, '--top', '4');
    await three.until(/Not going on with the interrupted game: it was played with version 0/);
    const port3 = (await three.until(/gRPC clients: port (\d+)/))[1];
    const [d, e] = [new TapisClient(`127.0.0.1:${port3}`, 'high'), new TapisClient(`127.0.0.1:${port3}`, 'high')];
    await d.join('Dee');
    await e.join('Eve');
    assert.match((await d.act('say', 5)).error as string, /up to 4/);
    assert.equal((await d.act('say', 4)).accepted, true);
    // That ended the game, so there is nothing to go on with.
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(readdirSync(home), []);
    d.close();
    e.close();
    three.p.kill();
    await three.exit;
    writeFileSync(join(home, 'high-0.json'), '{"table":');
    const four = await start(home);
    await four.until(/Cannot read the interrupted game/);
    await four.until(/gRPC clients/);
    four.p.kill();
    await four.exit;
  } finally {
    rmSync(home, { recursive: true });
  }
});

test('mistakes on the command line are explained', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tapis-'));
  try {
    for (const [args, message] of [
      [['--web-port', 'x'], /--web-port needs a port number, not "x"/],
      [['--nonsense'], /--nonsense/],
      [['--top', 'x'], /--top is a number/],
    ] as const) {
      const h = await start(home, ...args);
      assert.equal(await h.exit, 1);
      assert.match(h.out(), message);
      assert.match(h.out(), /--host-name/, 'with the options below');
    }
  } finally {
    rmSync(home, { recursive: true });
  }
});
