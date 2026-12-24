/**
 * The end suggested for a prompt that someone is typing must be the same
 * whoever suggests it: this process (default), or coc-server when it has the
 * chat database and starts the agents' tools
 * (COC_STORE_OWNER_SQLITE and COC_STORE_OWNER_AGENT_CATALOG=server). Both read
 * the same history and ask the scripted Copilot, Codex or Claude tool, and what
 * the tool was told must match too. This test process stands in for the Node server.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { query } from '../../src/agents/claude-cli/query';
import { ClaudeSDKService } from '../../src/agents/claude-sdk-service';
import { CodexSDKService } from '../../src/agents/codex-sdk-service';
import { CopilotCliClient } from '../../src/agents/copilot-cli/client';
import { CopilotSDKService } from '../../src/agents/copilot-sdk-service';
import { agentLaunch } from '../../src/agents/server-agent-catalog';
import type { ISDKService } from '../../src/agents/types';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler } from '../../src/server/front-events';
import { promptCompletionFrontRegistration } from '../../src/server/processes/prompt-completion-front';
import { createPromptSuggestionOps, type PromptSuggestionOps } from '../../src/server/processes/prompt-suggestion-ops';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const COPILOT = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const CODEX = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');
const CLAUDE = path.resolve(__dirname, '../fixtures/claude-remote/fake-claude.cjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

interface Ask { prefix: string; workspaceId?: string; processId?: string; surface?: string; mode?: string }

describe.skipIf(why !== undefined)(`Rust front prompt completion${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: ChildProcess | undefined;
    let server: http.Server;
    let baseUrl: string;
    let store: SqliteProcessStore;
    let node: PromptSuggestionOps;
    let copilot: CopilotSDKService;
    let internal: InternalChannelClient;
    let agents: { codex: CodexSDKService; claude: ClaudeSDKService };
    const toolLog = (agent: 'codex' | 'claude') => path.join(dir, `${agent}-tools.log`);
    const completionAi: { current?: ISDKService } = {};
    /** The questions coc-server left to this process. */
    let declined = 0;
    /** The server is up once the chat database is open, as with `coc serve`. */
    let up = false;
    const saved = { ...process.env };

    const log = (owner: 'node' | 'server') => path.join(dir, `${owner}.log`);
    const catalogClients = new Set<string>();
    /** What a tool was told since the last look, without the ids. */
    const told = (owner: 'node' | 'server') => {
        const lines = fs.existsSync(log(owner)) ? fs.readFileSync(log(owner), 'utf8').split('\n').filter(Boolean) : [];
        fs.rmSync(log(owner), { force: true });
        const records = lines.map(line => JSON.parse(line.replace(UUID, '<id>')) as { cli: string; method?: string; params?: Record<string, unknown>; answer?: unknown });
        for (const line of records) {
            if (line.method === 'models.list') {catalogClients.add(line.cli);}
        }
        return records.filter(line => !catalogClients.has(line.cli)).map(({ cli: _cli, ...line }) => line)
            // Each client says hello in its own words, which its own tests cover.
            .filter(line => line.method !== 'connect');
    };
    const prefer = (promptAutocomplete: unknown) => fs.writeFileSync(path.join(dir, 'data', 'preferences.json'), JSON.stringify({ global: { promptAutocomplete } }));

    const ask = async ({ prefix, workspaceId, processId, surface, mode }: Ask) => {
        const { completion, source, historySource } = await createCocClient(ChatService, createCocTransport({ baseUrl }))
            .completePrompt({ prefix, projectId: workspaceId, chatId: processId, surface, mode });
        return { completion, source, historySource };
    };
    /** Both suggest the same; what they suggest, and what the tool was told. */
    async function both(request: Ask) {
        const before = declined;
        const rust = await ask(request);
        expect(declined, 'answered by coc-server').toBe(before);
        const ours = await node.complete(request);
        expect(rust, JSON.stringify(request)).toEqual({ completion: ours.completion ?? '', source: ours.source ?? '', historySource: ours.historySource ?? '' });
        const [here, there] = [told('node'), told('server')];
        expect(there, JSON.stringify(request)).toEqual(here);
        return { ...rust, prompts: there.filter(line => line.method === 'session.send').map(line => String(line.params!.prompt)), lines: there };
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-completion-')));
        const dataDir = path.join(dir, 'data');
        fs.mkdirSync(dataDir);
        // No sign-in of this machine is read.
        process.env.COPILOT_HOME = path.join(dir, 'copilot');
        prefer({ enabled: true });

        const env = (owner: 'node' | 'server') => ({ ...process.env, FAKE_COPILOT_LOG: log(owner), FAKE_COPILOT_LOG_CLI: '1' }) as Record<string, string>;
        copilot = new CopilotSDKService();
        Object.assign(copilot, {
            availabilityCache: { available: true, sdkPath: COPILOT },
            createClient: async () => new CopilotCliClient({ command: process.execPath, args: [COPILOT], env: env('node') }),
            catalogLaunch: async () => agentLaunch(process.execPath, [COPILOT], env('server')),
        });
        completionAi.current = copilot;
        Object.assign(process.env, { FAKE_CODEX_LOG: toolLog('codex'), FAKE_CLAUDE_LOG: toolLog('claude'), FAKE_LOG_PARAMS: '1' });
        agents = { codex: new CodexSDKService(), claude: new ClaudeSDKService() };
        Object.assign(agents.codex, { availabilityCache: { available: true }, codexCtor: class {}, resolveCodexSpawn: () => ({ command: process.execPath, prefixArgs: [CODEX] }) });
        Object.assign(agents.codex, { sdk: (agents.codex as unknown as { createAppServerClient(options: object): object }).createAppServerClient({ idleClose: true }) });
        Object.assign(agents.claude, {
            availabilityCache: { available: true }, queryFn: query,
            resolveClaudeCliCommand: () => ({ command: process.execPath, args: [CLAUDE] }), resolveClaudeExecutablePath: () => CLAUDE,
        });

        const answer = createFrontEventHandler([{ queries: {
            'prompt-completion': body => promptCompletionFrontRegistration({ completionAi: completionAi.current }).queries!['prompt-completion'](body),
        } }]);
        server = http.createServer((req, res) => {
            if (answer(req, res)) {return;}
            const completion = req.url?.endsWith('/CompletePrompt');
            if (completion) {declined++;}
            res.writeHead((req.url === '/api/health' && up) || completion ? 200 : 404, { 'content-type': 'application/json' });
            res.end('{}');
        });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: {
                ...process.env, FRONT_INFO_FILE: info, FRONT_NODE_PORT: String((server.address() as AddressInfo).port),
                COC_STORE_OWNER_AGENT_CATALOG: 'server', COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr!.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!stderr.includes('[coc-server] listening on') || !fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) {throw new Error(`coc-server did not start: ${stderr}`);}
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        baseUrl = /\[coc-server\] listening on (http:\/\/\S+)/.exec(stderr)![1];
        const channel = JSON.parse(fs.readFileSync(info, 'utf8')) as { port: number; secret: string };
        setFrontSecret(channel.secret);
        // As `coc serve` does before it opens the database.
        internal = new InternalChannelClient(channel);
        await internal.call('sqlite', 'open', { dataDir });
        up = true;
        while (!stderr.includes('[coc-server] ready')) {
            if (Date.now() > deadline || front.exitCode !== null) {throw new Error(`coc-server did not get ready: ${stderr}`);}
            await new Promise(resolve => setTimeout(resolve, 50));
        }

        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const chat = (id: string, workspaceId: string, fullPrompt: string, minute: number, followUps: string[] = []) => store.addProcess({
            id, type: 'queue-chat', promptPreview: fullPrompt.slice(0, 20), fullPrompt, status: 'completed',
            startTime: new Date(Date.UTC(2026, 0, 1, 0, minute)), metadata: { type: 'queue-chat', workspaceId },
            conversationTurns: followUps.map((content, turnIndex) => ({ role: 'user' as const, content, timestamp: new Date(Date.UTC(2026, 0, 1, 1, minute + turnIndex)), turnIndex, timeline: [] })),
        });
        await chat('one', 'ws-a', 'Fix the login page', 1, ['now add a test for 100% of it', 'and push it']);
        await chat('two', 'ws-a', 'Fix the login page', 2);
        await chat('three', 'ws-b', 'Fix the build — 日本語 too', 3, ['now rename it']);
        node = createPromptSuggestionOps(store, dataDir, copilot);
    }, 120_000);

    afterAll(async () => {
        setFrontSecret(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        server?.closeAllConnections();
        await new Promise(resolve => { server ? server.close(resolve) : resolve(undefined); });
        store?.close();
        await copilot?.cleanup();
        for (const agent of Object.values(agents ?? {})) {agent.dispose();}
        process.env = saved;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, 60_000);

    beforeEach(() => { completionAi.current = copilot; });

    it('asks something small at the start, so the first real one is quick', async () => {
        const prompts = (owner: 'node' | 'server') => fs.existsSync(log(owner)) ? fs.readFileSync(log(owner), 'utf8') : '';
        for (const owner of ['node', 'server'] as const) {
            await expect.poll(() => prompts(owner), { timeout: 20_000 }).toContain('session.detach');
        }
        expect(told('server')).toEqual(told('node'));
    }, 60_000);

    it('suggests nothing when it is off, or for a text too short or too long', async () => {
        for (const preference of [undefined, { enabled: false }]) {
            prefer(preference);
            expect((await both({ prefix: 'Fix the' })).completion).toBe('');
        }
        prefer({ enabled: true });
        for (const prefix of ['', '  ', ' ab', 'x'.repeat(501)]) {expect((await both({ prefix })).lines).toEqual([]);}
    }, 60_000);

    it('takes the end from earlier prompts', async () => {
        const history = (prefix: string) => both({ prefix, mode: 'history' });
        expect(await history('  fix the l')).toMatchObject({ completion: 'ogin page', source: 'history', historySource: 'initial', prompts: [] });
        expect(await history('now add a test for 100%')).toMatchObject({ completion: ' of it', historySource: 'follow-up' });
        expect((await history('Fix the build — 日')).completion).toBe('本語 too');
        expect((await history('nobody wrote this')).completion).toBe('');
    }, 60_000);

    it('asks the model with the closest prompts, and refuses it every permission', async () => {
        prefer({ enabled: true, ai: { model: 'fake-large' } });
        const found = await both({ prefix: 'Fix the lo complete: gin form', workspaceId: 'ws-a', processId: 'one', surface: 'queue' });
        expect(found).toMatchObject({ completion: 'gin form', source: 'ai', historySource: '' });
        expect(found.prompts).toHaveLength(1);
        expect(found.prompts[0]).toContain('- and push it');
        expect(found.lines.find(line => line.method === 'session.create')!.params).toMatchObject({ model: 'fake-large' });
        expect(found.lines).toContainEqual(expect.objectContaining({ params: expect.objectContaining({ result: { kind: 'reject' } }) }));
    }, 60_000);

    it('chooses a model from the live catalog and never replaces an unavailable explicit model', async () => {
        prefer({ enabled: true });
        const found = await both({ prefix: 'Dynamic complete: model', mode: 'ai' });
        expect(found.lines.find(line => line.method === 'session.model.switchTo')!.params).toMatchObject({ modelId: 'fake-large', reasoningEffort: 'low' });
        prefer({ enabled: true, ai: { model: 'retired-model' } });
        expect(await both({ prefix: 'Unavailable complete: hidden', mode: 'ai' })).toMatchObject({ completion: '', prompts: [] });
        prefer({ enabled: true });
    }, 60_000);

    it('reports unusable replies and skips only automatic models after three in a row', async () => {
        prefer({ enabled: true });
        for (let i = 0; i < 3; i++) {
            expect(await both({ prefix: `Unusable reply number ${i}`, mode: 'ai' })).toMatchObject({ completion: '' });
            const status = (await internal.call<{ status: object }>('prompt_completion', 'status')).status;
            expect(status).toEqual(await node.status!());
            expect(status).toEqual(i < 2 ? {
                model: 'fake-large', error: 'Model "fake-large" answered, but not with a usable suggestion.',
            } : { model: 'fake-small' });
        }
        const next = await both({ prefix: 'After unusable replies complete: recovered', mode: 'ai' });
        expect(next.lines.find(line => line.method === 'session.create')!.params).toMatchObject({ model: 'fake-small' });
        prefer({ enabled: true, ai: { model: 'fake-large' } });
        const explicit = await both({ prefix: 'Explicit retry complete: restored', mode: 'ai' });
        expect(explicit.lines.find(line => line.method === 'session.create')!.params).toMatchObject({ model: 'fake-large' });
        prefer({ enabled: true });
    }, 60_000);

    it('keeps a working model after three null replies and clears its prior failures', async () => {
        prefer({ enabled: true });
        for (let i = 0; i < 2; i++) {
            await both({ prefix: `Invalid before null ${i}`, mode: 'ai' });
        }
        for (let i = 0; i < 3; i++) {
            expect(await both({ prefix: `Valid null ${i} no suggestion`, mode: 'ai' })).toMatchObject({ completion: '' });
            expect((await internal.call<{ status: object }>('prompt_completion', 'status')).status).toEqual({ model: 'fake-large' });
            expect(await node.status!()).toEqual({ model: 'fake-large' });
        }
    }, 60_000);

    it('keeps an answer for the same text, and asks again for another place', async () => {
        const text = { prefix: 'Keep this complete: around', workspaceId: 'ws-a' };
        expect((await both(text)).prompts).toHaveLength(1);
        expect(await both(text)).toMatchObject({ completion: 'around', prompts: [] });
        expect((await both({ ...text, workspaceId: 'ws-b' })).prompts).toHaveLength(1);
        expect((await both({ ...text, surface: 'follow-up' })).prompts).toHaveLength(1);
        expect((await both({ ...text, surface: 'elsewhere' })).prompts).toEqual([]);
    }, 60_000);

    it('falls back to history only when it may, and when the model says nothing it can use', async () => {
        for (const mode of ['ai', 'hybrid', undefined, 'odd']) {
            expect((await both({ prefix: 'Fix the login', mode })).completion, String(mode)).toBe(mode === 'ai' ? '' : ' page');
        }
        prefer({ enabled: true, ai: { enabled: false } });
        expect((await both({ prefix: 'Fix the log' })).prompts).toEqual([]);
        expect((await both({ prefix: 'Fix the log', mode: 'ai' })).prompts).toHaveLength(1);
        prefer({ enabled: true, ai: { includeGlobalHistory: true, maxHistoryItems: 1, maxCompletionChars: 20 } });
        const everywhere = await both({ prefix: 'Fix the complete: much too long for this one' });
        expect(everywhere).toMatchObject({ completion: '' });
        expect(everywhere.prompts[0]).toContain('Past prompts');
    }, 60_000);

    it('gives up in time', async () => {
        prefer({ enabled: true, ai: { timeoutMs: 1000 } });
        const started = Date.now();
        const text = { prefix: 'Fix the login please wait' };
        expect(await ask(text)).toMatchObject({ completion: '' });
        expect(await node.complete(text)).toEqual({ completion: null });
        // Nobody waits for the CLI to hear it.
        for (const owner of ['node', 'server'] as const) {
            await expect.poll(() => fs.readFileSync(log(owner), 'utf8'), { timeout: 10_000 }).toMatch(/session\.abort[^]*session\.detach/);
        }
        expect(told('server')).toEqual(told('node'));
        expect(Date.now() - started).toBeLessThan(10_000);
        prefer({ enabled: true });
        const next = { prefix: 'After that complete: it works' };
        expect(await ask(next)).toMatchObject({ completion: 'it works', source: 'ai' });
        expect(await node.complete(next)).toMatchObject({ completion: 'it works', source: 'ai' });
        for (const owner of ['node', 'server'] as const) {told(owner);}
    }, 60_000);

    it('starts the tool again when it is gone', async () => {
        expect((await ask({ prefix: 'Fix the login crash now' })).completion).toBe('');
        expect(await node.complete({ prefix: 'Fix the login crash now' })).toEqual({ completion: null });
        told('node');
        told('server');
        expect((await both({ prefix: 'Once more complete: with feeling' })).completion).toBe('with feeling');
    }, 60_000);

    describe.each(['codex', 'claude'] as const)('a server that runs on %s', agent => {
        /** What the tool was told since the last look. */
        const heard = () => {
            let text = fs.existsSync(toolLog(agent)) ? fs.readFileSync(toolLog(agent), 'utf8') : '';
            fs.rmSync(toolLog(agent), { force: true });
            if (agent === 'claude') {
                const records = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as { pid: number; method?: string; params?: string[] });
                // Standalone catalog reads have their own tests; compare inference only.
                const discovery = new Set(records.filter(line => line.method === 'start'
                    && line.params?.includes('--tools') && !line.params.includes('--model')).map(line => line.pid));
                text = records.filter(line => !discovery.has(line.pid)).map(line => JSON.stringify(line)).join('\n') + '\n';
            }
            return text.replace(UUID, '<id>').replace(/"pid":\d+,/g, '');
        };
        /** Its lines; the JSON of each read, since only the order of its keys differs. */
        const lines = (text: string) => text.split('\n').map(line => { const at = line.indexOf('{'); return at < 0 ? line : [line.slice(0, at), JSON.parse(line.slice(at)) as unknown]; });
        let service: ISDKService;
        beforeEach(() => {
            service = agents[agent];
            completionAi.current = service;
            heard();
        });

        it('asks its model the same', async () => {
            const model = agent === 'claude' ? 'sonnet' : 'my-model';
            // Off while it is made: it would ask something small at the start.
            prefer({ enabled: false });
            const ours = createPromptSuggestionOps(store, path.join(dir, 'data'), service);
            prefer({ enabled: true, ai: { model } });
            for (const mode of ['ai', 'hybrid']) {
                const text = { prefix: 'Fix the login please', workspaceId: 'ws-a', mode };
                const before = declined;
                const rust = await ask(text);
                const there = heard();
                expect(declined, 'answered by coc-server').toBe(before);
                const node = await ours.complete(text);
                expect(rust).toEqual({ completion: node.completion ?? '', source: node.source ?? '', historySource: node.historySource ?? '' });
                expect(there).toContain(model);
                expect(lines(there)).toEqual(lines(heard()));
            }
        }, 60_000);

        it('gives up in time', async () => {
            prefer({ enabled: true, ai: { timeoutMs: 1000 } });
            const started = Date.now();
            expect(await ask({ prefix: 'Fix the login and wait' })).toMatchObject({ completion: '' });
            expect(Date.now() - started).toBeLessThan(8000);
            // Nobody waits for the tool to hear it; the next test would.
            if (agent === 'codex') {await expect.poll(() => fs.readFileSync(toolLog(agent), 'utf8'), { timeout: 10_000 }).toContain('turn/interrupt');}
        }, 60_000);
    });

    it('leaves the model of an agent that only Node runs to Node', async () => {
        completionAi.current = undefined;
        const before = declined;
        await ask({ prefix: 'Fix the login', mode: 'history' });
        expect(declined).toBe(before);
        await ask({ prefix: 'Fix the login' });
        expect(declined).toBe(before + 1);
    }, 60_000);
});
