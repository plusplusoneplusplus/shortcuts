// Replays one scenarios.json entry against a Codex app-server connection
// implementation and returns the transcript golden.json pins. Shared by
// generate-golden.cjs (the pre-port TypeScript `CodexAppServerConnection`)
// and coc-native's test/codex-app-server-boundary.test.ts (the native one);
// rust/core/tests/codex_app_server.rs mirrors it. The server side is the ACP
// fixtures' scripted agent (../acp/fake-agent.cjs), which ignores the
// `app-server --listen stdio://` arguments.
//
// Client actions: {start, tag} (record start()'s outcome)
//   | {request, tag, params?, timeoutMs?} (fire, record its outcome)
//   | {notify, params} | {settle} (all requests settled) | {exit} (onExit_)
//   | {alive} (record `connection.alive`) | {sleep: ms} | {close}.
// `{"$repeat": [text, n]}` in params expands to text repeated n times.
//
// Transcript: `events` (notifications, in order), `settled` (request
// outcomes, in order: message and `code`), `exit` (the onExit_ message),
// `alive` (each probe), `logs` (logger.debug calls) and `received` (lines the
// server read). Strings over 256 UTF-16 units are summarized as
// {$long, head, tail}.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const FAKE_SERVER = path.join(__dirname, '..', 'acp', 'fake-agent.cjs');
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

/** `impl` is `{ CodexAppServerConnection }`. */
async function replay(impl, name, scenario) {
    const { CodexAppServerConnection } = impl;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-replay-'));
    const log = path.join(dir, 'received.log');
    const transcript = { events: [], settled: [], exit: null, alive: [], logs: [], received: [] };
    let outstanding = 0;
    const logger = { debug: (obj, msg) => transcript.logs.push([obj, msg]) };
    const connection = new CodexAppServerConnection({
        command: scenario.command ?? process.execPath,
        prefixArgs: scenario.command ? [] : [FAKE_SERVER, SCENARIOS, name],
        env: { ...process.env, ACP_FAKE_LOG: log },
    }, logger);
    connection.onNotification((method, params) => transcript.events.push([method, params]));
    connection.onExit_(error => { transcript.exit = error.message; });
    const track = (tag, promise) => {
        outstanding++;
        promise.then(
            result => transcript.settled.push(['resolved', tag, result]),
            err => transcript.settled.push(['rejected', tag, err.message, err.code]),
        ).finally(() => { outstanding--; });
    };
    try {
        for (const action of scenario.client) {
            if ('start' in action) {
                track(action.tag, connection.start());
            } else if ('request' in action) {
                const params = 'params' in action ? expand(action.params) : undefined;
                track(action.tag, 'timeoutMs' in action
                    ? connection.request(action.request, params, action.timeoutMs)
                    : connection.request(action.request, params));
            } else if ('notify' in action) {
                connection.notify(action.notify, expand(action.params));
            } else if ('settle' in action) {
                await waitFor(() => outstanding === 0, 'requests to settle');
            } else if ('exit' in action) {
                await waitFor(() => transcript.exit !== null, 'the exit');
            } else if ('alive' in action) {
                transcript.alive.push(connection.alive);
            } else if ('sleep' in action) {
                await sleep(action.sleep);
            } else if ('close' in action) {
                connection.close();
            }
        }
        await sleep(20);
    } finally {
        connection.close();
    }
    // Let a close's kill land before reading what the server logged.
    await sleep(20);
    if (fs.existsSync(log)) {
        transcript.received = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return summarize(transcript);
}

function scenarios() {
    return JSON.parse(fs.readFileSync(SCENARIOS, 'utf8'));
}

module.exports = { replay, scenarios };
