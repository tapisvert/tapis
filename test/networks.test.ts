import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skip, twoNetworks } from './lan/network.ts';

const ids = (hosts: { tables: { id: string }[] }[]) => hosts.map((h) => h.tables.map((t) => t.id).join()).sort();

// No discovery here: this shows what the machines of twoNetworks() can reach.
test('a host on two networks is reached at its address on each', { skip }, async (t) => {
  const { both, one, two } = await twoNetworks(t);
  const port = await both.listen('0.0.0.0', 'g1');
  assert.equal(await one.connect(`10.99.1.1:${port}`, 'g1'), 'g1');
  assert.equal(await two.connect(`10.99.2.1:${port}`, 'g1'), 'g1');
  await assert.rejects(two.connect(`10.99.1.1:${port}`, 'g1'), /UNAVAILABLE/);
});

test('each machine finds a host on two networks once, where it can connect', { skip }, async (t) => {
  const { both, one, two } = await twoNetworks(t);
  const port = await both.advertise('0.0.0.0', 'g1');
  for (const [name, machine] of Object.entries({ one, two, both })) {
    const found = await machine.discover();
    assert.deepEqual(found.map((h) => [h.port, h.tables]), [[port, [{ id: 'g1', game: 'guess' }]]], name);
    assert.equal(await machine.connect(`${found[0].address}:${port}`, 'g1'), 'g1', `${name} was given ${found[0].address}`);
  }
});

test('a machine on two networks finds the hosts on both', { skip }, async (t) => {
  const { both, one, two } = await twoNetworks(t);
  await one.advertise('0.0.0.0', 'g1');
  await two.advertise('0.0.0.0', 'g2');
  const found = await both.discover();
  assert.deepEqual(ids(found), ['g1', 'g2']);
  for (const h of found) assert.equal(await both.connect(`${h.address}:${h.port}`, h.tables[0].id), h.tables[0].id);
});

test('a host bound to one address is offered at no other', { skip }, async (t) => {
  const { both, one, two } = await twoNetworks(t);
  await both.advertise('10.99.1.1', 'g1');
  await both.advertise('127.0.0.1', 'local');
  assert.deepEqual((await one.discover()).map((h) => [h.address, h.tables[0].id]), [['10.99.1.1', 'g1']]);
  for (const h of await two.discover()) assert.deepEqual([h.address, h.tables[0].id], ['10.99.1.1', 'g1']);
});
