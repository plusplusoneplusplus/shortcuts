/**
 * What this server offers for a number of turns, kept in
 * `rust/server/tests/fixtures/own_turn_tools.json` of coc-native: coc-server
 * without Node has to offer the same (`rust/server/tests/own_turn_tools.rs`).
 * `COC_UPDATE_FIXTURES=1` writes the file again.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteProcessStore, toQueueProcessId, type AIProcess } from '@plusplusoneplusplus/forge';
import { DocumentCollection, llmToolDefinition } from '@plusplusoneplusplus/coc-native';
import { resolveConfig } from '../../../src/config';
import { FrontCanvasExtensions } from '../../../src/server/canvas-extensions/front-canvas-extensions';
import { ExecutorRegistry } from '../../../src/server/executors/executor-registry';
import { turnToolsFrontRegistration } from '../../../src/server/executors/front-turn-tools';
import { BrowserToolStateStore } from '../../../src/server/llm-tools/browser-tools';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

const FIXTURE = path.resolve(__dirname, '../../../../coc-native/rust/server/tests/fixtures/own_turn_tools.json');
const CHAT = toQueueProcessId('task');
/** The stores whose tools coc-server runs. */
const OWNED = ['AGENT_TOOLS', 'CANVAS_EXTENSIONS', 'CHAT_TIMERS', 'COMMENTS', 'MCP_CLIENT', 'PAGE_SOCKETS', 'SERVER_BROWSER', 'TOOL_SCRIPTS'];
const ALL_ON = {
    kusto: { enabled: true }, features: { chatPad: true }, LLMToolSystemOne: { enabled: true }, browserControl: { serverBrowserEnabled: true, appPreviewEnabled: true },
};
const CANVASES = { canvasExtensions: { enabled: true } };
const NOTHING_OFF = { disabledLlmTools: [] };
const MCP = { servers: { files: { command: 'files' }, web: { type: 'http', url: 'https://example.com/mcp' } } };

interface Case {
    name: string;
    /** `config.yaml`. */
    config?: object;
    /** The repo's `preferences.json`. */
    preferences?: object;
    /** Whether agents may use the browser. */
    browser?: boolean;
    /** The folder's `.vscode/mcp.json`. */
    mcp?: object;
    provider?: string;
    first?: boolean;
    mode?: string;
    payload?: object;
    /** Joins the chat's record. */
    chat?: Partial<AIProcess>;
    /** Of a sandbox chat: what is known of its sandbox. */
    sandbox?: object;
    /** The agent's session still has the chat's earlier turns. */
    carries?: boolean;
}

const PROJECT = 'group-app';
const inProject = { payload: { workspaceId: PROJECT }, chat: { metadata: { type: 'chat', mode: 'ask', workspaceId: PROJECT } } };
const ofProject = { payload: { workspaceId: PROJECT }, chat: { metadata: { type: 'chat', mode: 'ask', workspaceId: PROJECT, orchestrator: true } } };
const inSandbox = (sandbox: object) => ({
    payload: { workspaceId: 'sandbox-s1' }, chat: { metadata: { type: 'chat', mode: 'autopilot', workspaceId: 'sandbox-s1' } },
    sandbox: { id: 's1', workspaceId: 'sandbox-s1', status: 'ready', ...sandbox },
});

const CASES: Case[] = [
    { name: 'the first message of a chat' },
    { name: 'a first message outside any repo', config: ALL_ON, browser: true, payload: { workspaceId: undefined } },
    { name: 'everything on', config: ALL_ON, preferences: NOTHING_OFF, browser: true },
    { name: 'autopilot', mode: 'autopilot', preferences: NOTHING_OFF },
    { name: 'Codex, which has scripts of its own', provider: 'codex' },
    { name: 'scripts with MCP servers', mcp: MCP, preferences: { approvalRequiredLlmTools: ['mcp_call', 'run_tool_script', 'get_conversation'] } },
    { name: 'scripts that may not call MCP servers', mcp: MCP, preferences: { disabledLlmTools: ['mcp_call'] } },
    { name: 'scripts turned off', mcp: MCP, preferences: { disabledLlmTools: ['run_tool_script'] } },
    { name: 'canvases', config: { ...ALL_ON, ...CANVASES }, preferences: { disabledLlmTools: ['manage_canvas'], approvalRequiredLlmTools: ['extension_canvas'] } },
    { name: 'canvases outside any repo', config: CANVASES, payload: { workspaceId: undefined } },
    { name: 'canvases in the chat of a project', ...ofProject, config: CANVASES, preferences: NOTHING_OFF },
    { name: 'canvases of a note with the browser on', config: CANVASES, browser: true, preferences: NOTHING_OFF, payload: { context: { noteChat: { notePath: 'a.md', noteTitle: 'A' } } } },
    { name: 'canvases of Ralph', mode: 'ralph', config: CANVASES, preferences: NOTHING_OFF, payload: { context: { ralph: { phase: 'executing', sessionId: 's', currentIteration: 1, maxIterations: 2 } } } },
    { name: 'autopilot with everything on', mode: 'autopilot', config: ALL_ON, preferences: NOTHING_OFF, browser: true },
    {
        name: 'tools turned off and tools that ask', config: ALL_ON, browser: true,
        preferences: {
            disabledLlmTools: ['read_canvas', 'search_conversations', 'cron', 'ask_user'],
            approvalRequiredLlmTools: ['get_conversation', 'react', 'write_artifact', 'cron'],
        },
    },
    { name: 'no questions, follow-ups or guidance to open pages', browser: true, config: { chat: { askUser: { enabled: false }, followUpSuggestions: { enabled: false } }, browserControl: { openPagesEnabled: false } } },
    { name: 'a later message', first: false, config: ALL_ON, preferences: NOTHING_OFF, browser: true },
    { name: 'a later message for a video of a page', first: false, browser: true, payload: { context: { browserDemo: { inputAllowed: false } } } },
    { name: 'Ralph', mode: 'ralph', config: ALL_ON, preferences: NOTHING_OFF, browser: true, payload: { context: { ralph: { phase: 'executing', sessionId: 's', currentIteration: 1, maxIterations: 2 } } } },
    { name: 'a task file', payload: { context: { taskGeneration: { targetFolder: '' } } } },
    { name: 'a task file with the browser on', config: ALL_ON, browser: true, payload: { context: { taskGeneration: { targetFolder: '' } } } },
    { name: 'comments to resolve', payload: { context: { resolveComments: { wsId: 'ws', filePath: 'plan.md', commentIds: ['1'] } } } },
    { name: 'a commit', preferences: NOTHING_OFF, payload: { context: { commitChat: { commitHash: 'abc' } } } },
    { name: 'a commit with the browser on', browser: true, payload: { context: { commitChat: { commitHash: 'abc' } } } },
    { name: 'a note', browser: true, preferences: { ...NOTHING_OFF, approvalRequiredLlmTools: ['get_conversation', 'query_pull_request'] }, payload: { context: { noteChat: { notePath: 'a.md', noteTitle: 'A' } } } },
    { name: 'the chat of a project', ...ofProject, config: ALL_ON, preferences: NOTHING_OFF, browser: true },
    { name: 'the chat of a project with linked pull requests on', ...ofProject, config: { features: { linkedPullRequests: true } } },
    { name: 'the chat of a project whose threads can move', ...ofProject, config: { features: { moveThreads: true } } },
    { name: 'a later message of the chat of a project', ...ofProject, first: false, carries: true },
    { name: 'a timer in the chat of a project', first: false, chat: ofProject.chat, payload: { ...ofProject.payload, context: { cronId: 'c' } } },
    { name: 'a thread in the project folder', ...inProject, preferences: { ...NOTHING_OFF, approvalRequiredLlmTools: ['send_message', 'request_decision'] } },
    { name: 'a thread in a sandbox of this server', ...inSandbox({ local: true, origin: { server: 'this', project: PROJECT }, available: [{ name: 'web', url: 'https://example.com/web' }, { name: 'docs', url: 'https://example.com/docs' }] }) },
    { name: 'a thread in a sandbox that may change files', mode: 'autopilot', ...inSandbox({ local: true, origin: { server: 'this', project: PROJECT }, available: [] }) },
    { name: 'the chat of a project that may change files', ...ofProject, mode: 'autopilot' },
    { name: 'a commit that may change files with the browser on', mode: 'autopilot', config: ALL_ON, preferences: NOTHING_OFF, browser: true, payload: { context: { commitChat: { commitHash: 'abc' } } } },
    { name: 'a thread in a sandbox for another server', first: false, ...inSandbox({ origin: { server: 'other', project: PROJECT }, available: [] }) },
    { name: 'a sandbox that is not ready', ...inSandbox({ local: true, status: 'parked', available: [{ name: 'web', url: 'https://example.com/web' }] }) },
    { name: 'Ralph in a project folder', ...inProject, mode: 'ralph', payload: { workspaceId: PROJECT, context: { ralph: { phase: 'executing', sessionId: 's', currentIteration: 1, maxIterations: 2 } } } },
    { name: 'a note of a project with the browser on', ...inProject, browser: true, payload: { workspaceId: PROJECT, context: { noteChat: { notePath: 'a.md', noteTitle: 'A' } } } },
];

let dir: string;
let store: SqliteProcessStore;
const sdk = createMockSDKService();

beforeEach(async () => {
    OWNED.forEach(id => vi.stubEnv(`COC_STORE_OWNER_${id}`, 'server'));
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-turn-tools-')));
    store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
    await store.addProcess({
        id: CHAT, type: 'chat', promptPreview: 'Hi', fullPrompt: 'Hi', status: 'running', startTime: new Date(),
        workingDirectory: dir, metadata: { type: 'chat', mode: 'ask', workspaceId: 'ws' },
        conversationTurns: [{ role: 'user', content: 'Hi', timestamp: new Date(), turnIndex: 0, timeline: [] }],
    });
});
afterEach(() => {
    vi.unstubAllEnvs();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type Offered = {
    name: string; description: string; inputSchema: object; context?: Record<string, unknown>; approval: boolean;
    scripts?: { chat: string; tools: Offered[] };
};
type Answer = {
    tools: Offered[];
    overrides: string[];
    told: { names: string[]; guidance: string; browserGuidance?: string; canvasExtensions?: object[] };
};

/** All a running server has for `send_message` and the tools of projects; none of it is called here. */
const never = () => { throw new Error('called while the tools were offered'); };
const SEND = {
    serverIdentity: 'this', localServerName: 'Lab', peers: { send: never },
    cancelConversation: never, isAutoProviderRoutingAvailable: never, validateProvider: never, getEffortTiersForProvider: never,
    trackMessagingJob: never, projectThreadModel: never, projectRunOn: never, listServers: never, updateServer: never, manageSandbox: never,
    workspaceDirectory: {
        list: never, postRemoteChat: never, startRemoteChat: never, cancelRemoteChat: never, getRemoteChatSummaries: never,
        getRemoteChatTurns: never, isRemoteAutoProviderRoutingAvailable: never, validateRemoteProvider: never,
    },
    projectThreads: { start: never, list: async () => [], remoteThread: never, reportingThread: never },
    projectMessages: { orchestrator: never, sendRemote: never, register: never, abandon: never },
    projectInstructions: { read: never, write: never },
    projectMembership: { addMember: never, addFolder: never, addRepo: never },
    sandboxRepos: { add: never },
};

async function offered({ config = {}, preferences, browser = false, first = true, mode = 'ask', mcp, provider = 'copilot', payload, chat: record, sandbox, carries = false }: Case) {
    if (record) {await store.updateProcess(CHAT, record);}
    if (sandbox) {new DocumentCollection(store.getDatabase(), 'sandboxes').put('_server', 's1', sandbox);}
    const workspace = (payload as { workspaceId?: string } | undefined)?.workspaceId ?? 'ws';
    const configFile = path.join(dir, 'config.yaml');
    // YAML takes JSON.
    fs.writeFileSync(configFile, JSON.stringify(config));
    if (mcp) {
        fs.mkdirSync(path.join(dir, '.vscode'));
        fs.writeFileSync(path.join(dir, '.vscode/mcp.json'), JSON.stringify(mcp));
    }
    if (preferences) {writeRepoPreferences(dir, workspace, preferences);}
    const { chat, browserControl } = resolveConfig(configFile);
    const browserState = new BrowserToolStateStore(dir);
    const canvasConfig = () => resolveConfig(configFile);
    // Its extensions bring no tools.
    const hosts = new FrontCanvasExtensions({ config: canvasConfig, dataDir: dir, store } as never, { call: async () => '[]', stream: never } as never);
    const runtime = {
        getCronInfra: () => ({}),
        getDecisionService: () => ({ evaluate: never }),
        getBrowserControlRuntime: () => ({
            getEnabled: () => browser,
            getAppPreviewEnabled: () => browser && browserControl.appPreviewEnabled === true,
            getGuidance: () => browserControl.serverBrowserEnabled ? 'the browser on this machine. It opens only pages this machine serves, such as http://localhost:3000.' : undefined,
        }),
        getBrowserToolState: () => browserState,
        getCanvasExtensionRuntime: () => ({ config: canvasConfig, hosts }),
        getEnqueueChat: () => never, getSendMessage: () => never, getLaunchRalph: () => never,
        getSendToConversationRuntime: () => SEND,
    };
    const registry = new ExecutorRegistry(store, {
        aiService: sdk.service, askUser: chat.askUser, followUpSuggestions: chat.followUpSuggestions, approvePermissions: true,
        resolveSkillConfig: async () => ({}), resolveWorkspaceIdForPath: async () => 'ws', defaultWorkingDirectory: dir, dataDir: dir, runtime,
    } as never);
    const front = turnToolsFrontRegistration({ openTurnTools: request => registry.openTurnTools(request) });
    const request = {
        chatId: CHAT, taskId: 'task', first, provider, mode, sessionCarriesHistory: carries,
        payload: { kind: 'chat', mode, prompt: 'Hi', workspaceId: 'ws', ...payload },
    };
    const answer = await front.queries!['turn-tools']({ turn: 't', sessionId: null, request: { ...request, workingDirectory: dir } }) as Answer;
    await front.events!['turn-tools-ended'].handle({ turn: 't' });
    const tools = answer.tools.map(({ name, description, inputSchema, context, approval, scripts }) => {
        // coc-server words a tool from the same place.
        if (context) {
            const available = (sandbox as { available?: { name: string }[] } | undefined)?.available ?? [];
            const { description: text, parameters } = llmToolDefinition(name, {
                projectThread: !!context.projectThread, ownThread: !!context.ownThread, repos: available.map(repo => repo.name),
            });
            expect({ description, inputSchema }, name).toEqual({ description: text, inputSchema: parameters });
        }
        if (typeof context?.browserKey === 'string') {
            context = { ...context, browserKey: JSON.parse(context.browserKey).with(0, 'server'), turnId: 'turn' };
        }
        if (!scripts) {return { name, context, approval };}
        expect(scripts.chat).toBe(CHAT);
        const names = (of: Offered[]) => of.map(tool => tool.name).join(' ');
        return { name, approval, scripts: { callable: names(scripts.tools), asks: names(scripts.tools.filter(tool => tool.approval)), ...(mcp ? { description } : {}) } };
    });
    const { names, guidance, browserGuidance, canvasExtensions } = answer.told;
    expect(names).toEqual(tools.map(tool => tool.name));
    return { request, tools, overrides: answer.overrides, guidance, browserGuidance, canvasExtensions };
}

it.each(CASES)('$name', async example => {
    const { name, config = {}, preferences, browser = false, mcp, chat, sandbox } = example;
    const { request, ...answer } = await offered(example);
    const found = JSON.parse(JSON.stringify({ name, config, preferences, browser, mcp, chat, sandbox, request, answer }).replaceAll(JSON.stringify(dir).slice(1, -1), '$DIR'));
    const kept = fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as { name: string }[] : [];
    if (process.env.COC_UPDATE_FIXTURES) {
        const others = new Map(kept.map(item => [item.name, item])).set(name, found);
        const all = CASES.flatMap(item => others.get(item.name) ?? []);
        fs.writeFileSync(FIXTURE, `${JSON.stringify(all, null, 1)}\n`);
    } else {
        expect(kept.find(item => item.name === name)).toEqual(found);
    }
});
