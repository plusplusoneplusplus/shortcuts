/**
 * A Codex chat turn must look the same to the executor whoever runs it: the
 * Node server through the addon (default), or coc-server with
 * COC_TURN_OWNER_CODEX=server. The same scripted turns (coc-native's fake
 * `codex app-server`) run through two `CodexSDKService`s, one with each
 * owner, and every callback (session ids, streamed text, tool events, usage)
 * and the result must match. coc-server runs with a stand-in Node child that
 * hands this test process its internal channel.
 * The calls outside a turn (account quota, compaction, the model list) and
 * WSL-free turn timeouts are compared the same way: with the switch on no
 * Codex process starts in this process.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { CodexSDKService } from '../../src/agents/codex-sdk-service';
import type { SendMessageOptions } from '../../src/agents/types';
import { defaultsInNode } from '../helpers/rust-switches';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');

/** More environment for the fake app-server (FAKE_RPC), set per case for both services. */
const extraEnv: Record<string, string> = {};
/** In place of the fake app-server, when set: how both services launch `codex`. */
let launch: { command: string; prefixArgs: string[] } | undefined;

/** A service whose turns run here (`node`) or in coc-server (`server`), on the fake app-server. */
function service(owner: 'node' | 'server', log: string): CodexSDKService {
    const svc = new CodexSDKService();
    const internals = svc as unknown as {
        readTurnOwner: () => string; resolveCodexSpawn: () => unknown; codexCtor: unknown; sdk: unknown;
        availabilityCache: unknown; createAppServerClient: (options: { idleClose?: boolean }) => unknown;
    };
    internals.readTurnOwner = () => owner;
    internals.resolveCodexSpawn = () => launch ?? ({
        // One thread counter per service, not per process: after a timed-out
        // turn coc-server may start the next turn on the same process before
        // the interrupt lets it stop, where Node starts a new one; thread ids
        // must not depend on that.
        command: process.execPath, prefixArgs: [FAKE],
        env: { ...process.env, FAKE_CODEX_LOG: log, FAKE_THREAD_SEQ_FILE: `${log}.threads`, ...extraEnv },
    });
    internals.codexCtor = function () { /* availability marker */ };
    internals.sdk = internals.createAppServerClient({ idleClose: true });
    internals.availabilityCache = { available: true };
    return svc;
}

/** Everything a turn told its caller, with per-run ids and times named. */
async function record(svc: CodexSDKService, options: Partial<SendMessageOptions>, during?: (svc: CodexSDKService, id: string) => void) {
    const calls: unknown[] = [];
    const result = await svc.sendMessage({
        prompt: 'hello',
        ...options,
        onSessionCreated: id => { calls.push(['session', id]); during?.(svc, id); },
        onStreamingChunk: chunk => { calls.push(['chunk', chunk]); },
        onToolEvent: event => { calls.push(['tool', event]); },
        onToolInventory: inventory => { calls.push(['inventory', inventory]); },
        onTokenUsage: usage => { calls.push(['usage', usage]); },
    } as SendMessageOptions);
    const text = JSON.stringify({ calls, result })
        .replace(/:todo:[0-9a-f-]{36}/g, ':todo:<id>')
        .replace(/"(startTime|endTime|capturedAt)":"[^"]+"/g, '"$1":"<t>"');
    return JSON.parse(text) as { calls: unknown[]; result: { success: boolean; error?: string; response?: string } };
}

describe.skipIf(why !== undefined)(`Codex turns in coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: ChildProcess | undefined;
    let dir: string;
    let node: CodexSDKService;
    let server: CodexSDKService;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-remote-')));
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, ...defaultsInNode(), COC_TURN_OWNER_CODEX: 'server', COC_STORE_OWNER_AGENT_TOOLS: 'server', FRONT_INFO_FILE: info },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr?.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) throw new Error(`coc-server did not start: ${stderr}`);
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        expect(stderr).toContain('running Codex turns here (COC_TURN_OWNER_CODEX=server)');
        configureInternalChannel(JSON.parse(fs.readFileSync(info, 'utf8')));
        node = service('node', path.join(dir, 'node.log'));
        server = service('server', path.join(dir, 'server.log'));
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

    const cases: Array<[string, Partial<SendMessageOptions>]> = [
        ['a plain turn', { prompt: 'hello there', model: 'gpt-5' }],
        ['streamed text', { prompt: 'stream please' }],
        ['a file change and a checklist', { prompt: 'write files', workingDirectory: os.tmpdir() }],
        ['a failed turn', { prompt: 'please fail' }],
        ['a thread Codex cannot resume', { prompt: 'again', sessionId: 'missing' }],
        ['a resumed thread', { prompt: 'again', sessionId: 'thread-7' }],
        ['a warm turn', { prompt: 'warm hello', keepWarm: true, warmKey: 'chat-1' }],
        ['an idle timeout', { prompt: 'please wait', idleTimeoutMs: 300 }],
        ['a wall-clock timeout', { prompt: 'please wait', timeoutMs: 300 }],
    ];
    for (const [name, options] of cases) {
        it(`${name} looks the same`, async () => {
            const [here, there] = await Promise.all([record(node, options), record(server, options)]);
            expect(there).toEqual(here);
        }, 30_000);
    }

    it('a stopped turn looks the same', async () => {
        const stop = (svc: CodexSDKService, id: string) => { setTimeout(() => { void svc.abortSession(id); }, 100); };
        const [here, there] = await Promise.all([
            record(node, { prompt: 'please wait' }, stop),
            record(server, { prompt: 'please wait' }, stop),
        ]);
        expect(there).toEqual(here);
        expect(there.result).toMatchObject({ success: false, error: 'Request aborted' });
        expect(fs.readFileSync(path.join(dir, 'server.log'), 'utf8')).toContain('turn/interrupt');
    }, 30_000);

    it('a steered turn looks the same', async () => {
        const steer = (svc: CodexSDKService, id: string) => {
            const attempt = async (): Promise<void> => {
                if (!(await svc.steerSession(id, 'go left'))) { await new Promise(r => setTimeout(r, 20)); return attempt(); }
            };
            void attempt();
        };
        const [here, there] = await Promise.all([
            record(node, { prompt: 'please wait' }, steer),
            record(server, { prompt: 'please wait' }, steer),
        ]);
        expect(there).toEqual(here);
        expect(there.result.response).toBe('steered: go left');
    }, 30_000);

    /** What a call resolved to or the error it threw (message and code). */
    async function settle(call: () => Promise<unknown>): Promise<unknown> {
        try {
            return { value: await call() };
        } catch (error) {
            const e = error as Error & { code?: unknown };
            return { error: e.message, name: e.name, code: e.code };
        }
    }

    async function both(call: (svc: CodexSDKService) => Promise<unknown>): Promise<[unknown, unknown]> {
        return Promise.all([settle(() => call(node)), settle(() => call(server))]);
    }

    for (const mode of ['', 'error', 'exit']) {
        it(`the account quota looks the same${mode ? ` (${mode})` : ''}`, async () => {
            Object.assign(extraEnv, mode ? { FAKE_RPC: mode } : {});
            try {
                const [here, there] = await both(svc => svc.getAccountQuota());
                expect(there).toEqual(here);
                if (!mode) expect(here).toHaveProperty('value');
                else expect(here).toHaveProperty('error');
            } finally {
                delete extraEnv.FAKE_RPC;
            }
        }, 30_000);
    }

    for (const mode of ['', 'item', 'unsupported', 'compact-error', 'exit']) {
        it(`a compaction looks the same${mode ? ` (${mode})` : ''}`, async () => {
            extraEnv.FAKE_RPC = mode;
            try {
                const [here, there] = await both(svc => svc.compactSession('thread-3'));
                expect(there).toEqual(here);
                if (mode === '' || mode === 'item') expect(here).toHaveProperty('value');
                else expect(here).toHaveProperty('error');
            } finally {
                delete extraEnv.FAKE_RPC;
            }
            expect(fs.readFileSync(path.join(dir, 'server.log'), 'utf8')).toContain('thread/compact/start');
        }, 30_000);
    }

    it('the model list looks the same, listed or failing', async () => {
        const ok = path.join(dir, 'models-ok.cjs');
        fs.writeFileSync(ok, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), models: [{ slug: 'gpt-x', display_name: 'GPT X', visibility: 'list' }] }));\n`);
        const bad = path.join(dir, 'models-bad.cjs');
        fs.writeFileSync(bad, `process.stderr.write('not signed in\\n'); process.exit(3);\n`);
        try {
            launch = { command: process.execPath, prefixArgs: [ok] };
            const [here, there] = await both(svc => svc.listModels());
            expect(there).toEqual(here);
            expect((here as { value: unknown[] }).value.length).toBeGreaterThan(0);
            launch = { command: process.execPath, prefixArgs: [bad] };
            const [failedHere, failedThere] = await both(svc => svc.listModels());
            expect(failedThere).toMatchObject({ error: (failedHere as { error: string }).error, name: 'Error' });
            expect((failedHere as { error: string }).error).toBe(`Command failed: ${process.execPath} ${bad} debug models\nnot signed in\n`);
            launch = { command: path.join(dir, 'no-such-codex'), prefixArgs: [] };
            const [missingHere, missingThere] = await both(svc => svc.listModels());
            expect(missingThere).toEqual(missingHere);
        } finally {
            launch = undefined;
        }
    }, 60_000);
});
