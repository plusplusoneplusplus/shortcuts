import * as net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeCocToolBridgeServer, type CocToolBridgeRequest } from '../src/coc-tool-bridge';

async function post(url: string, token: string | undefined, body: unknown): Promise<{ status: number; type: string | null; text: string }> {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
    });
    return { status: response.status, type: response.headers.get('content-type'), text: await response.text() };
}

/**
 * Whether a new connection to the endpoint is refused. The listener closes
 * on its own task after the stop, so give it a moment; a pooled keep-alive
 * connection (what `fetch` reuses) may still be served, by design.
 */
async function refusesConnections(endpoint: string): Promise<boolean> {
    const { hostname, port } = new URL(endpoint);
    for (let attempt = 0; attempt < 50; attempt++) {
        const refused = await new Promise<boolean>(resolve => {
            const socket = net.connect(Number(port), hostname);
            socket.once('connect', () => { socket.destroy(); resolve(false); });
            socket.once('error', () => resolve(true));
        });
        if (refused) return true;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
}

describe('NativeCocToolBridgeServer', () => {
    const servers: NativeCocToolBridgeServer[] = [];
    afterEach(() => {
        for (const server of servers.splice(0)) server.closeAll();
    });
    function server(heartbeatMs?: number): NativeCocToolBridgeServer {
        const created = new NativeCocToolBridgeServer(heartbeatMs);
        servers.push(created);
        return created;
    }

    it('asks the host for tools and calls over /mcp, streaming the call as SSE', async () => {
        const seen: CocToolBridgeRequest[] = [];
        const bridge = server(10);
        const reg = await bridge.register(async (request) => {
            seen.push(request);
            if (request.op === 'list') return { tools: [{ name: 'ask_user', description: 'Ask', inputSchema: { type: 'object' } }] };
            await new Promise(resolve => setTimeout(resolve, 60));
            return { content: [{ type: 'text', text: `answer for ${request.name}` }], isError: false };
        });
        expect(reg.mcpUrl).toBe(`${reg.endpoint}/mcp`);
        expect(bridge.activeCount).toBe(1);

        const list = await post(reg.mcpUrl, reg.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        expect(JSON.parse(list.text).result.tools[0].name).toBe('ask_user');

        const call = await post(reg.mcpUrl, reg.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_user', arguments: { q: 'why' } } });
        expect(call.type).toBe('text/event-stream');
        expect(call.text).toContain(': keep-alive');
        const data = call.text.split('\n').find(line => line.startsWith('data: '))!;
        expect(JSON.parse(data.slice(6))).toEqual({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'answer for ask_user' }], isError: false } });
        expect(seen).toEqual([{ op: 'list' }, { op: 'call', name: 'ask_user', arguments: { q: 'why' } }]);
    });

    it('turns a host that throws into an error result for the model and a 500 on /call', async () => {
        const bridge = server();
        const reg = await bridge.register(() => { throw new Error('runtime gone'); });
        const call = await post(reg.mcpUrl, reg.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 't' } });
        const data = call.text.split('\n').find(line => line.startsWith('data: '))!;
        const result = JSON.parse(data.slice(6)).result;
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('runtime gone');
        const direct = await post(`${reg.endpoint}/call`, reg.token, { name: 't' });
        expect(direct.status).toBe(500);
        expect(JSON.parse(direct.text).error).toContain('runtime gone');
    });

    it('rejects an unknown token and stops after the last registration', async () => {
        const bridge = server();
        const reg = await bridge.register(() => ({ tools: [] }));
        expect((await post(`${reg.endpoint}/list`, 'wrong', {})).status).toBe(401);
        expect(bridge.unregister(reg.token)).toBe(true);
        expect(bridge.unregister(reg.token)).toBe(false);
        expect(bridge.endpoint).toBeNull();
        expect(bridge.activeCount).toBe(0);
        expect(await refusesConnections(reg.endpoint)).toBe(true);
    });
});
