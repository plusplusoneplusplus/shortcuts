#!/usr/bin/env node
// Records what the pre-port TypeScript of coc `server/executors/
// {tool-call-ledger,chat-image-policy,chat-turn-policy-resolver,
// llm-tool-approval-gate}.ts` did, as golden.json. Bundle each pre-port file
// first, into a directory where `@plusplusoneplusplus/*` resolves (e.g.
// `packages/coc/.golden-tmp`):
//   esbuild packages/coc/src/server/executors/<file>.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* \
//     --external:zod --outfile=<dir>/<file>.js
//   node generate-golden.cjs <dir>
//
// Each case holds the old function's inputs, the wire the native side reads
// and what the TypeScript answered, in the native outcome's shape. Cleanup
// scenarios list the files of a temp folder before and after.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <dir with the pre-port bundles>');

// The turn policy reads `~/.coc/config.yaml`: point the home folder at a temp one.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-executor-policies-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
fs.mkdirSync(path.join(home, '.coc'));

const core = require(require.resolve('@plusplusoneplusplus/coc-core', { paths: [path.resolve(dist)] }));
const warnings = [];
core.setLogger({
    debug() {}, info() {}, error() {},
    warn(_category, message) { warnings.push(message); },
});

const load = name => require(path.resolve(dist, `${name}.js`));
const ledger = load('tool-call-ledger');
const images = load('chat-image-policy');
const policy = load('chat-turn-policy-resolver');
const gate = load('llm-tool-approval-gate');

const clean = value => JSON.parse(JSON.stringify(value ?? null));

// ----------------------------------------------------------------------------
// Tool-call ledger
// ----------------------------------------------------------------------------
const item = (type, id, name, extra = {}) => ({ type, timestamp: '2026-01-01T00:00:00.000Z', toolCall: { id, name, ...extra } });
const LEDGER = [
    { live: [item('tool-start', 'a', 'bash'), item('tool-start', 'b', 'grep'), item('tool-complete', 'a', 'bash', { result: 'A' }), item('tool-failed', 'b', 'grep', { error: 'boom' })], stored: [], scope: 'current' },
    { live: [item('tool-complete', 'b', 'grep', { result: 'live' })], stored: [{ timeline: [item('tool-start', 'a', 'bash'), item('tool-complete', 'a', 'bash', { result: 'old' }), item('tool-complete', 'b', 'grep', { result: 'stored' })] }, { timeline: [item('tool-complete', 'c', 'view', { result: 'C' })] }], scope: 'any' },
    { live: [item('tool-complete', 'b', 'grep', { result: 'live' })], stored: [{ timeline: [item('tool-complete', 'b', 'grep', { result: 'stored' })] }], scope: 'current' },
    { live: [item('tool-start', 'x', 'bash'), item('tool-start', 'self', 'system_one')], stored: [], scope: 'current', excludeId: 'self' },
    { live: [item('tool-start', 'p', 'task'), item('tool-start', 'n', 'bash', { parentToolCallId: 'p' }), item('tool-complete', 'n', 'bash', { parentToolCallId: 'p', result: 'nested' })], stored: [], scope: 'any' },
    { live: [{ type: 'tool-start', toolCall: { id: 'a', toolName: 'mcp_x', name: 'x' } }, { type: 'tool-complete', toolCall: { id: 'a', result: 'R' } }], stored: [], scope: 'current' },
    { live: [{ type: 'tool-start', toolCall: { id: 'a' } }, { type: 'tool-complete', toolCall: { id: 'a', name: '' } }], stored: [], scope: 'current' },
    { live: [{ type: 'assistant-text', content: 'hi' }, { type: 'tool-start', toolCall: { id: '' , name: 'x'} }, { type: 'tool-start' }, { type: 'tool-output', toolCall: { id: 'q', name: 'x' } }], stored: [], scope: 'current' },
    { live: [item('tool-complete', 'a', 'bash', { result: 'R1' }), item('tool-failed', 'a', 'bash', { error: 'E' })], stored: [], scope: 'current' },
    { live: [item('tool-start', 'a', 'bash', { result: null }), item('tool-complete', 'a', 'bash', { result: null })], stored: [], scope: 'current' },
    { live: [], stored: [{ timeline: [item('tool-start', 'a', 'bash'), item('tool-start', 'b', 'grep')] }, { timeline: undefined }, {}, { timeline: [item('tool-complete', 'a', 'bash', { result: 'A2' })] }], scope: 'any' },
    { live: [item('tool-start', 'b', 'grep')], stored: [{ timeline: [item('tool-start', 'a', 'bash'), item('tool-start', 'b', 'grep'), item('tool-start', 'c', 'view')] }], scope: 'any', excludeId: 'c' },
    { live: undefined, stored: undefined, scope: 'any' },
    { live: [{ type: 'tool-start', toolCall: { id: 7, name: 'num' } }, { type: 'tool-complete', toolCall: { id: '7', name: 'str' } }, { type: 'tool-complete', toolCall: { id: 7, result: { nested: [1, 2] } } }], stored: [], scope: 'current', excludeId: '7' },
];

async function ledgerCases() {
    const out = [];
    for (const c of LEDGER) {
        const list = ledger.createToolCallLedger({ getLiveTimeline: () => c.live, getStoredTurns: async () => c.stored });
        const entries = await list.list({ excludeId: c.excludeId, scope: c.scope });
        out.push({
            live: c.live ?? [],
            stored: c.scope === 'any' ? (c.stored ?? []).map(t => t.timeline ?? []) : null,
            excludeId: c.excludeId ?? null,
            out: clean(entries),
        });
    }
    return out;
}

// ----------------------------------------------------------------------------
// Chat image policy
// ----------------------------------------------------------------------------
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z';

const IMAGE_LISTS = [
    [{ type: 'file', path: '/tmp/a.png' }, { type: 'file', path: '/tmp/b.JPG' }, { type: 'file', path: '/tmp/c.jpeg' }, { type: 'file', path: '/tmp/d.gif' }, { type: 'file', path: '/tmp/e.WebP' }],
    [{ type: 'file', path: '/tmp/a.txt' }, { type: 'file', path: '/tmp/a.png.txt' }, { type: 'file', path: '/tmp/png' }, { type: 'file', path: '/tmp/.png' }, { type: 'file', path: '/tmp/x.jpe' }, { type: 'file', path: '/tmp/x.svg' }],
    [{ type: 'image', path: '/tmp/a.png' }, { type: 'folder', path: '/tmp/b.png' }, { path: '/tmp/c.png' }, { type: 'file', path: 'relative/ü.png' }, { type: 'file', path: 'C:\\x\\y.PNG' }],
    [],
];

const MODEL_CASES = [
    [undefined, undefined],
    ['gpt-5', undefined],
    ['', { id: '', capabilities: { supports: { vision: true } } }],
    ['gpt-5', { id: 'gpt-4', capabilities: { supports: { vision: true } } }],
    ['gpt-5', { id: 'gpt-5', capabilities: { supports: { vision: true } } }],
    ['gpt-5', { id: 'gpt-5', capabilities: { supports: { vision: false } } }],
    ['gpt-5', { id: 'gpt-5', capabilities: { supports: {} } }],
    ['gpt-5', { id: 'gpt-5', capabilities: {} }],
    ['gpt-5', { id: 'gpt-5' }],
    ['gpt-5', { id: 'gpt-5', capabilities: { supports: { vision: 'yes' } } }],
];

function modelFailure(modelId, model) {
    try {
        images.assertCopilotImageModel(modelId, model);
        return null;
    } catch (error) {
        return Object.entries(images.CHAT_IMAGE_FAILURE_TEXT).find(([, text]) => text === error.message)[0];
    }
}

// Cleanup scenarios: entries are file names (a trailing `/` makes a folder),
// attachments name files in the folder (`../` leaves it), `missing` drops the folder.
const CLEANUP = [
    { files: ['a.png', 'notes.txt', 'sub/'], attachments: ['a.png', 'notes.txt'], images: [] },
    { files: ['notes.txt', 'data.bin'], attachments: ['notes.txt'], images: [] },
    { files: ['photo', 'photo.PNG', 'other.png'], attachments: ['photo.PNG'], images: [] },
    { files: ['upload.dat', 'doc.txt'], attachments: ['upload.dat'], images: [PNG] },
    { files: ['shot.png', 'img.jpeg', 'img.jpg', 'x.txt'], attachments: ['img.jpeg'], images: [JPEG] },
    { files: ['keep.png', 'x.txt'], attachments: ['../keep.png'], images: [] },
    { files: ['x.txt'], attachments: [], images: ['not a data url', 42, null] },
    { files: [], attachments: ['a.png'], images: [], missing: true },
    { files: ['a.png', 'b.txt'], attachments: [], images: [], noTempDir: true },
];

function listTree(dir) {
    if (!fs.existsSync(dir)) return null;
    const out = [];
    const walk = (rel) => {
        for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
            const r = rel ? `${rel}/${name}` : name;
            if (fs.statSync(path.join(dir, r)).isDirectory()) { out.push(`${r}/`); walk(r); } else out.push(r);
        }
    };
    walk('');
    return out;
}

function cleanupCases() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-executor-policies-'));
    const out = [];
    CLEANUP.forEach((c, i) => {
        const dir = path.join(root, `t${i}`, 'upload');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(root, `t${i}`, 'keep.png'), 'x');
        for (const f of c.files) {
            if (f.endsWith('/')) fs.mkdirSync(path.join(dir, f), { recursive: true });
            else fs.writeFileSync(path.join(dir, f), 'x');
        }
        if (c.missing) fs.rmSync(dir, { recursive: true });
        const before = warnings.length;
        images.cleanupChatAttachmentTempDir(c.noTempDir ? undefined : dir,
            c.attachments.map(a => ({ type: 'file', path: path.join(dir, a) })), c.images);
        out.push({ ...c, remaining: listTree(path.join(root, `t${i}`)), warned: warnings.length > before });
    });
    fs.rmSync(root, { recursive: true, force: true });
    return out;
}

// ----------------------------------------------------------------------------
// Turn reasoning policy
// ----------------------------------------------------------------------------
const efforts = (...e) => ({ capabilities: { supports: { reasoning_effort: e } } });
const POLICY = [
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, effort: 'high' },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, effort: 'xhigh' },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, effort: 'bogus' },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, effort: '' },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('medium', 'high', 'low') }, lowest: true },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('medium', 'high', 'low') }, lowest: true, effort: 'high' },
    { provider: 'copilot', model: 'gpt-5', metadata: undefined, lowest: true },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', capabilities: { supports: { reasoningEffort: false } } }, lowest: true },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, models: { reasoningEfforts: { 'gpt-5': 'low' } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, models: { reasoningEfforts: { 'gpt-5': 'xhigh' } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, models: { reasoningEfforts: { 'gpt-5': 'low' }, providers: { copilot: { reasoningEfforts: { 'gpt-5': 'high' } } } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, models: { reasoningEfforts: { 'gpt-5': 'low' }, providers: { copilot: {} } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high') }, models: { reasoningEfforts: { 'gpt-5': 'low' } }, effort: 'high' },
    { provider: 'copilot', model: 'gpt-5', metadata: undefined, models: { reasoningEfforts: { 'gpt-5': 'medium' } } },
    { provider: 'copilot', model: 'gpt-5', metadata: undefined, effort: 'medium' },
    { provider: 'codex', model: 'gpt-5-codex', metadata: { id: 'gpt-5-codex', ...efforts('low', 'medium', 'high') }, models: { reasoningEfforts: { 'gpt-5-codex': 'low' } } },
    { provider: 'codex', model: 'gpt-5-codex', metadata: { id: 'gpt-5-codex', ...efforts('low', 'medium', 'high') }, models: { providers: { codex: { reasoningEfforts: { 'gpt-5-codex': 'low' } } } } },
    { provider: 'claude', model: 'opus', metadata: { id: 'opus', ...efforts('low', 'medium', 'high', 'xhigh'), defaultReasoningEffort: 'medium' } },
    { provider: 'claude', model: 'opus', metadata: { id: 'opus', ...efforts('low', 'medium', 'high', 'xhigh') }, models: { providers: { claude: { reasoningEfforts: { opus: 'max' } } } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high'), billing: { tokenPrices: { longContext: { contextMax: 512000 } } } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low', 'high'), billing: { token_prices: { long_context: { context_max: 1000 } } } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', billing: { tokenPrices: { longContext: { contextMax: 0 } } } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts('low'), billing: { tokenPrices: { longContext: { contextMax: 512000 } } } }, effort: 'high' },
    { provider: 'codex', model: 'gpt-5-codex', metadata: { id: 'gpt-5-codex', billing: { tokenPrices: { longContext: { contextMax: 512000 } } } } },
    { provider: 'copilot', model: 'gpt-5-high', metadata: undefined },
    { provider: 'copilot', model: 'claude-opus-4.5', metadata: { id: 'claude-opus-4.5', capabilities: { family: 'claude-opus', supports: { reasoning_effort: ['high'] } } }, effort: 'high' },
    { provider: 'copilot', model: 'gpt-5-mini-high', metadata: { id: 'gpt-5-mini-high', capabilities: { supports: { reasoning_effort: ['high'] } } } },
    { provider: 'copilot', model: undefined, metadata: undefined, models: { reasoningEfforts: { undefined: 'high' } } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low' } },
    { provider: 'copilot', model: 'gpt-5', metadata: { id: 'gpt-5', ...efforts() }, effort: 'low' },
];

function writeConfig(models) {
    const file = path.join(home, '.coc', 'config.yaml');
    if (models) fs.writeFileSync(file, JSON.stringify({ models }));
    else fs.rmSync(file, { force: true });
}

async function policyCases() {
    const out = [];
    for (const c of POLICY) {
        writeConfig(c.models);
        const before = warnings.length;
        let failure;
        let result;
        try {
            result = await policy.resolveChatTurnPolicy({
                provider: c.provider,
                requestedModel: c.model,
                defaultModelMode: 'ask',
                requestedEffort: c.effort,
                lowestEffort: c.lowest,
                getModelMetadata: async () => c.metadata,
                onReasoningSelectionError: (err, ctx) => {
                    failure = { error: err.message, ...(ctx.requestedEffort !== undefined ? { requestedEffort: ctx.requestedEffort } : {}), recoverable: true };
                    return { modelId: undefined, reasoningEffort: undefined };
                },
            });
        } catch (err) {
            failure = { error: err.message, recoverable: false };
        }
        const warning = warnings.slice(before).find(w => w.startsWith('[ChatTurnPolicy]'));
        if (failure?.recoverable && result.contextTier) failure.contextTier = result.contextTier;
        const expected = failure ?? clean({
            modelId: result.modelId,
            reasoningEffort: result.reasoningEffort,
            contextTier: result.contextTier,
            warning,
        });
        out.push({
            input: clean({
                provider: c.provider,
                modelId: result ? result.resolvedModel : c.model,
                model: c.metadata,
                requestedEffort: c.effort,
                lowestEffort: !!c.lowest,
                models: c.models,
            }),
            out: expected,
        });
    }
    writeConfig(undefined);
    return out;
}

function persistedCases() {
    const MODELS = [
        undefined,
        {},
        { reasoningEfforts: { 'gpt-5': 'high' } },
        { reasoningEfforts: { 'gpt-5': 'high' }, providers: { copilot: { reasoningEfforts: { 'gpt-5': 'low' } } } },
        { reasoningEfforts: { 'gpt-5': 'high' }, providers: { codex: { reasoningEfforts: { 'gpt-5': 'medium' } } } },
        { providers: { claude: { reasoningEfforts: { opus: 'xhigh' } }, copilot: {} }, reasoningEfforts: { opus: 'low' } },
    ];
    const out = [];
    for (const models of MODELS) {
        writeConfig(models);
        for (const provider of ['copilot', 'codex', 'claude']) {
            for (const modelId of [undefined, '', 'gpt-5', 'opus', 'missing']) {
                out.push({ provider, modelId: modelId ?? null, models: models ?? null, out: policy.resolvePersistedReasoningEffort(provider, modelId) ?? null });
            }
        }
    }
    writeConfig(undefined);
    return out;
}

// ----------------------------------------------------------------------------
// LLM tool approval gate
// ----------------------------------------------------------------------------
const TOOL_LISTS = [
    [['create_note', 'ask_user', 'suggest_follow_ups', 'web_fetch'], ['create_note', 'ask_user', 'web_fetch', 'view']],
    [['create_note', 'create_note', 'not_a_tool'], ['create_note', 'not_a_tool']],
    [[], ['execute_kusto_command', 'create_note']],
    [['execute_kusto_command'], ['execute_kusto_command']],
    [['execute_kusto_command', 'create_note'], ['create_note']],
    [[], ['create_note']],
];

async function gateCases() {
    const out = [];
    for (const [approvalRequired, names] of TOOL_LISTS) {
        const tools = names.map(name => ({ name, handler: async () => 'ran' }));
        const wrapped = gate.applyLlmToolApprovalGate(tools, { approvalRequired, isInteractive: () => true, getAskApproval: () => undefined });
        out.push({ approvalRequired, tools: names, gated: wrapped.filter((t, i) => t.handler !== tools[i].handler).map(t => t.name) });
    }
    return out;
}

async function labelCases() {
    const out = [];
    const { LLM_TOOL_REGISTRY } = require(require.resolve('@plusplusoneplusplus/coc-native', { paths: [path.resolve(dist)] }))
        .llmToolRegistry ? { LLM_TOOL_REGISTRY: require(require.resolve('@plusplusoneplusplus/coc-native', { paths: [path.resolve(dist)] })).llmToolRegistry() } : {};
    const names = [...LLM_TOOL_REGISTRY.map(t => t.name).filter(n => n !== 'ask_user' && n !== 'suggest_follow_ups'), 'execute_kusto_command', 'unknown_tool'];
    for (const name of names) {
        let label;
        const [tool] = gate.applyLlmToolApprovalGate([{ name, handler: async () => 'ran' }], {
            approvalRequired: [name],
            isInteractive: () => true,
            getAskApproval: () => async (request) => { label = request.label; return 'deny'; },
        });
        await tool.handler({}, { toolCallId: 't' });
        if (label !== undefined) out.push({ tool: name, label });
    }
    return out;
}

(async () => {
    const golden = {
        failureText: images.CHAT_IMAGE_FAILURE_TEXT,
        gateConstants: {
            LLM_TOOL_APPROVAL_ARGS_CAP: gate.LLM_TOOL_APPROVAL_ARGS_CAP,
            LLM_TOOL_DENIED_MESSAGE: gate.LLM_TOOL_DENIED_MESSAGE,
            LLM_TOOL_UNATTENDED_DENIED_MESSAGE: gate.LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
            KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE: gate.KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
            KUSTO_COMMAND_TOOL: 'execute_kusto_command',
        },
        ledger: await ledgerCases(),
        imageIndexes: IMAGE_LISTS.map(list => ({ attachments: list, out: images.getChatImageAttachments(list).map(a => list.indexOf(a)) })),
        copilotModel: MODEL_CASES.map(([modelId, model]) => ({ modelId: modelId ?? null, model: model ?? null, out: modelFailure(modelId, model) })),
        cleanup: cleanupCases(),
        policy: await policyCases(),
        persisted: persistedCases(),
        gated: await gateCases(),
        labels: await labelCases(),
    };
    fs.rmSync(home, { recursive: true, force: true });
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
    console.log('wrote golden.json');
})().catch(err => { console.error(err); process.exit(1); });
