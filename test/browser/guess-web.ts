import { el, type GameModule } from '@tapisvert/tapis/web';

// The guessing game from fixtures.ts, drawn as plainly as possible.
export const mount: GameModule['mount'] = (root, table) => {
  const log = el('ol', { class: 'log' });
  const clock = el('p', { class: 'clock' });
  const input = el('input', { inputmode: 'numeric', 'aria-label': 'guess' });
  const form = el('form', { class: 'guess', onsubmit: (e: Event) => (e.preventDefault(), void table.act('guess', Number(input.value))) }, input, el('button', {}, 'Guess'));
  root.append(log, clock, form);
  return {
    update(v) {
      const g = v.global as any;
      log.replaceChildren(...g.guesses.map((x: any) => el('li', {}, `${x.n} ${x.hint}`)));
      clock.textContent = v.deadlines.length ? String(Math.round(v.deadlines[0].at - table.now())) : '';
      form.hidden = v.seat === null;
    },
  };
};

export const active: GameModule['active'] = (v) => [(v.global as any).turn];
