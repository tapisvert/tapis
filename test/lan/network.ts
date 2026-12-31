import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FoundHost } from '../../src/index.ts';

const MACHINE = fileURLToPath(new URL('./machine.ts', import.meta.url));

// Starts machine.ts, on this machine or behind a command that enters another.
// Resolves to the first line it prints.
export async function run(t: TestContext, args: string[], enter: string[] = []): Promise<{ p: ChildProcess; line: string }> {
  const [cmd, ...rest] = [...enter, process.execPath, MACHINE, ...args];
  const p = spawn(cmd, rest, { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => p.kill('SIGKILL'));
  return { p, line: await firstLine(p, args.join(' ')) };
}

function firstLine(p: ChildProcess, what: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const late = setTimeout(() => reject(new Error(`${what}: nothing after 30 s\n${err}`)), 30_000);
    p.stderr?.on('data', (d) => (err += d));
    p.stdout?.on('data', (d) => {
      out += d;
      if (out.includes('\n')) resolve(out.slice(0, out.indexOf('\n')));
    });
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(late);
      reject(new Error(`${what}: exit ${code}\n${err}`)); // no effect after a line
    });
  });
}

// Two networks and three machines, as Linux network namespaces. No root needed.
//
//   one 10.99.1.2 ---- 10.99.1.1 both 10.99.2.1 ---- 10.99.2.2 two
//
// Each has a default route to a router that does not answer, so a machine
// reaches its own networks and nothing else. The namespaces last until stdin closes.
const SETUP = `
set -e
exec 3<&0
ip link set lo up
for n in 1 2; do
  unshare -n cat <&3 >/dev/null &
  pid=$!
  while [ "$(readlink /proc/$pid/ns/net)" = "$(readlink /proc/$$/ns/net)" ]; do sleep 0.05; done
  in="nsenter -t $pid -n"
  ip link add lan$n type veth peer name eth0 netns $pid
  ip addr add 10.99.$n.1/24 brd + dev lan$n
  $in ip addr add 10.99.$n.2/24 brd + dev eth0
  $in ip link set lo up
  $in ip link set eth0 up
  ip link set lan$n up
  $in ip route add default via 10.99.$n.254
  # Node does not list an interface before its link is up.
  until ip link show lan$n | grep -q 'state UP' && $in ip link show eth0 | grep -q 'state UP'; do sleep 0.05; done
  pids="$pids $pid"
done
ip route add default via 10.99.1.254
echo $$ $pids
wait
`;

const probe = spawnSync('unshare', ['-rn', 'ip', 'link', 'add', 'a0', 'type', 'veth', 'peer', 'name', 'a1'], { encoding: 'utf8' });
// CI must not skip these quietly: there they fail instead.
export const skip = probe.status !== 0 && !process.env.CI && 'needs Linux with unprivileged network namespaces (WSL2 will do)';

export interface Machine {
  listen(bind: string, ...ids: string[]): Promise<number>;
  advertise(bind: string, ...ids: string[]): Promise<number>;
  discover(): Promise<FoundHost[]>;
  connect(address: string, id: string): Promise<string>;
}

export async function twoNetworks(t: TestContext): Promise<{ both: Machine; one: Machine; two: Machine }> {
  const p = spawn('unshare', ['-rn', 'sh', '-c', SETUP], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(async () => {
    p.stdin.end();
    if (p.exitCode === null) await once(p, 'close');
  });
  const [both, one, two] = (await firstLine(p, 'network setup')).split(' ').map((pid): Machine => {
    const go = async (...args: string[]) => (await run(t, args, ['nsenter', '-t', pid, '-U', '--preserve-credentials', '-n'])).line;
    return {
      listen: async (bind, ...ids) => Number(await go('listen', bind, ...ids)),
      advertise: async (bind, ...ids) => Number(await go('advertise', bind, ...ids)),
      discover: async () => JSON.parse(await go('discover', String(LOOKUP_MS))),
      connect: (address, id) => go('connect', address, id),
    };
  });
  return { both, one, two };
}

export const LOOKUP_MS = 3000;
