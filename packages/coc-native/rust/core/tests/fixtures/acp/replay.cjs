// Replays one scenarios.json entry against an ACP connection implementation
// and returns the transcript golden.json pins. Shared by generate-golden.cjs
// (the pre-port TypeScript `AcpConnection`) and coc-native's
// test/acp-parity.test.ts (the native one); rust/core/tests/acp.rs mirrors it.
//
// Client actions: {request, tag, params?} (fire, record its outcome)
//   | {notify, params} | {settle} (all requests settled) | {exit} (onExit)
//   | {closed} (record `connection.closed`) | {sleep: ms} | {dispose}.
// `{"$repeat": [text, n]}` in params expands to text repeated n times.
//
// Transcript: `events` (notifications and agent requests, in order),
// `settled` (request outcomes, in order), `exit` (the onExit reason),
// `closed` (each {closed} probe) and `received` (lines the agent read).
// Strings over 256 UTF-16 units are summarized as {$long, head, tail}.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const FAKE_AGENT = path.join(__dirname, 'fake-agent.cjs');
const SCENARIOS = path.join(__dirname, 'scenarios.json');

function expand(value) {
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === 'object') {
        if (Array.isArray(value.$repeat)) return value.$repeat[0].repeat(value.$repeat[1]);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
    }
    return value;
}

function summarize(value) {
    if (typeof value === 'string') {
        return value.length > 256 ? { $long: value.length, head: value.slice(0, 16), tail: value.slice(-16) } : value;
    }
    if (Array.isArray(value)) return value.map(summarize);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, summarize(v)]));
    }
    return value === undefined ? '<undefined>' : value;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, what) {
    const deadline = Date.now() + 15_000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await sleep(5);
    }
}

/** `impl` is `{ AcpConnection, AcpRpcError }`. */
async function replay(impl, name, scenario) {
    const { AcpConnection, AcpRpcError } = impl;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-replay-'));
    const log = path.join(dir, 'received.log');
    const transcript = { events: [], settled: [], exit: null, closed: [], received: [] };
    let outstanding = 0;
    const onRequest = async (method, params) => {
        transcript.events.push(['request', method, params]);
        switch (method) {
            case 'client/ok': return { echo: params };
            case 'client/undefined': return undefined;
            case 'client/rpcError': throw new AcpRpcError(-32001, 'nope');
            case 'client/throw': throw new Error('kaboom');
            case 'client/slow': await sleep(50); return { slow: true };
            default: throw new AcpRpcError(-32601, `Method not found: ${method}`);
        }
    };
    const connection = new AcpConnection({
        command: scenario.command ?? process.execPath,
        args: scenario.command ? [] : [FAKE_AGENT, SCENARIOS, name],
        cwd: dir,
        env: { ...process.env, ACP_FAKE_LOG: log },
        onNotification: (method, params) => transcript.events.push(['notification', method, params]),
        onRequest,
        onExit: reason => { transcript.exit = reason; },
    });
    try {
        for (const action of scenario.client) {
            if ('request' in action) {
                outstanding++;
                const params = 'params' in action ? expand(action.params) : undefined;
                connection.request(action.request, params).then(
                    result => transcript.settled.push(['resolved', action.tag, result]),
                    err => transcript.settled.push(['rejected', action.tag, err.name, err.code ?? null, err.message, err.data]),
                ).finally(() => { outstanding--; });
            } else if ('notify' in action) {
                connection.notify(action.notify, expand(action.params));
            } else if ('settle' in action) {
                await waitFor(() => outstanding === 0, 'requests to settle');
            } else if ('exit' in action) {
                await waitFor(() => transcript.exit !== null, 'the exit');
            } else if ('closed' in action) {
                transcript.closed.push(connection.closed);
            } else if ('sleep' in action) {
                await sleep(action.sleep);
            } else if ('dispose' in action) {
                connection.dispose();
            }
        }
        await sleep(20);
    } finally {
        connection.dispose();
    }
    if (fs.existsSync(log)) {
        transcript.received = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    // Windows may still hold the folder for a moment after dispose's taskkill.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    return summarize(transcript);
}

function scenarios() {
    return JSON.parse(fs.readFileSync(SCENARIOS, 'utf8'));
}

module.exports = { replay, scenarios };
