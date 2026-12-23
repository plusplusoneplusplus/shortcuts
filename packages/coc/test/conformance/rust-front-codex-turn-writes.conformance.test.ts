/**
 * A Codex chat turn must be stored and streamed the same whoever writes it:
 * the Node server (default), or coc-server when it runs the turn
 * (COC_TURN_OWNER_CODEX=server) and owns the chat database
 * (COC_STORE_OWNER_SQLITE=server). The same scripted turns (coc-native's fake
 * `codex app-server`) run through an executor's own turn code
 * (`BaseExecutor`: chunk and tool handlers, flushes, the final turn, the stop
 * path) twice: Node writes them to one database; coc-server writes them to
 * the database it opened, while the Node store there only routes. The stored
 * turns and the events every Node reader gets must match.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureInternalChannel, internalChannel, turnWrites } from '@plusplusoneplusplus/coc-native';
import { mergeConsecutiveContentItems, SqliteProcessStore, type ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { CodexSDKService } from '../../src/agents/codex-sdk-service';
import type { SendMessageOptions } from '../../src/agents/types';
import { BaseExecutor } from '../../src/server/executors/base-executor';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');

function service(owner: 'node' | 'server', log: string): CodexSDKService {
    const svc = new CodexSDKService();
    const internals = svc as unknown as {
        readTurnOwner: () => string; resolveCodexSpawn: () => unknown; codexCtor: unknown; sdk: unknown;
        availabilityCache: unknown; createAppServerClient: (options: { idleClose?: boolean }) => unknown;
    };
    internals.readTurnOwner = () => owner;
    internals.resolveCodexSpawn = () => ({ command: process.execPath, prefixArgs: [FAKE], env: { ...process.env, FAKE_CODEX_LOG: log } });
    internals.codexCtor = function () { /* availability marker */ };
    internals.sdk = internals.createAppServerClient({ idleClose: true });
    internals.availabilityCache = { available: true };
    return svc;
}

/** A follow-up executor's turn, reduced to its writes and events. */
class Turns extends BaseExecutor {
    async run(svc: CodexSDKService, id: string, options: Partial<SendMessageOptions>, stop: boolean, writes: boolean): Promise<void> {
        const controller = new AbortController();
        this.resetSessionStreamingState(id);
        this.store.registerFlushHandler?.(id, () => this.flushConversationTurn(id, true), () => this.liveStreamingTurn(id));
        const result = await svc.sendMessage({
            prompt: 'hello', ...options, signal: controller.signal,
            ...(writes ? { writesTurnOf: id } : {}),
            onSessionCreated: () => { if (stop) setTimeout(() => controller.abort(), 200); },
            onStreamingChunk: this.buildStreamingChunkHandler(id, '[parity]'),
            onToolEvent: this.buildToolEventHandler(id, () => 1),
        } as SendMessageOptions);
        if (result.success) {
            await this.appendFinalConversationTurn(id, turnIndex => ({
                role: 'assistant', content: result.response ?? '', timestamp: new Date(), turnIndex,
                toolCalls: result.toolCalls, timeline: mergeConsecutiveContentItems(this.getTimelineBuffer(id) ?? []),
                suggestions: this.getPendingSuggestions(id), tokenUsage: result.tokenUsage,
            }), { filterStreaming: true, additionalUpdates: current => ({ status: 'completed', endTime: new Date(), result: `${current.promptPreview}: ${result.response}` }) });
            this.store.emitProcessEvent(id, { type: 'token-usage', turnIndex: 1, tokenUsage: result.tokenUsage } as ProcessOutputEvent);
            this.store.emitProcessComplete(id, 'completed', '1ms');
        } else {
            this.settleStoppedTools(id, controller.signal);
            const partial = this.capturePartialTurn(id);
            await this.appendFinalConversationTurn(id, turnIndex => ({
                role: 'assistant', content: partial.hasPartial ? partial.content : `Error: ${result.error}`,
                timestamp: new Date(), turnIndex, timeline: partial.hasPartial ? partial.timeline : [],
                interrupted: true, interruptionReason: controller.signal.aborted ? 'Stopped by user' : String(result.error),
            }), { filterStreaming: true, additionalUpdates: { status: controller.signal.aborted ? 'cancelled' : 'failed', endTime: new Date(), error: String(result.error) } });
            this.store.emitProcessComplete(id, controller.signal.aborted ? 'cancelled' : 'failed', '1ms');
        }
        this.cleanupSession(id);
        this.store.unregisterFlushHandler?.(id);
    }
}

const TIMES = /"(timestamp|startTime|endTime|capturedAt)":"[^"]+"/g;
const normal = (value: unknown) => JSON.parse(JSON.stringify(value)
    .replace(/:todo:[0-9a-f-]{36}/g, ':todo:<id>')
    .replace(TIMES, '"$1":"<t>"')) as unknown;

async function until(what: string, ok: () => boolean): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!ok()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

describe.skipIf(why !== undefined)(`Codex turns written by coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: ChildProcess | undefined;
    let dir: string;
    const sides: Record<'node' | 'server', { store: SqliteProcessStore; svc: CodexSDKService; turns: Turns }> = {} as never;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-turn-writes-')));
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, COC_TURN_OWNER_CODEX: 'server', COC_STORE_OWNER_SQLITE: 'server', FRONT_INFO_FILE: info },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr?.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) throw new Error(`coc-server did not start: ${stderr}`);
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        configureInternalChannel(JSON.parse(fs.readFileSync(info, 'utf8')));
        for (const side of ['node', 'server'] as const) {
            const data = path.join(dir, side);
            fs.mkdirSync(data);
            // coc-server opens and upgrades its database first, as the Node server has it do.
            if (side === 'server') await internalChannel().call('sqlite', 'open', { dataDir: data });
            const store = new SqliteProcessStore({ dbPath: path.join(data, 'processes.db') });
            if (side === 'server') store.writeTurnsWith(turnWrites());
            sides[side] = { store, svc: service(side, path.join(dir, `${side}.log`)), turns: new Turns(store, data) };
        }
    }, 120_000);

    afterAll(async () => {
        for (const side of Object.values(sides)) { side.svc.dispose(); side.store.close(); }
        configureInternalChannel(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** One turn on one side: the stored turns, the process, and every event the bus carried. */
    async function record(side: 'node' | 'server', id: string, options: Partial<SendMessageOptions>, stop: boolean) {
        const { store, svc, turns } = sides[side];
        await store.addProcess({
            id, type: 'chat', status: 'running', promptPreview: 'Hi', startTime: new Date(0),
            metadata: { type: 'chat', workspaceId: 'ws' },
            conversationTurns: [{ role: 'user', content: 'Hi', timestamp: new Date(0), turnIndex: 0, timeline: [] }],
        });
        const events: unknown[] = [];
        store.onProcessOutput(id, event => events.push(event));
        await turns.run(svc, id, options, stop, side === 'server');
        await until('the turn to complete', () => events.some(event => (event as { type: string }).type === 'complete'));
        await until('the chat to be let go', () => !turnWrites().owns(id));
        const process = await store.getProcess(id);
        return normal({ events, turns: process?.conversationTurns, status: process?.status, result: process?.result, error: process?.error });
    }

    const cases: Array<[string, Partial<SendMessageOptions>, boolean]> = [
        ['a plain turn', { prompt: 'hello there', model: 'gpt-5' }, false],
        ['streamed text', { prompt: 'stream please' }, false],
        ['a file change and a checklist', { prompt: 'write files', workingDirectory: os.tmpdir() }, false],
        ['a failed turn', { prompt: 'please fail' }, false],
        ['a stopped turn', { prompt: 'please wait' }, true],
    ];
    cases.forEach(([name, options, stop], index) => {
        it(`${name} is stored and streamed the same`, async () => {
            const id = `chat-${index}`;
            const here = await record('node', id, options, stop);
            const there = await record('server', id, options, stop);
            expect(there).toEqual(here);
            expect((here as { events: unknown[] }).events.length).toBeGreaterThan(0);
        }, 60_000);
    });

    it('a reader mid-turn gets the stored row and the reply so far from coc-server', async () => {
        const { store, svc, turns } = sides.server;
        await store.addProcess({
            id: 'live', type: 'chat', status: 'running', promptPreview: 'Hi', startTime: new Date(0),
            metadata: { type: 'chat', workspaceId: 'ws' },
            conversationTurns: [{ role: 'user', content: 'Hi', timestamp: new Date(0), turnIndex: 0, timeline: [] }],
        });
        let flushed: unknown;
        const running = turns.run(svc, 'live', { prompt: 'please wait' }, true, true);
        await until('the turn to be written there', () => turnWrites().owns('live'));
        await store.requestFlush('live');
        flushed = normal((await store.getProcess('live'))?.conversationTurns?.at(-1));
        await running;
        expect(flushed).toEqual({ role: 'assistant', content: '', streaming: true, timestamp: '<t>', turnIndex: 1, timeline: [] });
        expect(store.getLiveStreamingTurn('live')).toBeUndefined();
    }, 60_000);
});
