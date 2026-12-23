// Generates golden.json from the TypeScript that shaped what CoC sends a
// Copilot session and reads from Copilot and ACP agents, which
// `core::agent_rules` (copilot, acp) replaced (packages/coc/src/agents at
// commit 0489d247):
//   build packages/coc there (and its deps), then
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/agents
// Each case is {op, args, answer} as in ../agent_rules.
// tests/agent_rules.rs and test/agent-rules-boundary.test.ts replay it.
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const agents = path.resolve(process.argv[3]);
const load = name => require(path.join(agents, name));
/** A function the module kept to itself. */
const inner = (file, name) => {
    const source = fs.readFileSync(path.join(agents, `${file}.js`), 'utf8');
    const [text] = source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'));
    return new Function(`return ${text}`)();
};

const { sessionWireParams, CopilotCliClient } = load('copilot-cli/client');
const { StreamingSession } = load('streaming-session');
const { listRunningCopilotShells } = load('copilot-background-shells');
const { CopilotSDKService } = load('copilot-sdk-service');
const usageFrom = inner('acp/acp-sdk-service', 'usageFrom');
const toTokenUsage = inner('acp/freehand-usage', 'toTokenUsage');
const toCompactionEvent = inner('acp/freehand-usage', 'toCompactionEvent');

const cases = [];
const record = (op, args, answer) => cases.push({ op, args, answer });

function sessionParams() {
    const servers = {
        local: { type: 'local', command: 'srv', args: ['a'], workingDirectory: '/repo', env: { A: '1' } },
        moved: { cwd: '/old', command: 'x', workingDirectory: '/new', tools: ['*'] },
        none: { command: 'x', workingDirectory: null },
        remote: { type: 'http', url: 'https://mcp.example.test', headers: { H: 'v' } },
        7: {},
    };
    const every = ['allowedModels', 'name', 'clientName', 'allowMultipleToolCalls', 'reasoningSummary', 'toolSearch', 'imageGeneration', 'provider', 'capi', 'providers', 'models',
        'enableSessionTelemetry', 'enableCitations', 'enableFileChangeTracking', 'sessionLimits', 'autopilot', 'modelCapabilities', 'askUserVariant', 'githubMcpToolConfig',
        'trustWorkingDirectory', 'additionalDirectories', 'mcpOAuthTokenStorage', 'authClientIdMetadataUrl', 'customAgentsLocalOnly', 'defaultAgent', 'agent', 'enableConfigDiscovery',
        'refreshCustomInstructions', 'skipEmbeddingRetrieval', 'embeddingCacheStorage', 'organizationCustomInstructions', 'enableOnDemandInstructionDiscovery', 'enableFileHooks',
        'enableHostGitOperations', 'enableSessionStore', 'enableSkills', 'agentDirectories', 'hookDirectories', 'disabledMcpServers', 'sandboxConfig', 'gitHubToken', 'cloud', 'featureFlags',
        'expAssignments', 'enableManagedSettings', 'excludedManagedSettings', 'enforceManagedModelDefaults', 'interactiveUser', 'permissionMode', 'managedSettings'];
    const usual = {
        model: 'gpt-6', reasoningEffort: 'high', contextTier: 'long_context', workingDirectory: '/repo', streaming: true, systemMessage: { mode: 'append', content: 'é "x"' },
        availableTools: [], excludedTools: ['ask_user'], skillDirectories: ['/s'], pluginDirectories: [], instructionDirectories: ['/i'], disabledSkills: ['d'],
        infiniteSessions: { enabled: true, backgroundCompactionThreshold: 0.45 }, mcpServers: servers,
    };
    const configs = [
        {}, usual, { ...usual, mcpServers: {} }, { mcpServers: null, model: null, streaming: false, systemMessage: '' },
        { configDirectory: '/cfg', enableMcpApps: true, unknownKey: 1 }, { enableMcpApps: false, configDirectory: '' }, { enableMcpApps: 1 },
        Object.fromEntries([...every].reverse().map((key, n) => [key, { n }])), Object.fromEntries(every.map((key, n) => [key, [null, false, 0, ''][n % 4]])),
    ];
    for (const config of configs) {
        for (const [requestPermission, requestUserInput] of [[true, false], [false, true]]) {
            const handlers = { ...(requestPermission ? { onPermissionRequest() {} } : {}), ...(requestUserInput ? { onUserInputRequest() {} } : {}), onMcpAuthRequest() {} };
            record('copilot.sessionParams', { sessionId: 's-1', config, requestPermission, requestUserInput }, sessionWireParams('s-1', { ...config, ...handlers }));
        }
    }
}

async function models() {
    for (const list of [
        undefined, null, [], [{ id: 'a' }], [{ id: 'a', capabilities: null, name: 'A' }], [{ capabilities: { supports: null, limits: { max_context_window_tokens: null, max_prompt_tokens: 5 } }, id: 'b' }],
        [{ id: 'c', capabilities: { limits: { max_context_window_tokens: 128000 }, supports: { vision: true }, family: 'x' }, billing: { multiplier: 1.5 } }, { id: 'd', capabilities: { supports: {} } }],
    ]) {
        const args = list === undefined ? {} : { models: list };
        const answer = await CopilotCliClient.prototype.listModels.call({ request: async () => structuredClone(args) });
        record('copilot.models', args, answer);
    }
}

/** The todo list one run reports for `rows`, or [] when it reports none. */
async function todosOf(rows) {
    let emit;
    const events = [];
    const session = {
        sessionId: 's', on: handler => { emit = handler; return () => undefined; }, send: async () => 'm', disconnect: async () => undefined,
        rpc: { plan: { readSqlTodos: async () => ({ rows }) } },
    };
    const run = new StreamingSession().run(session, { prompt: 'x', timeoutMs: 5000, onToolEvent: event => events.push(event) });
    emit({ type: 'session.todos_changed', data: {} });
    await new Promise(resolve => setTimeout(resolve, 5));
    emit({ type: 'assistant.message', data: { content: 'done' } });
    emit({ type: 'session.idle', data: {} });
    await run;
    return events.find(event => event.type === 'tool-start')?.parameters.todos;
}
async function todos() {
    for (const rows of [
        [], [{ id: '1', title: 'One', description: 'd', status: 'done' }, { id: 2, title: 'Two', status: null }], [{ title: '  ' }, { title: ' ', description: ' x ' }, { description: 'only' }, { title: 5, description: 6 }],
        [{ id: '', title: ' padded ', description: '', status: '' }], [{ title: '\u00a0\ufeff' }, { title: 'é' }],
    ]) record('copilot.todos', { rows }, await todosOf(rows) ?? []);
}

async function shells() {
    const shell = { type: 'shell', status: 'running', id: 'a', pid: 42, description: ' Dev server ', command: 'npm run dev' };
    for (const tasks of [
        [], null, [shell, { ...shell, id: 'b', description: '  ' }, { ...shell, description: 5, command: null }, { ...shell, description: '', command: '' }],
        [{ ...shell, type: 'agent' }, { ...shell, status: 'done' }, { ...shell, id: 1 }, { ...shell, id: '' }, ...[undefined, null, 0, -1, 1.5, '7', 2 ** 40].map(pid => ({ ...shell, pid })), {}],
    ]) record('copilot.runningShells', { tasks }, await listRunningCopilotShells({ rpc: { tasks: { list: async () => ({ tasks }) } } }));
}

async function compactions() {
    for (const answer of [
        undefined, null, {}, { success: true, tokensRemoved: 5, messagesRemoved: 2, summaryContent: 's' }, { success: false, tokensRemoved: null, summaryContent: null },
        { success: true, contextWindow: { currentTokens: 10, tokenLimit: 100, systemTokens: -1, conversationTokens: 1.5, other: 1 } }, { contextWindow: {} }, { contextWindow: null }, { contextWindow: 'x' },
    ]) {
        const session = { rpc: { history: { compact: async () => answer } } };
        record('copilot.compactResult', { answer }, await CopilotSDKService.prototype.runHistoryCompact.call({}, session));
    }
}

function usage() {
    const known = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 5, turnCount: 2, tokenLimit: 9, cost: 1 };
    for (const previous of [undefined, known]) {
        for (const update of [{}, { used: 5, size: 10, cost: 0.25 }, { size: 10 }, { used: 0, cost: null }]) {
            record('acp.usage', { update, previous }, usageFrom(update, previous && { ...previous }));
        }
    }
    const journal = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 5, turnCount: 6 };
    for (const value of [undefined, null, journal, { ...journal, tokenLimit: 9 }, { ...journal, currentTokens: 9 }, { ...journal, tokenLimit: 0, currentTokens: 0, costUsd: 0 }, { ...journal, costUsd: 0.5, extra: 1 }]) {
        record('acp.freehandUsage', { journal: value }, toTokenUsage(value));
    }
    for (const value of [
        { offset: 0, completed: true, trigger: 'threshold', tokensBefore: 10, tokensAfter: 0 }, { offset: 1234567, completed: false, trigger: 'overflow', error: 'boom' },
        { offset: 5, completed: false, trigger: 'other', error: '', tokensBefore: null },
    ]) record('acp.freehandCompaction', value, toCompactionEvent(value));
}

(async () => {
    sessionParams();
    await models();
    await todos();
    await shells();
    await compactions();
    usage();
    fs.writeFileSync(out, `[\n${cases.map(one => JSON.stringify(one)).join(',\n')}\n]\n`);
    console.log(`${cases.length} cases`);
    process.exit(0);
})();
