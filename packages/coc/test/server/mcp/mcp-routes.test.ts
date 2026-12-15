import { describe, it, expect, vi, afterEach } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { isLoopbackRequest, createMcpRequestHandler, createRemoteChatToolsSource } from '../../../src/server/mcp/mcp-routes';
import { createChatToolsServer } from '../../../src/server/mcp/chat-tools';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ChatToolsClient } from '../../../src/server/mcp/chat-tools';

let server: http.Server | undefined;
afterEach(async () => {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
});

async function start(enabled: { value: boolean }): Promise<{ url: string; port: number }> {
    const api = {
        workspaces: { list: vi.fn(async () => ({ workspaces: [{ id: 'ws1', name: 'Repo', rootPath: '/repo' }] })) },
    } as unknown as ChatToolsClient;
    const handleMcp = createMcpRequestHandler({ isEnabled: () => enabled.value, getClient: () => api });
    server = http.createServer((req, res) => {
        if (!handleMcp(req, res)) {
            res.statusCode = 418;
            res.end('fallthrough');
        }
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return { url: `http://127.0.0.1:${port}/mcp`, port };
}

function rawPost(port: number, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, res => {
            res.resume();
            resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
    });
}

describe('/mcp route', () => {
    it('serves the chat tools over Streamable HTTP', async () => {
        const { url } = await start({ value: true });
        const client = new Client({ name: 'test', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(url)));
        try {
            const { tools } = await client.listTools();
            expect(tools.map(t => t.name)).toContain('send_message');
            const result = await client.callTool({ name: 'list_workspaces', arguments: {} }) as { content: Array<{ text: string }> };
            expect(JSON.parse(result.content[0].text)).toEqual({
                workspaces: [{ id: 'ws1', name: 'Repo', rootPath: '/repo', server: 'local' }],
                servers: [{ server: 'local', online: true }],
            });
        } finally {
            await client.close();
        }
    });

    it('answers 404 while switched off and serves again once on, without restart', async () => {
        const enabled = { value: false };
        const { port } = await start(enabled);
        expect(await rawPost(port, {})).toBe(404);
        enabled.value = true;
        expect(await rawPost(port, {})).toBe(200);
    });

    it('rejects non-loopback Host and Origin headers', async () => {
        const { port } = await start({ value: true });
        expect(await rawPost(port, { host: 'evil.example:80' })).toBe(403);
        expect(await rawPost(port, { origin: 'http://evil.example' })).toBe(403);
        expect(await rawPost(port, { host: `localhost:${port}`, origin: `http://localhost:${port}` })).toBe(200);
    });

    it('leaves other paths to the main router', async () => {
        const { port } = await start({ value: true });
        const res = await fetch(`http://127.0.0.1:${port}/mcp-other`);
        expect(res.status).toBe(418);
        const withQuery = await fetch(`http://127.0.0.1:${port}/mcp?x=1`, { headers: { accept: 'text/event-stream' } });
        expect(withQuery.status).toBe(405);
    });

    it('answers 405 to GET in stateless mode', async () => {
        const { url } = await start({ value: true });
        const res = await fetch(url, { headers: { accept: 'text/event-stream' } });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('POST');
    });
});

describe('isLoopbackRequest', () => {
    const req = (remoteAddress: string, headers: Record<string, string>) =>
        ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

    it.each([
        ['127.0.0.1', { host: '127.0.0.1:4000' }, true],
        ['::ffff:127.0.0.1', { host: 'localhost:4000' }, true],
        ['::1', { host: '[::1]:4000', origin: 'http://localhost:5173' }, true],
        ['192.168.1.5', { host: '127.0.0.1:4000' }, false],
        ['127.0.0.1', { host: '192.168.1.2:4000' }, false],
        ['127.0.0.1', { host: 'localhost.evil.com' }, false],
        ['127.0.0.1', {}, false],
        ['127.0.0.1', { host: 'localhost:4000', origin: 'https://evil.com' }, false],
    ])('%s %j → %s', (address, headers, expected) => {
        expect(isLoopbackRequest(req(address, headers as Record<string, string>))).toBe(expected);
    });
});

describe('createRemoteChatToolsSource', () => {
    it('gives a client only to servers with an effective URL and reuses it per URL', () => {
        const servers: any[] = [
            { id: 'b', label: 'B', kind: 'url', effectiveUrl: 'http://127.0.0.1:5001' },
            { id: 'c', kind: 'devtunnel' },
        ];
        const getRemotes = createRemoteChatToolsSource({ list: () => servers });
        const first = getRemotes();
        expect(first.map(r => ({ id: r.id, name: r.name, hasClient: !!r.client }))).toEqual([
            { id: 'b', name: 'B', hasClient: true },
            { id: 'c', name: 'c', hasClient: false },
        ]);
        expect(getRemotes()[0].client).toBe(first[0].client);
        servers[0] = { ...servers[0], effectiveUrl: 'http://127.0.0.1:5002' };
        expect(getRemotes()[0].client).not.toBe(first[0].client);
    });

    it('lists a real remote CoC server\'s workspaces (ProjectService.ListRepos) through list_workspaces', async () => {
        server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.method === 'POST' && req.url === '/rpc/coc.v1.ProjectService/ListRepos') {
                res.end(JSON.stringify({ repos: [{ id: 'wsB', name: 'B repo', rootPath: '/b', copyPath: '/b' }] }));
            } else {
                res.statusCode = 404;
                res.end('{}');
            }
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
        const port = (server.address() as AddressInfo).port;
        const local = { workspaces: { list: vi.fn(async () => ({ workspaces: [] })) } } as unknown as ChatToolsClient;
        const getRemotes = createRemoteChatToolsSource({ list: () => [{ id: 'b', label: 'B', kind: 'url', effectiveUrl: `http://127.0.0.1:${port}` } as any] });
        const mcp = createChatToolsServer(local, { getRemotes });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await mcp.connect(serverTransport);
        const client = new Client({ name: 'test', version: '1.0.0' });
        await client.connect(clientTransport);
        try {
            const result = await client.callTool({ name: 'list_workspaces', arguments: {} }) as { content: Array<{ text: string }> };
            expect(JSON.parse(result.content[0].text)).toEqual({
                workspaces: [{ id: 'remote:b:wsB', name: 'B repo', server: 'B' }],
                servers: [{ server: 'local', online: true }, { server: 'B', serverId: 'b', online: true }],
            });
        } finally {
            await client.close();
        }
    });
});
