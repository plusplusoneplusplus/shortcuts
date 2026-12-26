/**
 * A Claude chat turn must look the same to the executor whoever runs it: the
 * Node server, or coc-server with COC_TURN_OWNER_CLAUDE=server,
 * which runs the whole turn: the Claude Code CLI process, its frames, the
 * timers, Stop, steering and the live session of a pinned chat. The same
 * scripted turns (`fixtures/claude-remote/fake-claude.cjs`) run through two
 * `ClaudeSDKService`s, one with each owner, and every callback (session ids,
 * streamed text, tool events, inventory, usage, background tasks) and the
 * result must match. coc-server runs with a stand-in Node child that hands
 * this test process its internal channel. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { ClaudeSDKService } from '../../src/agents/claude-sdk-service';
import { query, remoteQuery } from '../../src/agents/claude-cli/query';
import type { SendMessageOptions } from '../../src/agents/types';
import { defaultsInNode } from '../helpers/rust-switches';
import { builtCocServer, rustFrontUnavailable } from './targets';

// The fake CLI is a script started directly, which Windows can't do.
const why = process.platform === 'win32' ? 'the fake Claude CLI is a script, not an executable, on Windows' : rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../fixtures/claude-remote/fake-claude.cjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');

/** A service whose CLI runs here (`node`) or in coc-server (`server`), on the fake CLI. */
function service(owner: 'node' | 'server'): ClaudeSDKService {
    const svc = new ClaudeSDKService();
    const internals = svc as unknown as {
        queryFn: unknown; availabilityCache: unknown; resolveClaudeExecutablePath: () => string;
    };
    internals.queryFn = owner === 'server' ? remoteQuery : query;
    internals.availabilityCache = { available: true };
    internals.resolveClaudeExecutablePath = () => FAKE;
    return svc;
}

/** Everything a turn told its caller, with per-run ids and times named. */
async function record(svc: ClaudeSDKService, options: Partial<SendMessageOptions>, during?: (svc: ClaudeSDKService, id: string) => void) {
    const calls: unknown[] = [];
    let seen = false;
    const result = await svc.sendMessage({
        prompt: 'hello',
        workingDirectory: os.tmpdir(),
        ...options,
        onSessionCreated: id => {
            calls.push(['session', id]);
            if (!seen) { seen = true; during?.(svc, id); }
        },
        onStreamingChunk: chunk => { calls.push(['chunk', chunk]); },
        onToolEvent: event => { calls.push(['tool', event]); },
        onToolInventory: inventory => { calls.push(['inventory', inventory]); },
        onTokenUsage: usage => { calls.push(['usage', usage]); },
        onBackgroundTasksChanged: tasks => { calls.push(['tasks', tasks]); },
    } as SendMessageOptions);
    const text = JSON.stringify({ calls, result })
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
        .replace(/"(startTime|endTime|capturedAt|timestamp)":"[^"]+"/g, '"$1":"<t>"');
    return JSON.parse(text) as { calls: unknown[]; result: { success: boolean; error?: string; response?: string; sessionId?: string } };
}

describe.skipIf(why !== undefined)(`Claude turns in coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: ChildProcess | undefined;
    let dir: string;
    let node: ClaudeSDKService;
    let server: ClaudeSDKService;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-remote-')));
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, COC_SERVER_WITHOUT_NODE: '0', ...defaultsInNode(), COC_TURN_OWNER_CLAUDE: 'server', COC_STORE_OWNER_AGENT_TOOLS: 'server', FRONT_INFO_FILE: info },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr?.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) throw new Error(`coc-server did not start: ${stderr}`);
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        expect(stderr).toContain('running Claude turns here (COC_TURN_OWNER_CLAUDE=server)');
        configureInternalChannel(JSON.parse(fs.readFileSync(info, 'utf8')));
        node = service('node');
        server = service('server');
    }, 120_000);

    afterAll(async () => {
        await node?.cleanup();
        await server?.cleanup();
        configureInternalChannel(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const cases: Array<[string, Partial<SendMessageOptions>]> = [
        ['a plain turn', { prompt: 'hello there', model: 'sonnet' }],
        ['streamed text', { prompt: 'stream please' }],
        ['a tool call with its hook', { prompt: 'use a tool' }],
        ['a failed result', { prompt: 'please fail' }],
        ['a CLI that crashes', { prompt: 'please crash' }],
        ['a resumed session', { prompt: 'again', sessionId: 'sess-fake-1' }],
        ['an idle timeout', { prompt: 'please wait', idleTimeoutMs: 300 }],
        ['a CLI that never takes the prompt', { prompt: 'deaf' }],
        ['a permission request nobody handles', { prompt: 'ask first' }],
        ['a guarded command in ask mode', { prompt: 'ask first', mode: 'ask', dangerousCommandGuard: { enabled: true } } as Partial<SendMessageOptions>],
    ];
    for (const [name, options] of cases) {
        it(`${name} looks the same`, async () => {
            const [here, there] = await Promise.all([record(node, options), record(server, options)]);
            expect(there).toEqual(here);
        }, 30_000);
    }

    it('a plain turn answers the scripted reply', async () => {
        const there = await record(server, { prompt: 'stream please' });
        expect(there.result).toMatchObject({ success: true, response: 'Hello there', sessionId: 'sess-fake-1' });
        expect(there.calls).toContainEqual(['chunk', 'Hel']);
    }, 30_000);

    it('a stopped turn looks the same', async () => {
        // By then the CLI has named its session, which the turn is filed under.
        const stop = (svc: ClaudeSDKService) => { setTimeout(() => { void svc.abortSession('sess-fake-1'); }, 300); };
        const [here, there] = await Promise.all([
            record(node, { prompt: 'please wait' }, stop),
            record(server, { prompt: 'please wait' }, stop),
        ]);
        expect(there).toEqual(here);
        expect(there.result).toMatchObject({ success: false, error: 'Claude Code process aborted by user' });
    }, 30_000);

    it('a steered turn looks the same', async () => {
        const steer = (svc: ClaudeSDKService, id: string) => {
            const attempt = async (): Promise<void> => {
                const sessionId = (svc as unknown as { sessions: Map<string, unknown> }).sessions.has('sess-fake-1') ? 'sess-fake-1' : id;
                if (!(await svc.steerSession(sessionId, 'go left'))) { await new Promise(r => setTimeout(r, 20)); return attempt(); }
            };
            setTimeout(() => { void attempt(); }, 200);
        };
        const [here, there] = await Promise.all([
            record(node, { prompt: 'please wait' }, steer),
            record(server, { prompt: 'please wait' }, steer),
        ]);
        expect(there).toEqual(here);
        expect(there.result.response).toBe('steered: go left');
    }, 30_000);

    it('background tasks ended by the user look the same', async () => {
        const stop = (svc: ClaudeSDKService) => {
            const attempt = async (): Promise<void> => {
                if (!(await svc.stopBackgroundTasks('sess-fake-1'))) { await new Promise(r => setTimeout(r, 20)); return attempt(); }
            };
            void attempt();
        };
        const [here, there] = await Promise.all([
            record(node, { prompt: 'background' }, stop),
            record(server, { prompt: 'background' }, stop),
        ]);
        expect(there).toEqual(here);
        expect(there.result).toMatchObject({ success: true, response: 'started' });
    }, 30_000);

    it('a pinned chat whose CLI exits between turns looks the same', async () => {
        const live = { keepWarm: true, pinWarm: true, warmKey: 'chat-exits' } as Partial<SendMessageOptions>;
        const run = async (svc: ClaudeSDKService) => {
            const first = await record(svc, { ...live, prompt: 'last' });
            await new Promise(resolve => setTimeout(resolve, 300));
            const second = await record(svc, { ...live, prompt: 'second', sessionId: first.result.sessionId });
            await svc.evictWarm({ warmKey: 'chat-exits' });
            const third = await record(svc, { ...live, prompt: 'third', sessionId: second.result.sessionId });
            return [first, second, third].map(turn => turn.result);
        };
        const [here, there] = await Promise.all([run(node), run(server)]);
        expect(there).toEqual(here);
        expect(there.map(result => result.response)).toEqual(['last words', 'echo: second', 'echo: third']);
    }, 60_000);

    it('a pinned chat\'s live session looks the same across turns', async () => {
        const live = { keepWarm: true, pinWarm: true, warmKey: 'chat-live' } as Partial<SendMessageOptions>;
        const run = async (svc: ClaudeSDKService) => {
            const first = await record(svc, { ...live, prompt: 'first' });
            const second = await record(svc, { ...live, prompt: 'second', sessionId: first.result.sessionId });
            const third = await record(svc, { ...live, prompt: 'stream third', sessionId: second.result.sessionId });
            return [first, second, third];
        };
        const [here, there] = await Promise.all([run(node), run(server)]);
        expect(there).toEqual(here);
        expect(there.map(turn => turn.result.response)).toEqual(['echo: first', 'echo: second', 'Hello there']);
    }, 60_000);
});
