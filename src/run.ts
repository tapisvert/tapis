import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import qrcode from 'qrcode-generator';
import type { Game } from './game.ts';
import type { Json } from './json.ts';
import { lanAddresses, type WebGame } from './gateway.ts';
import { Host } from './server.ts';
import { type SavedTable, Table } from './table.ts';

export interface ServeOptions {
  id: string;            // table id, also part of the addresses
  web: WebGame;
  seats?: number;
  bind?: string;         // default 0.0.0.0
  port?: number;         // gRPC, default 7474
  webPort?: number;      // browsers, default 8080
  save?: string;         // file to keep the table in, so a restart goes on with it
  resume?: SavedTable;   // the table to go on with
  settings?: Json;       // kept in the file beside the table
  hostNames?: string[];  // public names, for a table behind a tunnel or a proxy
  print?: (line: string) => void;
}

// The usual host process: one table, open to browsers and to gRPC clients,
// with the addresses and a QR code printed for the people around it.
export async function serveGame<S>(game: Game<S>, o: ServeOptions): Promise<{ host: Host; table: Table<S>; port: number; webPort: number }> {
  const print = o.print ?? console.log;
  const bind = o.bind ?? '0.0.0.0';
  const host = new Host();
  let keeper: Keeper | null = null;
  const onChange = () => keeper?.changed();
  const table: Table<S> = o.resume ? Table.restore(game, o.resume, { onChange }) : new Table(game, { id: o.id, seats: o.seats, onChange });
  host.add(table, o.web);
  const webPort = await host.listenWeb(o.webPort ?? 8080, bind, o.hostNames);
  const port = await host.listen(`${bind.includes(':') ? `[${bind}]` : bind}:${o.port ?? 7474}`);
  // Only now is it certain that no other host has this port, and with it the file.
  if (o.save) {
    keeper = keep(o.save, table, o.settings ?? null);
    process.on('exit', keeper.flush);
    if (o.resume) keeper.changed();
  }
  const everywhere = bind === '0.0.0.0' || bind === '::';
  const lan = everywhere ? await lanAddresses() : [bind];
  const page = (a: string) => `http://${a}:${webPort}/`;
  print(`${o.web.title} is open.`);
  if (lan.length) {
    print(`\nPlayers open this in a browser on the same network:\n`);
    print(terminalQr(page(lan[0])));
    print(`  ${page(lan[0])}`);
    if (lan.length > 1) print(`\nIf that one does not open, try ${lan.slice(1).map(page).join(' or ')}`);
    if (everywhere) watchAddress(lan[0], (a) => print(`\nThis computer has a new address. Players open ${page(a)} and take their seats there.\n\n${terminalQr(page(a))}`));
    print(`\nFor a screen everybody can see, open ${page(lan[0])}t/${encodeURIComponent(o.id)}/table`);
  } else {
    print(`\nNo network found, so only this machine can play: ${page('localhost')}`);
  }
  print(`\ngRPC clients: port ${port}, table "${o.id}". Stop with Ctrl-C.`);
  return { host, table, port, webPort };
}

// Says when the first address is gone, which happens when a VPN comes up or the
// wifi changes. The players' pages are tied to the old one.
function watchAddress(first: string, tell: (address: string) => void): void {
  setInterval(async () => {
    const now = await lanAddresses();
    if (!now.length || now.includes(first)) return;
    first = now[0];
    tell(first);
  }, 5000).unref();
}

interface SaveFile {
  table: SavedTable;
  settings: Json;
}

interface Keeper {
  changed(): void;
  flush(): void;
}

// Writes the table a moment after each change and when the process stops,
// whole or not at all.
function keep(file: string, table: Table<any>, settings: Json): Keeper {
  let due: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (due) clearTimeout(due);
    due = null;
    try {
      if (table.phase !== 'playing') {
        rmSync(file, { force: true });
        return;
      }
      const content: SaveFile = { table: table.save(), settings };
      writeFileSync(`${file}.new`, JSON.stringify(content), { mode: 0o600 });
      renameSync(`${file}.new`, file);
    } catch (e) {
      console.error(`could not save the table: ${(e as Error).message}`);
    }
  };
  return { flush, changed: () => void (due ??= setTimeout(flush, 100)) };
}

function saved(file: string): SaveFile | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null; // nothing was interrupted
  }
  try {
    return JSON.parse(text) as SaveFile;
  } catch {
    console.log(`Cannot read the interrupted game in ${file}, so this is a new one.`);
    return null;
  }
}

// Two modules per character cell, dark on light whatever the terminal's
// colours are.
export function terminalQr(text: string): string {
  const qr = qrcode(0, 'L');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  const lines: string[] = [];
  for (let r = -2; r < n + 2; r += 2) {
    let line = '\x1b[30;107m';
    for (let c = -2; c < n + 2; c++) {
      const top = dark(r, c);
      const low = dark(r + 1, c);
      line += top && low ? '█' : top ? '▀' : low ? '▄' : ' ';
    }
    lines.push(line + '\x1b[0m');
  }
  return lines.join('\n');
}

export const HOST_OPTIONS = `  --web-port N    port for browsers, default 8080
  --port N        port for gRPC clients, default 7474
  --bind ADDR     listen on one address only
  --host-name H   a public name the page may be opened under, repeatable
  --new           do not go on with a game that was interrupted`;

// serveGame() with its options read from the command line. `extra` adds
// options of the game's own; their values come back in `values`. A mistake
// or a busy port ends the process with a message.
export async function hostMain<S>(
  game: Game<S> | ((values: Record<string, string | boolean | string[] | undefined>) => Game<S>),
  o: { id: string; web: WebGame; args?: string[]; extra?: ParseArgsOptionsConfig; extraHelp?: string },
): Promise<Awaited<ReturnType<typeof serveGame<S>>> & { values: Record<string, unknown> }> {
  const help = `options:\n${o.extraHelp ? `${o.extraHelp}\n` : ''}${HOST_OPTIONS}`;
  try {
    const { values } = parseArgs({
      args: o.args ?? process.argv.slice(2),
      options: {
        port: { type: 'string', default: '7474' },
        'web-port': { type: 'string', default: '8080' },
        bind: { type: 'string', default: '0.0.0.0' },
        'host-name': { type: 'string', multiple: true, default: [] },
        new: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
        ...o.extra,
      },
    });
    const v = values as Record<string, any>;
    if (v.help) {
      console.log(help);
      process.exit(0);
    }
    const port = (name: string): number => {
      const n = Number(v[name]);
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`--${name} needs a port number, not "${v[name]}"`);
      return n;
    };
    // A game that was going on when the host stopped goes on, with the settings
    // it was started with.
    const dir = process.env.TAPIS_HOME ?? join(homedir(), '.tapis');
    // One file per port: that is what tells hosts on one machine apart, and what
    // the players' browsers come back to.
    const file = join(dir, `${o.id}-${port('web-port')}.json`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = v.new ? null : saved(file);
    const own = Object.fromEntries(Object.keys(o.extra ?? {}).map((k) => [k, v[k]]));
    const make = (settings: object) => (typeof game === 'function' ? game({ ...v, ...settings }) : game);
    let settings: object = own;
    let rules = make(own);
    let resume: SavedTable | undefined;
    if (old) {
      try {
        const as = make(old.settings as object);
        if (old.table.gameVersion !== as.version) throw new Error(`it was played with version ${old.table.gameVersion} of the rules`);
        [rules, settings, resume] = [as, old.settings as object, old.table];
      } catch (e) {
        console.log(`Not going on with the interrupted game: ${(e as Error).message}.`);
      }
    }
    // Let the exit handler save the last moves.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(0));
    const served = await serveGame(rules, {
      id: o.id,
      web: o.web,
      save: file,
      settings: settings as Json,
      resume,
      port: port('port'),
      webPort: port('web-port'),
      bind: v.bind,
      hostNames: v['host-name'],
    });
    if (resume) console.log(`\nGoing on with the game of ${resume.seats.map((s) => s.name).join(', ')}. To start afresh, stop and add --new.`);
    return { ...served, values: v };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { port?: number };
    const busy = err.code === 'EADDRINUSE' ? err.port : /EADDRINUSE.*:(\d+)/.exec(err.message)?.[1];
    console.error(busy ? `Port ${busy} is already in use. Pick another with --web-port or --port.` : `${err.message}\n\n${help}`);
    process.exit(1);
  }
}
