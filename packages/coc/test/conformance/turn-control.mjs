/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * runs made-up turns on the server's own process store, so tests can send the
 * live events a provider would. Takes `[step, chatId, value?]` lists as POST
 * bodies on the port it writes to COC_TURN_CONTROL.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

let store;
const turns = new Map();

const STEPS = {
    /** A turn that streams its reply, stored only when a reader asks for it. */
    start(id) {
        const turn = { content: '', timeline: [] };
        turns.set(id, turn);
        const live = () => turn.content || turn.timeline.length ? structuredClone(turn) : undefined;
        store.registerFlushHandler(id, async () => {
            if (live()) {await store.upsertStreamingTurn(id, turn.content, true, live().timeline);}
        }, live);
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
    /** A finished tool call. */
    tool(id, toolCall) {
        const at = new Date();
        turns.get(id).timeline.push({ type: 'tool-complete', timestamp: at, toolCall: { status: 'completed', startTime: at, endTime: at, ...toolCall } });
    },
    event(id, event) { store.emitProcessEvent(id, event); },
    async finish(id, status) {
        const { content, timeline } = turns.get(id);
        await store.appendConversationTurn(id, turnIndex => ({ role: 'assistant', content, timeline, timestamp: new Date(), turnIndex }), { filterStreaming: true });
        store.unregisterFlushHandler(id);
        turns.delete(id);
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
