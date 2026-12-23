/**
 * CodexAppServerClient (Rust client) against the fake `codex app-server` in
 * rust/core/tests/fixtures/codex_client:
 * exec-style event translation, steering through `turn/steer`, interrupt,
 * process reuse across turns, config-driven restarts and idle close.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexAppServerClient, nativeCodexClientStatus, type CodexAppServerEvent } from '../src/codex-client';

const FAKE = path.resolve(__dirname, '../rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

let logFile: string;
let client: CodexAppServerClient | undefined;

function makeClient(options: { idleClose?: boolean } = {}) {
    client = new CodexAppServerClient(() => ({
        command: process.execPath,
        prefixArgs: [FAKE],
        env: { ...process.env, FAKE_CODEX_LOG: logFile },
    }), undefined, options);
    return client;
}

function logLines(): string[] {
    return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
}

async function collect(events: AsyncGenerator<CodexAppServerEvent>, onEvent?: (event: CodexAppServerEvent) => void | Promise<void>) {
    const out: CodexAppServerEvent[] = [];
    for await (const event of events) {
        out.push(event);
        await onEvent?.(event);
    }
    return out;
}

beforeEach(() => {
    logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-')), 'log.txt');
});

afterEach(() => {
    client?.close();
    client = undefined;
});

describe('CodexAppServerClient', () => {
    it('reports the capability as loaded', () => {
        expect(nativeCodexClientStatus().loaded).toBe(true);
    });

    it('starts a thread and translates a turn into exec-style events', async () => {
        const thread = makeClient().startThread({ workingDirectory: os.tmpdir() });
        const { events } = await thread.runStreamed('hello files');
        const out = await collect(events);

        expect(out[0]).toEqual({ type: 'thread.started', thread_id: 'thread-1' });
        expect(thread.id).toBe('thread-1');
        const fileChange = out.find(e => e.type === 'item.completed' && e.item.type === 'fileChange') as any;
        // App-server `kind: { type }` is flattened to the SDK's string kind.
        expect(fileChange.item.changes).toEqual([{ path: 'a.txt', kind: 'add', diff: '+a' }]);
        const plan = out.find(e => e.type === 'item.updated') as any;
        expect(plan.item).toEqual({ id: expect.stringMatching(/^plan-/), type: 'todo_list', items: [
            { text: 'write a.txt', completed: true }, { text: 'test', completed: false },
        ] });
        const message = out.find(e => e.type === 'item.completed' && e.item.type === 'agentMessage') as any;
        expect(message.item.text).toBe('echo: hello files');
        expect(out[out.length - 1]).toEqual({ type: 'turn.completed', usage: {
            input_tokens: 10, cached_input_tokens: 2, output_tokens: 5, reasoning_output_tokens: 1,
        } });
    });

    it('reuses one process across turns and resumes a known thread once', async () => {
        const c = makeClient();
        await collect((await c.startThread().runStreamed('one')).events);
        await collect((await c.resumeThread('thread-1').runStreamed('two')).events);
        await collect((await c.resumeThread('thread-9').runStreamed('three')).events);
        const lines = logLines();
        expect(lines.filter(l => l === 'spawn')).toHaveLength(1);
        // thread-1 was started on this process, so only the unknown thread resumes.
        expect(lines.filter(l => l.startsWith('thread/resume'))).toHaveLength(1);
    });

    it('steers the running turn, and refuses when no turn is live', async () => {
        const c = makeClient();
        expect(await c.steer('thread-1', 'early')).toBe(false);
        const thread = c.startThread();
        const { events } = await thread.runStreamed('please wait');
        let steered: boolean | undefined;
        const out = await collect(events, async (event) => {
            if (event.type === 'item.completed' && event.item.type === 'userMessage' && steered === undefined) {
                expect(c.hasActiveTurn('thread-1')).toBe(true);
                steered = await c.steer('thread-1', 'also do X');
            }
        });
        expect(steered).toBe(true);
        const texts = out.filter(e => e.type === 'item.completed' && e.item.type === 'agentMessage').map(e => (e as any).item.text);
        expect(texts).toEqual(['steered: also do X']);
        expect(c.hasActiveTurn('thread-1')).toBe(false);
        expect(await c.steer('thread-1', 'late')).toBe(false);
    });

    it('interrupts the turn on abort and throws Request aborted', async () => {
        const c = makeClient();
        const controller = new AbortController();
        const { events } = await c.startThread().runStreamed('please wait', { signal: controller.signal });
        await expect(collect(events, (event) => {
            if (event.type === 'item.completed') controller.abort();
        })).rejects.toThrow('Request aborted');
        expect(logLines()).toContain('turn/interrupt');
        // The process survives an interrupted turn and runs the next one.
        const out = await collect((await c.resumeThread('thread-1').runStreamed('next')).events);
        expect(out[out.length - 1].type).toBe('turn.completed');
    });

    it('forwards agentMessage deltas as agent_message.delta events', async () => {
        const thread = makeClient().startThread({ workingDirectory: os.tmpdir() });
        const { events } = await thread.runStreamed('stream');
        const seen = (await collect(events)).filter(e => e.type === 'agent_message.delta');
        expect(seen).toEqual([
            { type: 'agent_message.delta', item_id: expect.any(String), delta: 'Hel' },
            { type: 'agent_message.delta', item_id: expect.any(String), delta: 'lo' },
            { type: 'agent_message.delta', item_id: expect.any(String), delta: 'World' },
        ]);
    });

    it('reports a failed turn as turn.failed', async () => {
        const out = await collect((await makeClient().startThread().runStreamed('fail please')).events);
        expect(out[out.length - 1]).toEqual({ type: 'turn.failed', error: { message: 'model refused' } });
    });

    it('passes thread config on load and restarts the process when it changes', async () => {
        const c = makeClient();
        c.setThreadConfig({ mcp_servers: { coc: { url: 'http://127.0.0.1:1/mcp' } } });
        await collect((await c.startThread().runStreamed('one')).events);
        // Same config: same process.
        c.setThreadConfig({ mcp_servers: { coc: { url: 'http://127.0.0.1:1/mcp' } } });
        await collect((await c.resumeThread('thread-1').runStreamed('two')).events);
        expect(logLines().filter(l => l === 'spawn')).toHaveLength(1);
        // New config: fresh process, thread resumed with it.
        c.setThreadConfig({ mcp_servers: { coc: { url: 'http://127.0.0.1:2/mcp' } } });
        await collect((await c.resumeThread('thread-1').runStreamed('three')).events);
        const lines = logLines();
        expect(lines.filter(l => l === 'spawn')).toHaveLength(2);
        expect(lines).toContain('thread/start config');
        expect(lines).toContain('thread/resume config');
    });

    it('with idleClose, stops the process after each turn', async () => {
        const c = makeClient({ idleClose: true });
        await collect((await c.startThread().runStreamed('one')).events);
        await collect((await c.resumeThread('thread-1').runStreamed('two')).events);
        const lines = logLines();
        expect(lines.filter(l => l === 'spawn')).toHaveLength(2);
        expect(lines.filter(l => l.startsWith('thread/resume'))).toHaveLength(1);
    });

    it('fails the turn when the process exits', async () => {
        const c = new CodexAppServerClient(() => ({ command: process.execPath, prefixArgs: ['-e', 'process.exit(3)'] }));
        client = c;
        await expect(c.startThread().runStreamed('hi').then(({ events }) => collect(events))).rejects.toThrow(/exited/);
    });

    it('fails the turn with the spawn error code when codex is missing', async () => {
        const c = new CodexAppServerClient(() => ({ command: 'coc-no-such-codex-binary', prefixArgs: [] }));
        client = c;
        const error = await c.startThread().runStreamed('hi').then(({ events }) => collect(events)).then(() => undefined, e => e as Error & { code?: string });
        expect(error?.message).toMatch(/coc-no-such-codex-binary/);
        await expect(c.connect()).rejects.toThrow(/coc-no-such-codex-binary/);
    });

    it('throws Request aborted for a signal aborted before the turn', async () => {
        const controller = new AbortController();
        controller.abort();
        const { events } = await makeClient().startThread().runStreamed('hi', { signal: controller.signal });
        await expect(events.next()).rejects.toThrow('Request aborted');
        expect(logLines()).toEqual([]);
    });

    it('interrupts a turn the consumer stops reading', async () => {
        const c = makeClient();
        const { events } = await c.startThread().runStreamed('please wait');
        for await (const event of events) {
            if (event.type === 'item.completed') break;
        }
        await vi.waitFor(() => expect(logLines()).toContain('turn/interrupt'));
        await vi.waitFor(() => expect(c.hasActiveTurn('thread-1')).toBe(false));
    });

    it('fails running turns on close and refuses later ones', async () => {
        const c = makeClient();
        const { events } = await c.startThread().runStreamed('please wait');
        await expect(collect(events, (event) => {
            if (event.type === 'item.completed') c.close();
        })).rejects.toThrow('Codex app-server closed');
        await expect(collect((await c.startThread().runStreamed('late')).events)).rejects.toThrow('Codex app-server client is closed');
        expect(await c.steer('thread-1', 'x')).toBe(false);
    });
    describe('command approvals of an untrusted thread', () => {
        const agentText = (events: CodexAppServerEvent[]) =>
            (events.find(e => e.type === 'item.completed' && e.item.type === 'agentMessage') as any).item.text;

        it('holds the command until the handler answers, then runs it', async () => {
            const thread = makeClient().startThread({ workingDirectory: os.tmpdir(), approvalPolicy: 'untrusted' });
            let release!: (allow: boolean) => void;
            const seen = vi.fn();
            const { events } = await thread.runStreamed('approve it', {
                onCommandApproval: request => { seen(request); return new Promise<boolean>(r => { release = r; }); },
            });
            const done = collect(events);
            await vi.waitFor(() => expect(seen).toHaveBeenCalledOnce());
            expect(seen).toHaveBeenCalledWith({ command: "/bin/bash -lc 'dd if=/dev/zero of=/dev/null count=1'", cwd: '/tmp' });
            await new Promise(r => setTimeout(r, 100));
            expect(logLines().some(l => l.startsWith('answer'))).toBe(false);
            release(true);
            expect(agentText(await done)).toBe('decision:accept');
        });

        it('declines when the handler denies, throws or is missing', async () => {
            for (const onCommandApproval of [() => false, () => { throw new Error('boom'); }, undefined]) {
                const thread = makeClient().startThread({ workingDirectory: os.tmpdir(), approvalPolicy: 'untrusted' });
                const { events } = await thread.runStreamed('approve it', { onCommandApproval });
                expect(agentText(await collect(events))).toBe('decision:decline');
                client?.close();
            }
        });

        it('accepts file changes without asking the handler', async () => {
            const thread = makeClient().startThread({ workingDirectory: os.tmpdir(), approvalPolicy: 'untrusted' });
            const onCommandApproval = vi.fn(() => false);
            const { events } = await thread.runStreamed('approve patch', { onCommandApproval });
            expect(agentText(await collect(events))).toBe('decision:accept');
            expect(onCommandApproval).not.toHaveBeenCalled();
        });
    });
});
