// A fake `codex app-server --listen stdio://` for CodexClient tests (Rust and coc-native TS).
// Speaks the JSON-RPC subset CoC uses, shaped like codex-cli 0.170.0.
// A prompt containing "wait" holds its turn open until it is steered or
// interrupted. FAKE_CODEX_LOG, when set, gets one line per spawn and request.
import readline from 'node:readline';
import fs from 'node:fs';

const log = (line) => { if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, line + '\n'); };
log('spawn');
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const notify = (method, params) => send({ method, params });
let threadSeq = 0;
let turnSeq = 0;
let itemSeq = 0;
const active = new Map(); // threadId -> turnId (held turns)
const loaded = new Set();
const textOf = (input) => input.filter(p => p.type === 'text').map(p => p.text).join(' ');

/** An agentMessage streamed as deltas; `text` may be longer than the deltas. */
function streamMessage(threadId, turnId, deltas, text) {
    const id = `msg-${++itemSeq}`;
    notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id, text: '' } });
    for (const delta of deltas) notify('item/agentMessage/delta', { threadId, turnId, itemId: id, delta });
    notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id, text } });
}

function finish(threadId, turnId, text) {
    const id = `msg-${++itemSeq}`;
    notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id, text: '' } });
    notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id, text } });
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: {
        last: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 1 },
        total: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 1 },
        modelContextWindow: null } });
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', error: null } });
    active.delete(threadId);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method) log(`${msg.method}${msg.params?.config ? ' config' : ''}`);
    switch (msg.method) {
        case 'initialize':
            return send({ id: msg.id, result: { userAgent: 'fake' } });
        case 'thread/start': {
            const id = `thread-${++threadSeq}`;
            loaded.add(id);
            return send({ id: msg.id, result: { thread: { id } } });
        }
        case 'thread/resume':
            loaded.add(msg.params.threadId);
            return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
        case 'turn/start': {
            const { threadId, input } = msg.params;
            if (!loaded.has(threadId)) return send({ id: msg.id, error: { code: -32600, message: 'thread not loaded' } });
            const turnId = `turn-${++turnSeq}`;
            send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
            notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
            const text = textOf(input);
            notify('item/completed', { threadId, turnId, item: { type: 'userMessage', id: `u-${++itemSeq}`, content: input } });
            if (text.includes('fail')) {
                notify('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { message: 'model refused' } } });
                return;
            }
            if (text.includes('files')) {
                const item = { type: 'fileChange', id: `f-${++itemSeq}`, status: 'completed', changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: '+a' }] };
                notify('item/started', { threadId, turnId, item: { ...item, status: 'inProgress' } });
                notify('item/completed', { threadId, turnId, item });
                notify('turn/plan/updated', { threadId, turnId, explanation: null, plan: [{ step: 'write a.txt', status: 'completed' }, { step: 'test', status: 'pending' }] });
            }
            if (text.includes('stream')) {
                streamMessage(threadId, turnId, ['Hel', 'lo'], 'Hello');
                // The completed text carries a tail the deltas missed.
                streamMessage(threadId, turnId, ['World'], 'World!');
                return finish(threadId, turnId, 'done');
            }
            if (text.includes('wait')) { active.set(threadId, turnId); return; }
            return finish(threadId, turnId, `echo: ${text}`);
        }
        case 'turn/steer': {
            const { threadId, expectedTurnId, input } = msg.params;
            const turnId = active.get(threadId);
            if (!turnId || turnId !== expectedTurnId) {
                return send({ id: msg.id, error: { code: -32600, message: `expected active turn id \`${expectedTurnId}\` but found \`${turnId}\`` } });
            }
            send({ id: msg.id, result: { turnId } });
            notify('item/completed', { threadId, turnId, item: { type: 'userMessage', id: `u-${++itemSeq}`, content: input } });
            return finish(threadId, turnId, `steered: ${textOf(input)}`);
        }
        case 'turn/interrupt': {
            const { threadId, turnId } = msg.params;
            send({ id: msg.id, result: {} });
            active.delete(threadId);
            notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted', error: null } });
            return;
        }
        default:
            if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'unknown' } });
    }
});
