// Generates golden.json from the TypeScript turn loop this Rust port replaced
// (`CodexAppServerClient.streamTurn` in
// packages/coc-agent-sdk/src/codex-app-server-client.ts at 0fdd25b1):
//   build packages/coc-agent-sdk at that commit, then
//   node generate-golden.cjs golden.json <that>/packages/coc-agent-sdk/dist/codex-app-server-client.js
// Each scenarios.json entry is a list of [method, params] notifications fed to
// a resumed thread ("thread-1") whose turn/start answered "turn-1". The golden
// records the events the turn yielded and how it ended: `returned`, or
// `threw` with the message (the fake process exits with "process gone" once
// the notifications run out). rust/core/src/codex/turn/tests.rs replays it
// against the native translator, packages/coc-agent-sdk's
// test/codex-app-server-turn.test.ts through the client.
'use strict';
const fs = require('fs');
const path = require('path');

async function run(Client, notifications) {
    const listeners = new Set();
    const exits = new Set();
    const connection = {
        alive: true,
        onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        onExit_(fn) { exits.add(fn); return () => exits.delete(fn); },
        async request(method) {
            if (method === 'turn/start') {
                setTimeout(() => {
                    for (const [m, p] of notifications) for (const fn of [...listeners]) fn(m, p);
                    setTimeout(() => { for (const fn of [...exits]) fn(new Error('process gone')); }, 0);
                }, 0);
                return { turn: { id: 'turn-1' } };
            }
            return {};
        },
        close() {},
    };
    const client = new Client(() => ({ command: 'codex', prefixArgs: [] }));
    client.ensureConnection = async () => connection;
    const thread = client.resumeThread('thread-1', {});
    const { events } = await thread.runStreamed('hi');
    const out = [];
    try {
        for await (const event of events) out.push(JSON.stringify(event));
        return { events: out, end: { returned: true } };
    } catch (error) {
        return { events: out, end: { threw: error.message } };
    }
}

(async () => {
    const { CodexAppServerClient } = require(path.resolve(process.argv[3]));
    const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));
    const golden = {};
    for (const [name, notifications] of Object.entries(scenarios)) {
        golden[name] = { notifications: notifications.map(([m, p]) => [m, p === undefined ? null : JSON.stringify(p)]), ...(await run(CodexAppServerClient, notifications)) };
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(golden, null, 2) + '\n');
})().catch(err => { console.error(err); process.exit(1); });
