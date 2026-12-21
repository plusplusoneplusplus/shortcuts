import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCliClosedError, ClaudeCliConnection, ClaudeCliRequestError, type ClaudeCliMessage } from '../src/claude-cli';
import { startFakeAnthropic, type FakeAnthropic } from './fixtures/claude/fake-anthropic';

const FAKE_CLI = path.join(__dirname, '../rust/core/tests/fixtures/claude/fake-cli.cjs');
const STREAM_JSON_ARGS = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];

function start(): ClaudeCliConnection {
    return new ClaudeCliConnection({ command: process.execPath, args: [FAKE_CLI] });
}

function nextMessage(cli: ClaudeCliConnection, type: string): Promise<ClaudeCliMessage> {
    return new Promise(resolve => {
        let done = false;
        cli.onMessage(message => {
            if (!done && message.type === type) {
                done = true;
                resolve(message);
            }
        });
    });
}

describe('ClaudeCliConnection (scripted CLI)', () => {
    it('starts the CLI in stream-json mode and round-trips control requests', async () => {
        const cli = new ClaudeCliConnection({ command: process.execPath, args: [FAKE_CLI, '--model=x'] });
        try {
            expect(cli.pid).toBeGreaterThan(0);
            await expect(cli.request('initialize', { hooks: { PostToolUse: [] } })).resolves.toEqual({
                argv: ['--model=x', ...STREAM_JSON_ARGS],
                hooks: { PostToolUse: [] },
            });
            await expect(cli.request('echo', { a: [1.5, 'ünï'], z: null })).resolves.toEqual({ a: [1.5, 'ünï'], z: null });
            await expect(cli.request('echo')).resolves.toEqual({});
            await expect(cli.request('legacy')).resolves.toEqual({ old: true });
        } finally {
            cli.dispose();
        }
    });

    it('rejects with the error the CLI answers', async () => {
        const cli = start();
        try {
            const error = await cli.request('fail').catch((e: unknown) => e);
            expect(error).toBeInstanceOf(ClaudeCliRequestError);
            expect(error).toMatchObject({ message: 'nope' });
            await expect(cli.request('fail_bare')).rejects.toMatchObject({ message: 'Unknown Claude Code error' });
            await expect(cli.request('missing')).rejects.toMatchObject({ message: 'Unsupported control request subtype: missing' });
        } finally {
            cli.dispose();
        }
    });

    it('sends user messages and delivers what the CLI writes, in order', async () => {
        const cli = start();
        try {
            const seen: string[] = [];
            cli.onMessage(message => seen.push(message.type));
            const result = nextMessage(cli, 'result');
            cli.send({ type: 'user', message: { role: 'user', content: 'hi' }, parent_tool_use_id: null, session_id: '' });
            await expect(result).resolves.toMatchObject({ subtype: 'success', result: 'héllo' });
            expect(seen).toEqual(['assistant', 'result']);
        } finally {
            cli.dispose();
        }
    });

    it('answers CLI control requests through handlers', async () => {
        const cli = start();
        try {
            // No handler: the CLI gets an error.
            await expect(cli.request('ask')).resolves.toEqual({ error: 'Unsupported control request subtype: can_use_tool' });
            cli.onRequest('can_use_tool', async (params, signal) => {
                expect(signal.aborted).toBe(false);
                return { behavior: 'allow', updatedInput: params.input };
            });
            await expect(cli.request('ask')).resolves.toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
            cli.onRequest('can_use_tool', () => {
                throw new Error('no user');
            });
            await expect(cli.request('ask')).resolves.toEqual({ error: 'no user' });
        } finally {
            cli.dispose();
        }
    });

    it('fails waiting requests and runs close handlers when the CLI exits', async () => {
        const cli = start();
        const closed = new Promise<string>(resolve => cli.onClose(resolve));
        const error = await cli.request('exit').catch((e: unknown) => e);
        const reason = 'Claude Code process exited with code 3\nstderr: bye';
        expect(error).toBeInstanceOf(ClaudeCliClosedError);
        expect(error).toMatchObject({ message: reason });
        await expect(closed).resolves.toBe(reason);
        expect(cli.closedReason).toBe(reason);
        await expect(cli.request('echo')).rejects.toBeInstanceOf(ClaudeCliClosedError);
        // Sending after close is a no-op, and a late handler still hears why.
        cli.send({ type: 'user' });
        await expect(new Promise(resolve => cli.onClose(resolve))).resolves.toBe(reason);
    });

    it('lets the CLI exit on its own after its input ends', async () => {
        const cli = start();
        await cli.request('echo');
        const closed = new Promise<string>(resolve => cli.onClose(resolve));
        cli.endInput();
        await expect(closed).resolves.toBe('Claude Code process exited with code 0');
    });

    it('fails waiting requests on dispose', async () => {
        const cli = start();
        const waiting = cli.request('ask');
        cli.dispose();
        await expect(waiting).rejects.toMatchObject({ name: 'ClaudeCliClosedError', message: 'Claude Code process closed' });
        cli.dispose();
    });

    it('throws when the program cannot start', () => {
        expect(() => new ClaudeCliConnection({ command: 'coc-no-such-claude', args: [] })).toThrow(
            'Failed to spawn Claude Code process: spawn coc-no-such-claude ENOENT',
        );
    });
});

/** The pinned Claude Code binary the Agent SDK installs for this platform, if any. */
function claudeBinary(): string | undefined {
    const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const suffixes = process.platform === 'linux' ? ['', '-musl'] : [''];
    for (const suffix of suffixes) {
        try {
            const pkg = require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`);
            const binary = path.join(path.dirname(pkg), name);
            if (fs.existsSync(binary)) return binary;
        } catch {
            // not installed for this platform
        }
    }
    return undefined;
}

const CLAUDE = claudeBinary();

// The real CLI against a scripted Messages API: no credentials, no network.
// Windows is left out until it has been run there.
describe.skipIf(!CLAUDE || process.platform === 'win32')('ClaudeCliConnection (real Claude Code CLI)', () => {
    let api: FakeAnthropic;
    let home: string;
    let cwd: string;

    beforeAll(async () => {
        api = await startFakeAnthropic([
            { tool: 'Bash', input: { command: 'echo hi > f.txt', description: 'write a file' } },
            { text: 'done one' },
            { text: 'second answer' },
        ]);
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-home-'));
        cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-cwd-'));
    });

    afterAll(async () => {
        await api?.close();
        for (const dir of [home, cwd]) if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    it('runs tool turns with permission and hook callbacks, then exits on EOF', async () => {
        const cli = new ClaudeCliConnection({
            command: CLAUDE!,
            args: ['--model=claude-sonnet-4-5', '--permission-prompt-tool=stdio', '--setting-sources=', '--permission-mode=default'],
            cwd,
            env: {
                PATH: process.env.PATH ?? '',
                HOME: home,
                CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
                ANTHROPIC_BASE_URL: api.url,
                ANTHROPIC_API_KEY: 'sk-ant-fake',
                DISABLE_AUTOUPDATER: '1',
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            },
        });
        const closed = new Promise<string>(resolve => cli.onClose(resolve));
        try {
            const asked: unknown[] = [];
            const hooks: unknown[] = [];
            cli.onRequest('can_use_tool', params => {
                asked.push(params.tool_name);
                return { behavior: 'allow', updatedInput: params.input };
            });
            cli.onRequest('hook_callback', params => {
                hooks.push([params.callback_id, (params.input as { hook_event_name?: string }).hook_event_name]);
                return {};
            });
            const init = await cli.request<{ models?: unknown[] }>('initialize', {
                hooks: { PostToolUse: [{ hookCallbackIds: ['hook_0'] }] },
            });
            expect(Array.isArray(init.models)).toBe(true);

            const first = nextMessage(cli, 'result');
            cli.send({ type: 'user', message: { role: 'user', content: 'run a command' }, parent_tool_use_id: null, session_id: '' });
            await expect(first).resolves.toMatchObject({ subtype: 'success', result: 'done one' });
            expect(asked).toEqual(['Bash']);
            expect(hooks).toEqual([['hook_0', 'PostToolUse']]);
            expect(fs.readFileSync(path.join(cwd, 'f.txt'), 'utf8').trim()).toBe('hi');

            const usage = await cli.request<{ totalTokens?: number }>('get_context_usage');
            expect(typeof usage.totalTokens).toBe('number');

            const second = nextMessage(cli, 'result');
            cli.send({ type: 'user', message: { role: 'user', content: 'second' }, parent_tool_use_id: null, session_id: '' });
            await expect(second).resolves.toMatchObject({ subtype: 'success', result: 'second answer' });
            expect(api.calls.map(call => call.model)).toEqual(['claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-sonnet-4-5']);

            cli.endInput();
            await expect(closed).resolves.toBe('Claude Code process exited with code 0');
        } finally {
            cli.dispose();
        }
    }, 60_000);
});
