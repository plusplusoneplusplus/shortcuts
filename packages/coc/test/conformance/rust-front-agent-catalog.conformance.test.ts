/**
 * The agent providers as coc-server reads them, over scripted Copilot, Codex
 * and Claude tools: their models and plan usage as this process reads them,
 * and ExtensionService's provider calls (saved model settings, one-off
 * questions and installs from a scripted npm registry included) the same
 * whichever way they come, as the snapshots have them. This test process
 * stands in for the Node server, with the real provider code.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { ExtensionKind, ExtensionService, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { modelMetadataStore } from '../../src/agents';
import { query } from '../../src/agents/claude-cli/query';
import { ClaudeSDKService } from '../../src/agents/claude-sdk-service';
import { CodexSDKService } from '../../src/agents/codex-sdk-service';
import { CopilotCliClient } from '../../src/agents/copilot-cli/client';
import { CopilotSDKService } from '../../src/agents/copilot-sdk-service';
import { agentLaunch, forgetServerAgentModels, serverAgentModels, type AgentLaunch } from '../../src/agents/server-agent-catalog';
import { getConfigFilePath } from '../../src/config';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { clearProviderModelCache, type AgentProvidersRouteContext } from '../../src/server/agent-providers/agent-providers-routes';
import { agentProvidersFrontRegistration, readServerQuota, type AgentProvidersFrontDeps } from '../../src/server/agent-providers/front-agent-providers';
import { AgentProvidersQuotaCache } from '../../src/server/agent-providers/quota-cache';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler } from '../../src/server/front-events';
import { clearInstallStates, getInstallState, noteProviderInstall, providerInstallSpec, CODEX_SDK_VERSION } from '../../src/server/providers/provider-install';
import { registerInCocServer } from '../../src/server/rpc/in-coc-server';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { fixDictationWithAI } from '../../src/server/voice/dictation-ai-fixes';
import { loggedAnswer } from './answer-log';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const FIXTURES = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures');
const COPILOT = path.join(FIXTURES, 'copilot/fake-cli.cjs');
const CODEX = path.join(FIXTURES, 'codex_client/fake-app-server.mjs');
const CLAUDE = path.resolve(__dirname, '../fixtures/claude-remote/fake-claude.cjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');
const PROVIDERS = { kinds: ['EXTENSION_KIND_PROVIDER'] };

type Listed = { extensions: Array<{ id: string; agentProvider: { models?: Array<{ id: string }>; available?: boolean; sdkAvailable?: boolean; quota?: { snapshots?: Array<{ type: string }>; error?: string } } }>; quotaUpdatedAt?: string };

describe.skipIf(why !== undefined)(`Rust front agent providers${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: ChildProcess | undefined;
    let server: http.Server;
    let baseUrl: string;
    let ctx: AgentProvidersRouteContext;
    let quotaCache: AgentProvidersQuotaCache;
    /** Say that no provider is installed; this checkout has them. */
    let missing = false;
    let registry: http.Server | undefined;
    /** A package tarball holding only a package.json of `version`. */
    const tarball = (version: string): Buffer => {
        const body = Buffer.from(JSON.stringify({ version }));
        const header = Buffer.alloc(512);
        const put = (text: string, at: number) => header.write(text, at, 'latin1');
        put('package/package.json', 0);
        put('0000644\0', 100);
        put('0000000\0', 108);
        put('0000000\0', 116);
        put(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
        put('00000000000\0', 136);
        put('        ', 148);
        put('0', 156);
        put('ustar\0', 257);
        put('00', 263);
        put(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
        const padded = Buffer.concat([body, Buffer.alloc((512 - body.length % 512) % 512)]);
        return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
    };
    /** Added to the tools' environment. */
    const extra: Record<string, string> = {};
    const saved = { ...process.env };
    const toolLog = () => path.join(dir, 'tools.log');
    /** Where providers are installed. */
    const coc = () => path.join(dir, 'coc');
    const configPath = () => path.join(dir, 'config.yaml');
    const toolEnv = () => ({ ...process.env, ...extra }) as Record<string, string>;

    /** The three services on the scripted tools. */
    function services() {
        const node = process.execPath;
        const copilot = new CopilotSDKService();
        Object.assign(copilot, {
            availabilityCache: { available: true, sdkPath: COPILOT },
            createClient: async () => new CopilotCliClient({ command: node, args: [COPILOT], env: toolEnv() }),
            catalogLaunch: async (): Promise<AgentLaunch> => agentLaunch(node, [COPILOT], toolEnv()),
        });
        const codex = new CodexSDKService();
        const models = path.join(dir, 'codex.mjs');
        fs.writeFileSync(models, `if (process.argv[2] === 'debug') {
    process.stdout.write(JSON.stringify({ models: [
        { slug: 'gpt-x', display_name: 'GPT X', visibility: 'list', context_window: 200000, default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'max' }] },
        { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' },
    ] }));
} else {
    await import(${JSON.stringify(new URL(`file://${CODEX.replace(/\\/g, '/')}`).href)});
}\n`);
        Object.assign(codex, { availabilityCache: { available: true }, codexCtor: class {}, resolveCodexSpawn: () => ({ command: node, prefixArgs: [models] }) });
        Object.assign(codex, { sdk: (codex as unknown as { createAppServerClient(options: object): object }).createAppServerClient({ idleClose: true }) });
        const claude = new ClaudeSDKService();
        Object.assign(claude, {
            availabilityCache: { available: true },
            resolveClaudeCliCommand: () => ({ command: node, args: [CLAUDE] }),
            resolveClaudeExecutablePath: () => CLAUDE,
            queryFn: query,
            lastAccountInfo: { subscriptionType: 'pro' },
        });
        return { copilot, codex, claude };
    }
    let tools: ReturnType<typeof services>;

    const post = <T>(method: string, request: object) => sameServiceAnswer<T>(baseUrl, ExtensionService, method, request);
    const ext = () => createCocClient(ExtensionService, createCocTransport({ baseUrl }));
    const config = (text: string) => fs.writeFileSync(configPath(), text);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-agent-catalog-')));
        // No sign-in of this machine is read, and nothing goes to the network.
        process.env.CLAUDE_CREDENTIALS_FILE = path.join(dir, 'no-claude-sign-in.json');
        process.env.COPILOT_HOME = path.join(dir, 'copilot');
        for (const name of ['COPILOT_SDK_AUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) {delete process.env[name];}
        fs.mkdirSync(process.env.COPILOT_HOME);
        // The MCP servers that the user's Copilot has.
        process.env.HOME = process.env.USERPROFILE = path.join(dir, 'home');
        fs.mkdirSync(path.join(dir, 'home', '.copilot'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'home', '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { mine: { type: 'local', command: 'my-server', args: ['--x'], tools: ['*'] } } }));
        Object.assign(process.env, { FAKE_COPILOT_LOG: toolLog(), FAKE_CLAUDE_LOG: toolLog(), FAKE_CODEX_LOG: toolLog(), FAKE_LOG_PARAMS: '1' });
        // A scripted npm registry: every package is there, as one package.json.
        fs.mkdirSync(coc());
        registry = http.createServer((req, res) => {
            const [name, version] = decodeURIComponent((req.url ?? '').slice(1)).split(/\/(?=[^/]*$)/);
            const answer = async () => {
                while (fs.existsSync(path.join(dir, 'npm-waits'))) {await new Promise(resolve => setTimeout(resolve, 50));}
                if (name === 'tarball') {
                    res.writeHead(200, { 'content-type': 'application/octet-stream' });
                    res.end(tarball(version));
                    return;
                }
                fs.appendFileSync(path.join(dir, 'npm.log'), `${name}@${version}\n`);
                if (fs.existsSync(path.join(dir, 'npm-fails'))) {
                    res.writeHead(404, { 'content-type': 'application/json' });
                    res.end('{}');
                    return;
                }
                const { port } = registry!.address() as AddressInfo;
                const dist = { tarball: `http://127.0.0.1:${port}/tarball/${version}`, integrity: `sha512-${createHash('sha512').update(tarball(version)).digest('base64')}` };
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ name, version, dist }));
            };
            void answer();
        });
        await new Promise<void>(resolve => { registry!.listen(0, '127.0.0.1', resolve); });
        process.env.npm_config_registry = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
        config('');
        tools = services();
        await modelMetadataStore.initialize(tools.copilot as never);
        ctx = {
            runtimeConfigService: new RuntimeConfigService({ fileConfig: { codex: { enabled: true }, claude: { enabled: true }, freehand: { enabled: true } } as never }),
            getCodexAvailability: () => tools.codex.isAvailable(),
            getClaudeAvailability: async () => ({ available: true }),
            getFreehandAvailability: async () => ({ available: false, error: 'freehand is not here' }),
            getCopilotSdkService: () => tools.copilot,
            getCodexSdkService: () => tools.codex,
            getClaudeSdkService: () => tools.claude,
            configPath: configPath(), getConfigFilePath,
        };
        quotaCache = ctx.quotaCache = new AgentProvidersQuotaCache(ctx);
        const providers: AgentProvidersFrontDeps = {
            agentProviders: ctx, getDefaultProvider: () => 'codex', cocInstallDir: coc(),
            checkSdks: async () => ({ copilot: { available: true }, claude: { available: false, error: 'no Claude' } }),
        };
        const { events, queries } = agentProvidersFrontRegistration({ agentProviders: providers });
        const answer = createFrontEventHandler([{ events, queries: { ...queries, 'voice-context': async () => ({ dataDir: dir, config: {} }), 'provider-install': async body => {
            const plan = await queries!['provider-install'](body) as { status?: string };
            if (!missing || !plan.status) {return plan;}
            return { ...plan, status: getInstallState(String(body.provider)).status === 'installing' ? 'installing' : 'not-installed' };
        } } }]);
        const rpc = createRpcHandler(router => registerInCocServer(router, ExtensionService, 'Extensions need'));
        server = http.createServer((req, res) => {
            if (answer(req, res) || rpc(req, res)) {return;}
            res.writeHead(req.url === '/api/health' ? 200 : 404, { 'content-type': 'application/json' });
            res.end('{}');
        });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });

        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: {
                ...process.env, FRONT_INFO_FILE: info, FRONT_NODE_PORT: String((server.address() as AddressInfo).port),
                COC_SERVICE_OWNER_SERVER_SERVICE: 'server',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr!.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!stderr.includes('[coc-server] ready') || !fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) {throw new Error(`coc-server did not start: ${stderr}`);}
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        baseUrl = /\[coc-server\] listening on (http:\/\/\S+)/.exec(stderr)![1];
        const channel = JSON.parse(fs.readFileSync(info, 'utf8')) as { port: number; secret: string };
        configureInternalChannel(channel);
        setFrontSecret(channel.secret);
    }, 120_000);

    afterAll(async () => {
        configureInternalChannel(undefined);
        setFrontSecret(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        server?.closeAllConnections();
        registry?.closeAllConnections();
        await new Promise(resolve => { registry ? registry.close(resolve) : resolve(undefined); });
        await new Promise(resolve => { server ? server.close(resolve) : resolve(undefined); });
        for (const service of Object.values(tools ?? {})) {service.dispose();}
        clearProviderModelCache();
        process.env = saved;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, 60_000);

    beforeEach(() => { for (const name of Object.keys(extra)) {delete extra[name];} });

    it.each(['copilot', 'codex', 'claude'] as const)('the models of %s', async provider => {
        const listed = await tools[provider].listModels();
        expect(listed.length).toBeGreaterThan(0);
        expect(await serverAgentModels(provider, await tools[provider].catalogLaunch())).toEqual(JSON.parse(JSON.stringify(listed)));
    }, 60_000);

    it('a tool that is not there', async () => {
        const gone = agentLaunch(path.join(dir, 'no-such-tool'), []);
        for (const provider of ['copilot', 'codex']) {
            await expect(serverAgentModels(provider, gone), provider).rejects.toThrow(/no-such-tool/);
        }
        // Node lists what Claude Code had when CoC was built, too.
        const claude = tools.claude as unknown as { resolveClaudeCliCommand: () => object };
        const resolve = claude.resolveClaudeCliCommand;
        claude.resolveClaudeCliCommand = () => ({ command: gone.command, args: [] });
        try {
            expect(await serverAgentModels('claude', gone)).toEqual(await tools.claude.listModels());
        } finally {
            claude.resolveClaudeCliCommand = resolve;
            await forgetServerAgentModels();
        }
    }, 60_000);

    it('the plan usage, and a provider that does not say', async () => {
        const read = async (quota: Promise<AgentProvidersQuotaResponse>) => {
            const { lastUpdated, providers } = await quota;
            expect(new Date(lastUpdated!).toISOString()).toBe(lastUpdated);
            // Node leaves out what a provider does not say; the wire has null.
            return JSON.parse(JSON.stringify(providers, (_key, value: unknown) => value ?? undefined)) as Array<{ id: string; quotaTypes: unknown[]; error?: string }>;
        };
        const both = async () => {
            const [node, rust] = [await read(quotaCache.get({ force: true })), await read(readServerQuota(ctx))];
            expect(rust).toEqual(node);
            return rust;
        };
        const all = await both();
        expect(all.map(p => [p.id, p.quotaTypes.length > 0])).toEqual([['copilot', true], ['codex', true], ['claude', true], ['freehand', false]]);
        extra.FAKE_COPILOT_QUOTA = 'fail';
        expect((await both())[0]).toMatchObject({ quotaTypes: [], error: 'not signed in' });
    }, 60_000);

    it('the account that Copilot CLI selected is used when the CLI finds only the GitHub CLI', async () => {
        const file = path.join(process.env.COPILOT_HOME!, 'config.json');
        const name = async () => (await serverAgentModels<{ name: string }>('copilot', await tools.copilot.catalogLaunch()))[0].name;
        fs.writeFileSync(file, JSON.stringify({
            lastLoggedInUser: { host: 'https://github.com', login: 'someone' }, copilotTokens: { 'https://github.com:someone': 'gho_madeup' },
        }));
        try {
            expect(await name()).toBe('Large of gho_madeup');
            extra.FAKE_COPILOT_AUTH = 'gh-cli';
            expect(await name()).toBe('Large of gho_madeup');
            extra.FAKE_COPILOT_AUTH = 'user';
            expect(await name()).toBe('Large of its own sign-in');
            extra.FAKE_COPILOT_AUTH = 'gh-cli';
            fs.writeFileSync(file, '{ broken');
            await expect(name()).rejects.toThrow('could not be read or contains invalid credentials');
        } finally {
            fs.rmSync(file);
        }
    }, 60_000);

    it('lists the providers', async () => {
        const plain = await post<Listed>('listExtensions', PROVIDERS);
        expect(plain.extensions.map(x => x.id)).toEqual(['provider:copilot', 'provider:codex', 'provider:claude', 'provider:freehand']);
        const checked = await post<Listed>('listExtensions', { ...PROVIDERS, checkSdk: true });
        expect(checked.extensions[0].agentProvider.sdkAvailable).toBe(true);
        const models = await post<Listed>('listExtensions', { ...PROVIDERS, providerModels: true });
        expect(models.extensions.map(x => x.agentProvider.models?.map(m => m.id))).toEqual([['fake-large', 'fake-small'], ['gpt-x'], ['sonnet'], undefined]);
    }, 60_000);

    it('lists their plan usage, and tells Node of what it read', async () => {
        const ask = { ...PROVIDERS, providerQuota: true };
        const kinds = [ExtensionKind.PROVIDER];
        const read = await ext().listExtensions({ kinds, providerQuota: true, refresh: true });
        // Both now know the same reading.
        expect((await quotaCache.get()).lastUpdated).toBe(read.quotaUpdatedAt);
        const listed = await post<Listed>('listExtensions', ask);
        expect(listed.quotaUpdatedAt).toBe(read.quotaUpdatedAt);
        expect(listed.extensions[0].agentProvider.quota?.snapshots?.map(s => s.type)).toEqual(['premium_interactions', 'chat']);
    }, 60_000);

    it('gets a provider with its model settings', async () => {
        config([
            'theme: dark', 'models:', '  providers:', '    copilot:', '      enabled: [fake-small]', '      reasoningEfforts:', '        fake-large: high',
            '      effortTiers:', '        low: { model: fake-small, reasoningEffort: null }', '',
        ].join('\n'));
        for (const id of ['copilot', 'codex', 'claude', 'freehand']) {await post('getExtension', { id: `provider:${id}` });}
        const copilot = (await ext().getExtension({ id: 'provider:copilot' })).extension!.agentProvider!;
        expect(copilot.enabledModels).toEqual(['fake-small']);
        expect(copilot.modelEfforts).toEqual({ 'fake-large': 'high' });
        expect(copilot.effortTiers.low).toMatchObject({ model: 'fake-small', source: 'config' });
        await post('getExtension', { id: 'provider:none' });
    }, 60_000);

    it('saves model settings into the same file, and refuses the same ones', async () => {
        const start = '# mine\ntheme: dark\nmodels:\n  providers:\n    codex:\n      enabled: [gpt-x]\n';
        const url = (node: boolean) => `${baseUrl}/rpc/coc.v1.ExtensionService/UpdateExtension${node ? '?node' : ''}`;
        const update = async (node: boolean, id: string, agentProvider: object, paths: string[]) => {
            config(start);
            const res = await fetch(url(node), {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ extension: { id: `provider:${id}`, agentProvider }, updateMask: paths.map(p => p.replace(/_(.)/g, (_, c: string) => c.toUpperCase())).join(',') }),
            });
            return { status: res.status, body: await res.json(), file: fs.readFileSync(configPath(), 'utf8') };
        };
        const log: string[] = [];
        const cases: Array<[string, object, string[], boolean]> = [
            ['copilot', { enabledModels: ['fake-large', 'gone'] }, ['agent_provider.enabled_models'], true],
            ['copilot', { modelEfforts: { a: 'high', b: 'low', c: '' } }, ['agent_provider.model_efforts'], true],
            ['copilot', { effortTiers: { high: { model: 'fake-large', effort: 'high' }, low: { model: 'fake-small' } } }, ['agent_provider.effort_tiers'], true],
            ['codex', { enabledModels: [], effortTiers: { medium: { model: 'gpt-x', effort: 'medium' } } }, ['agent_provider.enabled_models', 'agent_provider.effort_tiers'], true],
            ['claude', { effortTiers: {} }, ['agent_provider.effort_tiers'], true],
            ['copilot', { effortTiers: { low: { model: 'not-listed' } } }, ['agent_provider.effort_tiers'], false],
            ['copilot', { effortTiers: { odd: { model: 'fake-small' } } }, ['agent_provider.effort_tiers'], false],
            ['copilot', { effortTiers: { low: { model: '' } } }, ['agent_provider.effort_tiers'], false],
            ['copilot', {}, [], false],
            ['copilot', {}, ['name'], false],
            ['none', { enabledModels: [] }, ['agent_provider.enabled_models'], false],
        ];
        for (const [id, provider, paths, saves] of cases) {
            const [node, rust] = [await update(true, id, provider, paths), await update(false, id, provider, paths)];
            const what = `${id} ${JSON.stringify(provider)}`;
            // Without the versions of the CLIs this machine has.
            const answer = JSON.stringify(rust.body, (key, value: unknown) => key === 'toolVersion' ? undefined : value);
            log.push(loggedAnswer(what, rust.status, `${answer}\n${rust.file}`));
            expect(rust, what).toEqual(node);
            expect(rust.status === 200, what).toBe(saves);
        }
        expect(await post('deleteExtension', { id: 'provider:copilot' })).toMatchObject({ code: 'invalid_argument' });
        expect(log).toMatchSnapshot();
    }, 60_000);

    describe('one question to a model', () => {
        const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
        /** A line with the keys of its JSON in order. */
        const ordered = (line: string) => {
            const [, name, json] = /^([^{]*)(\{.*\})?$/s.exec(line)!;
            const sort = (key: string, value: unknown) => key === 'pid' ? undefined : value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;
            return `${name}${json ? JSON.stringify(JSON.parse(json), sort) : ''}`;
        };
        /** What the tools were told since the last look; each client starts and ends a tool in its own words. */
        const told = () => {
            const lines = fs.existsSync(toolLog()) ? fs.readFileSync(toolLog(), 'utf8').replace(ID, '<id>').split('\n').filter(Boolean) : [];
            fs.rmSync(toolLog(), { force: true });
            return lines.filter(line => !/^spawn$|"method":"(connect|runtime\.|session\.(abort|detach))/.test(line)).map(ordered);
        };
        type Asked = { response?: string; model?: string; sessionId?: string; code?: string; message?: string };
        const one = async (request: object, node: boolean, last?: string) => {
            told();
            const { status, body, byFront } = await oneServiceAnswer(baseUrl, ExtensionService, 'queryModel', request, node);
            const { durationMs, ...answer } = JSON.parse(JSON.stringify(body).replace(ID, '<id>')) as Asked & { durationMs?: string };
            expect(byFront).toBe(!node);
            expect(durationMs === undefined).toBe(status !== 200);
            // Nobody waits for the tool to hear that it should stop.
            if (last) {await expect.poll(() => fs.readFileSync(toolLog(), 'utf8'), { timeout: 10_000 }).toContain(last);}
            return { status, answer, told: told() };
        };
        const both = async (request: object, last?: string) => {
            const [node, rust] = [await one(request, true, last), await one(request, false, last)];
            expect(rust, JSON.stringify(request)).toEqual(node);
            return rust;
        };

        it.each([
            ['copilot', 'use a tool', 'listed: a b'],
            ['copilot', 'ask permission', 'permission: reject'],
            ['codex', 'hello', 'echo: hello'],
            ['codex', 'stream it', 'done'],
            ['claude', 'hello', 'echo: hello'],
            ['claude', 'use a tool', 'listed'],
        ])('%s answers "%s"', async (provider, prompt, response) => {
            const model = provider === 'claude' ? 'claude-some-1' : 'some-model';
            const asked = await both({ provider, prompt: `  ${prompt}\n`, model: ` ${model} ` });
            expect(asked).toMatchObject({ status: 200, answer: { model } });
            expect(asked.answer.response).toContain(response);
            expect(asked.answer.sessionId).toBeTruthy();
            expect(asked.told.join('\n')).toContain(model);
        }, 60_000);

        it('Copilot gets the MCP servers of the user', async () => {
            expect((await both({ provider: 'copilot', prompt: 'hi' })).told.join('\n')).toContain('my-server');
        }, 60_000);

        it.each([
            ['copilot', 'please fail', 'the model failed'],
            ['codex', 'please fail', 'model refused'],
            ['claude', 'please fail', 'error_during_execution'],
            ['claude', 'please crash', ''],
            ['claude', 'deaf', ''],
        ])('%s fails with "%s"', async (provider, prompt, message) => {
            const { status, answer } = await both({ provider, prompt });
            expect(status).toBe(500);
            expect(answer.code).toBe('unknown');
            expect(answer.message).toContain(message);
        }, 60_000);

        it('gives up in time', async () => {
            for (const provider of ['copilot', 'codex']) {
                const { answer } = await both({ provider, prompt: 'please wait', timeoutMs: 1 }, provider === 'codex' ? 'turn/interrupt' : undefined);
                expect(answer).toEqual({ code: 'unknown', message: expect.stringContaining('after 1000ms') });
            }
            expect((await both({ provider: 'claude', prompt: 'please wait', timeoutMs: 1500 })).answer.message).toBe('Request timed out after 1500ms');
        }, 60_000);

        it('Copilot fixes dictated words, asked the same', async () => {
            extra.FAKE_COPILOT_SAYS = '[{"find":"sink","replace":"sync"}]';
            const ask = async (prompt: string, timeoutMs: number) => (await tools.copilot.transform(prompt, { model: 'gpt-6-luna', timeoutMs })).text;
            told();
            expect(await fixDictationWithAI('sink it', { context: 'The PR is on GitHub.', terms: ['GitHub'], ask })).toBe('sync it');
            const node = told();
            const { text } = await createCocClient(ServerService, createCocTransport({ baseUrl })).fixDictation({ text: 'sink it', context: 'The PR is on GitHub.' });
            expect(text).toBe('sync it');
            expect(told()).toEqual(node);
            expect(node.join('\n')).toContain('gpt-6-luna');
        }, 60_000);

        it('Freehand is asked by Node, which runs it', async () => {
            const asked: unknown[] = [];
            let result: object = { success: true, response: 'hi there', sessionId: 'fh-1' };
            ctx.getFreehandSdkService = () => ({ sendMessage: async (options: unknown) => { asked.push(options); await new Promise(resolve => setTimeout(resolve, 5)); return result; } }) as never;
            try {
                const answer = async (request: object) => (await both({ provider: 'freehand', ...request })).answer;
                expect(await answer({ prompt: ' hi ', model: ' m ', timeoutMs: 5000 })).toEqual({ response: 'hi there', model: 'm', sessionId: 'fh-1' });
                expect(asked).toEqual(Array(2).fill({ prompt: 'hi', model: 'm', timeoutMs: 5000, mode: 'interactive' }));
                result = { success: false, error: 'freehand said no' };
                expect(await answer({ prompt: 'hi' })).toEqual({ code: 'unknown', message: 'freehand said no' });
            } finally {
                ctx.getFreehandSdkService = undefined;
            }
            expect(await one({ provider: 'freehand', prompt: 'hi' }, false)).toMatchObject({ status: 500, answer: { message: 'freehand AI service is not available' } });
        }, 60_000);

        it('refuses the same questions', async () => {
            for (const [request, code] of [
                [{ prompt: 'hi' }, 'invalid_argument'],
                [{ provider: 'none', prompt: 'hi' }, 'invalid_argument'],
                [{ provider: 'codex', prompt: '  ' }, 'invalid_argument'],
            ] as const) {expect((await both(request)).answer.code).toBe(code);}
            const all = ctx.runtimeConfigService;
            ctx.runtimeConfigService = new RuntimeConfigService({ fileConfig: { codex: { enabled: false }, claude: { enabled: false }, freehand: { enabled: false } } as never });
            try {
                for (const provider of ['codex', 'claude', 'freehand']) {expect((await both({ provider, prompt: '' })).answer.code).toBe('failed_precondition');}
            } finally {
                ctx.runtimeConfigService = all;
            }
        }, 60_000);
    });

    describe('installs', () => {
        const kind = 'EXTENSION_KIND_PROVIDER';
        const install = (source: string) => oneServiceAnswer(baseUrl, ExtensionService, 'installExtension', { kind, source });
        const npm = () => fs.existsSync(path.join(dir, 'npm.log')) ? fs.readFileSync(path.join(dir, 'npm.log'), 'utf8') : '';
        const flag = (name: string, on: boolean) => on ? fs.writeFileSync(path.join(dir, name), '') : fs.rmSync(path.join(dir, name), { force: true });
        const provider = async (id: string, node: boolean) => {
            const { body } = await oneServiceAnswer(baseUrl, ExtensionService, 'listExtensions', PROVIDERS, node);
            return (body as Listed).extensions.find(x => x.id === `provider:${id}`)!.agentProvider as { installStatus?: string; installError?: string };
        };
        beforeEach(() => { clearInstallStates(); missing = true; });
        afterEach(() => { clearInstallStates(); missing = false; });

        it('a provider that is there, and names that are none', async () => {
            missing = false;
            for (const id of ['codex', ' claude ']) {expect(await post('installExtension', { kind, source: id })).toMatchObject({ extension: { agentProvider: { installStatus: 'installed' } } });}
            for (const id of ['', 'copilot', 'none']) {expect(await post('installExtension', { kind, source: id })).toMatchObject({ code: 'invalid_argument' });}
            expect(npm()).toBe('');
        }, 60_000);

        it('one that is missing, once at a time, and says how it goes', async () => {
            flag('npm-waits', true);
            expect(await install('codex')).toMatchObject({ byFront: true, status: 200, body: { extension: { id: 'provider:codex', agentProvider: { installStatus: 'installing' } } } });
            expect(await install('codex')).toMatchObject({ status: 409, body: { code: 'already_exists', message: 'Install already in progress' } });
            for (const node of [true, false]) {expect((await provider('codex', node)).installStatus).toBe('installing');}
            flag('npm-waits', false);
            await expect.poll(async () => (await provider('codex', false)).installStatus, { timeout: 20_000 }).toBe('installed');
            expect(npm()).toBe(`@openai/codex-sdk@${CODEX_SDK_VERSION}\n`);
            expect(JSON.parse(fs.readFileSync(path.join(coc(), 'node_modules', '@openai', 'codex-sdk', 'package.json'), 'utf8'))).toEqual({ version: CODEX_SDK_VERSION });
        }, 60_000);

        it('a failed one says why, and can be tried again', async () => {
            flag('npm-fails', true);
            await install('claude');
            await expect.poll(async () => (await provider('claude', false)).installStatus, { timeout: 20_000 }).toBe('install-failed');
            expect((await provider('claude', true)).installError).toMatch(new RegExp(`^Could not install ${providerInstallSpec('claude')}: http://\\S+ answered 404$`));
            flag('npm-fails', false);
            await install('claude');
            await expect.poll(async () => (await provider('claude', true)).installStatus, { timeout: 20_000 }).toBe('installed');
            expect(npm()).toContain(`${providerInstallSpec('claude')}\n`);
            const [name] = providerInstallSpec('claude')!.split(/@(?=[^@]*$)/);
            expect(fs.existsSync(path.join(coc(), 'node_modules', ...name.split('/'), 'package.json'))).toBe(true);
        }, 60_000);

        it('one that is being installed already', async () => {
            noteProviderInstall('codex', { status: 'installing' });
            expect(await install('codex')).toMatchObject({ status: 409 });
        }, 60_000);

        it('a folder that is gone', async () => {
            fs.renameSync(coc(), `${coc()}-gone`);
            try {
                expect(await post('installExtension', { kind, source: 'codex' })).toMatchObject({ code: 'internal' });
            } finally {
                fs.renameSync(`${coc()}-gone`, coc());
            }
        }, 60_000);
    });
});
