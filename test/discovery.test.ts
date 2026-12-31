import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { advertise, discover, Host, Table, TapisClient } from '../src/index.ts';
import { guess } from './fixtures.ts';
import { LOOKUP_MS, run } from './lan/network.ts';

// Everything here happens on one machine, on a channel of this file's own:
// other test files run at the same time.
const CHANNEL = 20000 + (process.pid % 10000);
process.env.TAPIS_DISCOVERY_CHANNEL = String(CHANNEL);

async function open(t: TestContext, bind: string, ...ids: string[]) {
  const host = new Host();
  t.after(() => host.close());
  for (const id of ids) host.add(new Table(guess, { id, seats: 2 }));
  const port = await host.listen(`${bind}:0`);
  const ad = await advertise(host);
  let running = true;
  const stop = async () => {
    if (running) await ad.stop();
    running = false;
  };
  t.after(stop);
  return { port, stop };
}

const lookup = async () => (await discover(LOOKUP_MS)).sort((a, b) => (a.tables[0].id < b.tables[0].id ? -1 : 1));
const ids = async () => (await lookup()).map((h) => h.tables[0].id);

test('a host is found once, with its port and tables, until it stops', async (t) => {
  const { port, stop } = await open(t, '0.0.0.0', 'g1', 'g2');
  const found = await lookup();
  assert.equal(found.length, 1);
  assert.equal(found[0].port, port);
  assert.deepEqual(found[0].tables, [{ id: 'g1', game: 'guess' }, { id: 'g2', game: 'guess' }]);
  const client = new TapisClient(`${found[0].address}:${port}`, 'g2');
  t.after(() => client.close());
  assert.equal((await client.describe()).table_id, 'g2');
  await stop();
  assert.deepEqual(await lookup(), []);
});

test('two hosts on one machine are both found, and one that is killed is not', async (t) => {
  await open(t, '0.0.0.0', 'a');
  const { p } = await run(t, ['advertise', '0.0.0.0', 'b']);
  assert.deepEqual(await ids(), ['a', 'b']);
  p.kill('SIGKILL');
  await once(p, 'close');
  assert.deepEqual(await ids(), ['a']);
});

test('a host bound to 127.0.0.1 is offered at no other address', async (t) => {
  await open(t, '0.0.0.0', 'lan');
  await open(t, '127.0.0.1', 'local');
  const found = await lookup();
  assert.ok(found.some((h) => h.tables[0].id === 'lan'));
  for (const h of found) if (h.tables[0].id === 'local') assert.equal(h.address, '127.0.0.1');
});

test('a host on another channel is not found', async (t) => {
  t.after(() => (process.env.TAPIS_DISCOVERY_CHANNEL = String(CHANNEL)));
  await open(t, '0.0.0.0', 'here');
  process.env.TAPIS_DISCOVERY_CHANNEL = String(CHANNEL + 1);
  await open(t, '0.0.0.0', 'there');
  assert.deepEqual(await ids(), ['there']);
});
