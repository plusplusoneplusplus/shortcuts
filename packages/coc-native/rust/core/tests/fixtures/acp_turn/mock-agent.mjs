#!/usr/bin/env node
/**
 * Mock ACP v1 agent for tests: newline-delimited JSON-RPC on stdio.
 *
 * Behaviour is scripted by keywords in the prompt text:
 *   (default)   streams "Echo: <prompt>" in two chunks, plus a thought chunk
 *   TOOL        a tool call that streams output then completes
 *   TOOLFAIL    a tool call that fails
 *   PERMISSION  asks session/request_permission, then reports the chosen option
 *   HANG        never finishes until session/cancel arrives
 *   USAGE       sends a usage_update
 *   SLOW[<ms>]  waits 300ms, or that long, before replying
 *   ERROR       fails the prompt with a JSON-RPC error
 *   INFO        replies with JSON describing argv, the session and its MCP servers
 *   CRASH       exits the process mid-turn
 *   PARENT      replies with the id of the process that started the agent
 *   COCTOOL <name> [<json>]  calls that tool on its first HTTP MCP server and replies with the answer, unless the turn was stopped meanwhile
 *   COCLIST     replies with the tools of that server
 *
 * Env: MOCK_ACP_NO_LOAD=1 drops the loadSession capability;
 *      MOCK_ACP_SYSTEM_PROMPT=1 advertises sessionCapabilities.systemPrompt;
 *      MOCK_ACP_PROTOCOL=<n> answers initialize with that protocol version.
 */
import * as readline from 'node:readline';

const sessions = new Map();
const pendingClientRequests = new Map();
let nextId = 1000;
let initialized = false;

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const text = (sessionId, kind, t) => update(sessionId, { sessionUpdate: kind, content: { type: 'text', text: t } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function requestClient(method, params) {
    const id = nextId++;
    send({ jsonrpc: '2.0', id, method, params });
    return new Promise(resolve => pendingClientRequests.set(id, resolve));
}

function openSession(sessionId, params) {
    const session = { id: sessionId, cwd: params.cwd, mcpServers: params.mcpServers ?? [], systemPrompt: params.systemPrompt, history: [], cancel: null };
    sessions.set(sessionId, session);
    return session;
}

async function runPrompt(session, params) {
    const blocks = params.prompt ?? [];
    const promptText = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
    const images = blocks.filter(b => b.type === 'image').length;
    session.history.push(promptText);
    const sid = session.id;
    let cancelled = false;
    const cancelledPromise = new Promise(resolve => { session.cancel = () => { cancelled = true; resolve(); }; });

    if (promptText.includes('ERROR')) {
        const err = new Error('mock failure');
        err.code = -32603;
        throw err;
    }
    if (promptText.includes('CRASH')) {
        text(sid, 'agent_message_chunk', 'about to crash');
        setTimeout(() => process.exit(3), 10);
        await new Promise(() => {});
    }
    if (promptText.includes('INFO')) {
        text(sid, 'agent_message_chunk', JSON.stringify({
            argv: process.argv.slice(2), sessionId: sid, cwd: session.cwd, systemPrompt: session.systemPrompt ?? null,
            mcpServers: session.mcpServers.map(s => s.name), mcpServerTypes: session.mcpServers.map(s => s.type ?? 'stdio'), turns: session.history.length, images, prompt: promptText,
        }));
        return { stopReason: 'end_turn' };
    }
    if (promptText.includes('PARENT')) {
        text(sid, 'agent_message_chunk', String(process.ppid));
        return { stopReason: 'end_turn' };
    }
    if (/COCTOOL|COCLIST/.test(promptText)) {
        const [, name, args] = /COCTOOL (\S+)(?: (\{.*\}))?/.exec(promptText) ?? [];
        const server = session.mcpServers.find(s => s.type === 'http');
        const response = await fetch(server.url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...Object.fromEntries(server.headers.map(h => [h.name, h.value])),
            },
            body: JSON.stringify({
                jsonrpc: '2.0', id: 1,
                ...(name ? { method: 'tools/call', params: { name, arguments: args ? JSON.parse(args) : { question: 'from the agent' } } } : { method: 'tools/list' }),
            }),
        });
        const answer = await response.text();
        // Like a real agent, a stopped turn says nothing more.
        if (cancelled) return { stopReason: 'cancelled' };
        text(sid, 'agent_message_chunk', answer);
        return { stopReason: 'end_turn' };
    }
    if (promptText.includes('TOOL')) {
        const fail = promptText.includes('TOOLFAIL');
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' } });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'line1\nline2' } }] });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: fail ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text: fail ? 'boom' : 'line1\nline2\ndone' } }] });
    }
    if (promptText.includes('PERMISSION')) {
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'rm -rf build', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf build' } });
        const outcome = await requestClient('session/request_permission', {
            sessionId: sid,
            toolCall: { toolCallId: 'p1', title: 'rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' } },
            options: [
                { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
                { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
                { optionId: 'no', name: 'Reject', kind: 'reject_once' },
            ],
        });
        const chosen = outcome?.outcome?.outcome === 'selected' ? outcome.outcome.optionId : 'cancelled';
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: chosen === 'no' ? 'failed' : 'completed' });
        text(sid, 'agent_message_chunk', `permission:${chosen}`);
        return { stopReason: 'end_turn' };
    }
    if (promptText.includes('USAGE')) {
        update(sid, { sessionUpdate: 'usage_update', used: 1234, size: 200000, cost: { amount: 0.5, currency: 'USD' } });
    }
    if (promptText.includes('SLOW')) {
        await sleep(Number(/SLOW(\d+)/.exec(promptText)?.[1] ?? 300));
    }
    if (promptText.includes('NOTES')) {
        text(sid, 'agent_message_chunk', 'First');
        text(sid, 'agent_message_chunk', ' note.');
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'n1', title: 'bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' } });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'n1', status: 'completed' });
        text(sid, 'agent_message_chunk', 'Second');
        text(sid, 'agent_message_chunk', ' note.');
        return { stopReason: 'end_turn' };
    }
    if (promptText.includes('HANG')) {
        text(sid, 'agent_message_chunk', 'working...');
        await cancelledPromise;
        return { stopReason: 'cancelled' };
    }
    text(sid, 'agent_thought_chunk', 'thinking');
    text(sid, 'agent_message_chunk', 'Echo: ');
    await sleep(5);
    text(sid, 'agent_message_chunk', promptText);
    return { stopReason: cancelled ? 'cancelled' : 'end_turn' };
}

async function handle(msg) {
    const { id, method, params = {} } = msg;
    switch (method) {
        case 'initialize':
            initialized = true;
            return {
                protocolVersion: Number(process.env.MOCK_ACP_PROTOCOL ?? 1),
                agentInfo: { name: 'mock-acp-agent', version: '0.0.1' },
                agentCapabilities: {
                    loadSession: process.env.MOCK_ACP_NO_LOAD !== '1',
                    promptCapabilities: { image: true },
                    mcpCapabilities: { http: process.env.MOCK_ACP_NO_HTTP !== '1', sse: false },
                    ...(process.env.MOCK_ACP_SYSTEM_PROMPT === '1' ? { sessionCapabilities: { systemPrompt: {} } } : {}),
                },
                authMethods: [],
            };
        case 'session/new': {
            if (!initialized) throw Object.assign(new Error('not initialized'), { code: -32600 });
            const sessionId = `mock-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            openSession(sessionId, params);
            return { sessionId };
        }
        case 'session/load': {
            if (process.env.MOCK_ACP_NO_LOAD === '1') throw Object.assign(new Error('Method not found'), { code: -32601 });
            if (!String(params.sessionId).startsWith('mock-')) throw Object.assign(new Error('Session not found.'), { code: -32602 });
            const session = openSession(params.sessionId, params);
            // Replay history like a real agent; the client must not surface it.
            text(session.id, 'user_message_chunk', 'earlier prompt');
            text(session.id, 'agent_message_chunk', 'REPLAYED');
            session.history.push('earlier prompt');
            return {};
        }
        case 'session/prompt': {
            const session = sessions.get(params.sessionId);
            if (!session) throw Object.assign(new Error('Unknown sessionId'), { code: -32602 });
            return runPrompt(session, params);
        }
        default:
            if (id === undefined) return undefined;
            throw Object.assign(new Error('Method not found'), { code: -32601 });
    }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === undefined) {
        pendingClientRequests.get(msg.id)?.(msg.result);
        pendingClientRequests.delete(msg.id);
        return;
    }
    if (msg.method === 'session/cancel') {
        sessions.get(msg.params?.sessionId)?.cancel?.();
        return;
    }
    Promise.resolve(handle(msg)).then(
        result => { if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result }); },
        err => { if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: err.code ?? -32603, message: err.message } }); },
    );
});
rl.on('close', () => process.exit(0));
