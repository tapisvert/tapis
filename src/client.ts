import * as grpc from '@grpc/grpc-js';
import type { Json } from './json.ts';
import { loadTapis } from './proto.ts';
import type { ActResult, Phase } from './table.ts';
import { type View, ViewTracker } from './view.ts';
import { phaseFromWire, updateFromWire } from './wire.ts';

type Any = Record<string, any>;

function promisify<T>(fn: (cb: (err: grpc.ServiceError | null, res: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res))));
}

export class TapisClient {
  #stub: Any;
  readonly tableId: string;
  token = '';
  seat = -1;

  constructor(address: string, tableId: string) {
    const v1 = loadTapis();
    const Ctor = v1.Table as grpc.ServiceClientConstructor;
    this.#stub = new Ctor(address, grpc.credentials.createInsecure());
    this.tableId = tableId;
  }

  async describe(): Promise<Any & { phase: Phase }> {
    const r = await promisify<Any>((cb) => this.#stub.Describe({ table_id: this.tableId }, cb));
    return { ...r, phase: phaseFromWire(r.phase) };
  }

  async join(name: string, token = ''): Promise<{ seat: number; token: string }> {
    const r = await promisify<Any>((cb) => this.#stub.Join({ table_id: this.tableId, name, seat_token: token }, cb));
    this.token = r.seat_token;
    this.seat = r.seat;
    return { seat: r.seat, token: r.seat_token };
  }

  async act(action: string, args: Json = null, expectedVersion = 0): Promise<ActResult> {
    const r = await promisify<Any>((cb) =>
      this.#stub.Act(
        { table_id: this.tableId, seat_token: this.token, action, args_json: JSON.stringify(args), expected_version: expectedVersion },
        cb,
      ),
    );
    return { accepted: r.accepted, error: r.error || undefined, version: r.version };
  }

  // Calls onView for every update until the returned function is called. The
  // seat number can change between games when an earlier player leaves.
  watch(onView: (v: View) => void, onError?: (e: Error) => void, spectator = false): () => void {
    const tracker = new ViewTracker();
    const call = this.#stub.Watch({ table_id: this.tableId, seat_token: spectator ? '' : this.token });
    call.on('data', (w: Any) => {
      try {
        const view = tracker.apply(updateFromWire(w as any));
        if (!spectator && view.seat !== null) this.seat = view.seat;
        onView(view);
      } catch (e) {
        onError?.(e as Error);
        call.cancel();
      }
    });
    call.on('error', (e: grpc.ServiceError) => {
      if (e.code !== grpc.status.CANCELLED) onError?.(e);
    });
    return () => call.cancel();
  }

  close(): void {
    this.#stub.close();
  }
}
