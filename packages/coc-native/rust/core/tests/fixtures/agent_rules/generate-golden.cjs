// Generates golden.json from the TypeScript agent provider rules that
// `core::agent_rules` replaced (packages/coc/src/agents at commit 5bb7422e):
//   build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/agents
// Each case is {op, args, answer}; a missing answer is `undefined`.
// tests/agent_rules.rs and test/agent-rules-boundary.test.ts replay it.
const fs = require('fs');
const path = require('path');
const Module = require('module');

const out = path.resolve(process.argv[2]);
const agents = path.resolve(process.argv[3]);

/** Loads a compiled module with some of its private functions exported. */
function load(name, privates = []) {
    const file = path.join(agents, `${name}.js`);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(agents);
    m._compile(`${fs.readFileSync(file, 'utf8')}\nObject.assign(exports, { ${privates.join(', ')} });`, file);
    return m.exports;
}

const NOW = '2026-06-10T00:00:00.000Z';
const RealDate = Date;
globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
};

const registry = load('model-registry');
const tiers = load('effort-tier-defaults');
const catalog = load('claude-model-catalog');
const resolver = load('provider-model-resolver');
const contextTier = load('model-context-tier');
const inventory = load('tool-inventory');
const claudeInventory = load('claude-tool-inventory');
const copilotInventory = load('copilot-tool-inventory');
const claude = load('claude-sdk-service', [
    'mapForgeMcpServerToClaude', 'inferClaudeMcpServerNamesFromOptions', 'buildClaudeResultFailureLogFields',
    'buildClaudeExceptionLogFields', 'collectClaudeRequestSensitiveValues',
]);
const service = claude.ClaudeSDKService.prototype;

const cases = [];
const add = (op, args, answer) => cases.push(JSON.parse(JSON.stringify({ op, args, answer })));

async function main() {
    // ── Models ──
    for (const model of [...registry.VALID_MODELS, 'gpt-9', '', 'constructor']) {
        add('model.contextWindow', { model }, registry.getModelContextWindow(model));
    }
    for (const value of ['very-low', 'low', 'medium', 'high', 'LOW', '', 'constructor']) {
        add('model.isEffortTier', { value }, tiers.isEffortTierKey(value));
    }
    const providers = ['copilot', 'codex', 'claude', 'freehand'];
    const stored = [
        undefined, null, {},
        { low: { model: 'mine' }, high: { model: '', reasoningEffort: 'low' } },
        { 'very-low': { model: 'a', reasoningEffort: null }, medium: { model: 'b', reasoningEffort: 'xhigh' }, other: { model: 'c' } },
        { low: { model: 3 }, medium: null },
    ];
    for (const provider of [...providers, 'nope']) {
        add('model.effortTiers', { provider }, tiers.getDefaultEffortTiers(provider));
        for (const s of stored) add('model.mergeEffortTiers', { provider, stored: s }, tiers.mergeEffortTiersWithDefaults(provider, s));
    }
    const catalogs = [
        [],
        [{ id: 'default', name: 'Default', description: 'Sonnet 4.6 · Best' }, { id: ' Opus ', name: 'Opus' }, { id: 'haiku' }, { id: 'claude-sonnet-4-6' }],
        [{ id: 'x', name: 'The FABLE model' }, { id: 'claude-opus-4-7' }],
    ];
    const ids = [undefined, '', '  ', 'default', 'Provider-Default', 'claude-provider-default', 'opus', 'OPUS', 'opus[1m]',
        'claude-sonnet-4.6', 'claude-opus-4.7.1', 'claude-fable-5', 'haiku', 'gpt-5.4', 'claude-3', 'sonnet'];
    for (const models of catalogs) {
        for (const id of ids) {
            const found = catalog.findClaudeCatalogModel(models, id);
            add('model.findClaudeModel', { models, id }, found && models.indexOf(found));
        }
    }
    const requested = [...ids, null, 'copilot-default', 'codex-default', 'freehand-default', 'claude-default', ' gpt-5.4 ', 'GPT-6',
        'claude-provider-x', 'codex-mini', 'opus[]', 'opus[a]b', 'gemini-3', 'fable\n', '\ufeffsonnet'];
    for (const provider of providers) {
        for (const model of requested) add('model.resolveForProvider', { provider, model }, resolver.resolveModelForProvider(provider, model));
    }
    for (const billing of [
        undefined, null, 'x', [], {}, { tokenPrices: { longContext: { contextMax: 1e6 } } },
        { token_prices: { long_context: { context_max: 9e5 } } }, { tokenPrices: [], token_prices: { longContext: { contextMax: null, context_max: 5 } } },
        { tokenPrices: { longContext: { contextMax: 0, context_max: 5 } } }, { tokenPrices: { longContext: { contextMax: '5' } } },
        { tokenPrices: {}, token_prices: { long_context: { context_max: 5 } } }, { tokenPrices: { longContext: { contextMax: -1 } } },
    ]) add('model.longContextLimit', { billing }, contextTier.getCopilotLongContextPromptLimit({ billing }));

    // ── Tool inventory ──
    const categories = ['builtin', 'coc', 'mcp'].map(source => ({ source, status: 'complete' }));
    const nested = depth => (depth ? { a: nested(depth - 1) } : true);
    const wide = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    const create = (tools, cats = categories, provider = 'copilot') => add('inventory.create',
        { provider, capturedAt: NOW, tools, categories: cats }, inventory.createRuntimeToolInventory(provider, tools, cats));
    create([]);
    create([
        { name: 'a', source: 'coc', description: 'é "q" \u0007', inputSchema: { type: 'object', 2: 1, 1: 1.50, n: 1e21, list: [null, { x: 'y' }] }, env: { TOKEN: 's' } },
        { name: 'b', source: 'builtin', serverName: 'dropped', inputSchema: false },
        { name: 'c', source: 'mcp', serverName: 'srv', description: '' },
    ], [{ source: 'mcp', status: 'partial', reason: 'why', extra: 1 }, { source: 'coc', status: 'complete', reason: '' }]);
    for (const bad of [
        { name: '' }, { name: 3 }, {}, { name: 'x'.repeat(513) }, { name: 'x', source: 'other' }, { name: 'x', source: 'mcp' },
        { name: 'x', source: 'mcp', serverName: '' }, { name: 'x', description: null }, { name: 'x', inputSchema: null },
        { name: 'x', inputSchema: [] }, { name: 'x', inputSchema: 'x' }, { name: 'x', inputSchema: { constructor: 1 } },
        { name: 'x', inputSchema: JSON.parse('{"a":{"__proto__":1}}') }, { name: 'x', inputSchema: nested(33) },
        { name: 'x', inputSchema: nested(31) }, { name: 'x', inputSchema: { d: 'x'.repeat(66000) } },
    ]) create([{ source: 'coc', ...bad }, { name: 'ok', source: 'builtin' }]);
    create([{ name: 'x', source: 'coc', inputSchema: wide(4000) }, { name: 'y', source: 'coc', inputSchema: { l: Array(9999).fill(0) } }, { name: 'z', source: 'coc', inputSchema: { l: Array(9998).fill(0) } }]);
    create([{ name: 'x', source: 'coc', description: 'd'.repeat(16385) }, { name: 'y', source: 'mcp', serverName: 's', description: 'é'.repeat(16384) }],
        [{ source: 'coc', status: 'unavailable', reason: 'r' }, { source: 'mcp', status: 'complete' }]);
    for (const provider of ['codex', 'claude']) add('inventory.unavailable', { provider, capturedAt: NOW }, inventory.unavailableToolInventory(provider));

    const cocTools = [{ name: 'ask_user', description: 'Ask', inputSchema: { type: 'object' } }, { name: 'react', description: 'React', inputSchema: {} }];
    for (const [tools, mcpServers, offered] of [
        [null, [], cocTools], [[], undefined, []], [['Read', 'Read', 'Bash'], 'x', []],
        [['mcp__a__b__lookup', 'mcp__unknown__read', null, 'Read', ''], [{ name: 'a' }, { name: 'a__b' }, null, {}, { name: '' }], []],
        [['mcp__coc_llm_tools__ask_user', 'mcp__coc_llm_tools__react'], [{ name: 'coc_llm_tools' }], cocTools],
        [['mcp__coc_llm_tools__ask_user', 'mcp__coc_llm_tools__other'], [{ name: 'coc_llm_tools' }], cocTools],
        [['mcp__coc_llm_tools__lookup', 'mcp__x'], [{ name: 'coc_llm_tools' }, { name: 'x' }], []],
    ]) add('inventory.claude', { tools, mcpServers, cocTools: offered, capturedAt: NOW },
        claudeInventory.captureClaudeToolInventory({ tools, mcp_servers: mcpServers }, offered));
    for (const tools of [null, [], [
        { name: 'read', description: 'Read', input_schema: { type: 'object' } },
        { name: 'coc_llm_tools-react', mcpServerName: 'coc_llm_tools', mcpToolName: 'react', description: 'R' },
        { name: 'coc_llm_tools-x', mcpServerName: 'coc_llm_tools' },
        { name: 'find', mcpServerName: 'search', mcpToolName: 'f', input_schema: null }, { name: 'q', mcpServerName: 'search', mcpToolName: 'f' },
        { name: 'e', mcpServerName: '' }, {},
    ]]) {
        const session = { rpc: { tools: { initializeAndValidate: async () => {}, getCurrentMetadata: async () => ({ tools }) } } };
        add('inventory.copilot', { tools, capturedAt: NOW }, await copilotInventory.captureCopilotToolInventory(session));
    }

    // ── Claude ──
    const self = Object.create(service);
    self.isAvailable = async () => ({ available: true });
    self.listModelsViaClaudeCli = async () => null;
    add('claude.fallbackModels', {}, await service.listModels.call(self));
    const models = [
        { value: ' default ', displayName: 'Default', description: ' Sonnet 4.6 ', supportedEffortLevels: ['max', 'high', 'low', 7] },
        { value: 'haiku', displayName: 'Haiku', description: ' ' }, { value: '', displayName: 'x' }, { value: 'x' }, null, 'x',
    ];
    const reply = (response, more = {}) => ({ type: 'control_response', response, ...more });
    for (const message of [
        reply({ request_id: 'init-1', response: { models } }), reply({ response: { models } }, { request_id: 'init-1' }),
        reply({ request_id: 'init-1', response: { models } }, { request_id: 'other' }), reply({ request_id: 'init-1', response: {} }),
        reply({ request_id: 'init-1', response: { models: [] } }), reply({ request_id: 'init-1', response: { models: 'x' } }),
        reply({ request_id: 'init-1', response: null }), reply(null), reply(undefined), { type: 'system' }, null, [], 'x',
    ]) add('claude.cliModels', { line: JSON.stringify(message) },
        service.isClaudeInitializeResponse(message) ? service.mapClaudeCliModels(message.response.response.models) : undefined);
    add('claude.cliModels', { line: 'not json' }, undefined);

    const servers = {
        web: { type: 'http', url: 'https://h/mcp', headers: { Authorization: 'Bearer h-secret' }, tools: ['*'] }, sse: { type: 'sse', url: 'https://s' },
        nourl: { type: 'http', url: '' }, local: { command: 'node', args: ['a.js', 'arg-secret'], env: { KEY: 'env-secret', EMPTY: '' } },
        typed: { type: 'local', command: 'x', args: null, env: null }, none: { type: 'stdio' }, ' spaced ': { command: 'y' }, '2': { command: 'z' },
    };
    const mapped = {};
    for (const [name, server] of Object.entries(servers)) {
        const config = claude.mapForgeMcpServerToClaude(server);
        if (config) mapped[name] = config;
    }
    add('claude.mcpServers', { servers }, mapped);
    for (const [mcpServers, tools] of [[servers, [{}]], [undefined, undefined], [{ coc_llm_tools: {}, ' ': {}, B: {}, a: {} }, [{}]]]) {
        add('claude.mcpServerNames', { names: Object.keys(mcpServers ?? {}), hasTools: !!tools },
            claude.inferClaudeMcpServerNamesFromOptions({ mcpServers, tools }));
    }

    const context = { requestedModel: 'opus', effectiveModel: ' opus ', workingDirectory: '/repo', permissionMode: 'default', mcpServerNames: ['a', 'b'] };
    const bare = { mcpServerNames: [], workingDirectory: ' ' };
    for (const [result, ctx] of [
        [{ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's', duration_ms: 1.5, num_turns: 0, api_error_status: 529, terminal_reason: 'x', stop_reason: '' },
            { ...context, latestRateLimitInfo: { status: 'rejected', resetsAt: 1781000000, rateLimitType: 'five_hour', utilization: 0.9, overageStatus: 'allowed', overageResetsAt: 1781000000123, isUsingOverage: false, surpassedThreshold: 1 } }],
        [{ subtype: 'success', is_error: 'yes', api_error_status: ' overloaded ' }, { ...bare, latestRateLimitInfo: null }],
        [{}, { ...bare, latestRateLimitInfo: { resetsAt: 0, overageResetsAt: 1e20 } }], [{}, { ...bare, latestRateLimitInfo: { resetsAt: -5 } }],
    ]) add('claude.resultFailure', { result, context: ctx }, claude.buildClaudeResultFailureLogFields(result, ctx));

    const request = { prompt: ' my secret prompt ', systemMessage: 'secret', mcpServers: servers };
    const sensitiveValues = claude.collectClaudeRequestSensitiveValues({ ...request, systemMessage: { content: request.systemMessage } });
    const fields = e => {
        if (typeof e !== 'object' || e === null) return { message: String(e) };
        return Object.fromEntries(['name', 'message', 'code', 'status', 'statusCode', 'type'].map(k => [k, e[k]]));
    };
    const error = (message, props = {}, stack = 'Error: x\n    at one (/a.js:1:1)\r\n  noise\n    at two arg-secret') =>
        Object.assign(new Error(message), props, { stack });
    for (const thrown of [
        error('failed for my secret prompt with env-secret and secret', { code: 'ENOENT', status: 500, statusCode: ' 7 ', type: {} }),
        error('', { cause: error('Bearer h-secret') }), error('x'.repeat(1200) + '😀', { cause: 'secret cause', code: ' ' }, 'one line'),
        error('😀'.repeat(501), { cause: null }, `E\n${'at frame\n'.repeat(25)}at ${'y'.repeat(600)}`),
        { message: 'plain secret', code: 5 }, 'text secret', null,
    ]) {
        const cause = thrown instanceof Error ? thrown.cause : undefined;
        add('claude.exception', {
            error: fields(thrown), cause: cause === undefined ? undefined : fields(cause),
            stack: thrown instanceof Error ? thrown.stack : undefined, context, request,
        }, claude.buildClaudeExceptionLogFields(thrown, { ...context, sensitiveValues }));
    }
    fs.writeFileSync(out, `[\n${cases.map(c => JSON.stringify(c)).join(',\n')}\n]\n`);
    console.log(`${cases.length} cases`);
}

main().catch(error => { console.error(error); process.exit(1); });
