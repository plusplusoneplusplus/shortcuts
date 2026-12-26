import fs from 'node:fs';
import * as os from 'os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopilotClient, RuntimeConnection, type SessionConfig } from '@github/copilot-sdk';
import { RequestRunner } from '../../../src/agents/request-runner';
import { SessionManager } from '../../../src/agents/session-manager';
import { findCopilotSdkRuntimePath } from '../../../src/agents/sdk-client-factory';
import { CopilotCliClient } from '../../../src/agents';
import { startCanvasExtensions, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';
import { CANVAS_EXTENSION_LLM_TOOL_NAMES } from '../../../src/server/llm-tools/llm-tool-registry';
import recorded from '../../fixtures/canvas-extensions/copilot-cli-1.0.78-tools.json';

vi.mock('../../../src/agents/sdk-client-factory', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../src/agents/sdk-client-factory')>();
    return { ...actual, findCopilotSdkRuntimePath: vi.fn(actual.findCopilotSdkRuntimePath) };
});

vi.mock('os', async importOriginal => {
    const actual = await importOriginal<typeof import('os')>();
    return { ...actual, homedir: vi.fn(actual.homedir) };
});

const runtimeEnabled = process.env.COC_CANVAS_COPILOT_RUNTIME === '1';
const names = [...CANVAS_EXTENSION_LLM_TOOL_NAMES];
const owner = { workspaceId: 'workspace-1', processId: 'conversation-1' };
const actions = [
    { name: 'list_canvas_capabilities', arguments: {} },
    { name: 'manage_canvas', arguments: { action: 'open', canvasId: 'workspace-1:counter/counter', instanceId: 'counter-instance' } },
    { name: 'invoke_canvas_action', arguments: { instanceId: 'counter-instance', actionName: 'increment' } },
    { name: 'manage_canvas', arguments: { action: 'close', instanceId: 'counter-instance' } },
];

describe('Copilot native canvas loader ownership', () => {
    let root: string, repo: string, home: string, starts: string;
    let running: RunningCanvasExtensions;
    let tools: ReturnType<RunningCanvasExtensions['hosts']['tools']>;
    let clients: Array<{ stop(): Promise<unknown> }>;

    beforeEach(async () => {
        root = fs.mkdtempSync(path.resolve('.canvas-cli-'));
        repo = path.join(root, 'repo');
        home = path.join(root, 'home');
        starts = path.join(root, 'starts.jsonl');
        const folder = path.join(repo, '.github', 'extensions', 'counter');
        fs.mkdirSync(folder, { recursive: true });
        execFileSync('git', ['init', '--quiet', repo]);
        const fixture = fs.readFileSync(path.resolve('test/fixtures/canvas-extensions/minimal/extension.mjs'), 'utf8');
        fs.writeFileSync(path.join(folder, 'extension.mjs'),
            `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid }) + '\\n');\n${fixture}`);
        vi.mocked(os.homedir).mockReturnValue(home);
        running = await startCanvasExtensions({ dataDir: root, workspaces: [{ id: owner.workspaceId, rootPath: repo }] });
        await running.addChat(owner.processId, owner.workspaceId);
        tools = running.hosts.tools(owner);
        clients = [];
    }, 60_000);

    afterEach(async () => {
        const pids = fs.existsSync(starts)
            ? fs.readFileSync(starts, 'utf8').trim().split('\n').map(line => JSON.parse(line).pid as number)
            : [];
        await Promise.all(clients.map(client => client.stop()));
        await running.close();
        try {
            await vi.waitFor(() => {
                for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
            }, { timeout: 5000 });
        } finally {
            vi.restoreAllMocks();
            vi.unstubAllEnvs();
            try {
                fs.rmSync(root, { recursive: true, force: true });
            } catch (error) {
                const left: string[] = [];
                const walk = (dir: string) => { for (const name of fs.readdirSync(dir)) { const full = path.join(dir, name); left.push(full); if (fs.statSync(full).isDirectory()) {walk(full);} } };
                try { walk(root); } catch (walkError) { left.push(`walk failed: ${walkError}`); }
                let handles = '';
                try { handles = execFileSync(process.env.HANDLE_EXE ?? 'handle64.exe', ['-accepteula', '-nobanner', '-a', root], { encoding: 'utf8' }); } catch (handleError: any) { handles = `handle: ${handleError.stdout ?? ''}${handleError}`; }
                let procs = '';
                try { procs = execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Where-Object { $_.Name -match "node|coc-server|git" } | Select-Object ProcessId,ParentProcessId,Name,CommandLine | Format-List | Out-String -Width 400'], { encoding: 'utf8' }); } catch (psError) { procs = String(psError); }
                const later: string[] = [];
                for (const wait of [100, 500, 2000]) { await new Promise(resolve => setTimeout(resolve, wait)); try { fs.rmSync(root, { recursive: true, force: true }); later.push(`removed after ${wait} ms more`); break; } catch (again: any) { later.push(`${wait} ms: ${again.code}`); } }
                console.error(`EPERM-DIAG ${String(error)}\nLEFT:\n${left.join('\n')}\nHANDLES:\n${handles}\nPROCS:\n${procs}\nLATER: ${later.join('; ')}`);
                throw error;
            }
        }
    });

    function runtimeClient(copilotHome = path.join(home, '.copilot')) {
        const executable = findCopilotSdkRuntimePath();
        if (!executable) throw new Error('Pinned Copilot executable unavailable; use the recorded tool-list test in CI');
        const client = new CopilotClient({
            mode: 'empty',
            useLoggedInUser: false,
            baseDirectory: copilotHome,
            extensionLaunchProvider: {
                resolve: async request => ({
                    launch: { executable: process.execPath, args: [request.modulePath], env: {} },
                }),
            },
            connection: RuntimeConnection.forStdio({
                path: executable, args: [],
                env: {
                    ...process.env, COPILOT_HOME: copilotHome, HOME: home, USERPROFILE: home,
                    COPILOT_AUTO_UPDATE: 'false',
                },
            }),
            workingDirectory: repo,
            logLevel: 'error',
        });
        clients.push(client);
        return client;
    }

    /** CoC's own Copilot client on the pinned runtime, as RequestRunner drives it in production. */
    function cocClient(copilotHome = path.join(home, '.copilot')) {
        const executable = findCopilotSdkRuntimePath();
        if (!executable) throw new Error('Pinned Copilot runtime unavailable');
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
        const client = new CopilotCliClient({
            command: executable, args: [], cwd: repo, useLoggedInUser: false, logLevel: 'error',
            env: { ...env, COPILOT_HOME: copilotHome, HOME: home, USERPROFILE: home, COPILOT_AUTO_UPDATE: 'false' },
        });
        clients.push(client);
        return client;
    }

    function sessionConfig(baseUrl = 'http://127.0.0.1:1/v1'): SessionConfig {
        const executable = findCopilotSdkRuntimePath();
        if (!executable) throw new Error('Pinned Copilot runtime unavailable');
        return {
            model: 'fixture-model', onPermissionRequest: () => ({ kind: 'approved' }),
            provider: { type: 'openai', baseUrl, apiKey: 'fixture', wireApi: 'completions' },
            // CoC tools arrive over the coc_llm_tools MCP server (`mcp:*`); the bare names
            // request Copilot's own canvas tools so tests can prove they stay off.
            availableTools: ['mcp:*', ...names, 'open_canvas', 'extensions_reload', 'extensions_manage'],
            extensionSdkPath: path.resolve(path.dirname(executable), '..', '..', 'copilot-sdk'),
        };
    }

    function assertInventory(inventory: { tools: { name: string; source: string }[] }) {
        expect(inventory.tools.map(tool => tool.name).sort()).toEqual([...recorded.cocOwned].sort());
        for (const name of names) {
            expect(inventory.tools.filter(tool => tool.name === name)).toMatchObject([{ name, source: 'coc' }]);
        }
        expect(inventory.tools.some(tool => tool.name.startsWith('extensions_'))).toBe(false);
    }

    it.each([undefined, 'true'])('disables runtime updates when the shell value is %s', shellValue => {
        vi.stubEnv('COPILOT_AUTO_UPDATE', shellValue);
        vi.stubEnv('COPILOT_PROBE_SENTINEL', 'preserved');
        const executable = path.join(root, 'copilot');
        vi.mocked(findCopilotSdkRuntimePath).mockReturnValueOnce(executable);
        const forStdio = vi.spyOn(RuntimeConnection, 'forStdio');

        runtimeClient();

        expect(forStdio).toHaveBeenLastCalledWith({
            path: executable, args: [],
            env: expect.objectContaining({ COPILOT_AUTO_UPDATE: 'false', COPILOT_PROBE_SENTINEL: 'preserved' }),
        });
        expect(process.env.COPILOT_AUTO_UPDATE).toBe(shellValue);
    });

    it('replays the recorded pinned tool list with one real CoC extension process', async () => {
        const handlers: Array<(event: unknown) => void> = [];
        const session = {
            sessionId: 'recorded-session', disconnect: vi.fn(),
            rpc: { tools: {
                initializeAndValidate: vi.fn(async () => ({})),
                getCurrentMetadata: vi.fn(async () => ({ tools: recorded.cocOwned.map(name => (names.includes(name)
                    ? { name: `coc_llm_tools-${name}`, mcpServerName: 'coc_llm_tools', mcpToolName: name }
                    : { name })) })),
            } },
            on: vi.fn((handler: (event: unknown) => void) => {
                handlers.push(handler);
                return () => handlers.splice(handlers.indexOf(handler), 1);
            }),
            // Runs the CoC tool calls the model would make, then reports the turn as the CLI does.
            send: vi.fn(async () => {
                void (async () => {
                    for (const action of actions) {
                        const result = await tools.find(tool => tool.name === action.name)!.handler(action.arguments, {} as never) as any;
                        expect(result.success).toBe(true);
                    }
                })().then(
                    () => {
                        for (const handler of [...handlers]) handler({ type: 'assistant.message', data: { content: 'Canvas ready' } });
                        for (const handler of [...handlers]) handler({ type: 'session.idle', data: {} });
                    },
                    error => { for (const handler of [...handlers]) handler({ type: 'session.error', data: { message: String(error) } }); },
                );
                return 'message-1';
            }),
        };
        const client = {
            createSession: vi.fn(async (config: SessionConfig) => {
                expect(config).not.toHaveProperty('requestExtensions');
                expect(config).not.toHaveProperty('requestCanvasRenderer');
                expect(config).not.toHaveProperty('enableConfigDiscovery');
                expect(config).not.toHaveProperty('tools');
                expect(Object.keys(config.mcpServers ?? {})).toEqual(['coc_llm_tools']);
                return session;
            }),
            stop: vi.fn(),
        } as unknown as CopilotClient;
        const runner = new RequestRunner(async () => ({ available: true }), async () => client, new SessionManager());
        const result = await runner.send({
            client, prompt: 'List, open, increment and close the counter', tools,
            workingDirectory: repo, loadDefaultMcpConfig: false, onToolInventory: assertInventory,
        });
        expect(result, result.error).toMatchObject({ success: true, response: 'Canvas ready' });
        expect(fs.readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(1);
    });

    it.skipIf(!runtimeEnabled)('runs an actual Copilot turn with only CoC canvas tools and one extension', async () => {
        let requests = 0;
        const modelTools: string[][] = [];
        const server = createServer(async (request, response) => {
            let body = '';
            for await (const chunk of request) body += chunk;
            const input = JSON.parse(body);
            modelTools.push(input.tools.map((tool: any) => tool.function.name));
            const action = actions[requests++];
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({
                id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture-model',
                choices: [{
                    index: 0, finish_reason: action ? 'tool_calls' : 'stop',
                    message: action ? {
                        role: 'assistant', content: null,
                        tool_calls: [{ id: `call_${requests}`, type: 'function', function: {
                            name: `coc_llm_tools-${action.name}`, arguments: JSON.stringify(action.arguments),
                        } }],
                    } : { role: 'assistant', content: 'Canvas ready' },
                }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing fixture address');
        try {
            const client = cocClient();
            const create = client.createSession.bind(client);
            vi.spyOn(client, 'createSession').mockImplementation(config => create({
                ...sessionConfig(`http://127.0.0.1:${address.port}/v1`), ...config,
            } as never));
            let inventorySeen = false;
            const runner = new RequestRunner(async () => ({ available: true }), async () => client, new SessionManager());
            const result = await runner.send({
                client, prompt: 'List, open, increment and close the counter', tools,
                workingDirectory: repo, loadDefaultMcpConfig: false, timeoutMs: 30000,
                onPermissionRequest: () => ({ kind: 'approved' }),
                onToolInventory: inventory => {
                    for (const name of names) {
                        expect(inventory.tools.filter(tool => tool.name === name)).toMatchObject([{ name, source: 'coc' }]);
                    }
                    expect(inventory.tools.some(tool => tool.name.startsWith('extensions_'))).toBe(false);
                    inventorySeen = true;
                },
            });
            expect(result, result.error).toMatchObject({ success: true, response: 'Canvas ready' });
            expect(inventorySeen).toBe(true);
            expect(requests).toBe(5);
            for (const advertised of modelTools) {
                for (const name of names) expect(advertised.filter(tool => tool === `coc_llm_tools-${name}`)).toHaveLength(1);
                expect(advertised.some(name => name.startsWith('extensions_') || name === 'open_canvas')).toBe(false);
            }
                expect(fs.readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(1);
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it.skipIf(!runtimeEnabled).each([
        { source: 'repo', renderer: false },
        { source: 'repo', renderer: true },
        { source: 'user', renderer: false },
        { source: 'user', renderer: true },
    ])('proves native $source loading is independent of renderer=$renderer', async ({ source, renderer }) => {
        if (source === 'user') {
            const target = path.join(home, '.copilot', 'extensions');
            fs.mkdirSync(target, { recursive: true });
            fs.renameSync(path.join(repo, '.github', 'extensions', 'counter'), path.join(target, 'counter'));
        }
        const client = runtimeClient();
        const optedOut = await client.createSession({
            ...sessionConfig(), requestCanvasRenderer: renderer,
        });
        try {
            await optedOut.rpc.tools.initializeAndValidate();
            const metadata = await optedOut.rpc.tools.getCurrentMetadata();
            expect(metadata.tools.some(tool => tool.name.startsWith('extensions_'))).toBe(false);
            expect(metadata.tools.some(tool => tool.name === 'list_canvas_capabilities')).toBe(renderer);
            expect(fs.existsSync(starts)).toBe(false);
        } finally {
            await optedOut.disconnect();
        }
        const session = await client.createSession({
            ...sessionConfig(), requestExtensions: true, requestCanvasRenderer: renderer,
        });
        try {
            await vi.waitFor(() => expect(fs.existsSync(starts)).toBe(true), { timeout: 10000 });
            await vi.waitFor(async () => {
                await session.rpc.tools.initializeAndValidate();
                const metadata = await session.rpc.tools.getCurrentMetadata();
                expect(metadata.tools.some(tool => tool.name.startsWith('extensions_'))).toBe(true);
                expect(metadata.tools.some(tool => tool.name === 'list_canvas_capabilities')).toBe(renderer);
                expect(metadata.tools.some(tool => tool.name === 'open_canvas')).toBe(renderer);
            }, { timeout: 10000 });
            expect(fs.readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(1);
        } finally {
            await session.disconnect();
        }
    });

    it.skipIf(!runtimeEnabled)('loads native user extensions only from the overridden COPILOT_HOME', async () => {
        const target = path.join(home, '.copilot', 'extensions');
        fs.mkdirSync(target, { recursive: true });
        fs.renameSync(path.join(repo, '.github', 'extensions', 'counter'), path.join(target, 'counter'));
        const isolatedHome = path.join(root, 'isolated-copilot-home');
        const client = runtimeClient(isolatedHome);
        const session = await client.createSession({
            ...sessionConfig(), requestExtensions: true,
        });
        try {
            await session.rpc.tools.initializeAndValidate();
            expect(fs.existsSync(starts)).toBe(false);
        } finally {
            await session.disconnect();
        }
        fs.mkdirSync(path.join(isolatedHome, 'extensions'), { recursive: true });
        fs.renameSync(path.join(target, 'counter'), path.join(isolatedHome, 'extensions', 'counter'));
        const isolatedSession = await client.createSession({
            ...sessionConfig(), requestExtensions: true,
        });
        try {
            await vi.waitFor(() => expect(fs.existsSync(starts)).toBe(true), { timeout: 10000 });
            expect(fs.readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(1);
        } finally {
            await isolatedSession.disconnect();
        }
    });
});
