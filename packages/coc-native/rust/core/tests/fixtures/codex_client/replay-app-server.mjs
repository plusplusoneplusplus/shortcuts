// A fake `codex app-server` that answers one turn on thread-1 with the
// notifications in FAKE_NOTIFICATIONS (JSON array of [method, params]), then
// exits 1 with "process gone" on stderr. FAKE_CODEX_LOG gets each request.
import readline from 'node:readline';
import fs from 'node:fs';

const log = (line) => { if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, line + '\n'); };
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const notifications = JSON.parse(process.env.FAKE_NOTIFICATIONS ?? '[]');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method) log(JSON.stringify([msg.method, msg.params ?? null]));
    if (msg.id === undefined) return;
    switch (msg.method) {
        case 'thread/resume':
            return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
        case 'turn/start':
            send({ id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
            for (const [method, params] of notifications) send({ method, params });
            setTimeout(() => { process.stderr.write('process gone'); process.exit(1); }, 50);
            return;
        default:
            return send({ id: msg.id, result: {} });
    }
});
