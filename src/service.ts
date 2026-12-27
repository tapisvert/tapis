import type { Json } from './json.ts';
import { type Table, UnknownToken } from './table.ts';
import { phaseToWire, updateToWire } from './wire.ts';

type Any = Record<string, any>;

export type CallCode = 'NOT_FOUND' | 'PERMISSION_DENIED' | 'FAILED_PRECONDITION' | 'INVALID_ARGUMENT';

export class CallError extends Error {
  readonly code: CallCode;
  constructor(code: CallCode, message: string) {
    super(message);
    this.name = 'CallError';
    this.code = code;
  }
}

function asCallError(e: unknown): CallError {
  if (e instanceof CallError) return e;
  return new CallError(e instanceof UnknownToken ? 'PERMISSION_DENIED' : 'FAILED_PRECONDITION', e instanceof Error ? e.message : String(e));
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

// tapis.v1.Table over plain message objects. The gRPC server and the
// websocket gateway both call this, so the two cannot disagree.
export class TableService {
  readonly tables = new Map<string, Table<any>>();

  #table(req: Any): Table<any> {
    const t = this.tables.get(text(req.table_id));
    if (!t) throw new CallError('NOT_FOUND', 'no such table');
    return t;
  }

  describe(req: Any): Any {
    const t = this.#table(req);
    return {
      table_id: t.id,
      game_id: t.game.id,
      game_version: t.game.version,
      min_seats: t.game.minSeats,
      max_seats: t.target,
      seats: t.seats(),
      phase: phaseToWire(t.phase),
      options_json: JSON.stringify(t.game.options ?? []),
    };
  }

  join(req: Any): Any {
    const t = this.#table(req);
    try {
      if (typeof req.claim_seat === 'number') {
        const c = t.claim(req.claim_seat, text(req.claim_name));
        return { seat: c.seat, seat_token: c.token, waiting: c.waiting };
      }
      const r = t.join(text(req.name).trim().slice(0, 40), text(req.seat_token), text(req.request_id));
      return { seat: r.seat, seat_token: r.token, waiting: false };
    } catch (e) {
      throw asCallError(e);
    }
  }

  act(req: Any): Any {
    const t = this.#table(req);
    let args: Json = null;
    if (req.args_json) {
      try {
        args = JSON.parse(text(req.args_json)) as Json;
      } catch {
        throw new CallError('INVALID_ARGUMENT', 'args_json is not JSON');
      }
    }
    const r = t.act(text(req.seat_token), text(req.action), args, Number(req.expected_version) || 0);
    return { accepted: r.accepted, error: r.error ?? '', version: r.version };
  }

  watch(req: Any, send: (update: Any) => void): () => void {
    const t = this.#table(req);
    try {
      return t.watch(text(req.seat_token), (u) => send(updateToWire(u)), req.table_screen === true);
    } catch (e) {
      throw asCallError(e);
    }
  }
}
