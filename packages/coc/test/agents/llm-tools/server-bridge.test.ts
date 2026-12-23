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
import { runServedOperation, runTurnTool } from '../../../src/agents/llm-tools/server-bridge';
import { defineTool, servedByCocServer, type Tool } from '../../../src/agents/types';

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

    it('gives a tool its context only when coc-server may run it, never one held for approval', async () => {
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
