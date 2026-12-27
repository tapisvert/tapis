import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as nodeModule from 'node:module';
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import qrcode from 'qrcode-generator';
import { type WebSocket, WebSocketServer } from 'ws';
import { CallError, type TableService } from './service.ts';
import { STYLE } from './web/style.ts';

type Any = Record<string, any>;

// A game's browser side. The module at `module` exports mount(); see
// src/web/shell.ts. Only files under its own directory are served.
export interface WebGame {
  title: string;
  // Pictures and the like go beside the module or in a folder below, and the
  // module finds them with new URL('./cards/ace.webp', import.meta.url).
  module: URL;
}

// The engine's own modules are .ts in a checkout and .js in a build. Browsers
// get whichever this file is, with the types stripped from .ts.
const EXT = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
const ENGINE_DIR = new URL('./', import.meta.url);
const TYPES: { [extension: string]: string } = {
  js: 'text/javascript',
  ts: 'text/javascript',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  woff2: 'font/woff2',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
};
const PING_MS = 5000;
const MAX_BUFFERED = 4 << 20;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// JSON inside a <script>: "<" would let a string close the element.
function scriptJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c');
}

// The address this machine talks to the rest of the world from. Connecting a
// UDP socket sends nothing, it only makes the system pick the route.
function outboundAddress(): Promise<string> {
  return new Promise((resolve) => {
    const s = createSocket('udp4');
    const done = () => {
      let address = '';
      try {
        address = s.address().address;
        s.close();
      } catch {
        // No route to anywhere: there is no such address.
      }
      resolve(address);
    };
    s.on('error', done);
    s.connect(53, '192.0.2.1', done);
  });
}

// Addresses a phone on the same network can probably use, best guess first.
export async function lanAddresses(): Promise<string[]> {
  return rankAddresses(networkInterfaces(), await outboundAddress());
}

// A 169.254 address is what an adapter gives itself when nobody on its network
// did, so it is the last resort. Container bridges and VPN tunnels come after
// the real ones, and among those the one with the default route is first.
export function rankAddresses(interfaces: { [name: string]: NetworkInterfaceInfo[] | undefined }, outbound: string): string[] {
  const virtual = /^(docker|br-|veth|virbr|vmnet|vboxnet|tailscale|zt|tun|tap|wg|utun|bridge|vEthernet)/;
  const all = Object.entries(interfaces)
    .flatMap(([name, list]) => (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => ({ name, ...i })))
    // A tunnel has no hardware address, or a network of its own size one.
    .map((i) => ({ address: i.address, tunnel: virtual.test(i.name) || i.mac === '00:00:00:00:00:00' || i.netmask === '255.255.255.255' }));
  const real = all.filter((i) => !i.address.startsWith('169.254.'));
  return (real.length ? real : all)
    .sort((a, b) => Number(a.tunnel) - Number(b.tunnel) || Number(b.address === outbound) - Number(a.address === outbound))
    .map((i) => i.address);
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

export class Gateway {
  #service: TableService;
  #games: Map<string, WebGame>;
  #http = createServer((req, res) => {
    this.#serve(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) send(res, 500, 'text/plain', 'internal error');
    });
  });
  #ws = new WebSocketServer({ noServer: true, maxPayload: 1 << 16 });
  #ping: ReturnType<typeof setInterval> | null = null;
  #port = 0;
  #everywhere = false;
  #hosts: string[] = [];

  constructor(service: TableService, games: Map<string, WebGame>) {
    this.#service = service;
    this.#games = games;
    this.#http.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      // A page from some other site must not reach a table through a browser
      // that happens to be on this network.
      const origin = req.headers.origin;
      if (req.url !== '/ws' || !this.#knownHost(req.headers.host) || (origin && !sameHost(origin, req.headers.host))) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
        return;
      }
      this.#ws.handleUpgrade(req, socket, head, (ws) => this.#session(ws));
    });
  }

  // A web page elsewhere can point its own domain name at this machine and so
  // pass for the same origin. Players come by address or by a name of the local
  // network; any other name has to be allowed.
  #knownHost(header: string | undefined): boolean {
    let name: string;
    try {
      name = new URL(`http://${header}`).hostname;
    } catch {
      return false;
    }
    if (name.startsWith('[') || /^\d+(\.\d+){3}$/.test(name) || !name.includes('.')) return true;
    return /\.(local|lan|home|internal|localdomain|home\.arpa|localhost)$/.test(name) || this.#hosts.includes(name);
  }

  listen(port: number, bind: string, hosts: string[] = []): Promise<number> {
    this.#hosts = hosts.map((h) => h.toLowerCase());
    return new Promise((resolve, reject) => {
      this.#http.once('error', reject);
      this.#http.listen(port, bind, () => {
        this.#http.off('error', reject);
        this.#port = (this.#http.address() as { port: number }).port;
        this.#everywhere = bind === '0.0.0.0' || bind === '::';
        this.#ping = setInterval(() => this.#pingAll(), PING_MS);
        resolve(this.#port);
      });
    });
  }

  close(): Promise<void> {
    if (this.#ping) clearInterval(this.#ping);
    for (const ws of this.#ws.clients) ws.terminate();
    return new Promise((resolve) => {
      this.#http.close(() => resolve());
      this.#http.closeAllConnections();
    });
  }

  // A phone that locks its screen or leaves the wifi does not close its
  // socket. No pong since the previous ping means it is gone.
  #alive = new WeakMap<WebSocket, boolean>();
  #pingAll(): void {
    for (const ws of this.#ws.clients) {
      if (!this.#alive.get(ws)) {
        ws.terminate();
        continue;
      }
      this.#alive.set(ws, false);
      ws.ping();
    }
  }

  #session(ws: WebSocket): void {
    const watches = new Map<number, () => void>();
    this.#alive.set(ws, true);
    ws.on('pong', () => this.#alive.set(ws, true));
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      for (const stop of watches.values()) stop();
      watches.clear();
    });
    const reply = (id: number, body: Any) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED) ws.terminate();
      else ws.send(JSON.stringify({ id, ...body }));
    };
    ws.on('message', (data) => {
      let frame: Any;
      try {
        frame = JSON.parse(String(data)) as Any;
      } catch {
        frame = {};
      }
      const id = frame?.id;
      if (!Number.isInteger(id)) {
        ws.close(1003, 'not a ClientFrame');
        return;
      }
      try {
        if (frame.describe) reply(id, { describe: this.#service.describe(frame.describe) });
        else if (frame.join) reply(id, { join: this.#service.join(frame.join) });
        else if (frame.act) reply(id, { act: this.#service.act(frame.act) });
        else if (frame.watch) {
          if (watches.has(id)) throw new CallError('INVALID_ARGUMENT', `id ${id} is already watching`);
          watches.set(id, this.#service.watch(frame.watch, (update) => reply(id, { update })));
        } else if (frame.stop) {
          watches.get(id)?.();
          watches.delete(id);
        } else throw new CallError('INVALID_ARGUMENT', 'no call in the frame');
      } catch (e) {
        const known = e instanceof CallError;
        if (!known) console.error(e);
        reply(id, { error: { code: known ? e.code : 'INTERNAL', message: known ? e.message : 'internal error' } });
      }
    });
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'method not allowed');
    if (!this.#knownHost(req.headers.host)) return send(res, 403, 'text/plain', 'unknown host name; see --host-name');
    let url: URL;
    let path: string[];
    try {
      url = new URL(req.url ?? '/', 'http://host');
      path = url.pathname.slice(1).split('/').map(decodeURIComponent);
    } catch {
      return send(res, 400, 'text/plain', 'bad request');
    }
    const [top, id, ...rest] = path;
    if (url.pathname === '/') return this.#index(res, url.search);
    if (top === 'qr.svg' && path.length === 1) return this.#qr(res, url.searchParams.get('text') ?? '');
    if (top === 'engine') return this.#file(res, ENGINE_DIR, path.slice(1));
    const game = this.#games.get(id);
    if (game && top === 'game') return this.#file(res, new URL('./', game.module), rest);
    if (game && top === 't') {
      if (path.length === 2) {
        res.writeHead(302, { location: `/t/${encodeURIComponent(id)}/${url.search}` });
        res.end();
        return;
      }
      if (rest.length === 1 && (rest[0] === '' || rest[0] === 'table')) return this.#page(req, res, id, game, rest[0] === 'table');
    }
    send(res, 404, 'text/plain', 'not found');
  }

  #index(res: ServerResponse, search: string): void {
    const ids = [...this.#games.keys()];
    if (ids.length === 1) {
      res.writeHead(302, { location: `/t/${encodeURIComponent(ids[0])}/${search}` });
      res.end();
      return;
    }
    const items = [...this.#games].map(([id, g]) => `<a class="button" href="/t/${encodeURIComponent(id)}/">${escapeHtml(g.title)}</a>`);
    send(res, 200, 'text/html', head('tapis') + `<main class="index"><h1>Tables</h1>${items.join('')}</main>`);
  }

  #qr(res: ServerResponse, text: string): void {
    if (!text || text.length > 300) return send(res, 400, 'text/plain', 'bad text');
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    send(res, 200, 'image/svg+xml', qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true }));
  }

  // Scripts, pictures, fonts and sounds below `dir`, nothing above it.
  async #file(res: ServerResponse, dir: URL, path: string[]): Promise<void> {
    const name = path.at(-1) ?? '';
    const ts = name.endsWith('.ts');
    const plain = path.every((p) => /^[\w-][\w.-]*$/.test(p));
    const type = TYPES[/\.(\w+)$/.exec(name)?.[1] ?? ''];
    if (!plain || !type) return send(res, 404, 'text/plain', 'not found');
    let bytes: Buffer;
    try {
      bytes = await readFile(fileURLToPath(new URL(path.join('/'), dir)));
    } catch {
      return send(res, 404, 'text/plain', 'not found');
    }
    if (type !== 'text/javascript') {
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=3600', 'x-content-type-options': 'nosniff' });
      res.end(bytes);
      return;
    }
    send(res, 200, type, ts ? nodeModule.stripTypeScriptTypes(bytes.toString()) : bytes.toString());
  }

  async #page(req: IncomingMessage, res: ServerResponse, id: string, game: WebGame, table: boolean): Promise<void> {
    const seg = encodeURIComponent(id);
    const engine = `/engine/web/index.${EXT}`;
    const imports = { '@tapisvert/tapis': engine, '@tapisvert/tapis/web': engine };
    const host = req.headers.host ?? '';
    // Somebody looking at the page on the host itself may have opened
    // localhost, which is no use to a phone.
    const local = this.#everywhere && /^(localhost|127\.|\[::1\])/.test(host);
    const all = this.#everywhere ? (await lanAddresses()).map((a) => `http://${a}:${this.#port}`) : [];
    const origins = local ? all : [`http://${host}`];
    // A page opened under a public name is no business of the local network's.
    const near = local || /^\d+(\.\d+){3}(:|$)/.test(host);
    const config = {
      tableId: id,
      title: game.title,
      minSeats: this.#service.tables.get(id)?.game.minSeats,
      maxSeats: this.#service.tables.get(id)?.target,
      options: this.#service.tables.get(id)?.game.options ?? [],
      screen: table ? 'table' : 'player',
      // "/" leads to the only table, and is easier to type.
      // Where else the table may be found once this address has stopped working.
      otherOrigins: near ? all.filter((o) => o !== `http://${host}`) : [],
      joinUrls: origins.map((o) => (this.#games.size === 1 ? `${o}/` : `${o}/t/${seg}/`)),
    };
    const mod = `/game/${seg}/${encodeURIComponent(game.module.pathname.split('/').at(-1) as string)}`;
    send(
      res,
      200,
      'text/html',
      head(game.title) +
        `<script type="importmap">${scriptJson({ imports })}</script>
<body><div id="app"></div>
<noscript>This page needs JavaScript.</noscript>
<script>${RETRY}</script>
<script type="module" onerror="again()">
import { startShell } from '@tapisvert/tapis';
import * as game from ${scriptJson(mod)};
startShell(document.getElementById('app'), game, ${scriptJson(config)});
</script>
`,
    );
  }
}

// Runs before the modules and without them. When one does not arrive, because a
// phone opened the page while its wifi was still settling, none of them runs and
// the page would stay empty for good. A reload that fails would end on the
// browser's own error page, so it waits until the host answers.
const RETRY = `
function tell(text) {
  const p = document.createElement('p');
  p.className = 'loading';
  p.textContent = text;
  document.getElementById('app').replaceChildren(p);
}
function again() {
  tell('The table did not load completely. Trying again...');
  let n = 2;
  try {
    n = Number(sessionStorage.getItem('tapis.again'));
    sessionStorage.setItem('tapis.again', n + 1);
  } catch {}
  const go = () => fetch(location.href, { cache: 'no-store' }).then((r) => { if (!r.ok) throw r; location.reload(); }).catch(() => setTimeout(go, 2000));
  setTimeout(go, Math.min(1000 * 2 ** n, 15000));
}
setTimeout(() => document.querySelector('#app *') || tell('Still loading...'), 4000);
`;

function sameHost(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function head(title: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#123524">
<link rel="icon" href="data:,">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
`;
}
