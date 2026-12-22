import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { Host, Table, TapisClient } from '../src/index.ts';
import { rankAddresses } from '../src/gateway.ts';
import { guess } from './fixtures.ts';

type Any = Record<string, any>;

let host: Host;
let table: Table<any>;
let port = 0;
let grpcPort = 0;

before(async () => {
  host = new Host();
  table = new Table(guess, { id: 'g 1', seats: 2 });
  host.add(table, { title: '<Guess>', module: new URL('./browser/guess-web.ts', import.meta.url) });
  port = await host.listenWeb(0, '127.0.0.1');
  grpcPort = await host.listen('127.0.0.1:0');
});
after(() => host.close());

// Raw request: fetch() would tidy "../" out of the path first.
function get(path: string): Promise<{ status: number; body: string; type: string; location: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body, type: res.headers['content-type'] ?? '', location: res.headers.location ?? '' }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

async function open(): Promise<{ ws: WebSocket; send(f: Any): void; next(id: number): Promise<Any> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue: Any[] = [];
  let wake = () => {};
  ws.on('message', (d) => {
    queue.push(JSON.parse(String(d)));
    wake();
  });
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  return {
    ws,
    send: (f) => ws.send(JSON.stringify(f)),
    async next(id) {
      for (;;) {
        const i = queue.findIndex((f) => f.id === id);
        if (i >= 0) return queue.splice(i, 1)[0];
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`no frame with id ${id}`)), 3000);
          wake = () => (clearTimeout(t), resolve());
        });
      }
    },
  };
}

test('serves the page, the engine and the game module, and nothing else', async () => {
  assert.equal((await get('/')).location, '/t/g%201/');
  assert.equal((await get('/?as=2')).location, '/t/g%201/?as=2');
  const page = await get('/t/g%201/');
  assert.equal(page.status, 200);
  assert.ok(page.body.includes('<title>&#60;Guess&#62;</title>'), 'the title is escaped');
  assert.ok(!page.body.includes('<Guess>'));
  assert.equal((await get('/t/g%201/table')).status, 200);
  const engine = await get('/engine/web/index.ts');
  assert.equal(engine.type, 'text/javascript; charset=utf-8');
  assert.ok(!engine.body.includes('export type'), 'types are stripped');
  assert.equal((await get('/game/g%201/guess-web.ts')).status, 200);
  assert.match((await get('/qr.svg?text=hello')).body, /^<svg/);
  assert.equal((await get('/game/g%201/dot.svg')).type, 'image/svg+xml');
  for (const bad of [
    '/engine/../package.json',
    '/engine/..%2fpackage.json',
    '/engine/web/..%2f..%2ftest%2ffixtures.ts',
    '/game/g%201/../fixtures.ts',
    '/game/g%201/..%2ffixtures.ts',
    '/engine/web',
    '/engine/',
    '/t/nope/',
    '/game/nope/guess-web.ts',
    '/%E0%A4%A',
  ]) {
    const r = await get(bad);
    assert.ok(r.status === 404 || r.status === 400, `${bad} gave ${r.status}`);
  }
});

test('the address to print: a real one first, tunnels last, a self-assigned one only for want of any other', () => {
  const at = (address: string, o: object = {}) => [{ address, netmask: '255.255.255.0', mac: '02:00:00:00:00:01', family: 'IPv4', internal: false, cidr: null, ...o }] as NetworkInterfaceInfo[];
  const all = {
    'Ethernet 3': at('169.254.83.107', { netmask: '255.255.0.0' }),
    'VPN': at('10.60.0.7', { netmask: '255.255.255.255' }),
    'utun4': at('10.61.0.7', { mac: '00:00:00:00:00:00' }),
    'Ethernet 2': at('192.168.56.1'),
    'Wi-Fi': at('10.12.1.99'),
    'lo': at('127.0.0.1', { internal: true }),
  };
  assert.deepEqual(rankAddresses(all, '10.12.1.99'), ['10.12.1.99', '192.168.56.1', '10.60.0.7', '10.61.0.7']);
  assert.equal(rankAddresses(all, '10.60.0.7')[0], '192.168.56.1', 'not the tunnel, even with the default route');
  assert.deepEqual(rankAddresses({ e: all['Ethernet 3'] }, ''), ['169.254.83.107']);
});

test('a page from another origin cannot open the websocket', async () => {
  const from = (origin: string) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
      ws.on('open', () => (ws.close(), resolve('open')));
      ws.on('error', () => resolve('refused'));
    });
  assert.equal(await from('http://evil.example'), 'refused');
  assert.equal(await from('null'), 'refused');
  assert.equal(await from(`http://127.0.0.1:${port}`), 'open');
});

test('a refused upgrade whose sender resets the connection does not take the host down', async () => {
  for (let i = 0; i < 40; i++) {
    await new Promise<void>((resolve) => {
      const s = connect(port, '127.0.0.1', () => {
        s.write(
          `GET ${i % 2 ? '/ws' : '/nope'} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.example\r\n` +
            'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n',
        );
        setImmediate(() => s.resetAndDestroy());
      });
      s.on('error', () => {});
      s.on('close', () => resolve());
    });
  }
  assert.equal((await get('/t/g%201/')).status, 200);
});

test('a foreign domain name pointed at the host is refused', async () => {
  const status = (host: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/t/g%201/', headers: { host } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on('error', reject);
      req.end();
    });
  assert.equal(await status(`evil.example:${port}`), 403);
  for (const ok of ['localhost', '192.168.1.20', '[fe80::1]', 'laptop', 'laptop.local', 'laptop.home.arpa']) {
    assert.equal(await status(`${ok}:${port}`), 200, ok);
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { host: `evil.example:${port}`, origin: `http://evil.example:${port}` } });
  await assert.rejects(new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject)), /403/);
});

test('a browser and a gRPC client share a table; errors carry gRPC codes', async () => {
  const a = await open();
  const b = new TapisClient(`127.0.0.1:${grpcPort}`, 'g 1');
  const t = { table_id: 'g 1' };
  try {
    a.send({ id: 1, describe: t });
    assert.equal((await a.next(1)).describe.phase, 'PHASE_WAITING');
    a.send({ id: 2, describe: { table_id: 'nope' } });
    assert.equal((await a.next(2)).error.code, 'NOT_FOUND');
    a.send({ id: 3, watch: { ...t, seat_token: 'bogus' } });
    assert.equal((await a.next(3)).error.code, 'PERMISSION_DENIED');
    a.send({ id: 4, join: { ...t, name: 'ann' } });
    const { seat_token } = (await a.next(4)).join;
    a.send({ id: 5, watch: { ...t, seat_token } });
    assert.equal((await a.next(5)).update.phase, 'PHASE_WAITING');
    a.send({ id: 5, watch: { ...t, seat_token } });
    assert.equal((await a.next(5)).error.code, 'INVALID_ARGUMENT', 'an id in use');
    await b.join('bob');
    const u = (await a.next(5)).update;
    assert.equal(u.phase, 'PHASE_PLAYING');
    assert.equal(u.seat, 0);
    assert.equal(u.game_number, 1);
    assert.ok(Math.abs(u.now_unix_ms - Date.now()) < 5000);
    assert.equal(JSON.parse(u.global.snapshot_json).turn, 0);
    a.send({ id: 6, act: { ...t, seat_token, action: 'note', args_json: '{' } });
    assert.equal((await a.next(6)).error.code, 'INVALID_ARGUMENT');
    a.send({ id: 7, act: { ...t, seat_token, action: 'note', args_json: '"hi"' } });
    assert.equal((await a.next(7)).act.accepted, true);
    const note = (await a.next(5)).update;
    assert.deepEqual(note.local.patch.ops, [{ op: 'add', path: '/notes/0', value_json: '"hi"' }]);
    a.send({ id: 5, stop: {} });
    a.send({ id: 8, act: { ...t, seat_token, action: 'note', args_json: '"more"' } });
    await a.next(8);
    await assert.rejects(a.next(5), /no frame/);
    assert.equal(table.seats()[0].connected, false, 'nobody watches seat 0 any more');
    a.send({ id: 9 });
    assert.equal((await a.next(9)).error.code, 'INVALID_ARGUMENT');
    const closed = new Promise<number>((resolve) => a.ws.once('close', resolve));
    a.ws.send('not json');
    assert.equal(await closed, 1003);
  } finally {
    b.close();
    a.ws.close();
  }
});
