// Generates golden.json from the TypeScript Claude CLI client that
// `core::agent_rules` (claude_cli) and `core::claude::run` replaced
// (packages/coc/src/agents at commit 0489d247):
//   build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/agents
// `rules` are {op, args, answer} as in ../agent_rules; `runs` are message
// traces: after each step whether the message was delivered, the run ended
// and the busy-session timer was started or runs.
// tests/claude_query.rs and test/agent-rules-boundary.test.ts replay it.
const fs = require('fs');
const path = require('path');
const Module = require('module');

const out = path.resolve(process.argv[2]);
const agents = path.resolve(process.argv[3]);

/** Loads a compiled module with some of its private names exported. */
function load(name, privates = []) {
    const file = path.join(agents, `${name}.js`);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(agents);
    m._compile(`${fs.readFileSync(file, 'utf8')}\nObject.assign(exports, { ${privates.join(', ')} });`, file);
    return m.exports;
}

const cli = load('claude-cli/query', ['CliQuery', 'systemPromptFields']);
const service = load('claude-sdk-service', [
    'resolveClaudeContextUsageTimeoutMs', 'resolveClaudeBackgroundDrainCapMs', 'extractClaudeUserMessageText',
]);
const { ClaudeSDKService } = service;

const rules = [];
const add = (op, args, answer) => rules.push({ op, args, answer });

function recordArgs() {
    const full = {
        model: 'claude-sonnet-4-5', effort: 'high', canUseTool: true, resume: 'sess-1', allowedTools: ['Bash', 'mcp__coc__ask'],
        disallowedTools: ['AskUserQuestion'], mcpServers: { coc: { command: 'node', args: ['bridge.js'], env: { A: 'é"\\' } } },
        settingSources: ['user', 'project'], permissionMode: 'acceptEdits', allowDangerouslySkipPermissions: true,
        includePartialMessages: true, additionalDirectories: ['/a', '/b c'], plugins: [{ type: 'local', path: '/plugins/p' }],
        forkSession: true, resumeSessionAt: 'entry-7', sessionId: 'new-id', settings: { model: 'x', n: 1.5 },
        sandbox: { enabled: true, filesystem: { denyWrite: ['/ro'] } }, safeMode: true, persistSession: false, tools: ['Read', 'Edit'],
    };
    const cases = [
        full, {}, { tools: [] }, { settingSources: [] }, { persistSession: true, safeMode: false, forkSession: false },
        { allowedTools: [], disallowedTools: [], mcpServers: {}, additionalDirectories: [], plugins: [] },
        { model: '', effort: '', resume: '', sessionId: '', permissionMode: 'default' },
        { model: 'opus[1m]', effort: 'max', cwd: '/x' }, { settings: {} },
        { sandbox: { enabled: true, failIfUnavailable: false } }, { sandbox: { enabled: false } }, { sandbox: {} },
        { settings: { sandbox: { enabled: false, network: { a: 1 } }, z: 1 }, sandbox: { enabled: true, extra: [null] } },
        { settings: { sandbox: null }, sandbox: { enabled: true } }, { settings: { sandbox: { failIfUnavailable: null } }, sandbox: { enabled: true } },
        { mcpServers: { '-odd': { type: 'http', url: 'http://127.0.0.1:1/x', headers: { a: 'b' }, alwaysLoad: true, timeout: 86400000 } } },
        ...Object.keys(full).map(key => ({ [key]: full[key] })),
    ];
    for (const options of cases) add('claude.cliArgs', options, cli.buildClaudeCliArgs(options));
}

function recordEnv() {
    for (const env of [
        {}, { PATH: '/bin', NODE_OPTIONS: '--inspect', DEBUG: '*' }, { CLAUDE_CODE_ENTRYPOINT: 'coc', DEBUG_CLAUDE_AGENT_SDK: 'true' },
        { CLAUDE_CODE_ENTRYPOINT: '', CLAUDE_AGENT_SDK_VERSION: '', Z: '' }, { claude_code_sdk_reads_session_state: '0' },
        { CLAUDE_CODE_SDK_READS_SESSION_STATE: '' }, { DEBUG_CLAUDE_AGENT_SDK: ' YES ', DEBUG: 'x', A: '1' },
        { DEBUG_CLAUDE_AGENT_SDK: 'On' }, { DEBUG_CLAUDE_AGENT_SDK: '0', DEBUG: 'x' }, { DEBUG_CLAUDE_AGENT_SDK: '\u00a01\ufeff' },
        { CLAUDE_AGENT_SDK_VERSION: '9.9.9', 'odd key': 'é' },
    ]) add('claude.cliEnv', { env, sdkVersion: cli.CLAUDE_AGENT_SDK_VERSION }, cli.buildClaudeCliEnv(env));
    for (const prompt of [undefined, '', 'Be brief', ['a', 'b'], [], { type: 'preset', preset: 'claude_code' },
        { type: 'preset', preset: 'claude_code', append: 'More' }, { type: 'preset', preset: 'claude_code', append: '' }]) {
        add('claude.systemPrompt', { prompt }, cli.systemPromptFields(prompt));
    }
    for (const platform of ['linux', 'darwin', 'win32', 'android', 'freebsd']) for (const arch of ['x64', 'arm64']) for (const preferMusl of [true, false]) {
        add('claude.binaryPackages', { platform, arch, preferMusl }, cli.claudeCodeBinaryPackages(platform, arch, preferMusl));
    }
}

function recordService() {
    const drain = 'COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS';
    const usage = 'COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS';
    for (const raw of [undefined, '', '  ', '1500', ' 2e3 ', '0x10', '0', '-5', 'abc', 'Infinity', '1.5', '10ms', '99999999']) {
        if (raw === undefined) { delete process.env[drain]; delete process.env[usage]; } else process.env[drain] = process.env[usage] = raw;
        add('claude.limitMs', { raw, default: 5000 }, service.resolveClaudeContextUsageTimeoutMs());
        for (const requested of [undefined, 1000, 0, -1, 1e12]) {
            add('claude.limitMs', { raw, default: 3600000, requested },
                ClaudeSDKService.prototype.resolveBackgroundDrainCapMs.call({}, { timeoutMs: requested }));
        }
    }
    for (const content of [undefined, null, '  hi \n', '', [], 5, { text: 'x' },
        [{ type: 'text', text: ' a' }, null, 'b', { type: 'image' }, { type: 'text' }, { type: 'text', text: 'c ' }]]) {
        add('claude.userText', { message: { content } }, service.extractClaudeUserMessageText({ message: { content } }));
    }
    add('claude.userText', {}, service.extractClaudeUserMessageText({}));
}

async function recordCompaction() {
    const thisArg = extra => ({ safeGetClaudeSupportedCommands: async () => extra, isDisposed: false });
    for (const commands of [undefined, [], [{ name: 'compact' }], [{ name: 'help', aliases: ['compact'] }], [{ name: 'Compact' }],
        [null, { aliases: 'compact' }], [{ name: 'clear' }, { name: 'compact', aliases: null }]]) {
        const ok = await ClaudeSDKService.prototype.assertClaudeCompactSupported.call(thisArg(commands), {}).then(() => true, () => false);
        add('claude.canCompact', { commands }, ok);
    }
    const auto = { trigger: 'auto', pre_tokens: 10, post_tokens: 5 };
    const boundaries = [undefined, auto, { trigger: 'manual', pre_tokens: 50000, post_tokens: 1200 }, { trigger: 'manual' },
        { trigger: 'manual', pre_tokens: 5, post_tokens: 9 }, { trigger: 'manual', pre_tokens: 7, post_tokens: null }];
    for (const boundary of boundaries) for (const summary of [undefined, 'Short summary']) for (const used of [undefined, { totalTokens: 900, maxTokens: 200000 }]) {
        const svc = new ClaudeSDKService({ forkStore: { resumeOptions: async () => ({}) } });
        const messages = [
            ...(boundary ? [{ type: 'system', subtype: 'compact_boundary', compact_metadata: boundary }] : []),
            ...(boundary && summary ? [{ type: 'user', message: { content: summary } }] : []), { type: 'result' },
        ];
        svc.isAvailable = async () => ({ available: true });
        svc.queryFn = () => ({
            supportedCommands: async () => [{ name: 'compact' }], getContextUsage: async () => used,
            async *[Symbol.asyncIterator]() { yield* messages; },
        });
        const answer = await svc.compactSession('s');
        add('claude.compactResult', { boundary, summary, usage: service.extractClaudeContextSnapshot(used) }, answer);
        svc.dispose();
    }
}

const FRAMES = [
    { type: 'result', subtype: 'success', result: 'ok', is_error: false }, { type: 'result', subtype: 'success', result: 'Login expired', is_error: true },
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [' one ', '', 5, 'two'] },
    { type: 'result', subtype: 'error_max_turns', is_error: true }, { type: 'result', subtype: 'success', result: '', is_error: true },
    { type: 'result', subtype: 'success', is_error: 'true' }, { type: 'result' },
    ...['idle', 'idle', 'running', 'requires_action'].map(state => ({ type: 'system', subtype: 'session_state_changed', state })),
    { type: 'system', subtype: 'session_state_changed', state: 'idle', sdk_host_only: true },
    { type: 'system', subtype: 'session_state_changed' }, { type: 'system', subtype: 'session_state_changed', state: null },
    { type: 'system', subtype: 'init' }, { type: 'assistant', parent_tool_use_id: null, message: { content: [] } },
    { type: 'assistant', parent_tool_use_id: 't1' }, { type: 'assistant' }, { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } },
    { type: 'user', parent_tool_use_id: null }, { type: 'keep_alive' }, { type: 'control_request' }, { type: 'transcript_mirror' },
];
const EXITS = ['Claude Code process exited with code 0', 'Claude Code process exited with code 0\nstderr: warn',
    'Claude Code process exited with code 1\nstderr: boom', 'Claude Code process terminated by signal SIGKILL', 'Claude Code process exited with code 01'];

function recordRuns() {
    let seed = 7;
    const pick = list => list[(seed = (seed * 48271) % 2147483647) % list.length];
    const runs = [];
    for (let i = 0; i < 160; i++) {
        const bidirectional = i % 3 !== 0;
        const q = Object.assign(Object.create(cli.CliQuery.prototype), {
            queue: [], runEndWaiters: [], bidirectional, resultReceived: false, runEnded: false, finished: false, closing: false, markExited() {},
        });
        const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
        let started = false;
        const steps = [];
        for (let n = 0; n < 14; n++) {
            const event = pick(['message', 'message', 'message', 'message', 'message', 'message', 'input', 'expire']);
            if (event === 'expire' && !q.runEndCeiling) continue;
            const frame = event === 'message' ? pick(FRAMES) : undefined;
            const before = q.queue.length;
            started = false;
            globalThis.setTimeout = fn => { started = true; return { fn, unref() {} }; };
            globalThis.clearTimeout = () => {};
            if (frame) q.onMessage(frame);
            else if (event === 'expire') q.runEndCeiling.fn();
            else { q.runEnded = false; q.resultReceived = false; q.clearRunEndCeiling(); }
            Object.assign(globalThis, real);
            const probe = reason => {
                const p = Object.assign(Object.create(cli.CliQuery.prototype), {
                    runEndWaiters: [], queue: [], finished: false, closing: false, lastErrorResultText: q.lastErrorResultText, markExited() {},
                });
                p.onExit(reason);
                return p.failure ? p.failure.message : null;
            };
            const reason = pick(EXITS);
            steps.push({
                event, ...(frame ? { line: JSON.stringify(frame), delivered: q.queue.length > before } : {}),
                ended: q.runEnded, started, running: !!q.runEndCeiling, reason, exitError: probe(reason),
            });
        }
        runs.push({ bidirectional, steps });
    }
    return runs;
}

async function main() {
    recordArgs();
    recordEnv();
    recordService();
    await recordCompaction();
    const runs = recordRuns();
    const lines = list => `[\n${list.map(c => JSON.stringify(c)).join(',\n')}\n]`;
    fs.writeFileSync(out, `{"rules":${lines(rules)},\n"runs":${lines(runs)}}\n`);
    console.log(`${rules.length} rules, ${runs.length} runs`);
}

main().catch(error => { console.error(error); process.exit(1); });
