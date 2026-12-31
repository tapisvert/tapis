import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Host } from './server.ts';

// Finding hosts on the local network.
//
// TAPIS_DISCOVERY_CHANNEL, a number from 1024 to 65535, separates groups of
// hosts: a lookup only finds hosts advertised under the same number. It is read
// at each call. Without it everybody is on one fixed channel.

export interface FoundHost {
  address: string; // IPv4, one the asking machine can connect to
  port: number;
  tables: { id: string; game: string }[];
}

interface SsdpOptions {
  ssdpTtl: number;
  udn?: string;
  location?: { protocol: string; port: number; path: string };
  headers?: Record<string, string>;
  interfaces?: string[];
  ignoreOtherSubnets?: boolean;
  suppressRootDeviceAdvertisements?: boolean;
  mxDelay?: boolean;
}
interface SsdpServer {
  addUSN(type: string): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}
interface SsdpClient {
  on(event: 'response', listener: (headers: Record<string, string | undefined>) => void): void;
  start(): Promise<void>;
  search(type: string): void;
  stop(): void;
}
const { Server, Client } = createRequire(import.meta.url)('node-ssdp') as {
  Server: new (options: SsdpOptions) => SsdpServer;
  Client: new (options: SsdpOptions) => SsdpClient;
};

const TABLES = 'X-TAPIS-TABLES';
const REPEAT_MS = 500; // wifi loses multicast packets
const REFRESH_MS = 2000;

const names = new WeakMap<Host, string>();

function serviceType(): string {
  const value = process.env.TAPIS_DISCOVERY_CHANNEL;
  if (!value) return 'urn:tapisvert:service:table:1';
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error(`TAPIS_DISCOVERY_CHANNEL needs a number from 1024 to 65535, not "${value}"`);
  return `urn:tapisvert:service:table-${n}:1`;
}

function external(): { name: string; address: string; netmask: string }[] {
  return Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map(({ address, netmask }) => ({ name, address, netmask })),
  );
}

function offer(host: Host): { port: number; interfaces?: string[]; key: string } | null {
  const all = external();
  for (const { address, port } of host.listening) {
    const any = address === '0.0.0.0';
    const on = all.filter((i) => any || i.address === address);
    if (on.length) return { port, interfaces: any ? undefined : on.map((i) => i.name), key: JSON.stringify([port, address, all]) };
  }
  return null;
}

// Makes a listening host discoverable until stop(). Resolves once it is.
export async function advertise(host: Host): Promise<{ stop(): Promise<void> }> {
  const type = serviceType();
  const name = names.get(host) ?? randomUUID();
  names.set(host, name);
  const headers = {
    get [TABLES]() {
      const tables = [...host.service.tables.values()].map((t) => ({ id: t.id, game: t.game.id }));
      return encodeURIComponent(JSON.stringify(tables));
    },
  };

  let server: SsdpServer | null = null;
  let key = '';
  const refresh = async () => {
    const next = offer(host);
    if ((next?.key ?? '') === key) return;
    await server?.stop();
    server = null;
    key = '';
    if (!next) return;
    const started = new Server({
      udn: `uuid:${name}`,
      location: { protocol: 'tapis://', port: next.port, path: '/' }, // the address is filled in for each asker
      headers,
      interfaces: next.interfaces,
      ignoreOtherSubnets: true,
      suppressRootDeviceAdvertisements: true,
      mxDelay: false, // a handful of hosts need not take turns
      ssdpTtl: 1,
    });
    started.addUSN(type);
    await started.start();
    server = started;
    key = next.key;
  };
  await refresh();

  let stopped = false;
  let busy = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const later = () => {
    timer = setTimeout(() => {
      busy = refresh()
        .catch((e: Error) => console.error(`discovery: ${e.message}`))
        .then(() => {
          if (!stopped) later();
        });
    }, REFRESH_MS);
    timer.unref(); // the listening host is what keeps the process running
  };
  later();

  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await busy;
      await server?.stop();
      server = null;
    },
  };
}

function parse(headers: Record<string, string | undefined>): FoundHost | null {
  try {
    const at = new URL(headers.LOCATION ?? '');
    const tables = JSON.parse(decodeURIComponent(headers[TABLES] ?? '')) as FoundHost['tables'];
    const port = Number(at.port);
    const ok = isIPv4(at.hostname) && port > 0 && Array.isArray(tables) && tables.every((t) => typeof t?.id === 'string' && typeof t.game === 'string');
    return ok ? { address: at.hostname, port, tables } : null;
  } catch {
    return null;
  }
}

// The hosts found within timeoutMs, each listed once.
export async function discover(timeoutMs: number): Promise<FoundHost[]> {
  const type = serviceType();
  const wait = () => new Promise((resolve) => setTimeout(resolve, timeoutMs));
  if (!external().length) {
    await wait(); // node-ssdp will not start without a network
    return [];
  }
  const found = new Map<string, FoundHost>();
  const client = new Client({ ssdpTtl: 1 });
  client.on('response', (headers) => {
    const host = headers.ST === type && headers.USN ? parse(headers) : null;
    if (host) found.set(headers.USN as string, host);
  });
  await client.start();
  client.search(type);
  const again = setInterval(() => client.search(type), REPEAT_MS);
  await wait();
  clearInterval(again);
  client.stop();
  return [...found.values()];
}
