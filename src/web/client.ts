import type { Json } from '../json.ts';
import type { ActResult } from '../table.ts';
import { type View, ViewTracker } from '../view.ts';
import { updateFromWire } from '../wire.ts';

type Any = Record<string, any>;

export type LinkState = 'connecting' | 'open' | 'lost';

export class CallFailed extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface WebClientOptions {
  url: string;             // ws://host:port/ws
  tableId: string;
  token?: string;
  tableScreen?: boolean;   // see WatchRequest.table_screen
  onView(view: View): void;
  onLink?(state: LinkState): void;
  onToken?(token: string): void;
  // The host does not know this token any more. May return another to try.
  onLostSeat?(token: string): string;
  onError?(e: Error): void;
}

const PROBE_EVERY_MS = 5000;
const PROBE_TIMEOUT_MS = 4000;
const WAKE_TIMEOUT_MS = 1500;
const RETRY_MS = [250, 500, 1000, 2000];

// tapis.v1.Table over the host's websocket. Keeps one watch running and
// reconnects by itself: a phone's socket dies whenever its screen locks, often
// without a close event, so the client also asks the host for a sign of life.
export class WebClient {
  #o: WebClientOptions;
  #ws: WebSocket | null = null;
  #token: string;
  #unsaved = false; // a claimed seat's token, until the seat is ours
  #nextId = 1;
  #pending = new Map<number, { resolve(v: Any): void; reject(e: Error): void }>();
  #onUpdate: ((u: Any) => void) | null = null;
  #watchId = 0;
  #attempt = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #probe: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #state: LinkState = 'connecting';
  #clockOffset = 0;

  constructor(o: WebClientOptions) {
    this.#o = o;
    this.#token = o.token ?? '';
    document.addEventListener('visibilitychange', this.#wake);
    addEventListener('pageshow', this.#wake);
    addEventListener('online', this.#wake);
    this.#connect();
  }

  get state(): LinkState {
    return this.#state;
  }

  // The host's clock, for counting down to a deadline.
  now(): number {
    return Date.now() + this.#clockOffset;
  }

  close(): void {
    this.#closed = true;
    document.removeEventListener('visibilitychange', this.#wake);
    removeEventListener('pageshow', this.#wake);
    removeEventListener('online', this.#wake);
    clearTimeout(this.#retry);
    this.#drop();
  }

  // Repeat a join that failed with the same requestId, or it may take two seats.
  async join(name: string, requestId: string): Promise<void> {
    const r = await this.#call({ join: { table_id: this.#o.tableId, name, seat_token: '', request_id: requestId } });
    this.#setToken(r.join.seat_token);
    this.#watch();
  }

  // Ask for a seat back whose token is lost. True when somebody at the table
  // has to say yes first; the seat then arrives with a later view.
  async claim(seat: number, name: string): Promise<boolean> {
    const r = await this.#call({ join: { table_id: this.#o.tableId, claim_seat: seat, claim_name: name } });
    this.#token = r.join.seat_token;
    this.#unsaved = true;
    this.#watch();
    return r.join.waiting;
  }

  // Go on with another token, or none, without telling onToken.
  resume(token: string): void {
    this.#unsaved = false;
    this.#token = token;
    this.#watch();
  }

  async act(action: string, args: Json = null, expectedVersion = 0): Promise<ActResult> {
    const r = await this.#call({
      act: {
        table_id: this.#o.tableId,
        seat_token: this.#token,
        action,
        args_json: JSON.stringify(args),
        expected_version: expectedVersion,
      },
    });
    return { accepted: r.act.accepted, error: r.act.error || undefined, version: r.act.version };
  }

  // Forget the seat and go on as a spectator.
  forget(): void {
    this.#setToken('');
    this.#watch();
  }

  #lostSeat(): void {
    this.#token = this.#o.onLostSeat?.(this.#token) ?? '';
    this.#watch();
  }

  #setToken(token: string): void {
    this.#unsaved = false;
    this.#token = token;
    this.#o.onToken?.(token);
  }

  #setState(s: LinkState): void {
    if (s === this.#state) return;
    this.#state = s;
    this.#o.onLink?.(s);
  }

  #wake = (): void => {
    if (document.visibilityState !== 'visible' || this.#closed) return;
    if (this.#state === 'open') void this.#ask(WAKE_TIMEOUT_MS);
    else if (this.#state === 'lost') {
      this.#attempt = 0;
      this.#connect();
    }
  };

  #connect(): void {
    clearTimeout(this.#retry);
    this.#drop();
    const ws = new WebSocket(this.#o.url);
    this.#ws = ws;
    ws.onopen = () => {
      this.#attempt = 0;
      this.#setState('open');
      this.#watch();
      this.#schedule();
    };
    ws.onmessage = (m) => this.#receive(JSON.parse(m.data as string) as Any);
    ws.onclose = () => this.#lost();
    // A connection attempt into a sleeping network can hang for minutes.
    this.#probe = setTimeout(() => this.#lost(), PROBE_TIMEOUT_MS);
  }

  // Detach first: close() on a dead connection reports back only much later.
  #drop(): void {
    clearTimeout(this.#probe);
    const ws = this.#ws;
    this.#ws = null;
    this.#watchId = 0;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
    }
    const waiting = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of waiting) p.reject(new CallFailed('UNAVAILABLE', 'Connection lost. Check the table, then try again.'));
  }

  #lost(): void {
    this.#drop();
    if (this.#closed) return;
    this.#setState('lost');
    const wait = RETRY_MS[Math.min(this.#attempt++, RETRY_MS.length - 1)];
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => this.#connect(), wait);
  }

  #schedule(): void {
    clearTimeout(this.#probe);
    this.#probe = setTimeout(() => void this.#ask(PROBE_TIMEOUT_MS), PROBE_EVERY_MS);
  }

  async #ask(timeout: number): Promise<void> {
    clearTimeout(this.#probe);
    const ws = this.#ws;
    const timer = setTimeout(() => ws === this.#ws && this.#lost(), timeout);
    try {
      await this.#call({ describe: { table_id: this.#o.tableId } });
      if (ws === this.#ws) this.#schedule();
    } catch {
      // #drop() already rejected it, or the table is gone: the watch reports that.
    } finally {
      clearTimeout(timer);
    }
  }

  #call(body: Any): Promise<Any> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new CallFailed('UNAVAILABLE', 'Not connected to the table.'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, ...body }));
    });
  }

  #watch(): void {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (this.#watchId) ws.send(JSON.stringify({ id: this.#watchId, stop: {} }));
    const id = (this.#watchId = this.#nextId++);
    const tracker = new ViewTracker();
    this.#onUpdate = (u) => {
      const view = tracker.apply(updateFromWire(u as never));
      this.#clockOffset = view.now - Date.now();
      if (this.#unsaved && view.seat !== null) this.#setToken(this.#token);
      this.#o.onView(view);
    };
    ws.send(JSON.stringify({ id, watch: { table_id: this.#o.tableId, seat_token: this.#token, table_screen: !!this.#o.tableScreen } }));
  }

  #receive(f: Any): void {
    if (f.id === this.#watchId) {
      if (f.error?.code === 'PERMISSION_DENIED' && this.#token) this.#lostSeat();
      else if (f.error) this.#o.onError?.(new CallFailed(f.error.code, f.error.message));
      else if (f.update) {
        try {
          this.#onUpdate?.(f.update);
        } catch (e) {
          this.#o.onError?.(e as Error);
        }
      }
      return;
    }
    const p = this.#pending.get(f.id);
    if (!p) return;
    this.#pending.delete(f.id);
    if (f.error) p.reject(new CallFailed(f.error.code, f.error.message));
    else p.resolve(f);
  }
}
