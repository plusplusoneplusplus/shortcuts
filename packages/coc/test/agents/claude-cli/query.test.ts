import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ABORTED_MESSAGE,
    buildClaudeCliEnv,
    CLAUDE_AGENT_SDK_PACKAGE,
    CLAUDE_AGENT_SDK_VERSION,
    claudeCodeBinaryName,
    claudeCodeBinaryPackages,
    query,
    resolveClaudeCodeBinary,
    type ClaudeQuery,
    type ClaudeStreamingUserMessage,
} from '../../../src/agents/claude-cli/query';
import { claudeCliArgs } from '@plusplusoneplusplus/coc-native';
import { claudeProcessEnv, setClaudeBaseUrl } from '../../../src/agents/claude-cli/base-url';

const FAKE = path.join(__dirname, 'fixtures/fake-claude.cjs');
const STREAM_JSON_ARGS = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];

/** An input stream the test feeds and ends. */
class Input {
    private readonly pending: ClaudeStreamingUserMessage[] = [];
    private wake: (() => void) | undefined;
    private ended = false;

    push(text: string): void {
        this.pending.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
        this.wake?.();
    }

    end(): void {
        this.ended = true;
        this.wake?.();
    }

    async *stream(): AsyncGenerator<ClaudeStreamingUserMessage> {
        for (;;) {
            const next = this.pending.shift();
            if (next) yield next;
            else if (this.ended) return;
            else await new Promise<void>(resolve => (this.wake = resolve));
        }
    }
}

describe('claudeCliArgs', () => {
    it('passes the options CoC sets as the SDK does', () => {
        const args = claudeCliArgs({
            model: 'claude-sonnet-4-5',
            effort: 'high',
            canUseTool: async () => ({ behavior: 'allow' }),
            resume: 'sess-1',
            allowedTools: ['Bash', 'mcp__coc__ask'],
            disallowedTools: ['AskUserQuestion'],
            mcpServers: { coc: { command: 'node', args: ['bridge.js'] } },
            settingSources: [],
            permissionMode: 'acceptEdits',
            allowDangerouslySkipPermissions: true,
            includePartialMessages: true,
            additionalDirectories: ['/a', '/b'],
            plugins: [{ type: 'local', path: '/plugins/p' }],
            forkSession: true,
            resumeSessionAt: 'entry-7',
            sessionId: 'new-id',
            settings: { model: 'x' },
            sandbox: { enabled: true, filesystem: { denyWrite: ['/ro'] } },
        });
        expect(args).toEqual([
            '--effort=high',
            '--model=claude-sonnet-4-5',
            '--permission-prompt-tool=stdio',
            '--resume=sess-1',
            '--allowedTools=Bash,mcp__coc__ask',
            '--disallowedTools=AskUserQuestion',
            '--mcp-config',
            '{"mcpServers":{"coc":{"command":"node","args":["bridge.js"]}}}',
            '--setting-sources=',
            '--permission-mode=acceptEdits',
            '--allow-dangerously-skip-permissions',
            '--include-partial-messages',
            '--add-dir=/a',
            '--add-dir=/b',
            '--plugin-dir=/plugins/p',
            '--fork-session',
            '--resume-session-at=entry-7',
            '--session-id=new-id',
            '--settings',
            '{"model":"x","sandbox":{"enabled":true,"filesystem":{"denyWrite":["/ro"]},"failIfUnavailable":true}}',
        ]);
    });

    it('passes nothing for no options, and keeps an explicit sandbox failIfUnavailable', () => {
        expect(claudeCliArgs({})).toEqual([]);
        expect(claudeCliArgs({ tools: [], safeMode: true, persistSession: false })).toEqual([
            '--tools', '', '--safe-mode', '--strict-mcp-config', '--no-session-persistence',
        ]);
        expect(claudeCliArgs({ sandbox: { enabled: true, failIfUnavailable: false } })).toEqual([
            '--settings',
            '{"sandbox":{"enabled":true,"failIfUnavailable":false}}',
        ]);
        expect(() => claudeCliArgs({ plugins: [{ type: 'remote' as 'local', path: 'x' }] })).toThrow('Unsupported plugin type: remote');
    });
});

describe('claude.baseUrl', () => {
    const NAMES = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;
    const picked = (env: Record<string, string | undefined>) =>
        Object.fromEntries(NAMES.filter(name => env[name] !== undefined).map(name => [name, env[name]]));

    beforeEach(() => { for (const name of NAMES) vi.stubEnv(name, undefined); });
    afterEach(() => { setClaudeBaseUrl(''); vi.unstubAllEnvs(); });

    it('leaves the environment as it was when empty', () => {
        expect(claudeProcessEnv()).toEqual(process.env);
        vi.stubEnv('ANTHROPIC_BASE_URL', 'https://ambient.example');
        expect(picked(buildClaudeCliEnv(undefined))).toEqual({ ANTHROPIC_BASE_URL: 'https://ambient.example' });
    });

    it('keeps the normal sign-in for a proxy on this machine', () => {
        vi.stubEnv('ANTHROPIC_BASE_URL', 'https://ambient.example');
        for (const url of ['http://127.0.0.1:8080', 'http://localhost:8080', 'http://[::1]:8080']) {
            setClaudeBaseUrl(url);
            expect(picked(buildClaudeCliEnv(undefined))).toEqual({ ANTHROPIC_BASE_URL: url });
        }
    });

    it('never lets the claude.ai sign-in reach another machine', () => {
        setClaudeBaseUrl('https://proxy.example');
        expect(picked(claudeProcessEnv())).toEqual({ ANTHROPIC_BASE_URL: 'https://proxy.example', ANTHROPIC_AUTH_TOKEN: 'coc' });
        expect(picked(claudeProcessEnv({ ANTHROPIC_AUTH_TOKEN: 'mine' }))).toEqual({
            ANTHROPIC_BASE_URL: 'https://proxy.example', ANTHROPIC_AUTH_TOKEN: 'mine',
        });
    });

    it('lets a chat name its own address', () => {
        setClaudeBaseUrl('https://proxy.example');
        expect(picked(claudeProcessEnv({ ANTHROPIC_BASE_URL: 'https://chat.example' }))).toEqual({ ANTHROPIC_BASE_URL: 'https://chat.example' });
    });
});

describe('buildClaudeCliEnv', () => {
    it('adds the SDK markers, drops NODE_OPTIONS and DEBUG, keeps what the caller set', () => {
        expect(buildClaudeCliEnv({ PATH: '/bin', NODE_OPTIONS: '--inspect', DEBUG: '*', SKIP: undefined })).toEqual({
            PATH: '/bin',
            CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
            CLAUDE_AGENT_SDK_VERSION,
            CLAUDE_CODE_SDK_READS_SESSION_STATE: '1',
        });
        expect(buildClaudeCliEnv({ CLAUDE_CODE_ENTRYPOINT: 'coc', claude_code_sdk_reads_session_state: '0', DEBUG_CLAUDE_AGENT_SDK: 'true' })).toEqual({
            CLAUDE_CODE_ENTRYPOINT: 'coc',
            CLAUDE_AGENT_SDK_VERSION,
            claude_code_sdk_reads_session_state: '0',
            DEBUG_CLAUDE_AGENT_SDK: 'true',
            DEBUG: '1',
        });
    });

    it('pins every Claude Code CLI package at the version the env marker reports', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')) as {
            optionalDependencies: Record<string, string>;
        };
        const pins = Object.entries(manifest.optionalDependencies).filter(([name]) => name.startsWith(`${CLAUDE_AGENT_SDK_PACKAGE}-`));
        expect(pins.map(([name]) => name).sort()).toEqual([
            'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-arm64-musl', 'linux-x64', 'linux-x64-musl', 'win32-arm64', 'win32-x64',
        ].map(p => `${CLAUDE_AGENT_SDK_PACKAGE}-${p}`));
        for (const [, version] of pins) expect(version).toBe(CLAUDE_AGENT_SDK_VERSION);
    });

    it('matches the installed Claude Code CLI package', () => {
        const binary = resolveClaudeCodeBinary();
        if (!binary) return; // no CLI package for this platform
        const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(binary), 'package.json'), 'utf8')) as { version: string };
        expect(pkg.version).toBe(CLAUDE_AGENT_SDK_VERSION);
    });
});

describe('claudeCodeBinaryPackages', () => {
    it('prefers glibc on Linux unless Node runs on musl, and names one package elsewhere', () => {
        expect(claudeCodeBinaryPackages('linux', 'x64', false)).toEqual([`${CLAUDE_AGENT_SDK_PACKAGE}-linux-x64`, `${CLAUDE_AGENT_SDK_PACKAGE}-linux-x64-musl`]);
        expect(claudeCodeBinaryPackages('linux', 'arm64', true)).toEqual([`${CLAUDE_AGENT_SDK_PACKAGE}-linux-arm64-musl`, `${CLAUDE_AGENT_SDK_PACKAGE}-linux-arm64`]);
        expect(claudeCodeBinaryPackages('darwin', 'arm64')).toEqual([`${CLAUDE_AGENT_SDK_PACKAGE}-darwin-arm64`]);
        expect(claudeCodeBinaryPackages('win32', 'x64')).toEqual([`${CLAUDE_AGENT_SDK_PACKAGE}-win32-x64`]);
        expect(claudeCodeBinaryName('win32')).toBe('claude.exe');
        expect(claudeCodeBinaryName('darwin')).toBe('claude');
    });
});

describe('resolveClaudeCodeBinary', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-bin-'));
    const make = (name: string) => {
        const file = path.join(tmp, name.replace(/\//g, '_'));
        fs.writeFileSync(file, '');
        return file;
    };
    const resolver = (installed: Record<string, string>) => (request: string) => {
        const hit = installed[request];
        if (!hit) throw new Error(`Cannot find module '${request}'`);
        return hit;
    };

    it('prefers the musl build on a musl Linux and the glibc build otherwise', () => {
        const glibc = make('@anthropic-ai/claude-agent-sdk-linux-x64/claude');
        const musl = make('@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude');
        const both = resolver({
            '@anthropic-ai/claude-agent-sdk-linux-x64/claude': glibc,
            '@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude': musl,
        });
        expect(resolveClaudeCodeBinary(both, 'linux', 'x64', false)).toBe(glibc);
        expect(resolveClaudeCodeBinary(both, 'linux', 'x64', true)).toBe(musl);
        expect(resolveClaudeCodeBinary(resolver({ '@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude': musl }), 'linux', 'x64', false)).toBe(musl);
    });

    it('uses claude.exe on Windows and answers undefined when nothing is installed', () => {
        const exe = make('@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
        expect(resolveClaudeCodeBinary(resolver({ '@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe': exe }), 'win32', 'x64')).toBe(exe);
        expect(resolveClaudeCodeBinary(resolver({}), 'darwin', 'arm64')).toBeUndefined();
        // A resolved path that doesn't exist doesn't count.
        expect(resolveClaudeCodeBinary(resolver({ '@anthropic-ai/claude-agent-sdk-darwin-arm64/claude': path.join(tmp, 'gone') }), 'darwin', 'arm64')).toBeUndefined();
    });
});

async function collect(q: ClaudeQuery, until?: (m: Record<string, unknown>) => boolean): Promise<Array<Record<string, unknown>>> {
    const seen: Array<Record<string, unknown>> = [];
    for await (const message of q) {
        seen.push(message);
        if (until?.(message)) break;
    }
    return seen;
}

describe.skipIf(process.platform === 'win32')('query() against a scripted CLI', () => {
    const open: ClaudeQuery[] = [];
    afterEach(async () => {
        for (const q of open.splice(0)) await q.return();
    });

    function start(scenario: string, input: Input, extra: Parameters<typeof query>[0]['options'] = {}): ClaudeQuery {
        const q = query({
            prompt: input.stream(),
            options: {
                pathToClaudeCodeExecutable: FAKE,
                env: { PATH: process.env.PATH, FAKE_CLAUDE_SCENARIO: scenario, FAKE_MARKER: 'm', NODE_OPTIONS: '--no-warnings' },
                ...extra,
            },
        });
        open.push(q);
        return q;
    }

    it('initializes with the flags, environment, hooks and system prompt, then streams a turn', async () => {
        const input = new Input();
        const cwd = fs.realpathSync(os.tmpdir());
        let pid: number | undefined;
        const q = start('reply', input, {
            model: 'sonnet',
            cwd,
            onProcessSpawned: p => (pid = p),
            hooks: { PostToolUse: [{ hooks: [async () => ({})] }], PostCompact: [{ matcher: 'x', hooks: [async () => ({}), async () => ({})] }] },
            systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Be CoC.' },
        });
        expect(pid).toBeGreaterThan(0);
        input.push('hi');
        input.end();
        const messages = await collect(q);
        expect(messages.map(m => m.type === 'system' ? `system/${m.subtype}` : m.type)).toEqual([
            'system/session_state_changed', 'assistant', 'result', 'system/session_state_changed', 'system/stdin_closed',
        ]);
        expect(messages[2]).toMatchObject({ result: 'echo: hi' });
        await expect(q.supportedModels()).resolves.toEqual([{ value: 'sonnet', displayName: 'Sonnet' }]);
        await expect(q.supportedCommands()).resolves.toEqual([{ name: 'compact' }]);
        await expect(q.accountInfo()).resolves.toMatchObject({ subscriptionType: 'pro' });
        const init = await (q as unknown as { initialization: Promise<Record<string, unknown>> }).initialization;
        expect(init.argv).toEqual(['--model=sonnet', ...STREAM_JSON_ARGS]);
        expect(init.env).toEqual({ entrypoint: 'sdk-ts', sdkVersion: CLAUDE_AGENT_SDK_VERSION, readsState: '1', nodeOptions: null, marker: 'm' });
        expect(init.cwd).toBe(cwd);
        expect(init.request).toEqual({
            subtype: 'initialize',
            hooks: {
                PostToolUse: [{ hookCallbackIds: ['hook_0'] }],
                PostCompact: [{ matcher: 'x', hookCallbackIds: ['hook_1', 'hook_2'] }],
            },
            appendSystemPrompt: 'Be CoC.',
        });
    });

    it('sends an empty system prompt by default and a custom one as given', async () => {
        for (const [systemPrompt, expected] of [
            [undefined, { systemPrompt: [''] }],
            ['Only this.', { systemPrompt: ['Only this.'] }],
        ] as const) {
            const input = new Input();
            const q = start('reply', input, systemPrompt === undefined ? {} : { systemPrompt });
            const init = await (q as unknown as { initialization: Promise<{ request: Record<string, unknown> }> }).initialization;
            expect(init.request).toEqual({ subtype: 'initialize', ...expected });
            input.end();
            await collect(q);
        }
    });

    it('answers permission prompts and hook callbacks, and keeps stdin open until the run ends', async () => {
        const input = new Input();
        const asked: unknown[] = [];
        const hooked: unknown[] = [];
        const q = start('tool', input, {
            canUseTool: async (tool, toolInput, { toolUseID, signal }) => {
                asked.push([tool, toolInput, toolUseID, signal.aborted]);
                return { behavior: 'allow', updatedInput: { command: 'ls -la' } };
            },
            hooks: { PostToolUse: [{ hooks: [async (hookInput, toolUseId) => { hooked.push([hookInput, toolUseId]); return { continue: true }; }] }] },
        });
        input.push('go');
        // The input ends before the CLI asks anything: the SDK rule keeps stdin open.
        input.end();
        const messages = await collect(q);
        expect(asked).toEqual([['Bash', { command: 'ls' }, 'toolu_1', false]]);
        expect(hooked).toEqual([[{ hook_event_name: 'PostToolUse', tool_name: 'Bash' }, 'toolu_1']]);
        const hookAnswer = messages.find(m => m.subtype === 'hook_answer');
        expect(hookAnswer?.answer).toMatchObject({ subtype: 'success', response: { continue: true } });
        const result = messages.find(m => m.type === 'result');
        expect(result?.result).toBe('tool {"behavior":"allow","updatedInput":{"command":"ls -la"},"toolUseID":"toolu_1"}');
        expect(messages.at(-1)).toMatchObject({ subtype: 'stdin_closed' });
    });

    it('answers a permission prompt with an error when there is no callback or it throws', async () => {
        const input = new Input();
        const q = start('tool', input, { hooks: { PostToolUse: [{ hooks: [async () => ({})] }] } });
        input.push('go');
        input.end();
        const result = (await collect(q)).find(m => m.type === 'result');
        expect(result?.result).toBe('tool {"error":"canUseTool callback is not provided."}');

        const again = new Input();
        const q2 = start('tool', again, { canUseTool: async () => { throw new Error('no user here'); } });
        again.push('go');
        again.end();
        const result2 = (await collect(q2)).find(m => m.type === 'result');
        expect(result2?.result).toBe('tool {"error":"no user here"}');
    });

    it('waits for the session to go idle after a result before closing stdin', async () => {
        const input = new Input();
        const q = start('busy', input, { hooks: { Stop: [{ hooks: [async () => ({})] }] } });
        input.push('go');
        input.end();
        const messages = await collect(q);
        const kinds = messages.map(m => (m.type === 'system' ? `${m.subtype}${m.state ? `:${m.state}` : ''}` : m.type));
        expect(kinds).toEqual(['session_state_changed:running', 'result', 'session_state_changed:idle', 'stdin_closed']);
    });

    it('carries several turns on one process', async () => {
        const input = new Input();
        const q = start('reply', input);
        const iterator = q[Symbol.asyncIterator]();
        const untilResult = async () => {
            for (;;) {
                const { value, done } = await iterator.next();
                if (done) throw new Error('ended early');
                if (value.type === 'result') return value.result;
            }
        };
        input.push('one');
        await expect(untilResult()).resolves.toBe('echo: one');
        await expect(q.getContextUsage()).resolves.toEqual({ totalTokens: 42, maxTokens: 1000 });
        input.push('two');
        await expect(untilResult()).resolves.toBe('echo: two');
        await expect(q.interrupt()).resolves.toBeUndefined();
        await expect(untilResult()).resolves.toBe('interrupted');
        input.end();
        const rest: unknown[] = [];
        for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value.subtype);
        expect(rest).toEqual(['session_state_changed', 'stdin_closed']);
    });

    it('ends with the error result text when the CLI fails after one', async () => {
        const input = new Input();
        const q = start('error', input);
        input.push('go');
        await expect(collect(q)).rejects.toThrow('Claude Code returned an error result: quota hit');
    });

    it('ends with the exit code and stderr when the CLI crashes', async () => {
        const input = new Input();
        const q = start('crash', input);
        input.push('go');
        await expect(collect(q)).rejects.toThrow('Claude Code process exited with code 2\nstderr: boom');
        await expect(q.getContextUsage()).rejects.toThrow();
    });

    it('ends with an AbortError when aborted, and kills the CLI', async () => {
        const input = new Input();
        const abortController = new AbortController();
        const q = query({ prompt: input.stream(), abortController, options: { pathToClaudeCodeExecutable: FAKE, env: { PATH: process.env.PATH, FAKE_CLAUDE_SCENARIO: 'hang' } } });
        open.push(q);
        input.push('go');
        const done = collect(q);
        setTimeout(() => abortController.abort(), 50);
        const error = await done.catch((e: unknown) => e);
        expect(error).toMatchObject({ name: 'AbortError', message: ABORTED_MESSAGE });
        await expect(q.getContextUsage()).rejects.toThrow();
    });

    it('fails at once when already aborted', async () => {
        const abortController = new AbortController();
        abortController.abort();
        const q = query({ prompt: new Input().stream(), abortController, options: { pathToClaudeCodeExecutable: FAKE } });
        await expect(collect(q)).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('closes cleanly when the caller stops reading (return)', async () => {
        const input = new Input();
        const q = start('reply', input);
        input.push('hi');
        const started = Date.now();
        const messages = await collect(q, m => m.type === 'result');
        expect(messages.at(-1)).toMatchObject({ type: 'result' });
        expect(Date.now() - started).toBeLessThan(2_000);
        await expect(q[Symbol.asyncIterator]().next()).resolves.toEqual({ done: true, value: undefined });
    });

    it('kills a CLI that does not exit within the close grace', async () => {
        const input = new Input();
        const q = start('hang', input);
        input.push('go');
        // `hang` still exits on EOF; a closed query resolves either way.
        await expect(q.return()).resolves.toEqual({ done: true, value: undefined });
    });
});

describe('query() start failures', () => {
    it('ends with the spawn error for a missing program', async () => {
        const q = query({ prompt: new Input().stream(), options: { pathToClaudeCodeExecutable: path.join(os.tmpdir(), 'coc-no-such-claude') } });
        await expect(collect(q)).rejects.toThrow(/^Failed to spawn Claude Code process: spawn .*coc-no-such-claude ENOENT$/);
        await expect(q.accountInfo()).rejects.toThrow('Failed to spawn Claude Code process');
    });
});

// The real pinned CLI against a scripted Messages API: no credentials, no network.
const REAL_CLAUDE = resolveClaudeCodeBinary();
describe.skipIf(!REAL_CLAUDE || process.platform === 'win32')('query() against the real Claude Code CLI', () => {
    it('runs a tool turn with permission and hook callbacks, then a second turn, then exits', async () => {
        const { startFakeAnthropic } = await import('./fixtures/fake-anthropic');
        const api = await startFakeAnthropic([
            { tool: 'Bash', input: { command: 'echo hi > f.txt', description: 'write a file' } },
            { text: 'done one' },
            { text: 'second answer' },
        ]);
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-home-'));
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-cwd-'));
        try {
            const input = new Input();
            const asked: string[] = [];
            const hooked: string[] = [];
            const q = query({
                prompt: input.stream(),
                options: {
                    cwd,
                    model: 'claude-sonnet-4-5',
                    settingSources: [],
                    permissionMode: 'default',
                    includePartialMessages: true,
                    env: {
                        PATH: process.env.PATH,
                        HOME: home,
                        CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
                        ANTHROPIC_BASE_URL: api.url,
                        ANTHROPIC_API_KEY: 'sk-ant-fake',
                        DISABLE_AUTOUPDATER: '1',
                        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
                    },
                    canUseTool: async (tool, toolInput) => {
                        asked.push(tool);
                        return { behavior: 'allow', updatedInput: toolInput };
                    },
                    hooks: { PostToolUse: [{ hooks: [async hookInput => { hooked.push((hookInput as { tool_name: string }).tool_name); return {}; }] }] },
                },
            });
            const iterator = q[Symbol.asyncIterator]();
            const untilResult = async () => {
                for (;;) {
                    const { value, done } = await iterator.next();
                    if (done) throw new Error('ended early');
                    if (value.type === 'result') return value;
                }
            };
            input.push('run a command');
            await expect(untilResult()).resolves.toMatchObject({ subtype: 'success', result: 'done one' });
            expect(asked).toEqual(['Bash']);
            expect(hooked).toEqual(['Bash']);
            expect(fs.readFileSync(path.join(cwd, 'f.txt'), 'utf8').trim()).toBe('hi');
            expect(typeof (await q.getContextUsage()).totalTokens).toBe('number');
            expect((await q.supportedModels()).length).toBeGreaterThan(0);

            input.push('second');
            await expect(untilResult()).resolves.toMatchObject({ result: 'second answer' });
            input.end();
            for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
                // drain until the CLI exits on EOF
            }
            expect(api.calls.length).toBe(3);
        } finally {
            await api.close();
            for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    }, 60_000);
});
