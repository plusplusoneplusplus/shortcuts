import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    CanvasExtensionHost, isExtensionScriptTool, validateExtensionScriptTools,
    type CanvasExtensionHostStartOptions, type ConversationOutputEvent, type ConversationSnapshot,
} from '../src/canvas-extension-host';

/** An extension without the SDK: `on(method, handler)` answers the host, `ask` and `cancel` call it. */
const EXTENSION = `
const handlers = {}, waiting = new Map(), events = [];
let next = 1, input = Buffer.alloc(0);
const write = message => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
    process.stdout.write(body);
};
const start = (method, params) => {
    const id = next++;
    write({ id, method, params: { sessionId: process.env.SESSION_ID, ...params } });
    return { id, done: new Promise(resolve => waiting.set(id, resolve)) };
};
const ask = async (method, params) => (await start(method, params).done);
process.stdin.on('data', async chunk => {
    input = Buffer.concat([input, chunk]);
    for (;;) {
        const head = input.indexOf('\\r\\n\\r\\n');
        if (head < 0) return;
        const length = Number(/Content-Length: (\\d+)/i.exec(input.subarray(0, head).toString())[1]);
        if (input.length < head + 4 + length) return;
        const message = JSON.parse(input.subarray(head + 4, head + 4 + length).toString());
        input = input.subarray(head + 4 + length);
        if (message.method === 'session.event') onEvent(message.params.event);
        else if (message.method === 'canvas.action.invoke') {
            const { actionName, input } = message.params;
            Promise.resolve(actions[actionName](input)).then(result => write({ id: message.id, result }));
        } else if (message.method) write({ id: message.id, result: {} });
        else { waiting.get(message.id)?.(message.error ? { error: message.error } : message.result); waiting.delete(message.id); }
    }
});
const onEvent = event => {
    events.push(event.type);
    const { requestId, toolName, arguments: args, commandName } = event.data;
    if (event.type === 'external_tool.requested' && toolName === 'echo') ask('session.tools.handlePendingToolCall', { requestId, result: args.text });
    if (event.type === 'command.execute') ask('session.commands.handlePendingCommand', { requestId, ...(event.data.args === 'bad' ? { error: 'Bad command' } : {}) });
};
const actions = {
    events: () => events,
    ask: ({ method, params }) => ask(method, params),
    cancelledReply: async () => {
        const reply = start('session.sendAndWait', { prompt: 'never' });
        write({ method: '$/cancelRequest', params: { id: reply.id } });
        return reply.done;
    },
};
const joined = await ask('session.resume', {
    canvases: [{ id: 'c', displayName: 'C', description: 'Canvas' }], hooks: false,
    tools: [{ name: 'echo', description: 'Echo' }, { name: 'mute', hasHandler: true }, { name: 'bad name' }, { name: 'gone', hasHandler: false }],
    commands: [{ name: 'go' }, { name: 'bad name' }],
});
if (joined.error) process.exit(3);
`;

describe('canvas extension host', () => {
    let root: string;
    let options: CanvasExtensionHostStartOptions;
    const hosts: CanvasExtensionHost[] = [];

    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'coc-canvas-ext-host-')));
        const extensionPath = path.join(root, 'extension.mjs');
        await fs.writeFile(extensionPath, EXTENSION);
        options = {
            extension: { extensionKey: 'ws:plain', name: 'plain', ownerWorkspaceId: 'ws', extensionPath, cwd: root, contentHash: 'plain' },
            workspaceId: 'ws', processId: 'chat', dataDir: path.join(root, 'data'), log: vi.fn(),
            send: vi.fn(async () => ({ messageId: 'm1', turnIndex: 0, content: 'hi' })),
            ephemeralQuery: async () => ({ answer: 'One' }), timeoutMs: 20_000,
        };
    });

    afterEach(async () => {
        await Promise.all(hosts.splice(0).map(host => host.dispose()));
        await fs.rm(root, { recursive: true, force: true });
    });

    async function start(overrides: Partial<CanvasExtensionHostStartOptions> = {}) {
        const host = await CanvasExtensionHost.start({ ...options, ...overrides }, { sdkResolverUrl: 'data:text/javascript,', protocolVersion: 3 });
        hosts.push(host);
        const ask = (method: string, params: object = {}) => host.invoke({ canvasId: 'c', instanceId: 'i', actionName: 'ask', input: { method, params } });
        return { host, ask };
    }

    it('keeps the tools and commands CoC can run and runs them through session events', async () => {
        const { host } = await start();
        expect(host.declarations).toEqual([{ id: 'c', displayName: 'C', description: 'Canvas' }]);
        expect(host.tools).toEqual([{ name: 'echo', description: 'Echo' }, { name: 'mute' }]);
        expect(host.commands).toEqual([{ name: 'go', description: '' }]);
        expect(await host.callTool({ name: 'echo', arguments: { text: 'hello' }, toolCallId: 't1' })).toBe('hello');
        await expect(host.callTool({ name: 'nope', arguments: {}, toolCallId: 't2' })).rejects.toThrow('Unknown extension tool: nope');
        await host.runCommand('go', 'now');
        await expect(host.runCommand('go', 'bad')).rejects.toThrow('Bad command');
        await expect(host.runCommand('nope', '')).rejects.toThrow('Unknown extension command: nope');
        const controller = new AbortController();
        const cancelled = host.callTool({ name: 'mute', arguments: {}, toolCallId: 't3' }, controller.signal);
        controller.abort(new Error('Stopped by the turn'));
        await expect(cancelled).rejects.toThrow('Stopped by the turn');
        expect(await host.invoke({ canvasId: 'c', instanceId: 'i', actionName: 'events' })).toEqual([
            'external_tool.requested', 'external_tool.completed', 'command.execute', 'command.completed',
            'command.execute', 'command.completed', 'external_tool.requested', 'external_tool.completed',
        ]);
    });

    it('answers sendAndWait from the conversation and lets the extension cancel it', async () => {
        let listener!: (event: ConversationOutputEvent) => void;
        const conversation: ConversationSnapshot = { status: 'completed', turns: [
            { role: 'user', turnIndex: 0, content: 'hi' }, { role: 'assistant', turnIndex: 1, content: 'hello there' },
        ] };
        const { host, ask } = await start({ events: { subscribe: next => { listener = next; return () => {}; }, read: async () => conversation } });
        const reply = ask('session.sendAndWait', { prompt: 'hi' });
        await vi.waitFor(() => expect(options.send).toHaveBeenCalledExactlyOnceWith('hi'));
        listener({ type: 'complete', status: 'completed' } as ConversationOutputEvent);
        expect(await reply).toMatchObject({ response: { type: 'assistant.message', data: { content: 'hello there' } } });
        expect(await host.invoke({ canvasId: 'c', instanceId: 'i', actionName: 'cancelledReply' }))
            .toEqual({ error: { code: -32603, message: 'Request session.sendAndWait failed with message: Request cancelled' } });
    });

    it('reports a failed callback and what this conversation cannot answer', async () => {
        const { ask } = await start({ send: async () => { throw new Error('Chat is gone'); } });
        const refused = (method: string, message: string) => ({ error: { code: -32603, message: `Request ${method} failed with message: ${message}` } });
        expect(await ask('session.send', { prompt: 'x' })).toEqual(refused('session.send', 'Chat is gone'));
        expect(await ask('session.mcp.list')).toEqual(refused('session.mcp.list', 'Canvas extension MCP server list is unavailable'));
        expect(await ask('session.tools.getCurrentMetadata'))
            .toEqual(refused('session.tools.getCurrentMetadata', 'Canvas extension tool metadata is unavailable'));
        expect(await ask('session.send')).toEqual({ error: { code: -32602, message: 'Expected prompt' } });
        // Without a conversation to follow, its methods do not exist.
        expect(await ask('session.mode.get')).toEqual({ error: { code: -32601, message: 'Method not found: session.mode.get' } });
    });

    it('runs tool scripts within the declared tools and revokes them on close', async () => {
        const signals: AbortSignal[] = [];
        const runScript = vi.fn(async (request: { code: string }, _tools: readonly string[], signal: AbortSignal) => {
            signals.push(signal);
            if (request.code === 'wait') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            return { ok: !signal.aborted };
        });
        const { host, ask } = await start({ runScript });
        const run = (requestId: string, code: string, extra: object = {}) => ask('coc.toolScripts.v1.run', { requestId, code, ...extra });
        expect(await run('r0', 'x')).toMatchObject({ ok: false, code: 'unavailable' });
        expect(await ask('coc.toolScripts.v1.register', { tools: ['nope'] })).toMatchObject({ error: { code: -32602 } });
        expect(await ask('coc.toolScripts.v1.register', { tools: ['get_conversation'] })).toEqual({ version: 1 });
        expect(await run('r1', 'x', { state: { a: 1 } })).toEqual({ ok: true });
        expect(runScript.mock.calls[0].slice(0, 2)).toEqual([{ code: 'x', state: { a: 1 } }, ['get_conversation']]);
        expect(await run('r2', ' ')).toMatchObject({ error: { code: -32602 } });
        expect(await run('r2', 'x', { tools: [] })).toMatchObject({ error: { message: 'Invalid tool script identity or fields' } });
        const pending = run('r3', 'wait');
        await vi.waitFor(() => expect(signals).toHaveLength(2));
        expect(await run('r3', 'x')).toMatchObject({ error: { message: expect.stringContaining('Duplicate requestId') } });
        await host.close({ canvasId: 'c', instanceId: 'i' });
        expect(await pending).toEqual({ ok: false });
        expect(signals[1].aborted).toBe(true);
    });

    it('stops an extension that is cancelled while it starts', async () => {
        await fs.writeFile(options.extension.extensionPath, 'setInterval(() => {}, 1000);');
        const controller = new AbortController();
        const starting = start({ signal: controller.signal });
        setTimeout(() => controller.abort(), 50);
        await expect(starting).rejects.toThrow('Canvas extension stopped');
        await expect(start({ signal: controller.signal })).rejects.toThrow('abort');
    });
});

describe('extension script tools', () => {
    it('accepts registered read-only tools only', () => {
        expect(isExtensionScriptTool('get_conversation')).toBe(true);
        expect(isExtensionScriptTool('run_tool_script')).toBe(false);
        expect(isExtensionScriptTool('nope')).toBe(false);
        expect(validateExtensionScriptTools(undefined)).toEqual({ ok: true, tools: [] });
        expect(validateExtensionScriptTools(['get_conversation'])).toEqual({ ok: true, tools: ['get_conversation'] });
        expect(validateExtensionScriptTools('get_conversation')).toEqual({ ok: false, error: 'tools must be an array of tool names' });
        expect(validateExtensionScriptTools(['get_conversation', 'get_conversation'])).toEqual({ ok: false, error: 'tools lists "get_conversation" more than once' });
    });
});
