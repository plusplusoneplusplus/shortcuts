/**
 * What an MCP script scope must do, whichever process holds its connections:
 * run by Node's test and by the Rust front's, against real MCP servers.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { CocToolRuntime, runToolScript, type MCPServerConfig } from '../../../src/agents';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpFrontChannel } from '../../../src/server/llm-tools/front-mcp-scope';
import {
    createMcpScriptTools,
    MCP_CALL_TOOL_NAME,
    MCP_LIST_TOOLS_TOOL_NAME,
    McpScriptScope,
} from '../../../src/server/llm-tools/mcp-script-tools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createFakeMcpServer } = require('./fixtures/fake-mcp-server.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-mcp-server.cjs');
const stdioServer = (extra: Partial<MCPServerConfig> = {}): MCPServerConfig =>
    ({ command: process.execPath, args: [FIXTURE], tools: ['*'], ...extra }) as MCPServerConfig;

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitForExit(pid: number): Promise<void> {
    const deadline = Date.now() + 5000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    expect(isAlive(pid)).toBe(false);
}

export const mcpScriptScopeSuite = (name: string, front?: () => McpFrontChannel) => describe(name, () => {
    const scopes: McpScriptScope[] = [];
    function scope(servers: Record<string, MCPServerConfig> | undefined, extra: Partial<ConstructorParameters<typeof McpScriptScope>[0]> = {}) {
        const s = new McpScriptScope({ servers, front: front?.(), ...extra });
        scopes.push(s);
        return s;
    }

    afterEach(async () => {
        await Promise.all(scopes.splice(0).map(s => s.close()));
    });

    describe('over stdio', () => {
        it.each([false, true])('preserves complete stdio content and structured results when isError=%s', async isError => {
            const result = { isError, content: [{ type: 'text', text: 'complete text' },
                { type: 'image', data: 'AQID', mimeType: 'image/png' }],
                structuredContent: { rows: [{ value: 1 }] }, _meta: { marker: 'retained' } };
            const s = scope({ alpha: stdioServer({
                args: ['-e', `
                    const { createFakeMcpServer } = require(process.env.MCP_FIXTURE);
                    const { CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
                    const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
                    const server = createFakeMcpServer();
                    server.setRequestHandler(CallToolRequestSchema, async () => JSON.parse(process.env.MCP_RESULT));
                    server.connect(new StdioServerTransport());`],
                env: { MCP_FIXTURE: FIXTURE, MCP_RESULT: JSON.stringify(result) },
            }) }, { completeResults: true });
            expect(JSON.parse(await s.callTool('alpha', 'echo', {}))).toEqual({
                ...result, resultType: isError ? 'failure' : 'success', textResultForLlm: '{"rows":[{"value":1}]}',
                ...(isError ? { error: '{"rows":[{"value":1}]}' } : {}),
            });
        });

        it('lists server names from config without starting anything', () => {
            const s = scope({
                a: stdioServer({ command: path.join(os.tmpdir(), 'does-not-exist') }),
                off: stdioServer({ enabled: false }),
            });
            expect(s.serverNames()).toEqual(['a']);
            expect(scope({}).serverNames()).toEqual([]);
            expect(scope(undefined).serverNames()).toEqual([]);
        });

        it('lists tools and calls them on one shared client', async () => {
            const s = scope({ fake: stdioServer() });
            const tools = await s.listTools('fake');
            expect(tools.map(t => t.name)).toEqual(['echo', 'pid', 'fail', 'secret']);
            expect(tools[0].description).toBe('Echo the text back');
            expect(await s.callTool('fake', 'echo', { text: 'hi' })).toBe('echo:hi');
            const [pid1, pid2] = await Promise.all([s.callTool('fake', 'pid', {}), s.callTool('fake', 'pid', {})]);
            expect(pid1).toBe(pid2);
        });

        it('rejects unknown servers and tools, and surfaces tool errors', async () => {
            const s = scope({ fake: stdioServer() });
            await expect(s.listTools('nope')).rejects.toThrow('unknown-server: nope');
            await expect(s.callTool('nope', 'echo', {})).rejects.toThrow('unknown-server: nope');
            await expect(s.callTool('toString', 'echo', {})).rejects.toThrow('unknown-server: toString');
            await expect(s.callTool('fake', 'missing', {})).rejects.toThrow('unknown-tool: fake/missing');
            await expect(s.callTool('fake', 'fail', {})).rejects.toThrow('boom from fail');
        });

        it('hides and blocks tools outside the config allowlist and the turn filter', async () => {
            const s = scope(
                { fake: stdioServer({ tools: ['echo', 'pid', 'secret'] }) },
                { isToolAllowed: (server, tool) => !(server === 'fake' && tool === 'secret') },
            );
            expect((await s.listTools('fake')).map(t => t.name)).toEqual(['echo', 'pid']);
            await expect(s.callTool('fake', 'secret', {})).rejects.toThrow('tool-not-allowed: fake/secret');
            await expect(s.callTool('fake', 'fail', {})).rejects.toThrow('tool-not-allowed: fake/fail');
        });

        it('kills the stdio child on close and refuses later calls', async () => {
            const s = scope({ fake: stdioServer() });
            const pid = Number(await s.callTool('fake', 'pid', {}));
            expect(isAlive(pid)).toBe(true);
            await s.close();
            await waitForExit(pid);
            await expect(s.callTool('fake', 'pid', {})).rejects.toThrow('MCP scope is closed');
        });

        it('fails a connect that exceeds the timeout', async () => {
            const s = scope(
                { hang: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] } as MCPServerConfig },
                { connectTimeoutMs: 300 },
            );
            await expect(s.listTools('hang')).rejects.toThrow(/timed out/i);
        });

        it('keeps two scopes isolated', async () => {
            const a = scope({ fake: stdioServer() });
            const b = scope({ other: stdioServer() });
            await expect(a.callTool('other', 'pid', {})).rejects.toThrow('unknown-server: other');
            const pidA = Number(await a.callTool('fake', 'pid', {}));
            const pidB = Number(await b.callTool('other', 'pid', {}));
            expect(pidA).not.toBe(pidB);
            await a.close();
            await waitForExit(pidA);
            expect(isAlive(pidB)).toBe(true);
        });

        it('lets a script catch a failed call and keep going', async () => {
            const s = scope({ fake: stdioServer() });
            const tools = createMcpScriptTools(s);
            expect(tools.map(t => t.name)).toEqual([MCP_LIST_TOOLS_TOOL_NAME, MCP_CALL_TOOL_NAME]);
            const runtime = new CocToolRuntime(tools, {});
            const events: string[] = [];
            try {
                const run = await runToolScript({
                    code: `
                        const listed = await tools.mcp_list_tools({ server: 'fake' });
                        let failure;
                        try { await tools.mcp_call({ server: 'fake', tool: 'fail' }); }
                        catch (e) { failure = e.name + ':' + e.message; }
                        const echoed = await tools.mcp_call({ server: 'fake', tool: 'echo', args: { text: 'after' } });
                        return { count: listed.tools.length, failure, echoed };
                    `,
                    runtime,
                    scriptToolCallId: 'script-1',
                    depth: 1,
                    onToolEvent: e => events.push(`${e.type}:${(e as { toolName?: string }).toolName ?? ''}`),
                });
                expect(run.ok).toBe(true);
                expect(run.result).toEqual({ count: 4, failure: 'ToolCallError:boom from fail', echoed: 'echo:after' });
                expect(events.some(e => e.includes(MCP_CALL_TOOL_NAME))).toBe(true);
            } finally {
                runtime.dispose();
            }
        });
    });

    describe('over HTTP', () => {
        let httpServer: http.Server;
        let url: string;
        let tmpHome: string;
        const seenAuth: Array<string | undefined> = [];

        beforeAll(async () => {
            httpServer = http.createServer(async (req, res) => {
                const auth = req.headers.authorization ?? (req.headers['x-api-key'] ? `key ${req.headers['x-api-key']}` : undefined);
                seenAuth.push(auth);
                if (auth !== 'Bearer good-token' && auth !== 'key static') {
                    res.writeHead(401, { 'Content-Type': 'text/plain' }).end('unauthorized');
                    return;
                }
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
            await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
            url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;
            tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-script-home-'));
        });

        afterAll(async () => {
            await new Promise<void>(resolve => httpServer.close(() => resolve()));
            fs.rmSync(tmpHome, { recursive: true, force: true });
        });

        function writeToken(accessToken: string, expiresAt: number): void {
            const dir = path.join(tmpHome, '.copilot', 'mcp-oauth-config');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'h1.json'), JSON.stringify({ serverUrl: url, clientId: 'c' }));
            fs.writeFileSync(path.join(dir, 'h1.tokens.json'), JSON.stringify({ accessToken, expiresAt, refreshToken: 'r' }));
        }

        function snapshotCache(): Record<string, string> {
            const dir = path.join(tmpHome, '.copilot', 'mcp-oauth-config');
            if (!fs.existsSync(dir)) return {};
            return Object.fromEntries(fs.readdirSync(dir).map(f => [f, fs.readFileSync(path.join(dir, f), 'utf-8')]));
        }

        const remote = (headers?: Record<string, string>): MCPServerConfig => ({ type: 'http', url, headers, tools: ['*'] });

        it('uses static headers', async () => {
            const s = scope({ api: remote({ 'x-api-key': 'static' }) }, { homeDir: tmpHome });
            expect(await s.callTool('api', 'echo', { text: 'h' })).toBe('echo:h');
        });

        it('uses a valid cached OAuth token without touching the cache', async () => {
            writeToken('good-token', Math.floor(Date.now() / 1000) + 3600);
            const before = snapshotCache();
            const s = scope({ api: remote() }, { homeDir: tmpHome });
            expect(await s.callTool('api', 'echo', { text: 'o' })).toBe('echo:o');
            expect(seenAuth).toContain('Bearer good-token');
            expect(snapshotCache()).toEqual(before);
        });

        it('fails with auth-required for an expired token and leaves the cache unchanged', async () => {
            writeToken('good-token', Math.floor(Date.now() / 1000) - 60);
            const before = snapshotCache();
            const s = scope({ api: remote() }, { homeDir: tmpHome });
            await expect(s.listTools('api')).rejects.toThrow(/^auth-required: api/);
            expect(snapshotCache()).toEqual(before);
        });

        it('fails with auth-required when no token is cached', async () => {
            const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-script-empty-'));
            try {
                const s = scope({ api: remote() }, { homeDir: emptyHome });
                await expect(s.callTool('api', 'echo', {})).rejects.toThrow(/^auth-required: api/);
                expect(fs.existsSync(path.join(emptyHome, '.copilot'))).toBe(false);
            } finally {
                fs.rmSync(emptyHome, { recursive: true, force: true });
            }
        });
    });

    /** Servers written by hand, for what the SDK's own server never does. */
    describe('against scripted servers', () => {
        const servers: http.Server[] = [];
        type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
        type Handler = (message: Message | undefined, req: http.IncomingMessage, res: http.ServerResponse) => void;
        const serve = async (handler: Handler): Promise<string> => {
            const server = http.createServer((req, res) => {
                const chunks: Buffer[] = [];
                req.on('data', chunk => chunks.push(chunk));
                req.on('end', () => handler(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined, req, res));
            });
            servers.push(server);
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
        };
        afterEach(async () => {
            for (const server of servers.splice(0)) {
                server.closeAllConnections();
                await new Promise(resolve => server.close(resolve));
            }
        });

        const TOOLS = [
            { name: 'one', inputSchema: { type: 'object' } },
            { name: 'typed', inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } },
            { name: 'task', inputSchema: { type: 'object' }, execution: { taskSupport: 'required' } },
        ];
        /** Answers the handshake and tools/list; `undefined` for anything else. */
        const basics = (message: Message): object | undefined => {
            if (message.method === 'initialize') {
                return { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'raw', version: '1' } };
            }
            if (message.method !== 'tools/list') return undefined;
            return message.params?.cursor === 'next' ? { tools: TOOLS.slice(1) } : { tools: TOOLS.slice(0, 1), nextCursor: 'next' };
        };
        const json = (res: http.ServerResponse, id: number | undefined, result: object) =>
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        const http_ = (url: string): Record<string, MCPServerConfig> => ({ raw: { type: 'http', url, headers: { authorization: 'x' }, tools: ['*'] } });
        /** A Streamable HTTP server that leaves `tools/call` (and GETs) to `call`. */
        const raw = (call: Handler) => serve((message, req, res) => {
            const answer = message && basics(message);
            if (answer) json(res, message.id, answer);
            else if (message?.method === 'notifications/initialized') res.writeHead(202).end();
            else if (req.method === 'GET' && !req.headers['last-event-id']) res.writeHead(405).end();
            else call(message, req, res);
        });

        it('reads every page and checks a tool\'s declared answer', async () => {
            let content: object = { content: [], structuredContent: { n: 1 } };
            const s = scope(http_(await raw((message, _req, res) => json(res, message?.id, content))));
            expect(await s.listTools('raw')).toEqual(TOOLS.map(({ name, inputSchema }) => ({ name, inputSchema })));
            expect(await s.callTool('raw', 'typed', {})).toBe('{"n":1}');
            content = { content: [] };
            await expect(s.callTool('raw', 'typed', {})).rejects.toThrow(
                'MCP error -32600: Tool typed has an output schema but did not return structured content');
            content = { content: [], structuredContent: { n: 'x' } };
            await expect(s.callTool('raw', 'typed', {})).rejects.toThrow(
                'MCP error -32602: Structured content does not match the tool\'s output schema: data/n ');
            await expect(s.callTool('raw', 'task', {})).rejects.toThrow('MCP error -32600: Tool "task" requires task-based execution.');
        });

        it('keeps the key order of arguments and results', async () => {
            const s = scope(http_(await raw((message, _req, res) =>
                json(res, message?.id, { content: [], structuredContent: { z: JSON.stringify(message?.params?.arguments), a: 1 } }))));
            expect(await s.callTool('raw', 'one', { b: 1, a: { d: 'é', c: [2.5] } })).toBe(
                JSON.stringify({ z: '{"b":1,"a":{"d":"é","c":[2.5]}}', a: 1 }));
        });

        it('sends the negotiated session and version, and answers a ping in the stream', async () => {
            const seen: unknown[] = [];
            const answers: Message[] = [];
            const url = await serve((message, req, res) => {
                if (message?.method === 'initialize') {
                    res.setHeader('mcp-session-id', 'session-1');
                } else if (message) {
                    seen.push([req.headers['mcp-session-id'], req.headers['mcp-protocol-version']]);
                }
                const answer = message && basics(message);
                if (answer) {json(res, message.id, answer);}
                else if (message?.method === 'tools/call') {
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.write('data: {"jsonrpc":"2.0","id":"p","method":"ping"}\n\n');
                    res.write('data: {"jsonrpc":"2.0","id":"r","method":"roots/list"}\n\n');
                    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } })}\n\n`);
                } else {
                    if (message && !message.method) answers.push(message);
                    res.writeHead(req.method === 'GET' ? 405 : 202).end();
                }
            });
            expect(await scope(http_(url)).callTool('raw', 'one', {})).toBe('ok');
            await vi.waitFor(() => expect(answers).toHaveLength(2));
            expect(answers).toContainEqual({ jsonrpc: '2.0', id: 'p', result: {} });
            expect(answers).toContainEqual({ jsonrpc: '2.0', id: 'r', error: { code: -32601, message: 'Method not found' } });
            expect(new Set(seen.map(it => JSON.stringify(it)))).toEqual(new Set(['["session-1","2025-06-18"]']));
        });

        it('resumes a stream that broke before its answer', async () => {
            let id: number | undefined;
            const s = scope(http_(await raw((message, req, res) => {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                if (message) {
                    id = message.id;
                    res.end('id: e1\nretry: 20\ndata:\n\n');
                } else {
                    res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `after ${String(req.headers['last-event-id'])}` }] } })}\n\n`);
                }
            })));
            expect(await s.callTool('raw', 'one', {})).toBe('after e1');
        });

        it('cancels a call and tells the server', async () => {
            const told: Message[] = [];
            const controller = new AbortController();
            const s = scope(http_(await raw((message, _req, res) => {
                if (message?.method === 'tools/call') {controller.abort();}
                else {
                    if (message) told.push(message);
                    res.writeHead(202).end();
                }
            })));
            await expect(s.callTool('raw', 'one', {}, controller.signal)).rejects.toThrow('MCP error -32001: AbortError: This operation was aborted');
            await vi.waitFor(() => expect(told).toContainEqual({
                jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: 'AbortError: This operation was aborted' },
            }));
        });

        it('reports what a server refuses', async () => {
            let status = 500;
            const s = scope(http_(await raw((message, _req, res) => {
                if (status !== 200) {res.writeHead(status, { location: 'http://other.test/x?secret=1' }).end('went wrong');}
                else {res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message?.id, error: { code: -32000, message: 'no such thing' } }));}
            })));
            await expect(s.callTool('raw', 'one', {})).rejects.toThrow('Streamable HTTP error: Error POSTing to endpoint: went wrong');
            status = 307;
            await expect(s.callTool('raw', 'one', {})).rejects.toThrow('Redirect to http://other.test/x not followed (redirectPolicy: \'same-origin\')');
            status = 401;
            await expect(s.callTool('raw', 'one', {})).rejects.toThrow(/^auth-required: raw/);
            status = 200;
            await expect(s.callTool('raw', 'one', {})).rejects.toThrow('MCP error -32000: no such thing');
        });

        it('reports a server that cannot be reached or started, and tries again on the next call', async () => {
            const url = await serve(() => undefined);
            servers.splice(0).forEach(server => server.close());
            const s = scope({ ...http_(url), gone: { command: path.join(os.tmpdir(), 'no-such-server'), tools: ['*'] } as MCPServerConfig });
            await expect(s.listTools('raw')).rejects.toThrow('fetch failed');
            await expect(s.listTools('raw')).rejects.toThrow('fetch failed');
            await expect(s.listTools('gone')).rejects.toThrow(/^spawn .*no-such-server ENOENT$/);
        });

        it('fails a call whose stdio server exits', async () => {
            const s = scope({ quits: stdioServer({ args: ['-e', `
                require('readline').createInterface({ input: process.stdin }).on('line', line => {
                    const { id, method } = JSON.parse(line);
                    const say = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
                    if (method === 'initialize') say({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'q', version: '1' } });
                    if (method === 'tools/list') say({ tools: [{ name: 'quit', inputSchema: { type: 'object' } }] });
                    if (method === 'tools/call') process.exit(1);
                });`] }) });
            await expect(s.callTool('quits', 'quit', {})).rejects.toThrow('MCP error -32000: Connection closed');
        });

        it.each([200, 401])('speaks the older HTTP+SSE transport (first answer %s)', async status => {
            let stream: http.ServerResponse | undefined;
            const url = await serve((message, req, res) => {
                expect(req.headers['x-api-key']).toBe('k');
                if (req.method === 'GET') {
                    stream = res.writeHead(status, { 'content-type': 'text/event-stream' });
                    if (status === 200) {res.write('event: endpoint\ndata: /messages?s=1\n\n');}
                    else {res.end();}
                    return;
                }
                expect(req.url).toBe('/messages?s=1');
                res.writeHead(202).end();
                const result = message && (basics(message) ?? (message.id === undefined ? undefined : { content: [{ type: 'text', text: 'sse' }] }));
                if (result) {stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message?.id, result })}\n\n`);}
            });
            const call = scope({ old: { type: 'sse', url, headers: { 'x-api-key': 'k' }, tools: ['*'] } }).callTool('old', 'one', {});
            if (status === 200) {expect(await call).toBe('sse');}
            else {await expect(call).rejects.toThrow(/^auth-required: old/);}
        });
    });
});
