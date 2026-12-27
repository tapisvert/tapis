import { ADMIT_ACTION, CLEAR_ACTION, LEAVE_ACTION, LOBBY_ACTION, OPEN_ACTION, OPTION_ACTION, START_ACTION } from '../actions.ts';
import type { Option } from '../game.ts';
import type { Json } from '../json.ts';
import type { SeatInfo } from '../table.ts';
import type { View } from '../view.ts';
import { Awake } from './awake.ts';
import { type LinkState, WebClient } from './client.ts';
import { el } from './dom.ts';

// What a game's browser module exports. The shell does the rest: joining, the
// seat token, reconnecting, who sits where, starting and restarting.
export interface GameModule {
  // Called once per game, with an empty element to draw in.
  mount(root: HTMLElement, table: TableHandle): GameScreen;
  // Seats the table is waiting for; the shell marks them.
  active?(view: View): number[];
  // One line for the end of the game. Default: who won.
  result?(view: View): string;
  // The game shows the players itself, so the shell leaves out its row of names
  // while one is running. The menu still lists them. On a phone and
  // on the big screen the bar goes too: the Menu button floats over the game's
  // top right corner.
  drawsSeats?: boolean;
  // The rules in short, for the "How to play" entry of the menu.
  help?(): Node;
  // CSS, added to the page once.
  style?: string;
}

export interface GameScreen {
  update(view: View): void;
}

export interface TableHandle {
  // "table" is the big screen everybody sees, "player" somebody's own device.
  screen: 'table' | 'player';
  // Sends an action for this device's seat. A refusal is shown to the player;
  // the result says whether it went through. The host refuses it if the table
  // changed since the last update(); pass anyVersion for an action that stays
  // right whatever the others are doing.
  act(action: string, args?: Json, anyVersion?: boolean): Promise<boolean>;
  // The host's clock in ms, comparable with view.deadlines.
  now(): number;
}

interface Config {
  tableId: string;
  title: string;
  screen: 'table' | 'player';
  joinUrls: string[];
  otherOrigins: string[];
  minSeats: number;
  maxSeats: number;
  options: Option[];
}

export function seatName(view: View, seat: number): string {
  return view.seats[seat]?.name ?? `seat ${seat + 1}`;
}

function defaultResult(v: View): string {
  const o = v.outcome;
  if (!o) return '';
  if (o.draw) return 'Draw';
  if (!o.winners.length) return v.seats.length === 1 ? 'You lose' : 'Everybody loses';
  if (v.seat !== null && o.winners.includes(v.seat)) return o.winners.length === 1 ? 'You win!' : 'You share the win!';
  const names = o.winners.map((s) => seatName(v, s));
  return `${names.join(' and ')} ${names.length === 1 ? 'wins' : 'win'}`;
}

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function startShell(app: HTMLElement, game: GameModule, config: Config): void {
  // ?as=x keeps separate seats for several players sharing one browser.
  const who = new URLSearchParams(location.search).get('as') ?? '';
  const key = `tapis.${config.tableId}.${who}`;
  const store = {
    get: (k: string) => {
      try {
        return localStorage.getItem(k) ?? '';
      } catch {
        return '';
      }
    },
    set: (k: string, v: string) => {
      try {
        if (v) localStorage.setItem(k, v);
        else localStorage.removeItem(k);
      } catch {
        // Storage can be blocked; the seat then lasts until the page closes.
      }
    },
  };
  const isTable = config.screen === 'table';

  // "Move to another device" is a link with the seat token after the "#",
  // which browsers do not send to a server.
  const moved = /^#seat=([0-9a-f]+)$/.exec(location.hash)?.[1] ?? '';
  if (moved) {
    if (!isTable) store.set(key, moved);
    history.replaceState(null, '', location.pathname + location.search);
  }

  if (game.style) document.head.append(el('style', {}, game.style));
  document.documentElement.classList.add(`on-${config.screen}`);
  document.body.classList.add(`screen-${config.screen}`);

  const strip = el('div', { class: 'strip', role: 'status', hidden: true });
  const title = el('span', { class: 'title' }, config.title);
  const menuButton = el('button', { class: 'quiet', onclick: () => openMenu() }, 'Menu');
  const bar = el('header', { class: 'bar' }, title, menuButton);
  const seats = el('ul', { class: 'seats' });
  const stage = el('main', { class: 'stage' });
  const result = el('div', { class: 'result', role: 'status', hidden: true });
  const door = el('div', { class: 'door', role: 'alert', hidden: true });
  try {
    sessionStorage.removeItem('tapis.again'); // see the page in gateway.ts
  } catch {
    // Storage can be blocked.
  }
  app.replaceChildren(strip, bar, seats, stage, result, door);

  let view: View | null = null;
  let token = isTable ? '' : store.get(key);
  let screen: GameScreen | null = null;
  let mounted = '';
  let wasMyTurn = false;
  let cameBack: { game: number; seats: boolean[] } = { game: 0, seats: [] }; // who had come back on another device
  let asking: number | null = null; // the seat this device has asked for
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let toast: HTMLElement | null = null;

  const say = (text: string) => {
    toast?.remove();
    clearTimeout(toastTimer);
    toast = el('div', { class: 'toast', role: 'alert' }, text);
    document.body.append(toast);
    toastTimer = setTimeout(() => toast?.remove(), 3500);
  };

  const awake = new Awake();
  const client = new WebClient({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
    tableId: config.tableId,
    token,
    tableScreen: isTable,
    onView(v) {
      view = v;
      awake.stir();
      if (asking !== null && v.seat !== null) {
        say(`Welcome back, ${seatName(v, v.seat)}.`);
        asking = null;
      }
      if (asking !== null && v.claim === null) {
        say('Not this time: the player is back, or somebody said no.');
        asking = null;
        // Another tab may hold a seat; what it stored is not ours to clear.
        token = store.get(key);
        client.resume(token);
      } else if (v.claim !== null) asking = v.claim;
      render(v);
      showDoor(v);
    },
    onLink: showLink,
    onToken(t) {
      token = t;
      store.set(key, t);
    },
    onLostSeat(old) {
      // Another tab may have joined again since and stored a new token.
      const other = store.get(key);
      token = other === old ? '' : other;
      if (!token) {
        store.set(key, '');
        say(asking === null ? 'This seat is no longer yours. Join again to play.' : 'That did not work. Ask again.');
        asking = null;
      }
      return token;
    },
    onError: (e) => {
      console.error(e);
      showStrip(e.message);
    },
  });

  const attempt = async (f: () => Promise<{ accepted: boolean; error?: string } | void>): Promise<boolean> => {
    try {
      const r = await f();
      if (!r || r.accepted) return true;
      say(r.error?.startsWith('stale') ? 'The table just changed. Have another look.' : (r.error ?? 'refused'));
    } catch (e) {
      say((e as Error).message);
    }
    return false;
  };
  const act = (action: string, args: Json = null) => attempt(() => client.act(action, args));
  const handle: TableHandle = {
    screen: config.screen,
    act: (action, args = null, anyVersion = false) => attempt(() => client.act(action, args, anyVersion ? 0 : (view?.version ?? 0))),
    now: () => client.now(),
  };

  // A blink on the way back from a locked screen is not worth a banner.
  let linkTimer: ReturnType<typeof setTimeout> | undefined;
  function showLink(s: LinkState): void {
    clearTimeout(linkTimer);
    if (s === 'open') showStrip('');
    else {
      linkTimer = setTimeout(() => {
        showStrip('Connection lost. Reconnecting...');
        linkTimer = setTimeout(offerOrigins, 4000);
      }, 700);
    }
  }
  // The host may be alive under another address: a VPN came up, or the wifi
  // changed. What this page has stored stays behind, so the link brings the
  // seat along.
  function offerOrigins(): void {
    if (!config.otherOrigins.length) return;
    const links = config.otherOrigins.map((o) =>
      el('a', { href: `${o}${location.pathname}${location.search}${token ? `#seat=${token}` : ''}` }, o.replace('http://', '')),
    );
    strip.append(' Or go on at ', ...links.flatMap((a, i) => (i ? [' or ', a] : [a])));
  }
  function showStrip(text: string): void {
    strip.textContent = text;
    strip.hidden = !text;
  }

  function invite(): HTMLElement {
    const first = config.joinUrls[0];
    const box = el('div', { class: 'invite' });
    const show = (url: string) => {
      box.replaceChildren(
        el('img', { src: `/qr.svg?text=${encodeURIComponent(url)}`, alt: `QR code for ${url}` }),
        el('span', { class: 'url' }, url.replace(/^http:\/\//, '').replace(/\/$/, '')),
      );
      if (config.joinUrls.length > 1) {
        const next = config.joinUrls[(config.joinUrls.indexOf(url) + 1) % config.joinUrls.length];
        box.append(el('button', { class: 'quiet', onclick: () => show(next) }, 'Phone cannot open it? Try another address'));
      }
    };
    if (first) show(first);
    else box.append(el('span', { class: 'muted' }, 'This device has no network address. Connect it to the wifi and reload.'));
    return box;
  }

  let menu: HTMLDialogElement | null = null;
  function openMenu(): void {
    menu?.remove();
    const close = () => menu?.remove();
    const items = el('div', { class: 'menu' });
    const main = () => {
      items.className = 'menu';
      const seated = view?.seat !== null && view?.seat !== undefined;
      items.replaceChildren(
        el('h2', {}, config.title),
        el('button', { class: 'quiet', onclick: () => page('Invite somebody', invite()) }, 'Invite somebody'),
        el('button', { class: 'quiet', onclick: () => page('Players', playerList()) }, 'Players'),
      );
      const { help } = game;
      if (help) items.append(el('button', { class: 'quiet', onclick: () => page('How to play', el('div', { class: 'help' }, help())) }, 'How to play'));
      if (seated) {
        items.append(
          el('button', { class: 'quiet', onclick: () => page('Move to another device', moveSeat()) }, 'Move my seat to another device'),
        );
      }
      if (view && deserted(view) && (view.phase === 'playing' || !seated) && view.seats.length) {
        items.append(el('button', { class: 'quiet', onclick: () => (close(), clearTable()) }, 'Clear the table'));
      }
      if (seated && view?.phase !== 'playing') {
        items.append(el('button', { class: 'quiet', onclick: () => (close(), void leave()) }, 'Leave the table'));
      }
      if (!isTable) items.append(el('a', { class: 'button', href: `table${location.search}` }, 'Use this device as the table'));
      else items.append(el('a', { class: 'button', href: `./${location.search}` }, 'Play on this device'));
      if (document.fullscreenEnabled) {
        items.append(el('button', { class: 'quiet', onclick: () => (close(), toggleFullscreen()) }, 'Full screen'));
      }
      items.append(el('button', { onclick: close }, 'Close'));
    };
    const page = (heading: string, body: HTMLElement) => {
      items.className = 'menu page';
      items.replaceChildren(el('h2', {}, heading), body, el('button', { onclick: main }, 'Back'));
    };
    main();
    menu = el('dialog', { onclose: close, onclick: (e: Event) => e.target === menu && close() }, items);
    document.body.append(menu);
    menu.showModal();
  }

  function playerList(): HTMLElement {
    const list = el('ul', { class: 'seats' }, ...(view ? seatItems(view, []) : []));
    return list.childElementCount ? list : el('p', {}, 'Nobody has joined yet.');
  }

  function moveSeat(): HTMLElement {
    const url = `${config.joinUrls[0] ?? location.href}#seat=${token}`;
    return el(
      'div',
      { class: 'invite' },
      el('img', { src: `/qr.svg?text=${encodeURIComponent(url)}`, alt: 'QR code that opens your seat' }),
      el('span', {}, 'Scan this with the other device. Anybody who scans it plays as you.'),
    );
  }

  function toggleFullscreen(): void {
    const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
    p.catch(() => say('Full screen is not available here.'));
  }

  async function leave(): Promise<void> {
    if (await act(LEAVE_ACTION)) {
      token = '';
      client.forget();
    }
  }

  function seatItems(v: View, active: number[]): HTMLElement[] {
    return v.seats.map((s: SeatInfo) => {
      const mine = s.seat === v.seat;
      const note = s.left ? 'left' : s.open ? 'free' : !s.connected ? 'away' : mine ? 'you' : s.moved ? 'on a new device' : '';
      const on = active.includes(s.seat);
      const item = el(
        'li',
        { class: `seat${on ? ' active' : ''}${s.connected ? '' : ' away'}`, 'data-seat': s.seat },
        el('span', { class: 'name' }, s.name),
        note && el('span', { class: 'note' }, note),
      );
      if (!s.connected && !s.open && !s.left && v.seat !== null) {
        item.append(el('button', { class: 'quiet', onclick: () => freeSeat(s, v) }, v.phase === 'playing' ? 'Replace' : 'Remove'));
      }
      return item;
    });
  }

  function freeSeat(s: SeatInfo, v: View): void {
    // The view goes on while the question is open.
    const { phase } = v;
    const question =
      v.phase === 'playing' ? `Let somebody else take over from ${s.name}? They will see what ${s.name} sees.` : `Remove ${s.name} from the table?`;
    if (confirm(question)) void act(OPEN_ACTION, { seat: s.seat, name: s.name, phase });
  }

  // For a player this device does not know, or does not know any more.
  function claimButtons(v: View): HTMLElement[] {
    if (asking !== null) return [el('span', { class: 'muted' }, `The others have to let you in as ${seatName(v, asking)}.`)];
    return v.seats
      .filter((s) => !s.connected && !s.left && !s.asked)
      .map((s) => el('button', { class: 'quiet', 'data-claim': s.seat, onclick: () => void claim(s) }, `I am ${s.name}`));
  }

  async function claim(s: SeatInfo): Promise<void> {
    await attempt(async () => {
      if (!(await client.claim(s.seat, s.name))) say(`Welcome back, ${s.name}.`);
    });
    if (view) render(view);
  }

  // Somebody else's claim, for those who sit here to answer.
  function showDoor(v: View): void {
    const asked = v.seats.filter((s) => s.asked);
    door.hidden = !asked.length || (v.seat === null && !isTable);
    door.replaceChildren(
      ...asked.map((s) =>
        el(
          'div',
          {},
          el('strong', {}, `Somebody says they are ${s.name}, on another device.`),
          v.seat === null
            ? el('span', {}, 'One of the players can let them in.')
            : el(
                'span',
                { class: 'row' },
                el('button', { onclick: () => void act(ADMIT_ACTION, { seat: s.seat, name: s.name, yes: true }) }, 'Let them in'),
                el('button', { class: 'quiet', onclick: () => void act(ADMIT_ACTION, { seat: s.seat, name: s.name, yes: false }) }, 'No'),
              ),
        ),
      ),
    );
    for (const s of v.seats) {
      const news = cameBack.game === v.gameNumber && s.moved && cameBack.seats[s.seat] === false;
      if (news && s.seat !== v.seat && (v.seat !== null || isTable)) say(`${s.name} is back, on another device.`);
    }
    cameBack = { game: v.gameNumber, seats: v.seats.map((s) => s.moved) };
  }

  // Everybody else is gone, so this device may wipe the table.
  function deserted(v: View): boolean {
    return v.seats.every((s) => s.seat === v.seat || !s.connected);
  }

  function clearTable(): void {
    if (confirm('Clear the table? The game and the seats of everybody who is away are gone.')) void act(CLEAR_ACTION);
  }

  function joinForm(label: string): HTMLElement {
    const nameKey = `tapis.name.${who}`;
    const input = el('input', { name: 'name', placeholder: 'Your name', maxlength: 40, autocomplete: 'nickname', 'aria-label': 'Your name' });
    input.value = store.get(nameKey);
    const button = el('button', {}, label);
    const form = el(
      'form',
      {
        class: 'lobby join',
        onsubmit: (e: Event) => {
          e.preventDefault();
          const name = input.value.trim();
          if (!name) {
            input.focus();
            return;
          }
          store.set(nameKey, name);
          button.disabled = true;
          const pending = store.get(`${key}.join`) || randomId();
          store.set(`${key}.join`, pending);
          void attempt(async () => {
            await client.join(name, pending);
            store.set(`${key}.join`, '');
          }).finally(() => (button.disabled = false));
        },
      },
      el('h1', {}, config.title),
      input,
      button,
    );
    return form;
  }

  // What the next game will be like. Any player may change it, and all see it.
  function optionList(v: View): HTMLElement[] {
    return config.options.map((o) =>
      el(
        'div',
        { class: 'option', role: 'radiogroup', 'aria-label': o.title },
        el('strong', {}, o.title),
        ...o.choices
          .filter((c) => !isTable || v.options[o.id] === c.value)
          .map((c) => {
            const on = v.options[o.id] === c.value;
            const words = [el('b', {}, c.title), c.text ? el('small', {}, c.text) : null];
            if (isTable) return el('span', {}, ...words);
            return el('button', { type: 'button', role: 'radio', 'data-value': `${o.id} ${c.value}`, 'aria-checked': String(on), class: on ? 'on' : 'quiet', onclick: () => void act(OPTION_ACTION, { id: o.id, value: c.value }) }, ...words);
          }),
      ),
    );
  }
  // The buttons stay, or a tap would be lost when somebody joins in the middle of it.
  function showOptions(box: Element, v: View): void {
    if (isTable || !box.childElementCount) return box.replaceChildren(...optionList(v));
    for (const b of box.querySelectorAll<HTMLElement>('[data-value]')) {
      const on = config.options.some((o) => b.dataset.value === `${o.id} ${v.options[o.id]}`);
      b.className = on ? 'on' : 'quiet';
      b.setAttribute('aria-checked', String(on));
    }
  }
  // Somebody else may have changed something a moment ago.
  const start = () =>
    void attempt(async () => {
      if (!view) return;
      const r = await client.act(START_ACTION, { phase: view.phase, options: view.options });
      // Two people tapped it, and both got what they wanted.
      return r.error === 'already started' ? undefined : r;
    });

  // The lobby is rebuilt only when it changes kind, or typing a name would be
  // interrupted by somebody else joining.
  let lobbyKind = '';
  function setLobby(kind: string, make: () => HTMLElement): void {
    if (lobbyKind === kind) return;
    lobbyKind = kind;
    screen = null;
    mounted = '';
    stage.replaceChildren(make());
  }

  function render(v: View): void {
    const present = v.seats.filter((s) => !s.left).length;
    const active = v.phase === 'playing' ? (game.active?.(v) ?? []) : [];
    const myTurn = v.seat !== null && active.includes(v.seat);
    document.title = myTurn ? `Your turn - ${config.title}` : config.title;
    seats.replaceChildren(...seatItems(v, active));
    seats.hidden = v.phase !== 'waiting' && !!game.drawsSeats;
    app.classList.toggle('own-seats', seats.hidden);
    // Phones that can, buzz when their turn comes.
    if (myTurn && !wasMyTurn) navigator.vibrate?.(60);
    wasMyTurn = myTurn;
    result.hidden = true;

    if (v.phase === 'waiting') {
      const full = present >= config.maxSeats;
      const status =
        present < config.minSeats
          ? `Waiting for ${config.minSeats - present} more player${config.minSeats - present === 1 ? '' : 's'}`
          : `${present} of up to ${config.maxSeats} players are here`;
      if (isTable) {
        setLobby('table', () => el('div', { class: 'lobby' }, el('h1', {}), invite(), el('p', { class: 'status muted' }), el('div', { class: 'options' })));
        (stage.querySelector('h1') as HTMLElement).textContent = full ? 'Everybody is here' : 'Scan to play';
        (stage.querySelector('.invite') as HTMLElement).hidden = full;
      } else if (v.seat === null) {
        setLobby('join', () => {
          const form = joinForm('Join');
          form.append(el('p', { class: 'full muted' }, 'The table is full.'), el('div', { class: 'claims' }), el('button', { type: 'button', class: 'quiet afresh', onclick: clearTable }, 'Start afresh'));
          return form;
        });
        // Hidden, for a name that is half typed.
        for (const e of stage.querySelectorAll<HTMLElement>('.join > input, .join > button:not(.afresh)')) e.hidden = full;
        (stage.querySelector('.full') as HTMLElement).hidden = !full;
        (stage.querySelector('.afresh') as HTMLElement).hidden = !full || !deserted(v);
        stage.querySelector('.claims')?.replaceChildren(...claimButtons(v).map((b) => (b.setAttribute('type', 'button'), b)));
      }
      else {
        setLobby('wait', () =>
          el(
            'div',
            { class: 'lobby' },
            el('h1', {}, 'You are in'),
            el('p', { class: 'status muted' }),
            el('div', { class: 'options' }),
            el('button', { class: 'start', onclick: start }),
            invite(),
          ),
        );
        const go = stage.querySelector('.start') as HTMLButtonElement;
        go.hidden = present < config.minSeats;
        // The code to join is on the big screen already.
        (stage.querySelector('.invite') as HTMLElement).hidden = v.tableScreens > 0 || full;
        go.textContent = `Start with ${present} players`;
      }
      const options = stage.querySelector('.options');
      if (options) showOptions(options, v);
      const p = stage.querySelector('.status');
      if (p) p.textContent = status;
      return;
    }

    lobbyKind = '';
    // The seed's commitment tells games apart even across a restart of the host.
    const id = `${v.gameNumber} ${v.commitments.get('tapis.seed')}`;
    if (!screen || mounted !== id) {
      const root = el('div', { class: 'game' });
      stage.replaceChildren(root);
      screen = game.mount(root, handle);
      mounted = id;
    }
    screen.update(v);

    const free = v.seats.find((s) => s.open);
    if (v.phase === 'playing') {
      if (v.seat === null && !isTable && free) {
        result.replaceChildren(
          el('strong', {}, `${free.name}'s seat is free`),
          el('button', { onclick: () => takeOver() }, 'Take it'),
        );
        result.hidden = false;
      } else if (v.seat === null && !isTable) {
        const claims = claimButtons(v);
        result.replaceChildren(
          el('strong', {}, claims.length ? (asking === null ? 'Lost your seat?' : 'Asking...') : 'You are watching this game.'),
          ...claims,
        );
        if (deserted(v)) result.append(el('button', { class: 'quiet', onclick: clearTable }, 'Start afresh'));
        result.hidden = false;
      } else if (v.seat === null && deserted(v)) offerClear();
      return;
    }
    result.replaceChildren(el('strong', {}, game.result?.(v) ?? defaultResult(v)));
    if (!isTable) {
      if (v.seat !== null) {
        const enough = present >= config.minSeats;
        result.append(
          el('button', { onclick: start, disabled: !enough }, enough ? 'Play again' : 'Waiting for players'),
          el('button', { class: 'quiet', onclick: () => void act(LOBBY_ACTION) }, 'Back to the lobby'),
        );
      } else if (present < config.maxSeats) result.append(el('button', { onclick: () => takeOver() }, 'Join the next game'), ...claimButtons(v));
      else if (deserted(v)) {
        offerClear();
        result.append(...claimButtons(v));
        return;
      } else result.append(...claimButtons(v));
    }
    result.hidden = false;
  }

  function offerClear(): void {
    result.replaceChildren(el('strong', {}, 'Nobody is here'), el('button', { onclick: clearTable }, 'Start afresh'));
    result.hidden = false;
  }

  function takeOver(): void {
    const box = el('dialog', { onclose: () => box.remove() });
    const form = joinForm('Join');
    form.addEventListener('submit', () => (form.querySelector('input') as HTMLInputElement).value.trim() && box.remove());
    form.append(el('button', { type: 'button', class: 'quiet', onclick: () => box.remove() }, 'Cancel'));
    box.append(form);
    document.body.append(box);
    box.showModal();
  }
}
