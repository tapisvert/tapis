import qrcode from 'qrcode-generator';
import type { Game } from './game.ts';
import { lanAddresses, type WebGame } from './gateway.ts';
import { Host } from './server.ts';
import { Table } from './table.ts';

export interface ServeOptions {
  id: string;            // table id, also part of the addresses
  web: WebGame;
  seats?: number;
  bind?: string;         // default 0.0.0.0
  port?: number;         // gRPC, default 7474
  webPort?: number;      // browsers, default 8080
  print?: (line: string) => void;
}

// The usual host process: one table, open to browsers and to gRPC clients,
// with the addresses and a QR code printed for the people around it.
export async function serveGame<S>(game: Game<S>, o: ServeOptions): Promise<{ host: Host; table: Table<S>; port: number; webPort: number }> {
  const print = o.print ?? console.log;
  const bind = o.bind ?? '0.0.0.0';
  const host = new Host();
  const table = new Table(game, { id: o.id, seats: o.seats });
  host.add(table, o.web);
  const webPort = await host.listenWeb(o.webPort ?? 8080, bind);
  const port = await host.listen(`${bind}:${o.port ?? 7474}`);
  const lan = bind === '0.0.0.0' ? lanAddresses() : [bind];
  const page = (a: string) => `http://${a}:${webPort}/`;
  print(`${o.web.title} is open.`);
  if (lan.length) {
    print(`\nPlayers open this in a browser on the same network:\n`);
    print(terminalQr(page(lan[0])));
    print(lan.map((a) => `  ${page(a)}`).join('\n'));
    print(`\nFor a screen everybody can see, open ${page(lan[0])}t/${encodeURIComponent(o.id)}/table`);
  } else {
    print(`\nNo network found, so only this machine can play: ${page('localhost')}`);
  }
  print(`\ngRPC clients: port ${port}, table "${o.id}". Stop with Ctrl-C.`);
  return { host, table, port, webPort };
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
