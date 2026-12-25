/** Which tools coc-server is told to run itself, and what it may ask back for. The endpoint is a Rust test (`rust/server/tests/agent_tools.rs`). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const front = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<object>(),
    storeOwner: () => 'server',
    internalChannel: () => ({ call: front.call }),
}));

import { CocToolBridgeServer } from '../../../src/agents/llm-tools/bridge-server';
import { CocToolRuntime } from '../../../src/agents/llm-tools/coc-tool-runtime';
import { runScriptCall, runServedOperation, runTurnTool, serveRustTurn, serveTurn, settleTurnTool } from '../../../src/agents/llm-tools/server-bridge';
import { agentToolsFrontRegistration } from '../../../src/server/llm-tools/front-registration';
import { defineTool, heldForApproval, scriptsServedByCocServer, servedByCocServer, type Tool } from '../../../src/agents/types';

const tool = (name: string) => defineTool(name, { description: name, handler: async () => `${name} ran in Node` });
const served = (name: string): Tool<unknown> => servedByCocServer(tool(name), {
    context: () => ({ processId: 'chat' }),
    host: invocation => ({
        whoami: async (...args: unknown[]) => [invocation.sessionId, ...args],
        fail: async () => { throw new TypeError('no such chat'); },
    }),
});
const calls = (op: string) => front.call.mock.calls.filter(call => call[1] === op).map(call => call[2]);

describe('tools served by coc-server', () => {
    beforeEach(() => {
        front.call.mockReset();
        front.call.mockResolvedValue({ token: 't', endpoint: 'http://127.0.0.1:1', mcpUrl: 'http://127.0.0.1:1/mcp' });
    });

    it('gives a tool its context only when coc-server may run it, never one with another handler', async () => {
        const held = served('held');
        const gated = { ...held, handler: async () => 'asked first' };
        const runtime = new CocToolRuntime([served('mine'), tool('nodes'), gated], { sessionId: 's' });
        const bridge = new CocToolBridgeServer();
        const registration = await bridge.register(runtime);
        expect(registration).toMatchObject({ token: 't', mcpUrl: 'http://127.0.0.1:1/mcp' });
        expect([bridge.activeCount, bridge.endpoint]).toEqual([1, 'http://127.0.0.1:1']);

        const [{ turn, tools }] = calls('register');
        expect(tools.map((t: { name: string; context?: object }) => [t.name, t.context])).toEqual([
            ['mine', { processId: 'chat' }], ['nodes', undefined], ['held', undefined],
        ]);
        expect(await runTurnTool(turn, 'held', {})).toMatchObject({ content: [{ text: 'asked first' }] });

        const ask = (name: string, op: string) => runServedOperation(turn, name, JSON.stringify({ op, args: [1] }));
        expect(JSON.parse((await ask('mine', 'whoami'))!)).toEqual({ ok: ['s', 1] });
        expect(JSON.parse((await ask('mine', 'fail'))!)).toEqual({ error: { message: 'no such chat', name: 'TypeError' } });
        expect(JSON.parse((await ask('mine', 'other'))!).error.message).toBe('mine has no operation other');
        expect(await ask('held', 'whoami')).toBeUndefined();

        registration.unregister();
        registration.unregister();
        expect(calls('unregister')).toHaveLength(1);
        expect([bridge.activeCount, bridge.endpoint]).toEqual([0, null]);
    });

    it('ends the tools at the Stop, not only once the turn is over', async () => {
        const stop = new AbortController();
        const first = new CocToolRuntime([served('mine')], { signal: stop.signal });
        const registration = await new CocToolBridgeServer().register(first);
        const [{ id, turn }] = calls('register');
        expect(calls('end')).toEqual([]);
        stop.abort();
        expect(calls('end')).toEqual([{ id, turn }]);

        // The next turn's under the same address, too.
        const next = new AbortController();
        await registration.replace(new CocToolRuntime([served('mine')], { signal: next.signal }));
        next.abort();
        expect(calls('end').at(-1)).toEqual({ id, turn: calls('replace')[0].turn });
        registration.unregister();
    });

    describe('a tool the user has to approve', () => {
        const refusal = { textResultForLlm: 'denied', resultType: 'denied' as const, error: 'denied' };
        const gated = (name: string, inner = served(name)) => {
            const approval = vi.fn(async (args: any) => args.ok ? undefined : refusal);
            return { approval, tool: heldForApproval(inner, { ...inner, handler: async () => 'asked first' }, approval) };
        };

        it('runs in coc-server once settled here', async () => {
            const { tool: held, approval } = gated('held');
            const runtime = new CocToolRuntime([served('mine'), held]);
            const tools = serveTurn('a', runtime);
            expect(tools).toMatchObject([{ name: 'mine', approval: false }, { name: 'held', approval: true, context: { processId: 'chat' } }]);
            const settle = agentToolsFrontRegistration().queries!['agent-tool-approval'];
            expect(await settle({ turn: 'a', id: 'row', name: 'held', arguments: { ok: 1 } })).toEqual({ allowed: true });
            expect(approval.mock.calls[0]).toMatchObject([{ ok: 1 }, { toolCallId: 'row', toolName: 'held' }]);
            expect(await settleTurnTool('a', undefined, 'held', {})).toEqual({ content: [{ type: 'text', text: 'denied' }], isError: true });
            // Nothing to settle, so nothing is allowed.
            expect(await settleTurnTool('a', undefined, 'mine', { ok: 1 })).toMatchObject({ isError: true });
            approval.mockRejectedValueOnce(new Error('no card'));
            expect(await settleTurnTool('a', undefined, 'held', { ok: 1 })).toMatchObject({ isError: true, content: [{ text: 'no card' }] });
        });

        it('is refused when the turn ended before the answer', async () => {
            const { tool: held, approval } = gated('held');
            const runtime = new CocToolRuntime([held]);
            serveTurn('b', runtime);
            let approve!: () => void;
            approval.mockReturnValueOnce(new Promise(resolve => { approve = () => resolve(undefined); }));
            const settled = settleTurnTool('b', undefined, 'held', { ok: 1 });
            runtime.dispose();
            approve();
            expect(await settled).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('turn has ended') }] });
            expect(await settleTurnTool('b', undefined, 'held', { ok: 1 })).toMatchObject({ isError: true });
        });

        it('may be a script, or a tool only scripts call', async () => {
            const { tool: inner } = gated('mcp_call');
            const { tool: script } = gated('run_tool_script', scriptsServedByCocServer(tool('run_tool_script'), [inner]));
            const [offered] = serveRustTurn('c', 'chat', new CocToolRuntime([script]));
            expect(offered).toMatchObject({ approval: true, scripts: { tools: [{ name: 'mcp_call', approval: true, context: {} }] } });
            for (const name of ['mcp_call', 'run_tool_script']) {
                expect(await settleTurnTool('c', undefined, name, { ok: 1 })).toEqual({ allowed: true });
            }
        });
    });

    describe('tool scripts', () => {
        const inScript = (signals: AbortSignal[] = []) => defineTool('mcp_call', {
            description: 'only in scripts',
            handler: (args, { toolCallId, signal }) => new Promise(resolve => {
                signals.push(signal!);
                if (args === null || !(args as { wait?: boolean }).wait) resolve(`${toolCallId} ran`);
            }),
        });
        const names = (tools: object[]) => (tools as { name: string }[]).map(({ name }) => name);

        it('run in coc-server for a turn that runs there, with the tools they may call', async () => {
            const script = scriptsServedByCocServer(tool('run_tool_script'), [served('mine'), inScript()]);
            const runtime = new CocToolRuntime([served('mine'), script], { sessionId: 's' });
            const [mine, { scripts }] = serveRustTurn('t', 'chat', runtime) as { scripts?: { tools: object[] } }[];
            expect(mine.scripts).toBeUndefined();
            expect(scripts).toMatchObject({ chat: 'chat', node: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } });
            expect(names(scripts!.tools)).toEqual(['mine', 'mcp_call']);
            expect(scripts!.tools[0]).toMatchObject({ context: { processId: 'chat' } });

            const signal = new AbortController().signal;
            expect(await runScriptCall('t', 'id', 'mcp_call', {}, signal)).toMatchObject({ content: [{ text: 'id ran' }] });
            // Only a script may call it.
            expect(await runTurnTool('t', 'mcp_call', {})).toMatchObject({ isError: true });
            runtime.dispose();
            expect(await runScriptCall('t', 'id', 'mcp_call', {}, signal)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('turn has ended') }] });
        });

        it('coc-server may ask for what a tool only scripts call needs', async () => {
            const runtime = new CocToolRuntime([scriptsServedByCocServer(tool('run_tool_script'), [served('mcp_call')])], { sessionId: 's' });
            const whoami = JSON.stringify({ op: 'whoami', args: [1] });
            serveRustTurn('x', 'chat', runtime);
            expect(JSON.parse((await runServedOperation('x', 'mcp_call', whoami))!)).toEqual({ ok: ['s', 1] });
            runtime.dispose();
            expect(await runServedOperation('x', 'mcp_call', whoami)).toBeUndefined();
        });

        it('a call ends with its script', async () => {
            const signals: AbortSignal[] = [];
            const script = scriptsServedByCocServer(tool('run_tool_script'), [inScript(signals)]);
            serveRustTurn('u', 'chat', new CocToolRuntime([script]));
            const stream = agentToolsFrontRegistration().streams!['agent-script-call'];
            const lines: unknown[] = [];
            stream({ turn: 'u', id: '1', name: 'mcp_call', arguments: {} }, line => lines.push(line));
            await vi.waitFor(() => expect(lines).toEqual([{ content: [{ type: 'text', text: '1 ran' }], isError: false }]));
            const end = stream({ turn: 'u', id: '2', name: 'mcp_call', arguments: { wait: true } }, line => lines.push(line))!;
            await vi.waitFor(() => expect(signals).toHaveLength(2));
            expect(signals[1].aborted).toBe(false);
            end();
            expect(signals[1].aborted).toBe(true);
        });

        it('stay here for a turn that runs here, and when their tool has another handler', () => {
            const script = scriptsServedByCocServer(tool('run_tool_script'), [inScript()]);
            const gated = { ...script, handler: async () => 'asked first' };
            for (const tools of [serveTurn('v', new CocToolRuntime([script])), serveRustTurn('w', 'chat', new CocToolRuntime([gated]))]) {
                expect(tools).toHaveLength(1);
                expect(tools[0]).not.toHaveProperty('scripts');
            }
        });
    });

    it('a turn that ended is told to coc-server and can not be called; the next one takes its place', async () => {
        const first = new CocToolRuntime([tool('a')], {});
        const registration = await new CocToolBridgeServer().register(first);
        const [{ id, turn }] = calls('register');
        first.dispose();
        expect(calls('end')).toEqual([{ id, turn }]);
        expect(await runTurnTool(turn, 'a', {})).toBeUndefined();

        await registration.replace(new CocToolRuntime([tool('b')], {}));
        const [next] = calls('replace');
        expect(next.id).toBe(id);
        expect(next.turn).not.toBe(turn);
        expect(await runTurnTool(next.turn, 'b', {})).toMatchObject({ content: [{ text: 'b ran in Node' }] });

        registration.unregister();
        await registration.replace(new CocToolRuntime([tool('c')], {}));
        expect(calls('replace')).toHaveLength(1);
    });

    it('a refused registration fails the turn', async () => {
        front.call.mockRejectedValue(new Error('coc-server is gone'));
        const bridge = new CocToolBridgeServer();
        await expect(bridge.register(new CocToolRuntime([tool('a')], {}))).rejects.toThrow('coc-server is gone');
        expect(bridge.activeCount).toBe(0);
    });
});
