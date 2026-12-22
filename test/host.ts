import { type Game, GameError, hostMain } from '../src/index.ts';

// Say a number up to `top`; saying `top` wins.
const high = (top: number): Game<{ winner: number | null; said: number[] }> => ({
  id: 'high',
  version: '1',
  minSeats: 2,
  maxSeats: 2,
  setup: () => ({ winner: null, said: [] }),
  act(s, { seat, args }) {
    if (typeof args !== 'number' || args > top) throw new GameError(`up to ${top}`);
    s.said.push(args);
    if (args === top) s.winner = seat;
    return s;
  },
  globalScene: (s) => ({ said: s.said }),
  outcome: (s) => (s.winner === null ? null : { winners: [s.winner], draw: false }),
});

await hostMain(
  (v) => {
    if (!Number.isInteger(Number(v.top))) throw new Error('--top is a number');
    return high(Number(v.top));
  },
  {
    id: 'high',
    web: { title: 'High', module: new URL('./browser/guess-web.ts', import.meta.url) },
    extra: { top: { type: 'string', default: '10' } },
  },
);
