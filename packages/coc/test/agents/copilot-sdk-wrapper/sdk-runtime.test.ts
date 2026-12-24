/**
 * CoC's Copilot client against the real pinned Copilot runtime (no account:
 * `--no-auto-login` and a BYOK provider pointing at a scripted local
 * OpenAI-compatible model). Covers a whole turn with a permission-gated tool
 * (approve, reject, handler failure), resume, model switch, abort, a model
 * error, an unknown session and shutdown.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSdkClient, findCopilotSdkRuntimePath } from '../../../src/agents/sdk-client-factory';
import type { CopilotCliClient, CopilotCliSession, CopilotSessionConfig } from '../../../src/agents/copilot-cli/client';
import type { PermissionRequestResult, SessionEvent } from '../../../src/agents/copilot-cli/types';

vi.mock('../../../src/agents/trusted-folder', () => ({ ensureFolderTrusted: vi.fn() }));

/** One scripted model reply. */
type Reply =
    | { text: string }
    | { tool: string; args: Record<string, unknown> }
    | { status: number }
    | { hang: true };

interface ModelCall { model: string; messages: any[]; tools: string[] }

/** A local OpenAI-compatible `/chat/completions` that answers from a script. */
class ScriptedModel {
    readonly calls: ModelCall[] = [];
    private readonly replies: Reply[] = [];
    private readonly hanging: ServerResponse[] = [];
    private server!: Server;
    url = '';

    async start(): Promise<void> {
        this.server = createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                const request = JSON.parse(body || '{}');
                this.calls.push({
                    model: request.model,
                    messages: request.messages ?? [],
                    tools: (request.tools ?? []).map((t: any) => t.function?.name),
                });
                this.answer(this.replies.shift() ?? { text: 'ok' }, res);
            });
        });
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
        this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}/v1`;
    }

    /** Replace the queued replies (unused ones from an earlier test are dropped). */
    script(...replies: Reply[]): void {
        this.replies.splice(0, this.replies.length, ...replies);
    }

    /** The shell tool this platform's runtime offers. */
    shellTool(): string {
        const tools = this.calls.at(-1)?.tools ?? [];
        return tools.includes('bash') ? 'bash' : 'powershell';
    }

    async close(): Promise<void> {
        for (const res of this.hanging) res.destroy();
        this.server.closeAllConnections();
        await new Promise(resolve => this.server.close(resolve));
    }

    private answer(reply: Reply, res: ServerResponse): void {
        if ('hang' in reply) {
            this.hanging.push(res);
            return;
        }
        if ('status' in reply) {
            res.writeHead(reply.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'scripted failure' } }));
            return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({
            id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture-model',
            choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
        if ('text' in reply) {
            res.write(chunk({ role: 'assistant', content: reply.text }, null));
            res.write(chunk({}, 'stop'));
        } else {
            res.write(chunk({
                role: 'assistant',
                tool_calls: [{ index: 0, id: `call_${this.calls.length}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }],
            }, null));
            res.write(chunk({}, 'tool_calls'));
        }
        res.end('data: [DONE]\n\n');
    }
}

// Writes a file, so the runtime asks for permission (a read-only `echo` alone runs unasked).
const SHELL_ARGS = { command: 'echo coc-fixture-output > fixture-out.txt && cat fixture-out.txt', description: 'Write a fixture file' };

let root: string;
const model = new ScriptedModel();
const clients: CopilotCliClient[] = [];

beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'coc-cli-runtime-'));
    await model.start();
});

afterAll(async () => {
    await Promise.all(clients.map(client => client.stop()));
    await model.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function startClient(): Promise<CopilotCliClient> {
    const client = createSdkClient({
        useLoggedInUser: false,
        workingDirectory: root,
        env: { COPILOT_HOME: path.join(root, 'home') },
    });
    clients.push(client);
    await client.start();
    return client;
}

function config(overrides: Partial<CopilotSessionConfig> = {}): CopilotSessionConfig {
    return {
        model: 'fixture-model',
        provider: { type: 'openai', baseUrl: model.url, apiKey: 'unused-key' },
        workingDirectory: root,
        streaming: true,
        onPermissionRequest: () => ({ kind: 'approve-once' }),
        ...overrides,
    };
}

/** Send a prompt and collect events until `session.idle`. */
async function turn(session: CopilotCliSession, prompt: string, timeoutMs = 20_000): Promise<SessionEvent[]> {
    const events: SessionEvent[] = [];
    const idle = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no session.idle after ${timeoutMs} ms: ${events.map(e => e.type).join(', ')}`)), timeoutMs);
        const off = session.on(event => {
            events.push(event);
            if (event.type === 'session.idle') {
                clearTimeout(timer);
                off();
                resolve();
            }
        });
    });
    await session.send({ prompt });
    await idle;
    return events;
}

const replies = (events: SessionEvent[]) => events
    .filter(e => e.type === 'assistant.message' && e.data.content)
    .map(e => e.data.content);
const toolResults = (events: SessionEvent[]) => events
    .filter(e => e.type === 'tool.execution_complete')
    .map(e => ({ success: e.data.success, text: JSON.stringify(e.data.result ?? e.data.error ?? '') }));

describe('CoC Copilot client on the real runtime', () => {
    it('uses the pinned runtime package', () => {
        expect(findCopilotSdkRuntimePath()).toBeDefined();
    });

    it('runs a tool after an approved permission prompt and resumes the session on a new process', async () => {
        const client = await startClient();
        const asked: unknown[] = [];
        const session = await client.createSession(config({
            onPermissionRequest: (request) => { asked.push(request); return { kind: 'approve-once' }; },
        }));
        // First call learns the platform's shell tool name from the tool list.
        model.script({ text: 'warm-up' });
        expect(replies(await turn(session, 'warm up'))).toEqual(['warm-up']);

        model.script({ tool: model.shellTool(), args: SHELL_ARGS }, { text: 'tool ran' });
        const events = await turn(session, 'run the fixture command');
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ kind: 'shell' });
        const results = toolResults(events);
        expect(results).toHaveLength(1);
        expect(results[0].success).toBe(true);
        expect(results[0].text).toContain('coc-fixture-output');
        expect(replies(events)).toEqual(['tool ran']);
        // The model saw the tool output on its second call.
        expect(JSON.stringify(model.calls.at(-1)!.messages)).toContain('coc-fixture-output');

        const sessionId = session.sessionId;
        await session.disconnect();
        expect(await client.stop()).toEqual([]);

        const next = await startClient();
        const resumed = await next.resumeSession(sessionId, config());
        expect(resumed.sessionId).toBe(sessionId);
        model.script({ text: 'resumed' });
        expect(replies(await turn(resumed, 'are you still there?'))).toEqual(['resumed']);
        // The resumed history reached the model.
        expect(JSON.stringify(model.calls.at(-1)!.messages)).toContain('run the fixture command');
    }, 60_000);

    // A rejection ends the turn; an unavailable user (the handler threw) lets
    // the model carry on without the tool.
    it.each<[string, () => PermissionRequestResult, string[]]>([
        ['a rejected prompt', () => ({ kind: 'reject' }), []],
        ['a failing permission handler', () => { throw new Error('handler exploded'); }, ['not allowed']],
    ])('does not run the tool after %s', async (_label, handler, expectedReplies) => {
        const client = await startClient();
        const onPermissionRequest = vi.fn(handler);
        const session = await client.createSession(config({ onPermissionRequest }));
        model.script({ tool: model.shellTool(), args: SHELL_ARGS }, { text: 'not allowed' });
        const events = await turn(session, 'run the fixture command');
        expect(onPermissionRequest).toHaveBeenCalledTimes(1);
        const results = toolResults(events);
        expect(results).toHaveLength(1);
        expect(results[0].success).toBe(false);
        expect(results[0].text).not.toContain('coc-fixture-output');
        expect(replies(events)).toEqual(expectedReplies);
    }, 60_000);

    it('switches the model for the next request', async () => {
        const client = await startClient();
        const session = await client.createSession(config());
        await session.setModel('fixture-model-two');
        model.script({ text: 'switched' });
        expect(replies(await turn(session, 'hello'))).toEqual(['switched']);
        expect(model.calls.at(-1)!.model).toBe('fixture-model-two');
    }, 60_000);

    it('reports a model failure as session.error and still goes idle', async () => {
        const client = await startClient();
        const session = await client.createSession(config());
        model.script({ status: 404 });
        const events = await turn(session, 'fail please');
        const error = events.find(e => e.type === 'session.error');
        expect(error?.data.message).toMatch(/404/);
        expect(replies(events)).toEqual([]);
    }, 60_000);

    it('aborts a turn whose model never answers', async () => {
        const client = await startClient();
        const session = await client.createSession(config());
        model.script({ hang: true });
        const callsBefore = model.calls.length;
        // The runtime now and then sends `session.idle` just before `abort`.
        const aborted = new Promise(resolve => session.on('abort', resolve));
        const done = turn(session, 'take forever');
        await vi.waitFor(() => expect(model.calls.length).toBe(callsBefore + 1), { timeout: 15_000 });
        await session.abort();
        await done;
        await aborted;
    }, 60_000);

    it('rejects resuming a session that does not exist', async () => {
        const client = await startClient();
        await expect(client.resumeSession('00000000-0000-4000-8000-000000000000', config())).rejects.toThrow();
    }, 60_000);

    it('stops cleanly twice and starts a fresh process on the next request', async () => {
        const client = await startClient();
        expect(await client.stop()).toEqual([]);
        expect(await client.stop()).toEqual([]);
        await expect(client.request('ping', {})).resolves.toMatchObject({ message: 'pong' });
    }, 60_000);

    it('refuses a missing working directory without spawning, and a late abort after stop spawns nothing', async () => {
        const missing = path.join(root, 'deleted-folder');
        const gone = createSdkClient({ useLoggedInUser: false, workingDirectory: missing, env: { COPILOT_HOME: path.join(root, 'home') } });
        await expect(gone.createSession(config({ workingDirectory: missing }))).rejects.toThrow(`Working directory ${missing} does not exist or is not a directory`);

        const client = await startClient();
        const session = await client.createSession(config());
        await client.stop();
        await expect(session.abort()).rejects.toThrow('is disconnected');
        expect((client as unknown as { connection?: unknown }).connection).toBeUndefined();
    }, 60_000);

    it('fails to start with a clear error when the CLI cannot be spawned', async () => {
        const { CopilotCliClient } = await import('../../../src/agents/copilot-cli/client');
        const client = new CopilotCliClient({ command: path.join(root, 'missing-copilot'), cwd: root });
        await expect(client.start()).rejects.toThrow(/Failed to start CLI server/);
        expect(await client.stop()).toEqual([]);
    }, 60_000);
});
