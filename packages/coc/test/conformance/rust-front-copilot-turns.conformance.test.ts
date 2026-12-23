/**
 * A Copilot chat turn must look the same to the executor whoever runs the
 * CLI: a child of the Node server (default), or one in coc-server with
 * COC_TURN_OWNER_COPILOT=server. The same scripted turns (coc-native's fake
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
        .replace(/"shell-\d+"/g, '"shell-<pid>"')
        .replace(/"pid":\d+/g, '"pid":"<pid>"');
    return JSON.parse(text) as T;
}

type Recorded = { calls: unknown[]; result: { success: boolean; error?: string; response?: string } };

/** Everything a turn told its caller, with per-run ids and times named. */
async function record(svc: CopilotSDKService, options: Partial<SendMessageOptions>, during?: (svc: CopilotSDKService, id: string) => void): Promise<Recorded> {
    const calls: unknown[] = [];
    const result = await svc.sendMessage({
        prompt: 'hello',
        onPermissionRequest: request => { calls.push(['permission', request]); return { kind: 'approve-once' }; },
        ...options,
        onSessionCreated: id => { calls.push(['session', id]); during?.(svc, id); },
        onStreamingChunk: chunk => { calls.push(['chunk', chunk]); },
        onToolEvent: event => { calls.push(['tool', event]); },
        onTokenUsage: usage => { calls.push(['usage', usage]); },
        onUserInputRequest: request => { calls.push(['ask', request]); return { answer: 'b', wasFreeform: false }; },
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
            env: { ...process.env, COC_TURN_OWNER_COPILOT: 'server', FRONT_INFO_FILE: info },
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

    /** Run the same turn through both owners; the callbacks, results and CLI messages must match. */
    async function both(
        options: Partial<SendMessageOptions> | (() => Partial<SendMessageOptions>),
        during?: (svc: CopilotSDKService, id: string) => void,
    ): Promise<Recorded> {
        const from = [logLines(nodeLog).length, logLines(serverLog).length];
        const make = typeof options === 'function' ? options : () => options;
        const [here, there] = await Promise.all([record(node, make(), during), record(server, make(), during)]);
        expect(there).toEqual(here);
        const sent = [logLines(nodeLog).slice(from[0]), logLines(serverLog).slice(from[1])]
            .map(lines => lines.map(line => normalize(JSON.parse(line))));
        expect(sent[1]).toEqual(sent[0]);
        expect(sent[1].length).toBeGreaterThan(0);
        return there;
    }

    const cases: Array<[string, Partial<SendMessageOptions>, (result: Recorded) => void]> = [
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
        ['a wall-clock timeout', { prompt: 'please wait', timeoutMs: 300 }, r => expect(r.result.success).toBe(false)],
    ];
    for (const [name, options, check] of cases) {
        it(`${name} looks the same`, async () => {
            check(await both(options));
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
        }, () => { const controller = controllers.shift(); setTimeout(() => controller?.abort(), 200); });
        expect(result.result).toMatchObject({ success: false });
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

    it('a steered turn looks the same', async () => {
        const steer = (svc: CopilotSDKService, id: string) => {
            const attempt = async (): Promise<void> => {
                if (!(await svc.steerSession(id, 'go left'))) { await new Promise(r => setTimeout(r, 20)); return attempt(); }
            };
            void attempt();
        };
        const result = await both({ prompt: 'please wait' }, steer);
        expect(result.result.response).toBe('steered: go left');
    }, 30_000);
});
