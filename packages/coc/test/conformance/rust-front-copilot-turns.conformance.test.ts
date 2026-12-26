/**
 * A Copilot chat turn must look the same to the executor whoever runs it:
 * the Node server (default), or coc-server with
 * COC_TURN_OWNER_COPILOT=server, which runs the CLI and the whole turn. The same scripted turns (coc-native's fake
 * Copilot CLI, `rust/core/tests/fixtures/copilot/fake-cli.cjs`) run through
 * two `CopilotSDKService`s, one with each owner, and every callback (session
 * ids, streamed text, tool events, usage, permission and ask_user requests)
 * and the result must match, and so must every message the CLI received.
 * coc-server runs with a stand-in Node child that hands this test process its
 * internal channel. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { CopilotSDKService } from '../../src/agents/copilot-sdk-service';
import { CopilotCliClient } from '../../src/agents/copilot-cli/client';
import type { SendMessageOptions } from '../../src/agents/types';
import { defaultsInNode } from '../helpers/rust-switches';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** A service whose CLI runs here (`node`) or in coc-server (`server`), on the fake CLI. */
function service(owner: 'node' | 'server', log: string): CopilotSDKService {
    const svc = new CopilotSDKService();
    const internals = svc as unknown as {
        availabilityCache: unknown;
        createClient: (cwd?: string, env?: Record<string, string>) => Promise<CopilotCliClient>;
    };
    internals.availabilityCache = { available: true, sdkPath: FAKE };
    internals.createClient = async (cwd, env) => new CopilotCliClient({
        command: process.execPath,
        args: [FAKE],
        cwd,
        env: { ...process.env as Record<string, string>, ...env, FAKE_COPILOT_LOG: log },
        turnOwner: owner,
    });
    return svc;
}

function normalize<T>(value: T): T {
    const text = JSON.stringify(value)
        .replace(UUID, '<id>')
        .replace(/"(startTime|endTime|timestamp|capturedAt)":"[^"]+"/g, '"$1":"<t>"')
        .replace(/:todos:(\d+):\d+/g, ':todos:$1:<t>')
        .replace(/"(proactive-[a-z-]+)-\d+"/g, '"$1-<t>"')
        .replace(/"shell-\d+"/g, '"shell-<pid>"')
        .replace(/"pid":\d+/g, '"pid":"<pid>"');
    return JSON.parse(text) as T;
}

/** A turn's options; the function form can record its own callbacks. */
type TurnOptions = Partial<SendMessageOptions> | ((calls: unknown[]) => Partial<SendMessageOptions>);
type Recorded = { calls: unknown[]; result: { success: boolean; error?: string; response?: string } };

/** Everything a turn told its caller, with per-run ids and times named. */
async function record(svc: CopilotSDKService, options: TurnOptions, during?: (svc: CopilotSDKService, id: string) => void): Promise<Recorded> {
    const calls: unknown[] = [];
    const result = await svc.sendMessage({
        prompt: 'hello',
        onPermissionRequest: request => { calls.push(['permission', request]); return { kind: 'approve-once' }; },
        onStreamingChunk: chunk => { calls.push(['chunk', chunk]); },
        onToolEvent: event => { calls.push(['tool', event]); },
        onTokenUsage: usage => { calls.push(['usage', usage]); },
        onUserInputRequest: request => { calls.push(['ask', request]); return { answer: 'b', wasFreeform: false }; },
        onCompaction: event => { calls.push(['compaction', event]); },
        onBackgroundTasksChanged: tasks => { calls.push(['background', tasks]); },
        ...(typeof options === 'function' ? options(calls) : options),
        onSessionCreated: id => { calls.push(['session', id]); during?.(svc, id); },
    } as SendMessageOptions);
    return normalize({ calls, result }) as Recorded;
}

function logLines(file: string): string[] {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

describe.skipIf(why !== undefined)(`Copilot turns in coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: ChildProcess | undefined;
    let dir: string;
    let node: CopilotSDKService;
    let server: CopilotSDKService;
    let nodeLog: string;
    let serverLog: string;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-remote-')));
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, COC_SERVER_WITHOUT_NODE: '0', ...defaultsInNode(), COC_TURN_OWNER_COPILOT: 'server', COC_STORE_OWNER_AGENT_TOOLS: 'server', FRONT_INFO_FILE: info },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr?.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) throw new Error(`coc-server did not start: ${stderr}`);
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        expect(stderr).toContain('running Copilot CLI turns here (COC_TURN_OWNER_COPILOT=server)');
        configureInternalChannel(JSON.parse(fs.readFileSync(info, 'utf8')));
        nodeLog = path.join(dir, 'node.log');
        serverLog = path.join(dir, 'server.log');
        node = service('node', nodeLog);
        server = service('server', serverLog);
    }, 120_000);

    afterAll(async () => {
        node?.dispose();
        server?.dispose();
        configureInternalChannel(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Sign-ins to several servers run side by side, so their notices come in any order. */
    function withSortedSignIns(recorded: Recorded): Recorded {
        const calls = recorded.calls as Array<[string, { serverName?: string }]>;
        const signIns = calls.filter(([kind]) => kind === 'oauth')
            .sort(([, a], [, b]) => String(a.serverName).localeCompare(String(b.serverName)));
        return { ...recorded, calls: calls.map(call => (call[0] === 'oauth' ? signIns.shift() : call)) };
    }

    /** Run the same turn through both owners; the callbacks, results and CLI messages must match. */
    async function both(
        options: TurnOptions,
        during?: (svc: CopilotSDKService, id: string) => void,
        /** False when the runner sends some messages in the background: compare which ones went out only, and its sign-in notices without their order. */
        ordered = true,
    ): Promise<Recorded> {
        const from = [logLines(nodeLog).length, logLines(serverLog).length];
        const [here, there] = await Promise.all([record(node, options, during), record(server, options, during)]);
        if (ordered) expect(there).toEqual(here);
        else expect(withSortedSignIns(there)).toEqual(withSortedSignIns(here));
        const sent = [logLines(nodeLog).slice(from[0]), logLines(serverLog).slice(from[1])]
            .map(lines => lines.map(line => normalize(JSON.parse(line))));
        if (ordered) {
            expect(sent[1]).toEqual(sent[0]);
        } else {
            expect(sent[1]).toEqual(expect.arrayContaining(sent[0]));
            expect(sent[0]).toEqual(expect.arrayContaining(sent[1]));
        }
        expect(sent[1].length).toBeGreaterThan(0);
        return there;
    }

    /** The calls of one kind a turn made. */
    const of = (r: Recorded, kind: string): unknown[] => (r.calls as Array<[string, unknown]>).filter(call => call[0] === kind).map(call => call[1]);
    const servers = { fetcher: { type: 'http', url: 'https://fetcher.example/mcp' }, local: { command: 'x', args: [] } } as unknown as SendMessageOptions['mcpServers'];
    const cases: Array<[string, TurnOptions, (result: Recorded) => void]> = [
        ['a plain turn', { prompt: 'hello there', model: 'gpt-5' }, r => expect(r.result.response).toBe('echo: hello there')],
        ['a tool call', { prompt: 'use a tool' }, r => expect(r.result.response).toBe('listed: a b')],
        ['a failed turn', { prompt: 'please fail' }, r => expect(r.result.error).toContain('the model failed')],
        ['an approved permission prompt', { prompt: 'ask permission' }, r => expect(r.result.response).toBe('permission: approve-once')],
        ['a refused permission prompt', {
            prompt: 'ask permission', onPermissionRequest: () => ({ kind: 'reject' }),
        }, r => expect(r.result.response).toBe('permission: reject')],
        ['a read-only sandbox', {
            prompt: 'ask permission', workingDirectory: os.tmpdir(), readOnlyDirectories: [path.join(os.tmpdir(), 'read-only-root')],
        }, r => expect(r.result.success).toBe(true)],
        ['an ask_user question', { prompt: 'ask me' }, r => expect(r.result.response).toContain('answer: ')],
        ['a session the CLI cannot resume', { prompt: 'again', sessionId: 'missing' }, r => expect(r.result.success).toBe(true)],
        ['a strict resume that fails', { prompt: 'again', sessionId: 'missing', strictSessionResume: true }, r => expect(r.result.error).toContain('Session not found')],
        ['a resumed session', { prompt: 'again', sessionId: 'chat-7' }, r => expect(r.result.response).toBe('echo: again')],
        ['an unavailable default model', { prompt: 'hello', model: 'gone-model', modelIsDefault: true }, r => {
            expect(r.result).toMatchObject({ success: true, effectiveModel: 'auto' });
        }],
        ['a warm turn', { prompt: 'warm hello', keepWarm: true, warmKey: 'chat-1' }, r => expect(r.result.response).toBe('echo: warm hello')],
        ['an idle timeout', { prompt: 'please wait', idleTimeoutMs: 300 }, r => expect(r.result.error).toContain('idle-timed out')],
        ['a model with an effort, a mode and plugins', {
            prompt: 'hello', model: 'gpt-5', reasoningEffort: 'high', mode: 'plan', pluginDirectories: [], disabledSkills: ['x'],
            systemMessage: { mode: 'append', content: 'Be brief.' }, additionalDirectories: ['extra'], workingDirectory: os.tmpdir(),
        }, r => expect(r.result.success).toBe(true)],
        ['todos and a compaction', { prompt: 'todos and compaction' }, r => {
            expect(of(r, 'compaction')).toHaveLength(2);
            expect(of(r, 'tool')).toHaveLength(2);
        }],
        ['context usage during a turn', { prompt: 'use the context' }, r => {
            expect(of(r, 'usage')).toEqual([expect.objectContaining({ currentTokens: 20 })]);
        }],
        ['a tool that outlasts the idle limit', { prompt: 'use a slow tool', idleTimeoutMs: 300 }, r => {
            expect(r.result).toMatchObject({ success: true, toolCalls: [{ status: 'failed', error: 'make failed' }] });
        }],
        ['a tool result the caller watches', calls => ({
            prompt: 'use a tool', toolResultInterceptors: { bash: (args, result, id) => { calls.push(['result', { args, result, id }]); } },
        }), r => expect(of(r, 'result')).toEqual([{ args: {}, result: 'a\nb', id: 't-1' }])],
        ['a shell that outlives the turn', { prompt: 'leave a server running' }, r => {
            expect(of(r, 'background')).toMatchObject([{ backgroundWaitingForDrain: true }, { afterTurn: true, backgroundTotalActive: 1 }]);
        }],
        ['the tool inventory', calls => ({
            prompt: 'hello', onToolInventory: async inventory => { calls.push(['inventory', inventory]); },
        }), r => expect(of(r, 'inventory')).toHaveLength(1)],
        ['a tool inventory the caller refuses', { prompt: 'hello', onToolInventory: () => { throw new Error('no such tool'); } }, r => {
            expect(r.result).toMatchObject({ success: false, error: 'Copilot SDK error: no such tool' });
        }],
        ['a server that needs a sign-in', calls => ({
            prompt: 'sign in to notes', loadDefaultMcpConfig: false, mcpServers: servers, onMcpOAuthRequired: event => { calls.push(['oauth', event]); },
        }), r => expect(of(r, 'oauth')).toHaveLength(2)],
        ['a token from the caller', calls => ({
            prompt: 'sign in to notes', onMcpAuthRequest: request => { calls.push(['auth', request]); return { accessToken: 'made-up' }; },
        }), r => {
            expect(of(r, 'auth')).toHaveLength(1);
            expect(r.result.response).toContain('made-up');
        }],
        ['a token for a server CoC manages', calls => ({
            prompt: 'sign in to notes', loadDefaultMcpConfig: false, mcpServers: servers,
            managedMcpAuthServers: { notes: 'https://notes.example/mcp' },
            onMcpAuthRequest: () => ({ accessToken: 'made-up' }),
            onMcpOAuthRequired: event => { calls.push(['oauth', event]); },
        }), r => {
            expect(of(r, 'oauth')).toMatchObject([{ serverName: 'fetcher' }]);
            expect(r.result.response).toContain('made-up');
        }],
        ['a sign-in to a server CoC does not manage', calls => ({
            prompt: 'sign in to other', managedMcpAuthServers: { notes: 'https://notes.example/mcp' },
            onMcpAuthRequest: () => ({ accessToken: 'made-up' }),
            onMcpOAuthRequired: event => { calls.push(['oauth', event]); },
        }), r => {
            expect(of(r, 'oauth')).toMatchObject([{ serverName: 'other', requestId: 'auth-1' }]);
            expect(r.result.response).not.toContain('made-up');
        }],
        ['a server only half managed', {
            prompt: 'sign in to notes', managedMcpAuthServers: { notes: 'https://elsewhere.example/mcp' },
            onMcpAuthRequest: () => ({ accessToken: 'made-up' }),
        }, r => expect(r.result.response).toContain('cancelled')],
        ['a turn nobody streams', { prompt: 'hello', onStreamingChunk: undefined, timeoutMs: 5000 }, r => {
            expect(r.result).toMatchObject({ success: true, response: 'echo: hello' });
        }],
        ['a failed turn nobody streams', { prompt: 'please fail', onStreamingChunk: undefined, timeoutMs: 5000 }, r => {
            expect(r.result.error).toBe('Copilot SDK error: the model failed');
        }],
        ['a timeout nobody streams', { prompt: 'please wait', onStreamingChunk: undefined, timeoutMs: 300 }, r => {
            expect(r.result.error).toContain('waiting for session.idle');
        }],
        ['a permission handler that fails', { prompt: 'ask permission', onPermissionRequest: () => { throw new Error('gone'); } }, r => {
            expect(r.result.response).toBe('permission: user-not-available');
        }],
        ['a wall-clock timeout', { prompt: 'please wait', timeoutMs: 300 }, r => expect(r.result.success).toBe(false)],
    ];
    /** The sign-in starts beside the turn. */
    const inBackground = new Set(['a server that needs a sign-in', 'a token for a server CoC manages', 'a sign-in to a server CoC does not manage']);
    for (const [name, options, check] of cases) {
        it(`${name} looks the same`, async () => {
            check(await both(options, undefined, !inBackground.has(name)));
        }, 30_000);
    }

    it('a stopped turn ends the shells it started, the same way', async () => {
        // Stop as the executor does it: the turn's signal (abort with its shells, then detach).
        const from = [logLines(nodeLog).length, logLines(serverLog).length];
        const controllers: AbortController[] = [];
        const result = await both(() => {
            const controller = new AbortController();
            controllers.push(controller);
            return { prompt: 'start a shell', signal: controller.signal };
        }, () => { const controller = controllers.shift(); setTimeout(() => controller?.abort(), 200); }, false);
        expect(result.result).toMatchObject({ success: false });
        expect(of(result, 'background')).toEqual([]);
        // Each fake started one shell; Stop ended both (after the CLI's grace window).
        const shells = [...logLines(nodeLog).slice(from[0]), ...logLines(serverLog).slice(from[1])]
            .map(line => JSON.parse(line) as { shell?: { pid: number } })
            .flatMap(entry => (entry.shell ? [entry.shell.pid] : []));
        expect(shells).toHaveLength(2);
        const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
        const deadline = Date.now() + 10_000;
        while (shells.some(alive) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        expect(shells.filter(alive)).toEqual([]);
    }, 30_000);

    it('Autopilot stops nudging a turn that does nothing, and may nudge the next one', async () => {
        const autopilot = { sessionId: 'chat-auto', mode: 'autopilot' } as const;
        const nudged = await both({ ...autopilot, prompt: 'nudge me' });
        expect(nudged.result.response).toBe('Waiting.\n\nStill waiting.');
        await both({ ...autopilot, prompt: 'hello' });
        const updates = logLines(serverLog).map(line => JSON.parse(line) as { method?: string; params?: { sessionId?: string; autopilot?: unknown } })
            .filter(entry => entry.method === 'session.options.update' && entry.params?.sessionId === 'chat-auto');
        expect(updates.map(entry => entry.params?.autopilot)).toEqual([{ continuationEnabled: false }, { continuationEnabled: true }]);
    }, 30_000);

    it('a softly stopped turn keeps what it has', async () => {
        const result = await both({ prompt: 'please wait' }, (svc, id) => {
            const stop = async (): Promise<void> => {
                if (svc.getActiveSessionCount() === 0) { await new Promise(r => setTimeout(r, 20)); return stop(); }
                // Let the prompt reach the CLI first.
                await new Promise(r => setTimeout(r, 200));
                await svc.softAbortSession(id);
            };
            void stop();
        });
        expect(result.result).toMatchObject({ success: false, error: 'No response received from Copilot SDK' });
        expect(server.getActiveSessionCount()).toBe(0);
    }, 30_000);

    // Node waits for the time limit in these two; coc-server says so at once.
    it('a CLI that dies during a turn fails it at once', async () => {
        const { result } = await record(server, { prompt: 'crash now' });
        expect(result).toMatchObject({ success: false, error: expect.stringContaining('exited with code 3') });
    }, 30_000);

    it('an aborted session fails its turn at once', async () => {
        const { result } = await record(server, { prompt: 'please wait' }, (svc, id) => {
            setTimeout(() => void svc.abortSession(id), 200);
        });
        expect(result).toMatchObject({ success: false, error: 'Copilot SDK error: Request aborted' });
    }, 30_000);

    it('a steered turn looks the same', async () => {
        const steer = (svc: CopilotSDKService, id: string) => {
            const attempt = async (): Promise<void> => {
                if (!(await svc.steerSession(id, 'go left'))) { await new Promise(r => setTimeout(r, 20)); return attempt(); }
            };
            void attempt();
        };
        const result = await both({ prompt: 'please wait' }, steer);
        expect(result.result.response).toBe('steered: go left');
        // Shown, it would move the running command to the background.
        expect(fs.readFileSync(serverLog, 'utf8')).toContain('"displayPrompt":""');
    }, 30_000);
});
