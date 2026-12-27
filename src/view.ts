import { verifyReveal } from './commit.ts';
import { applyPatch } from './diff.ts';
import type { Outcome } from './game.ts';
import type { Json } from './json.ts';
import type { Phase, Scene, SeatInfo, Update } from './table.ts';

export interface View {
  version: number;
  phase: Phase;
  gameNumber: number;
  seat: number | null;
  claim: number | null; // the seat asked for, see Table.claim()
  now: number;          // host clock at the last update
  global: Json;
  local: Json;
  seats: SeatInfo[];
  deadlines: { id: string; at: number }[];
  outcome: Outcome | null;
  tableScreens: number; // connected screens that everybody at the table sees
  options: Record<string, string>; // by the option's id, see Game.options
  commitments: Map<string, string>;
  revealed: Map<string, Json>;
}

// Folds a stream of Updates into the current view, checking every reveal
// against the commitment received for it. Usable by any client, native or
// browser.
export class ViewTracker {
  view: View = {
    version: 0,
    phase: 'waiting',
    gameNumber: 0,
    seat: null,
    claim: null,
    now: 0,
    global: null,
    local: null,
    seats: [],
    deadlines: [],
    outcome: null,
    tableScreens: 0,
    options: {},
    commitments: new Map(),
    revealed: new Map(),
  };

  apply(u: Update): View {
    const v = this.view;
    if (u.gameNumber !== v.gameNumber) {
      v.global = null;
      v.local = null;
      v.commitments = new Map();
      v.revealed = new Map();
    }
    if (u.seat === null) v.local = null;
    const fold = (prev: Json, s: Scene | undefined) => (!s ? prev : 'snapshot' in s ? s.snapshot : applyPatch(prev, s.patch));
    v.global = fold(v.global, u.global);
    v.local = fold(v.local, u.local);
    v.version = u.version;
    v.phase = u.phase;
    v.gameNumber = u.gameNumber;
    v.seat = u.seat;
    v.claim = u.claim;
    v.now = u.now;
    v.seats = u.seats;
    v.deadlines = u.deadlines;
    v.outcome = u.outcome;
    v.tableScreens = u.tableScreens;
    v.options = u.options;
    for (const c of u.commitments) {
      const known = v.commitments.get(c.id);
      if (known && known !== c.hash) throw new Error(`commitment ${c.id} changed`);
      v.commitments.set(c.id, c.hash);
    }
    for (const r of u.reveals) {
      const hash = v.commitments.get(r.id);
      if (!hash || !verifyReveal(hash, r.salt, r.value)) throw new Error(`reveal ${r.id} does not match its commitment`);
      v.revealed.set(r.id, r.value);
    }
    return v;
  }
}
