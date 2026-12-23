/**
 * An ACP (Freehand) chat turn must look the same to the executor whoever runs
 * it: the Node server (default), or coc-server with COC_TURN_OWNER_ACP=server,
 * where the agent process, its session and the translation of its updates
 * run. The same scripted turns (coc-native's mock ACP agent) run through two
 * `AcpSDKService`s, one with each owner, and every callback (session id,
 * streamed text, tool events, inventory, usage, permission requests) and the
 * result must match, for plain, tool, CoC tool, permission, failed, crashed,
 * stopped, timed-out and resumed turns. coc-server runs with a stand-in Node
 * child that hands this test process its internal channel. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { createFreehandSpec } from '../../src/agents/acp/freehand-provider';
import { AcpSDKService, type AcpAgentSpec } from '../../src/agents/acp/acp-sdk-service';
import { approveAllPermissions, type SendMessageOptions } from '../../src/agents/types';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const MOCK = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/acp_turn/mock-agent.mjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');

type Owner = 'node' | 'server';
type Recorded = { calls: unknown[]; result: { success: boolean; error?: string; response?: string; sessionId?: string } };

/** A service whose agent, the mock one, runs here (`node`) or in coc-server (`server`). */
function service(turnOwner: Owner, spec: Partial<AcpAgentSpec> = {}): AcpSDKService {
    return new AcpSDKService({
        provider: 'mock-acp',
        displayName: 'Mock ACP',
        command: process.execPath,
        args: launch => [MOCK, ...(launch.model ? ['--model', launch.model] : [])],
        ...spec,
    }, { turnOwner });
}

/** Everything a turn told its caller, with per-run ids and times named. */
async function record(svc: AcpSDKService, options: Partial<SendMessageOptions>, during?: (svc: AcpSDKService, id: string) => void): Promise<Recorded> {
    const calls: unknown[] = [];
    const result = await svc.sendMessage({
        prompt: 'hello',
        workingDirectory: os.tmpdir(),
        ...options,
        ...(options.onPermissionRequest ? {
            onPermissionRequest: (request, context) => {
                calls.push(['permission', request, context]);
                return options.onPermissionRequest!(request, context);
            },
        } : {}),
        onSessionCreated: id => { calls.push(['session', id]); during?.(svc, id); },
        onStreamingChunk: chunk => { calls.push(['chunk', chunk]); },
        onToolEvent: event => { calls.push(['tool', event]); },
        onToolInventory: inventory => { calls.push(['inventory', inventory]); },
        onTokenUsage: usage => { calls.push(['usage', usage]); },
        ...(options.onCompaction ? { onCompaction: event => { calls.push(['compaction', event]); } } : {}),
    } as SendMessageOptions);
    const text = JSON.stringify({ calls, result })
        .replace(/mock-\d+-[0-9a-z]+/g, 'mock-<id>')
        .replace(/"(startTime|endTime|capturedAt|timestamp)":"[^"]+"/g, '"$1":"<t>"');
    return JSON.parse(text) as Recorded;
}

/** The parent of the mock agent's process, as the agent sees it. */
const PARENT = { prompt: 'PARENT' };

describe.skipIf(why !== undefined)(`ACP turns in coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: ChildProcess | undefined;
    let dir: string;
    const services: AcpSDKService[] = [];
    const make = (spec?: Partial<AcpAgentSpec>): [AcpSDKService, AcpSDKService] => {
        const pair: [AcpSDKService, AcpSDKService] = [service('node', spec), service('server', spec)];
        services.push(...pair);
        return pair;
    };
    /** The same turn with each owner: `[in Node, in coc-server]`. */
    const both = (options: Partial<SendMessageOptions>, spec?: Partial<AcpAgentSpec>, during?: (svc: AcpSDKService, id: string) => void) =>
        Promise.all(make(spec).map(svc => record(svc, options, during)));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-remote-')));
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, COC_TURN_OWNER_ACP: 'server', FRONT_INFO_FILE: info },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr?.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) throw new Error(`coc-server did not start: ${stderr}`);
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        expect(stderr).toContain('running ACP turns here (COC_TURN_OWNER_ACP=server)');
        configureInternalChannel(JSON.parse(fs.readFileSync(info, 'utf8')));
    }, 120_000);

    afterAll(async () => {
        for (const svc of services) await svc.cleanup();
        configureInternalChannel(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('the agent runs in this process\'s child with Node, in coc-server\'s with the switch', async () => {
        const [here, there] = await both(PARENT);
        expect(here.result.response).toBe(String(process.pid));
        expect(there.result.response).toBe(String(front!.pid));
    }, 30_000);

    const allow = { onPermissionRequest: approveAllPermissions };
    const cases: Array<[string, Partial<SendMessageOptions>, Partial<AcpAgentSpec>?]> = [
        ['a plain turn', { prompt: 'hello there' }],
        ['a turn with a model, system message, environment and MCP servers', {
            prompt: 'INFO', model: 'gpt-x', systemMessage: { mode: 'append', content: 'Be brief.' },
            environmentVariables: { MOCK_ACP_SYSTEM_PROMPT: '1' },
            mcpServers: {
                local: { command: 'x', args: ['1'], tools: ['*'] },
                web: { type: 'http', url: 'http://127.0.0.1:1/', tools: ['*'] },
                old: { type: 'sse', url: 'http://127.0.0.1:1/', tools: ['*'] },
            },
        }],
        ['a system message put before the prompt', { prompt: 'INFO', systemMessage: { mode: 'append', content: 'Be brief.' } }],
        ['notes around a tool call', { prompt: 'NOTES' }],
        ['a tool call', { prompt: 'TOOL' }],
        ['a failed tool call', { prompt: 'TOOLFAIL' }],
        ['an allowed permission', { prompt: 'PERMISSION', ...allow }],
        ['a permission allowed for the session', { prompt: 'PERMISSION', onPermissionRequest: () => ({ kind: 'approve-for-session' }) } as Partial<SendMessageOptions>],
        ['a permission nobody answers for', { prompt: 'PERMISSION' }],
        ['usage', { prompt: 'USAGE' }],
        ['a prompt with characters JSON must escape', { prompt: 'quote " \\ \u2028 \u0007 \ud83d\ude80 \ud800' }],
        ['a failed prompt', { prompt: 'ERROR' }],
        ['an agent that crashes', { prompt: 'CRASH' }],
        ['an unknown session, replaced', { prompt: 'again', sessionId: 'missing' }],
        ['an unknown session, strict', { prompt: 'again', sessionId: 'missing', strictSessionResume: true }],
        ['a strict resume the agent cannot do', { prompt: 'again', sessionId: 'mock-1', strictSessionResume: true, environmentVariables: { MOCK_ACP_NO_LOAD: '1' } }],
        ['an idle timeout', { prompt: 'HANG', idleTimeoutMs: 300 }],
        ['a wall-clock timeout', { prompt: 'HANG', timeoutMs: 1_500 }],
        ['an agent that is not installed', { prompt: 'hello' }, { command: path.join(os.tmpdir(), 'no-such-acp-agent'), args: [] }],
    ];
    for (const [name, options, spec] of cases) {
        it(`${name} looks the same`, async () => {
            const [here, there] = await both(options, spec);
            expect(there).toEqual(here);
        }, 30_000);
    }

    it('the agent reaches a CoC tool, and waits for its answer', async () => {
        const run = async (svc: AcpSDKService) => {
            const asked: unknown[] = [];
            const turn = await record(svc, {
                prompt: 'COCTOOL ask_user',
                tools: [{
                    name: 'ask_user',
                    description: 'Ask',
                    parameters: { type: 'object', properties: { question: { type: 'string' } } },
                    handler: async (args: unknown) => {
                        asked.push(args);
                        await new Promise(resolve => setTimeout(resolve, 200));
                        return 'blue';
                    },
                }],
            } as Partial<SendMessageOptions>);
            return { asked, turn };
        };
        const [here, there] = await Promise.all(make().map(run));
        expect(there).toEqual(here);
        expect(there.asked).toEqual([{ question: 'from the agent' }]);
        expect(there.turn.result.response).toContain('blue');
    }, 30_000);

    it('a resumed chat looks the same and keeps its session', async () => {
        const run = async (svc: AcpSDKService) => {
            const first = await svc.sendMessage({ prompt: 'one', workingDirectory: os.tmpdir() });
            const second = await svc.sendMessage({ prompt: 'INFO', sessionId: first.sessionId, strictSessionResume: true, workingDirectory: os.tmpdir() });
            expect(second.sessionId).toBe(first.sessionId);
            return (JSON.parse(second.response!) as { turns: number }).turns;
        };
        expect(await Promise.all(make().map(run))).toEqual([2, 2]);
    }, 30_000);

    for (const [name, stop] of [
        ['stopped', (svc, id) => { void svc.softAbortSession(id); }],
        ['killed', (svc, id) => { void svc.abortSession(id); }],
    ] as Array<[string, (svc: AcpSDKService, id: string) => void]>) {
        it(`a ${name} turn looks the same, and a message sent meanwhile stays queued`, async () => {
            const [here, there] = await both({ prompt: 'HANG' }, undefined, (svc, id) => {
                setTimeout(() => {
                    void svc.steerSession(id, 'more').then(steered => {
                        expect(steered).toBe(false);
                        stop(svc, id);
                    });
                }, 300);
            });
            expect(there).toEqual(here);
            expect(there.result).toMatchObject({ success: false, error: 'Request aborted' });
        }, 30_000);
    }

    it('a turn aborted by its signal while the session opens looks the same', async () => {
        const run = (svc: AcpSDKService) => {
            const abort = new AbortController();
            setTimeout(() => abort.abort(), 1);
            return record(svc, { prompt: 'HANG', signal: abort.signal });
        };
        const [here, there] = await Promise.all(make().map(run));
        expect(there.result).toMatchObject({ success: false, error: 'Request aborted' });
        expect(there.result.error).toEqual(here.result.error);
    }, 30_000);

    it('availability looks the same', async () => {
        for (const spec of [{}, { env: { MOCK_ACP_PROTOCOL: '2' } }, { command: '/no/such/agent', args: [], installHint: 'Install it.' }]) {
            const [here, there] = await Promise.all(make(spec).map(svc => svc.isAvailable()));
            expect(there).toEqual(here);
        }
    }, 30_000);

    it('Freehand\'s usage and compactions look the same', async () => {
        const home = path.join(dir, 'freehand-home');
        const before = process.env.FREEHAND_HOME;
        process.env.FREEHAND_HOME = home;
        try {
            const { trackUsage } = createFreehandSpec('freehand');
            const [here, there] = await both({ prompt: 'SLOW500', model: 'claude-opus-4.6', onCompaction: () => {} }, { trackUsage },
                (_svc, id) => {
                    const log = path.join(home, 'sessions', id, 'log');
                    fs.mkdirSync(log, { recursive: true });
                    setTimeout(() => fs.writeFileSync(path.join(log, 'journal.jsonl'), [
                        { kind: 'model_call', input_tokens: 1000, cached_tokens: 400, output_tokens: 50, cost_usd: 0.002 },
                        { kind: 'compaction', reason: 'threshold', tokens_before: 900, estimated_tokens_after: 90 },
                    ].map(record => `${JSON.stringify(record)}\n`).join('')), 200);
                });
            expect(there).toEqual(here);
            expect(there.result).toMatchObject({ success: true, tokenUsage: { inputTokens: 1000, outputTokens: 50, currentTokens: 1050 } });
            expect(there.calls).toContainEqual(['compaction', expect.objectContaining({ trigger: 'threshold' })]);
        } finally {
            if (before === undefined) delete process.env.FREEHAND_HOME;
            else process.env.FREEHAND_HOME = before;
        }
    }, 30_000);

    it.skipIf(process.platform === 'win32')('Freehand\'s models look the same, and coc-server asks for them', async () => {
        const freehand = path.join(dir, 'freehand');
        fs.writeFileSync(freehand, `#!/bin/sh\necho $PPID >> "${dir}/listings"\necho mock-1\necho "mock-2  (Mock Two)"\n`, { mode: 0o755 });
        const list = (owner: Owner, command: string) => service(owner, createFreehandSpec(command)).listModels();
        const models = [{ id: 'mock-1', name: 'mock-1' }, { id: 'mock-2', name: 'Mock Two' }];
        expect(await list('node', freehand)).toEqual(models);
        expect(await list('server', freehand)).toEqual(models);
        expect(fs.readFileSync(path.join(dir, 'listings'), 'utf8')).toBe(`${process.pid}\n${front!.pid}\n`);
        for (const owner of ['node', 'server'] as const) expect(await list(owner, path.join(dir, 'missing'))).toEqual([]);
    }, 30_000);

    it('a turn fails, naming the switch, when coc-server goes away', async () => {
        const [, svc] = make();
        const turn = record(svc, { prompt: 'HANG' }, () => { setTimeout(() => front!.kill('SIGKILL'), 300); });
        const { result } = await turn;
        expect(result.success).toBe(false);
        expect(result.error).toContain('Mock ACP error: ACP turn could not run in coc-server (COC_TURN_OWNER_ACP=server)');
        await expect(service('server', createFreehandSpec('freehand')).listModels())
            .rejects.toThrow('Freehand models could not run in coc-server (COC_TURN_OWNER_ACP=server)');
    }, 30_000);
});
