import { lookup } from 'node:dns/promises';
import { isIPv6 } from 'node:net';
import * as grpc from '@grpc/grpc-js';
import { Gateway, type WebGame } from './gateway.ts';
import { loadTapis } from './proto.ts';
import { CallError, TableService } from './service.ts';
import type { Table } from './table.ts';

type Any = Record<string, any>;

function grpcError(e: unknown): { code: grpc.status; details: string } {
  if (e instanceof CallError) return { code: grpc.status[e.code], details: e.message };
  return { code: grpc.status.INTERNAL, details: 'internal error' };
}

async function ipv4(name: string | undefined): Promise<string[]> {
  if (name === '::') return ['0.0.0.0'];
  if (!name || isIPv6(name)) return [];
  const found = await lookup(name, { family: 4, all: true }).catch(() => []);
  return found.map((a) => a.address);
}

// A host: a set of tables served over gRPC, and to browsers over HTTP and a
// websocket. Lobby and discovery sit above this; the host only needs
// addresses to listen on.
export class Host {
  readonly server = new grpc.Server();
  readonly service = new TableService();
  readonly listening: { address: string; port: number }[] = [];
  #gateway: Gateway | null = null;
  #web = new Map<string, WebGame>();

  constructor() {
    const v1 = loadTapis();
    const service = (v1.Table as grpc.ServiceClientConstructor).service;
    const unary =
      (fn: (req: Any) => Any) =>
      (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>): void => {
        let reply: Any;
        try {
          reply = fn(call.request);
        } catch (e) {
          cb(grpcError(e));
          return;
        }
        cb(null, reply);
      };
    this.server.addService(service, {
      Describe: unary((r) => this.service.describe(r)),
      Join: unary((r) => this.service.join(r)),
      Act: unary((r) => this.service.act(r)),
      Watch: (call: grpc.ServerWritableStream<Any, Any>) => {
        let stop: () => void;
        try {
          stop = this.service.watch(call.request, (u) => call.write(u));
        } catch (e) {
          const err = grpcError(e);
          call.destroy(Object.assign(new Error(err.details), err));
          return;
        }
        call.on('cancelled', stop);
        call.on('close', stop);
        call.on('error', stop);
      },
    });
  }

  // `web` is the game's browser module; without it the table is gRPC only.
  add(table: Table<any>, web?: WebGame): void {
    this.service.tables.set(table.id, table);
    if (web) this.#web.set(table.id, web);
  }

  // Resolves to the bound port (useful with port 0).
  async listen(address: string): Promise<number> {
    const port = await new Promise<number>((resolve, reject) => {
      this.server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
    const [, v6, name = v6] = /^(?:\[(.*)\]|([^:]+)):\d+$/.exec(address) ?? [];
    for (const a of await ipv4(name)) this.listening.push({ address: a, port });
    return port;
  }

  // Serves the browser client and its websocket. Resolves to the bound port.
  // `hostNames` are the public names it may be reached under, if any.
  listenWeb(port: number, bind = '0.0.0.0', hostNames: string[] = []): Promise<number> {
    this.#gateway ??= new Gateway(this.service, this.#web);
    return this.#gateway.listen(port, bind, hostNames);
  }

  async close(): Promise<void> {
    this.listening.length = 0;
    for (const t of this.service.tables.values()) t.close();
    await this.#gateway?.close();
    await new Promise<void>((resolve) => this.server.tryShutdown(() => resolve()));
  }
}
