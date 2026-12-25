// Does `taskkill /T` end a stranger whose dead parent had the number of the process it ends?
// Every process here is one this script started.
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import { createRequire } from 'module';
const native = createRequire(import.meta.url)(process.argv[2]);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const orphans = new Map();
await Promise.all(Array.from({ length: 80 }, async () => {
  const code = "const c=require('child_process').spawn('ping',['-n','900','127.0.0.1'],{detached:true,stdio:'ignore'});c.unref();c.once('spawn',()=>{console.log(c.pid);process.exit(0)})";
  const parent = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; parent.stdout.on('data', d => { out += d; });
  await once(parent, 'close'); orphans.set(parent.pid, Number(out));
}));
console.log('orphans', orphans.size, [...orphans.values()].filter(alive).length);
let tries = 0, hits = 0; const until = Date.now() + 6 * 60_000;
while (hits < 4 && Date.now() < until) {
  const batch = Array.from({ length: 40 }, () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore' }));
  await Promise.all(batch.map(c => once(c, 'spawn'))); tries += 40;
  for (const c of batch.filter(c => orphans.has(c.pid))) {
    hits++; const child = orphans.get(c.pid); orphans.delete(c.pid);
    const tree = await native.captureProcessTree(c.pid);
    const before = alive(child);
    const out = spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { encoding: 'utf8' });
    await new Promise(r => setTimeout(r, 500));
    console.log('HIT', c.pid, 'stranger', child, 'captured', JSON.stringify(tree.members.map(m => [m.pid, m.name])), 'alive before', before, 'after taskkill /T', alive(child), out.stdout.trim().replace(/\s+/g, ' '), out.stderr.trim());
  }
  const ended = Promise.all(batch.map(c => c.exitCode === null && c.signalCode === null ? once(c, 'exit') : 0));
  batch.forEach(c => c.kill()); await ended;
}
for (const pid of orphans.values()) try { process.kill(pid); } catch {}
console.log({ tries, hits });
