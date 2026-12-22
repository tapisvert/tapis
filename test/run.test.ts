import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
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
    assert.deepEqual(readdirSync(home), ['high.json']);
    if (process.platform !== 'win32') assert.equal(statSync(join(home, 'high.json')).mode & 0o777, 0o600, 'it holds the secrets');

    const two = await start(home);
    await two.until(/Going on with the game of Ann, Bob/);
    const port2 = (await two.until(/gRPC clients: port (\d+)/))[1];
    const c = new TapisClient(`127.0.0.1:${port2}`, 'high');
    assert.equal((await c.join('', a.token)).seat, 0);
    assert.match((await c.act('say', 8)).error as string, /up to 7/, 'the settings of the first start');
    assert.equal((await c.act('say', 7)).accepted, true);
    // That ended the game, so there is nothing to go on with.
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(readdirSync(home), []);
    c.close();
    two.p.kill();
    await two.exit;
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
