// How often does Windows name a parent that is not one? Reads only.
import { spawn, execFileSync } from 'child_process';
import { once } from 'events';
import { createRequire } from 'module';
const native = createRequire(import.meta.url)(process.argv[2]);
const rows = () => JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command',
  "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; born=if($_.CreationDate){$_.CreationDate.ToUniversalTime().Ticks.ToString()}else{''} } } | ConvertTo-Json -Compress"], { encoding: 'utf8', maxBuffer: 1 << 26 }));
const look = label => {
  const all = rows(), by = new Map(all.map(r => [r.pid, r]));
  const gone = all.filter(r => r.ppid && !by.has(r.ppid));
  const stale = all.filter(r => by.get(r.ppid)?.born && r.born && BigInt(by.get(r.ppid).born) > BigInt(r.born));
  console.log(label, 'processes', all.length, 'whose parent is gone', gone.length, gone.map(r => `${r.name}:${r.pid}<${r.ppid}`).join(' '));
  console.log(label, 'whose named parent is younger', stale.length, stale.map(r => `${r.name}:${r.pid}<${by.get(r.ppid).name}:${r.ppid}`).join(' '));
  return gone;
};
look('start');
let made = 0, wrong = 0, empty = 0; const until = Date.now() + 8 * 60_000;
while (made < 12000 && Date.now() < until && wrong + empty < 8) {
  const batch = Array.from({ length: 40 }, () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore' }));
  await Promise.all(batch.map(c => once(c, 'spawn')));
  const trees = await Promise.all(batch.map(c => native.captureProcessTree(c.pid)));
  for (const tree of trees) {
    made++;
    const strangers = tree.members.filter(m => m.pid !== tree.rootPid && !/conhost/i.test(m.name));
    if (!tree.members.length) { empty++; console.log('EMPTY capture', tree.rootPid); }
    if (strangers.length) {
      wrong++;
      const started = await Promise.all(tree.members.map(async m => { let alive = true; try { process.kill(m.pid, 0); } catch (e) { alive = e.code; } return { ...m, started: await native.processStartedAt(m.pid), alive }; }));
      console.log('WRONG capture', tree.rootPid, JSON.stringify(started));
    }
  }
  const ended = Promise.all(batch.map(c => once(c, 'exit')));
  batch.forEach(c => c.kill());
  await ended;
}
console.log({ made, wrong, empty });
look('end');
