import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os';
import { ChromiumProcess } from '../../packages/coc/src/server/server-browser/chromium-process.ts';
const exe = [process.env['PROGRAMFILES'] + '\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/google-chrome'].find(f => fs.existsSync(f));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const profiles = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('coc-browser-')).length;
const busy = Array.from({ length: os.cpus().length * 4 }, () => spawn(process.execPath, ['-e', 'const e=Date.now()+200000;while(Date.now()<e);'], { stdio: 'ignore' }));
const cleanups = [];
for (let i = 0; i < 12; i++) {
  let t = Date.now(), gone, inflight;
  const p = await ChromiumProcess.start({ executable: exe, args: ['--no-sandbox'], onEvent: () => {}, onExit: () => { gone = Date.now(); } });
  const start = Date.now() - t; await p.send('Target.createTarget', { url: 'data:text/html,<title>x</title><h1>hi</h1>' }); await sleep(700);
  p.send('Runtime.evaluate').catch(e => { inflight = e.message; });
  t = Date.now(); const at = t; const line = { i, start }; cleanups.push(p.stop().then(() => { line.cleaned = Date.now() - at; const done = line; console.log('cleaned', JSON.stringify(done)); })); line.gone = gone - t; await sleep(0);
  line.inflight = inflight; console.log('round', JSON.stringify(line));
}
await Promise.race([Promise.all(cleanups), sleep(90000)]);
console.log('round leftover profiles', profiles());
for (const b of busy) b.kill();
process.exit(0);
