import { advertise, discover, Host, Table, TapisClient } from '../../src/index.ts';
import { guess } from '../fixtures.ts';

// What one machine does, as a process of its own:
//   listen BIND ID...      a host with these tables; prints its port
//   advertise BIND ID...   the same, discoverable; prints its port once it is
//   discover MS            prints the hosts found, as JSON
//   connect ADDRESS ID     prints the id the table there reports
const [cmd, where, ...ids] = process.argv.slice(2);

if (cmd === 'listen' || cmd === 'advertise') {
  const host = new Host();
  for (const id of ids) host.add(new Table(guess, { id, seats: 2 }));
  const port = await host.listen(`${where}:0`);
  if (cmd === 'advertise') await advertise(host);
  console.log(port);
} else if (cmd === 'discover') {
  console.log(JSON.stringify(await discover(Number(where))));
} else if (cmd === 'connect') {
  const client = new TapisClient(where, ids[0]);
  console.log((await client.describe()).table_id);
  client.close();
}
