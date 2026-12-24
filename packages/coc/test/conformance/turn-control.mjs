/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * runs made-up turns on the server's own process store, so tests can send the
 * live events a provider would. Takes `[step, chatId, value?]` lists as POST
 * bodies on the port it writes to COC_TURN_CONTROL.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalChannel, turnWrites } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

const FAKE_CODEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

let store;
const turns = new Map();
/** Codex turns coc-server runs and writes: their thread and how they ended. */
const written = new Map();

const STEPS = {
    /** A turn that streams its reply, stored only when a reader asks for it. */
    start(id) {
        const turn = { content: '', timeline: [], stored: Promise.resolve() };
        turns.set(id, turn);
        const live = () => turn.content || turn.timeline.length ? structuredClone({ content: turn.content, timeline: turn.timeline }) : undefined;
        // One write at a time and none after the final one, as an executor does:
        // a late write would add the unfinished reply again behind the finished one.
        store.registerFlushHandler(id, () => turn.stored = turn.stored.then(async () => {
            const now = turns.get(id) === turn && live();
            if (now) {await store.upsertStreamingTurn(id, now.content, true, now.timeline);}
        }), live);
    },
    say(id, text) {
        const turn = turns.get(id);
        const last = turn.timeline.at(-1);
        turn.content += text;
        if (last?.type === 'content') {last.content += text;} else {turn.timeline.push({ type: 'content', timestamp: new Date(), content: text });}
        store.emitProcessOutput(id, text);
    },
    /** Stores the reply so far, as an executor does every few seconds. */
    store(id) { return store.requestFlush(id); },
    /** Any other change to a chat. */
    update(id, changes) { return store.updateProcess(id, changes); },
    /** A finished tool call. */
    tool(id, toolCall) {
        const at = new Date();
        turns.get(id).timeline.push({ type: 'tool-complete', timestamp: at, toolCall: { status: 'completed', startTime: at, endTime: at, ...toolCall } });
    },
    event(id, event) { store.emitProcessEvent(id, event); },
    /** A Codex turn coc-server runs and writes (COC_TURN_OWNER_CODEX=server), on the fake app-server. */
    async codex(id, prompt) {
        if (!turnWrites().attached) {store.writeTurnsWith(turnWrites());}
        await turnWrites().begin(id);
        const run = { thread: undefined, done: undefined };
        written.set(id, run);
        run.done = internalChannel().stream('codex_turns', 'run', {
            client: `tc-${id}`, idleClose: true, run: id, spawn: { command: process.execPath, prefixArgs: [FAKE_CODEX] },
            threadId: null, options: {}, inputJson: JSON.stringify(prompt), processId: id, writesTurn: true,
        }, line => { if (line.kind === 'sessionId') {run.thread = line.text;} });
        while (!run.thread) {await new Promise(resolve => setTimeout(resolve, 10));}
    },
    async steer(id, text) {
        const run = written.get(id);
        const input = JSON.stringify([{ type: 'text', text }]);
        // The turn takes a steer once it has started.
        while (!(await internalChannel().call('codex_turns', 'steer', { client: `tc-${id}`, threadId: run.thread, inputJson: input }))) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        await run.done;
    },
    async finish(id, status) {
        const { content, timeline, stored } = turns.get(id) ?? store.getLiveStreamingTurn(id);
        turns.delete(id);
        await stored;
        await store.appendConversationTurn(id, turnIndex => ({ role: 'assistant', content, timeline, timestamp: new Date(), turnIndex }), { filterStreaming: true });
        store.unregisterFlushHandler(id);
        written.delete(id);
        await store.updateProcess(id, { status, endTime: new Date(), result: content });
        store.emitProcessComplete(id, status, '1s');
    },
};

const { getWorkspaces } = SqliteProcessStore.prototype;
SqliteProcessStore.prototype.getWorkspaces = function (...args) {
    if (!store) {
        store = this;
        const server = http.createServer(async (req, res) => {
            let body = '';
            for await (const chunk of req) {body += chunk;}
            try {
                for (const [step, ...rest] of JSON.parse(body)) {await STEPS[step](...rest);}
                res.end();
            } catch (error) {
                res.writeHead(500).end(String(error?.stack ?? error));
            }
        });
        server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.COC_TURN_CONTROL, String(server.address().port)));
        server.unref();
    }
    return getWorkspaces.apply(this, args);
};
