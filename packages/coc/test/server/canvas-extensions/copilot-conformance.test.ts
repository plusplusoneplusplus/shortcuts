import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Ajv from 'ajv';
import { CopilotClient, RuntimeConnection, approveAll } from '@github/copilot-sdk';
import { createProcessEventBus, type ConversationTurn, type ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { CanvasExtensionHostRegistry } from '../../../src/server/canvas-extensions/host-registry';
import { CanvasExtensionHost, type CanvasExtensionHostOptions } from '../../../src/server/canvas-extensions/extension-host';
import { discoverCanvasExtensions } from '../../../src/server/canvas-extensions/discovery';

/*
 * Conformance of CoC's extension host with the Copilot CLI.
 *
 * The conformance probe (test/fixtures/canvas-extensions/conformance-probe) records what an
 * extension observes: session events, hook calls, tool and command calls, canvas.open, read-only
 * session.rpc results and sendAndWait. The reference recording is made against the pinned Copilot
 * CLI, offline, with a scripted local model:
 *
 *   COC_CANVAS_COPILOT_RUNTIME=1 COC_COPILOT_CONFORMANCE_RECORD=1 \
 *     npm run test:run -w packages/coc -- test/server/canvas-extensions/copilot-conformance.test.ts
 *
 * The default run plays the same script through CoC's host and compares the two recordings.
 * EXPECTED_GAPS lists what CoC does not match yet; it may only shrink.
 */

const probeSource = path.resolve(__dirname, '../../fixtures/canvas-extensions/conformance-probe/extension.mjs');
const goldenPath = path.resolve(__dirname, '../../fixtures/canvas-extensions/copilot-cli-conformance.json');
const recording = process.env.COC_CANVAS_COPILOT_RUNTIME === '1' && process.env.COC_COPILOT_CONFORMANCE_RECORD === '1';

type ProbeRecord = { kind: string; type?: string; ephemeral?: boolean; data?: Record<string, unknown>; [key: string]: unknown };

/** Events an extension acts on when it follows a conversation; the order must match the CLI. */
const CORE_EVENTS = new Set([
    'user.message', 'assistant.turn_start', 'assistant.message', 'tool.execution_start',
    'tool.execution_complete', 'assistant.turn_end', 'session.idle', 'session.error',
]);

/** Probe records CoC does not produce yet. Remove an entry when the gap closes. */
const EXPECTED_GAPS = {
    records: new Set<string>(),
    // The registry answers tools.getCurrentMetadata only with the owner's tool runtime, absent here.
    rpc: new Set(['tools.getCurrentMetadata']),
};

function readRecords(file: string): ProbeRecord[] {
    return fs.existsSync(file)
        ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        : [];
}

/** The CLI launches extensions with plain Node, so its copy must sit where the SDK resolves. */
function makeRepo(prefix: string, base = os.tmpdir()) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
    const repo = path.join(root, 'repo');
    const folder = path.join(repo, '.github', 'extensions', 'probe');
    fs.mkdirSync(folder, { recursive: true });
    execFileSync('git', ['init', '--quiet', repo]);
    fs.copyFileSync(probeSource, path.join(folder, 'extension.mjs'));
    return { root, repo, records: path.join(folder, 'probe-records.jsonl') };
}

describe.runIf(recording)('Copilot CLI reference recording', () => {
    it('records the conformance probe under the pinned Copilot CLI', async () => {
        const { root, repo, records } = makeRepo('.conformance-cli-', process.cwd());
        const home = path.join(root, 'home');
        fs.mkdirSync(home);
        // The model: one tool call, its answer, then a reply to the sendAndWait prompt.
        const script = [{ tool: { name: 'probe_tool', arguments: { text: 'one' } } }, { text: 'first answer' }, { text: 'pong' }];
        let step = 0;
        const server = createServer(async (request, response) => {
            for await (const _chunk of request) { /* drain */ }
            const next = script[step++] ?? { text: 'extra' };
            const message = 'tool' in next
                ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${step}`, type: 'function',
                    function: { name: next.tool.name, arguments: JSON.stringify(next.tool.arguments) } }] }
                : { role: 'assistant', content: next.text };
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture-model',
                choices: [{ index: 0, finish_reason: 'tool' in next ? 'tool_calls' : 'stop', message }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const executable = copilotRuntimePath();
        const client = new CopilotClient({
            mode: 'empty', useLoggedInUser: false, baseDirectory: path.join(home, '.copilot'), workingDirectory: repo,
            extensionLaunchProvider: { resolve: async request => ({ launch: { executable: process.execPath, args: [request.modulePath], env: {} } }) },
            connection: RuntimeConnection.forStdio({ path: executable, args: [], env: {
                ...process.env, COPILOT_HOME: path.join(home, '.copilot'), HOME: home, USERPROFILE: home, COPILOT_AUTO_UPDATE: 'false',
            } }),
            logLevel: 'error',
        });
        try {
            const session = await client.createSession({
                model: 'fixture-model', onPermissionRequest: approveAll,
                provider: { type: 'openai', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: 'fixture', wireApi: 'completions' },
                extensionSdkPath: path.resolve(path.dirname(executable), '..', '..', 'copilot-sdk'),
                requestExtensions: true, requestCanvasRenderer: true, availableTools: ['probe_tool'],
            } as never);
            const rpc = session.rpc as never as Record<string, Record<string, (...args: unknown[]) => Promise<any>>> & {
                canvas: { action: { invoke(params: unknown): Promise<unknown> } } & Record<string, (...args: unknown[]) => Promise<any>>;
            };
            await vi.waitFor(() => expect(readRecords(records).some(record => record.kind === 'joined')).toBe(true), { timeout: 20_000 });
            await vi.waitFor(async () => {
                await session.rpc.tools.initializeAndValidate();
                expect((await session.rpc.tools.getCurrentMetadata()).tools.map((tool: { name: string }) => tool.name)).toContain('probe_tool');
            }, { timeout: 15_000 });
            await session.sendAndWait({ prompt: 'Call probe_tool with text one' }, 30_000);
            await rpc.commands.invoke({ name: 'probe', input: 'x' });
            const [canvas] = (await rpc.canvas.list()).canvases;
            await rpc.canvas.open({ canvasId: canvas.canvasId, extensionId: canvas.extensionId, instanceId: 'i1' });
            await rpc.canvas.action.invoke({ instanceId: 'i1', actionName: 'rpc_probe' });
            await rpc.canvas.action.invoke({ instanceId: 'i1', actionName: 'send_and_wait', input: { prompt: 'ping' } });
            await session.disconnect();
        } finally {
            await client.stop();
            server.close();
        }
        const version = /COPILOT_CLI_VERSION = "([^"]+)"/.exec(fs.readFileSync(path.join(sdkRoot(), 'dist', 'cjs', 'cliVersion.js'), 'utf8'))?.[1];
        fs.writeFileSync(goldenPath, JSON.stringify({ cli: version, records: readRecords(records) }, null, 2) + '\n');
        fs.rmSync(root, { recursive: true, force: true });
    }, 180_000);
});

describe.skipIf(recording)('CoC extension host conformance with the Copilot CLI', () => {
    let golden: { cli: string; records: ProbeRecord[] };
    let coc: ProbeRecord[];
    let registry: CanvasExtensionHostRegistry | undefined;
    let root: string;

    beforeAll(async () => {
        golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
        const made = makeRepo('coc-conformance-host-');
        root = made.root;
        const [extension] = await discoverCanvasExtensions({
            config: { canvasExtensions: { enabled: true } }, dataDir: path.join(root, 'data'), workspaceId: 'ws',
            store: { getWorkspaces: async () => [{ id: 'ws', name: 'repo', rootPath: made.repo }] } as never,
        });
        const owner = { workspaceId: 'ws', processId: 'conversation' };
        // A conversation that plays the same model script as the CLI recording, through CoC's process events.
        const bus = createProcessEventBus();
        const turns: ConversationTurn[] = [];
        let status: 'running' | 'completed' = 'completed';
        const emit = (event: ProcessOutputEvent) => bus.emitProcessEvent('conversation', event);
        const turn = (role: 'user' | 'assistant', content: string) => {
            const item = { role, content, turnIndex: turns.length, timestamp: new Date(), timeline: [] } as ConversationTurn;
            turns.push(item);
            return item;
        };
        const runTurn = async (prompt: string, tool?: { name: string; parameters: Record<string, unknown>; result: string }) => {
            const user = turn('user', prompt);
            status = 'running';
            emit({ type: 'message-queued', turnIndex: user.turnIndex, deliveryMode: 'enqueue', delivered: 'queued', queuePosition: 0 });
            if (tool) {
                emit({ type: 'tool-start', toolCallId: 'call-1', toolName: tool.name, parameters: tool.parameters });
                // The provider calls the extension's joinSession tool the way a CoC turn does.
                const result = await registry!.callTool(owner, extension!, { name: tool.name, arguments: tool.parameters, toolCallId: 'call-1' });
                expect(result).toBe(tool.result);
                emit({ type: 'tool-complete', toolCallId: 'call-1', toolName: tool.name, result: String(result) });
            }
            const answer = tool ? 'first answer' : 'pong';
            emit({ type: 'chunk', content: answer });
            emit({ type: 'token-usage', tokenUsage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5, turnCount: 1 } });
            turn('assistant', answer);
            status = 'completed';
            bus.emitProcessComplete('conversation', 'completed', '1ms');
            return user;
        };
        // The production registry runs the host, bound to the conversation like a live CoC chat.
        const process = () => ({
            id: 'conversation', status, archived: false, startTime: new Date(0), title: 'Conformance',
            metadata: { workspaceId: 'ws', model: 'fixture-model', mode: 'ask' }, conversationTurns: turns,
        });
        registry = new CanvasExtensionHostRegistry({
            config: () => ({ canvasExtensions: { enabled: true } }), dataDir: path.join(root, 'data'), log: () => {},
            store: {
                getProcess: async () => process() as never,
                getWorkspaces: async () => [{ id: 'ws', name: 'repo', rootPath: made.repo }] as never,
                onProcessOutput: (id, listener) => bus.onProcessOutput(id, listener),
            },
            listMcpServers: async () => ({ servers: [] }),
            listExtensions: async () => [extension!],
            ephemeralQuery: async () => ({ answer: '' }),
            send: async (_owner, _key, prompt) => {
                const pending = turns.length;
                setTimeout(() => void runTurn(prompt), 10);
                return { messageId: 'message-2', turnIndex: pending, content: prompt };
            },
        });
        const registrations = await registry.sessionRegistrations(owner, [extension!]);
        expect(registrations[0].tools.map(tool => tool.name)).toEqual(['probe_tool']);
        expect(registrations[0].commands).toEqual([{ name: 'probe', description: 'Conformance probe command.' }]);
        await vi.waitFor(() => expect(readRecords(made.records).some(record => record.kind === 'joined')).toBe(true), { timeout: 20_000 });
        await runTurn('Call probe_tool with text one', { name: 'probe_tool', parameters: { text: 'one' }, result: 'probe:one' });
        await registry.runCommand(owner, extension!, 'probe', 'x');
        await registry.open(owner, extension!, { canvasId: 'probe', instanceId: 'i1' });
        await registry.invoke(owner, extension!, { instanceId: 'i1', actionName: 'rpc_probe' });
        await registry.invoke(owner, extension!, { instanceId: 'i1', actionName: 'send_and_wait', input: { prompt: 'ping' } });
        await registry.dispose();
        coc = readRecords(made.records);
    }, 60_000);

    afterAll(async () => {
        await registry?.dispose();
        if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    const core = (records: ProbeRecord[]) => records.filter(record => record.kind === 'event' && CORE_EVENTS.has(record.type!)).map(record => record.type);

    it('emits the conversation events in the same order as the Copilot CLI', () => {
        expect(core(coc)).toEqual(core(golden.records));
    });

    it('emits only event types and fields the Copilot CLI emits', () => {
        const cliFields = new Map<string, Set<string>>();
        for (const record of golden.records.filter(item => item.kind === 'event')) {
            const fields = cliFields.get(record.type!) ?? new Set();
            Object.keys(record.data ?? {}).forEach(key => fields.add(key));
            cliFields.set(record.type!, fields);
        }
        // The fixture model does not stream; with streaming the CLI also sends message deltas.
        cliFields.set('assistant.message_delta', new Set(['messageId', 'deltaContent']));
        for (const record of coc.filter(item => item.kind === 'event')) {
            expect(cliFields.has(record.type!), record.type).toBe(true);
            const extra = Object.keys(record.data ?? {}).filter(key => !cliFields.get(record.type!)!.has(key));
            expect(extra, record.type).toEqual([]);
            if (record.type === 'assistant.usage' || record.type === 'assistant.message_delta' || record.type === 'session.idle') {
                expect(record.ephemeral, record.type).toBe(true);
            }
        }
    });

    it('answers sendAndWait like the Copilot CLI', () => {
        const reply = (records: ProbeRecord[]) => records.find(record => record.kind === 'sendAndWait');
        expect(reply(coc)).toEqual(reply(golden.records));
    });

    it('runs joinSession tools, commands and hooks like the Copilot CLI', () => {
        const pick = (records: ProbeRecord[]) => records.filter(record => ['hook', 'tool', 'command'].includes(record.kind));
        expect(pick(coc)).toEqual(pick(golden.records));
        const external = (records: ProbeRecord[]) => records.filter(record => record.type?.startsWith('external_tool.') || record.type?.startsWith('command.'))
            .map(record => record.type);
        expect(external(coc)).toEqual(external(golden.records));
    });

    it('passes canvas.open the same context fields', () => {
        const open = (records: ProbeRecord[]) => records.find(record => record.kind === 'canvas.open');
        expect(open(coc)).toEqual(open(golden.records));
    });

    it('answers the read-only session.rpc methods like the Copilot CLI, except the known gaps', () => {
        const calls = (records: ProbeRecord[]) => new Map(records.filter(record => record.kind === 'rpc').map(record => [record.method as string, record]));
        const ours = calls(coc);
        for (const [method, expected] of calls(golden.records)) {
            const actual = ours.get(method);
            if (EXPECTED_GAPS.rpc.has(method)) {
                expect(actual?.ok, `${method} now works: remove it from EXPECTED_GAPS`).toBe(false);
                continue;
            }
            expect(actual?.ok, `${method}: ${JSON.stringify(actual)}`).toBe(true);
            // CoC may leave out optional fields the CLI fills (CoC never returns the MCP host state).
            const fields = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
            const extra = fields(actual!.result).filter(key => !fields(expected.result).includes(key));
            expect(extra, method).toEqual([]);
            if (typeof expected.result === 'string') expect(actual!.result, method).toBe(expected.result);
        }
    });

    it('produces every other probe record the CLI does, except the known gaps', () => {
        const kinds = (records: ProbeRecord[]) => new Set(records.map(record => record.kind));
        const ours = kinds(coc);
        for (const kind of kinds(golden.records)) {
            if (EXPECTED_GAPS.records.has(kind)) {
                expect(ours.has(kind), `${kind} now works: remove it from EXPECTED_GAPS`).toBe(false);
            } else {
                expect(ours.has(kind), kind).toBe(true);
            }
        }
    });
});

/** A client extension that keeps every session event and calls session.* methods for the test. */
const SCHEMA_PROBE = `
import { joinSession, createCanvas } from '@github/copilot-sdk/extension';
const events = [];
const session = await joinSession({ canvases: [createCanvas({
    id: 'schema', displayName: 'Schema', description: 'Returns what the host sent.', open: () => ({ title: 'Schema' }),
    actions: [
        { name: 'events', handler: () => events },
        { name: 'rpc', handler: ctx => session.connection.sendRequest(ctx.input.method, { sessionId: session.sessionId }) },
    ],
})] });
session.on(event => events.push(event));
`;

async function startSchemaProbe(overrides: Partial<CanvasExtensionHostOptions>) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-schema-probe-')));
    const extensionPath = path.join(root, 'extension.mjs');
    fs.writeFileSync(extensionPath, SCHEMA_PROBE);
    const host = await CanvasExtensionHost.start({
        config: { canvasExtensions: { enabled: true } }, workspaceId: 'ws', processId: 'conversation',
        extension: { extensionKey: 'ws:schema', name: 'schema', ownerWorkspaceId: 'ws', extensionPath, cwd: root, contentHash: 'schema' },
        dataDir: path.join(root, 'data'), log: () => {}, timeoutMs: 20_000,
        send: async () => ({ messageId: '', turnIndex: -1, content: '' }), ephemeralQuery: async () => ({ answer: '' }),
        ...overrides,
    });
    return {
        call: (actionName: string, input?: unknown) => host.invoke({ canvasId: 'schema', instanceId: 'i1', actionName, input }),
        stop: async () => { await host.dispose(); fs.rmSync(root, { recursive: true, force: true }); },
    };
}

describe('CoC session events match the Copilot SDK schema', () => {
    it('validates every event CoC emits for a tool turn, a failed turn and a cancelled turn', async () => {
        const schema = readSdkSchema('session-events.schema.json');
        const validate = new Ajv({ allErrors: true, unknownFormats: 'ignore' }).compile(schema);
        const bus = createProcessEventBus();
        let events: Array<{ type: string }> = [];
        const turns: ConversationTurn[] = [];
        const probe = await startSchemaProbe({ events: {
            subscribe: listener => bus.onProcessOutput('p', listener),
            read: async () => ({ status: 'completed', model: 'm', turns }),
        } });
        let ended = 0;
        for (const status of ['completed', 'failed', 'cancelled'] as const) {
            bus.emitProcessEvent('p', { type: 'message-queued', turnIndex: 0, deliveryMode: 'enqueue', delivered: 'queued', queuePosition: 0 });
            bus.emitProcessEvent('p', { type: 'chunk', content: 'a' });
            bus.emitProcessEvent('p', { type: 'tool-start', toolCallId: 't', toolName: 'view', parameters: { path: 'x' } });
            bus.emitProcessEvent('p', { type: 'tool-failed', toolCallId: 't', toolName: 'view', error: 'nope' });
            bus.emitProcessEvent('p', { type: 'chunk', content: 'b' });
            bus.emitProcessEvent('p', { type: 'token-usage', tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, turnCount: 1 } });
            bus.emitProcessComplete('p', status, '1ms');
            ended += 1;
            await vi.waitFor(async () => {
                events = await probe.call('events') as typeof events;
                expect(events.filter(event => event.type === 'session.idle')).toHaveLength(ended);
            }, { timeout: 10_000 });
        }
        await probe.stop();
        for (const event of events) expect(validate(event), `${event.type}: ${JSON.stringify(validate.errors?.slice(0, 2))}`).toBe(true);
        expect(new Set(events.map(event => event.type))).toEqual(new Set([
            'user.message', 'assistant.turn_start', 'assistant.message_delta', 'assistant.message', 'tool.execution_start',
            'tool.execution_complete', 'assistant.turn_end', 'assistant.usage', 'session.error', 'assistant.idle', 'session.idle',
        ]));
    });
});

/** The SDK's JSON schemas ship with the platform runtime package of the pinned SDK. */
function readSdkSchema(name: string): object {
    const scope = path.dirname(sdkRoot());
    for (const entry of fs.readdirSync(scope).filter(item => item.startsWith('copilot-sdk-'))) {
        const file = path.join(scope, entry, 'schemas', name);
        if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    throw new Error(`${name} not found beside @github/copilot-sdk`);
}

/** The pinned Copilot CLI runtime binary from the SDK's platform package. */
function copilotRuntimePath(): string {
    const scope = path.dirname(sdkRoot());
    const platform = `${process.platform}-${process.arch}`;
    const file = path.join(scope, `copilot-sdk-${platform}`, 'prebuilds', platform,
        process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime');
    if (!fs.existsSync(file)) throw new Error(`Copilot runtime not found for ${platform}`);
    return file;
}

function sdkRoot(): string {
    let sdk = path.dirname(require.resolve('@github/copilot-sdk'));
    while (path.basename(sdk) !== 'copilot-sdk') sdk = path.dirname(sdk);
    return sdk;
}

/** The read-only session methods CoC answers from the conversation. */
const SESSION_RPC_METHODS = [
    'session.model.getCurrent', 'session.model.list', 'session.metadata.snapshot', 'session.metadata.isProcessing',
    'session.usage.getMetrics', 'session.canvas.list', 'session.canvas.listOpen', 'session.extensions.list',
    'session.mcp.listConfigured', 'session.skills.list', 'session.agent.list', 'session.agent.getCurrent',
    'session.mode.get', 'session.name.get', 'session.plan.read', 'session.workspaces.getWorkspace',
];

describe('CoC session.rpc results match the Copilot SDK API schema', () => {
    it('validates every method CoC answers, with populated and empty conversations', async () => {
        const api = readSdkSchema('api.schema.json') as { definitions: object; session: object };
        const results = new Map<string, object>();
        const collect = (node: unknown) => {
            if (!node || typeof node !== 'object') return;
            const entry = node as { rpcMethod?: string; result?: object };
            if (entry.rpcMethod && entry.result) results.set(entry.rpcMethod, entry.result);
            else Object.values(node).forEach(collect);
        };
        collect(api.session);
        const ajv = new Ajv({ allErrors: true, unknownFormats: 'ignore' });
        const turns = [
            { role: 'user', content: 'hi', turnIndex: 0, timestamp: new Date(), timeline: [] },
            { role: 'assistant', content: 'yo', turnIndex: 1, timestamp: new Date(), timeline: [],
                tokenUsage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 6, turnCount: 1 } },
        ] as ConversationTurn[];
        const contexts = [{
            events: { subscribe: () => () => {}, read: async () => ({ status: 'running' as const, model: 'model-a', mode: 'autopilot', title: 'Fix it', userNamed: true,
                startTime: new Date(0), modifiedTime: new Date(1000), turns,
                usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 6, turnCount: 1 } }) },
            listCanvases: async () => ({
                canvases: [{ extensionId: 'ws:probe', extensionName: 'probe', canvasId: 'probe', displayName: 'Probe',
                    description: 'Probe canvas.', actions: [{ name: 'go', description: 'Go.', inputSchema: { type: 'object' } }] }],
                openCanvases: [{ extensionId: 'ws:probe', extensionName: 'probe', canvasId: 'probe', instanceId: 'i1', input: { a: 1 } }],
            }),
            listExtensions: async () => [{ id: 'ws:probe', name: 'probe', source: 'project' as const, status: 'running' as const }],
            listMcpServers: async () => ({ servers: [
                { name: 'docs', status: 'pending' as const, source: 'workspace' as const },
                { name: 'off', status: 'disabled' as const, source: 'user' as const },
                { name: 'bad', status: 'failed' as const, source: 'user' as const, error: 'Tool discovery failed' },
            ] }),
        }, {
            events: { subscribe: () => () => {}, read: async () => undefined },
        }];
        for (const context of contexts) {
            const probe = await startSchemaProbe(context);
            for (const method of SESSION_RPC_METHODS) {
                expect(results.has(method), method).toBe(true);
                const validate = ajv.compile({ definitions: api.definitions, ...results.get(method) });
                const result = await probe.call('rpc', { method });
                expect(validate(result), `${method}: ${JSON.stringify(validate.errors?.slice(0, 3))}`).toBe(true);
            }
            await probe.stop();
        }
    });
});
