import { describe, expect, it, vi } from 'vitest';
import type { CopilotClient } from '@github/copilot-sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { withSdkMcpSession, type SdkMcpSession } from '../../../src/server/llm-tools/sdk-mcp-client';

const { createFakeMcpServer } = require('./fixtures/fake-mcp-server.cjs');

function setup() {
    const session: SdkMcpSession = {
        disconnect: vi.fn(async () => {}),
        rpc: {
            mcp: {
                list: vi.fn(async () => ({ servers: [{ name: 'sample', status: 'connected', source: 'workspace' }] })),
                listTools: vi.fn(async () => ({ tools: [] })),
            },
            tools: {
                initializeAndValidate: vi.fn(async () => ({})),
                getCurrentMetadata: vi.fn(async () => ({ tools: [
                    { name: 'native-model-read', mcpServerName: 'sample', mcpToolName: 'read' },
                    { name: 'sample-write', mcpServerName: 'sample', mcpToolName: 'write' },
                    { name: 'foreign-read', mcpServerName: 'foreign', mcpToolName: 'read' },
                ] })),
                execute: vi.fn(async () => ({ resultType: 'success', textResultForLlm: 'complete',
                    structuredContent: { rows: ['complete'] } })),
            },
        },
    };
    const createSession = vi.fn(async (_config: Parameters<CopilotClient['createSession']>[0]) => session);
    const stop = vi.fn(async () => {});
    const controller = new AbortController();
    const options = {
        server: 'sample', config: { type: 'http' as const, url: 'https://example.test/mcp', tools: ['read'] },
        signal: controller.signal, isToolAllowed: (tool: string) => tool === 'read', timeoutMs: 1000,
        createClient: vi.fn(async () => ({ createSession, stop })),
    };
    return { options, session, createSession, stop, controller };
}

describe('native authenticated MCP operations', () => {
    it('passes exactly the resolved server, preserves SDK output, and stops each fresh client', async () => {
        const { options, session, createSession, stop } = setup();
        const result = await withSdkMcpSession(options,
            session => session.rpc.tools.execute({ name: 'sample-read', arguments: {} }));
        expect(result).toEqual({ resultType: 'success', textResultForLlm: 'complete', structuredContent: { rows: ['complete'] } });
        expect(createSession.mock.calls[0][0].mcpServers).toEqual({ sample: options.config });
        expect(session.disconnect).toHaveBeenCalledOnce();
        expect(stop).toHaveBeenCalledOnce();
        expect(createSession.mock.calls[0][0]).not.toHaveProperty('model');
        expect(createSession.mock.calls[0][0]).not.toHaveProperty('requestExtensions');
    });

    it('permits only policy-filtered tools on the exact server and denies native shell permissions', async () => {
        const { options, createSession, controller } = setup();
        await withSdkMcpSession(options, async () => null);
        const handler = createSession.mock.calls[0][0].onPermissionRequest!;
        const invocation = { sessionId: 'native' };
        const request = { kind: 'mcp' as const, serverName: 'sample', toolName: 'native-model-read', toolTitle: 'Read',
            readOnly: true, toolCallId: 'call-1' };
        expect(await handler(request, invocation)).toEqual({ kind: 'approve-once' });
        expect(await handler({ ...request, serverName: 'foreign' }, invocation))
            .toEqual({ kind: 'reject' });
        expect(await handler({ ...request, toolName: 'sample-write' }, invocation))
            .toEqual({ kind: 'reject' });
        expect(await handler({ ...request, toolName: 'foreign-read' }, invocation))
            .toEqual({ kind: 'reject' });
        expect(await handler({ ...request, toolName: 'read' }, invocation))
            .toEqual({ kind: 'reject' });
        expect(await handler({ kind: 'shell', fullCommandText: 'echo sample', intention: 'Sample' }, invocation))
            .toEqual({ kind: 'reject' });
        controller.abort();
        expect(await handler(request, invocation)).toEqual({ kind: 'reject' });
    });

    it('reports missing native authentication without calling login or changing credential sources', async () => {
        const { options, session, stop } = setup();
        vi.mocked(session.rpc.mcp.list).mockResolvedValue({ servers: [{ name: 'sample', status: 'needs-auth', source: 'workspace' }] });
        const body = vi.fn();
        await expect(withSdkMcpSession(options, body)).rejects.toThrow('auth-required: sample');
        expect(body).not.toHaveBeenCalled();
        expect(stop).toHaveBeenCalledOnce();
    });

    it('fails explicitly when native tool metadata is unavailable and closes the client', async () => {
        const { options, session, stop } = setup();
        vi.mocked(session.rpc.tools.getCurrentMetadata).mockResolvedValue({ tools: null });
        const body = vi.fn();
        await expect(withSdkMcpSession(options, body)).rejects.toThrow('SDK MCP tool metadata is unavailable');
        expect(body).not.toHaveBeenCalled();
        expect(session.disconnect).toHaveBeenCalledOnce();
        expect(stop).toHaveBeenCalledOnce();
    });

    it('stops on cancellation and on SDK errors, with no retry or client reuse', async () => {
        const { options, controller, session, stop } = setup();
        const body = vi.fn(async () => {
            controller.abort();
            throw new Error('cancelled');
        });
        await expect(withSdkMcpSession(options, body)).rejects.toThrow('cancelled');
        expect(stop).toHaveBeenCalledOnce();
        expect(session.disconnect).not.toHaveBeenCalled();
        expect(options.createClient).toHaveBeenCalledOnce();
        expect(body).toHaveBeenCalledOnce();
    });

    it('executes allowed HTTP MCP tools and rejects disallowed tools through the real SDK permission flow', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'native-mcp-runtime-'));
        const httpServer = createServer(async (req, res) => {
            if (req.method !== 'POST') {
                res.writeHead(405).end();
                return;
            }
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            const server = createFakeMcpServer();
            res.on('close', () => { void transport.close(); void server.close(); });
            await server.connect(transport);
            await transport.handleRequest(req, res);
        });
        try {
            await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
            const { CopilotClient } = await import('@github/copilot-sdk');
            const controller = new AbortController();
            const permissions: unknown[] = [];
            const result = await withSdkMcpSession({
                server: 'sample',
                config: { type: 'http', url: `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp` },
                signal: controller.signal,
                isToolAllowed: tool => tool === 'echo',
                timeoutMs: 15000,
                createClient: async () => {
                    const client = new CopilotClient({
                        mode: 'empty', useLoggedInUser: false, cwd: root,
                        baseDirectory: path.join(root, 'sessions'),
                        env: { ...process.env, COPILOT_HOME: path.join(root, 'home') },
                    });
                    return {
                        createSession: config => client.createSession({
                            ...config, model: 'fixture-model',
                            onPermissionRequest: (request, invocation) => {
                                permissions.push(request);
                                return config.onPermissionRequest!(request, invocation);
                            },
                            availableTools: ['sample-echo', 'sample-secret'],
                            provider: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture' },
                        }),
                        stop: () => client.stop(),
                    };
                },
            }, async session => {
                const metadata = await session.rpc.tools.getCurrentMetadata();
                const execute = (tool: string) => {
                    const offered = metadata.tools.find(item => item.mcpServerName === 'sample' && item.mcpToolName === tool);
                    expect(offered).toBeDefined();
                    return session.rpc.tools.execute({ name: offered!.name, arguments: { text: 'native' } });
                };
                return { allowed: await execute('echo'), denied: await execute('secret') };
            });
            expect(permissions).toEqual([
                expect.objectContaining({ kind: 'mcp', serverName: 'sample', toolName: 'sample-echo' }),
                expect.objectContaining({ kind: 'mcp', serverName: 'sample', toolName: 'sample-secret' }),
            ]);
            expect(result.allowed).toMatchObject({ resultType: 'success', textResultForLlm: 'echo:native' });
            expect(result.denied).toMatchObject({ resultType: 'rejected' });
        } finally {
            httpServer.closeAllConnections();
            await new Promise<void>((resolve, reject) => httpServer.close(error => error ? reject(error) : resolve()));
            await rm(root, { recursive: true, force: true });
        }
    }, 30000);
});
