/**
 * Restart intent: a deliberate restart records its in-flight runs before it
 * stops anything, and startup resumes exactly the runs the restart cut off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AIProcess, QueuedTask } from '@plusplusoneplusplus/forge';
import { SqliteProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { readRestartResumeState } from '@plusplusoneplusplus/coc-shared/coc';
import {
    classifyRestartIntent,
    clearRestartIntent,
    clearStaleRestartError,
    collectRestartIntentRuns,
    mergeRestartCandidates,
    readRestartIntent,
    recordRestartIntent,
    recordStartupRecovery,
    RESTART_INTENT_FILE,
    RESTART_INTERRUPTED_ERROR,
    writeRestartIntent,
} from '../../src/server/processes/restart-intent';
import { sweepOrphanedRunningProcesses } from '../../src/server/processes/finalize-orphaned-turn';
import { MAX_RESTART_RESUMES, RESTART_RESUME_DELAY_MS, RestartResumeService } from '../../src/server/agent-providers/restart-resume';
import type { WakeupEnqueueOptions } from '../../src/server/cron/enqueue-wakeup';
import { toProcessSummary } from '../../src/server/streaming/websocket';

const SHUTDOWN = Date.parse('2026-12-14T21:48:54.000Z');
const SANDBOX_WS = 'sandbox-sb1';
const sandboxExists = (exists: Set<string>) => (id: string) => !id.startsWith('sandbox-') || exists.has(id);

function task(overrides: Partial<QueuedTask> & { id: string }): QueuedTask {
    return {
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: SHUTDOWN - 60_000,
        startedAt: SHUTDOWN - 60_000,
        payload: { kind: 'chat', mode: 'autopilot', prompt: 'fix it', workspaceId: SANDBOX_WS, provider: 'claude' },
        config: {},
        repoId: SANDBOX_WS,
        ...overrides,
    } as QueuedTask;
}

function chat(id: string, overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id,
        type: 'clarification',
        promptPreview: 'fix it',
        fullPrompt: 'fix it',
        status: 'failed',
        startTime: new Date(SHUTDOWN - 60_000),
        endTime: new Date(SHUTDOWN + 360),
        error: 'Claude Code process exited with code 143',
        sdkSessionId: `sess-${id}`,
        metadata: { type: 'chat', provider: 'claude', workspaceId: SANDBOX_WS },
        ...overrides,
    } as AIProcess;
}

describe('restart intent', () => {
    let dir: string;
    let store: SqliteProcessStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-intent-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    describe('clearStaleRestartError', () => {
        it('clears only a restart-interrupted error', () => {
            expect(clearStaleRestartError(RESTART_INTERRUPTED_ERROR)).toEqual({ error: null });
            expect(clearStaleRestartError(`${RESTART_INTERRUPTED_ERROR} (Claude Code process exited with code 143)`)).toEqual({ error: null });
            expect(clearStaleRestartError('Claude Code process exited with code 1')).toEqual({});
            expect(clearStaleRestartError(undefined)).toEqual({});
            expect(clearStaleRestartError(null)).toEqual({});
        });

        /** What the follow-up executor writes when a turn completes. */
        async function completeTurn(id: string): Promise<void> {
            await store.appendConversationTurn(id, turnIndex => ({
                role: 'assistant', content: 'done', timestamp: new Date(), turnIndex, timeline: [],
            }), { additionalUpdates: current => ({ status: 'completed', endTime: new Date(), ...clearStaleRestartError(current.error) }) });
        }

        it('drops the stale restart error from the store and the API summary once a resumed turn completes', async () => {
            // queue_1797302727379-e5uka48: resumed after a restart, completed, yet still showed the error.
            await store.addProcess(chat('queue_resumed'));
            const intent = writeRestartIntent(dir, 'restart', [{ processId: 'queue_resumed', taskId: 'resumed', interruptedAt: new Date(SHUTDOWN).toISOString() }], SHUTDOWN)!;
            await classifyRestartIntent(intent, { store, workspaceExists: () => true });
            expect((await store.getProcess('queue_resumed'))?.error).toMatch(/^Interrupted by server restart/);

            await store.updateProcess('queue_resumed', { status: 'running' });
            const events: AIProcess[] = [];
            store.onProcessChange = event => { if (event.type === 'process-updated' && event.process) events.push(event.process); };
            await completeTurn('queue_resumed');
            store.onProcessChange = undefined;

            // The live event (header row only) is what the dashboard merges: it must carry no error.
            const live = events.at(-1)!;
            expect(live.status).toBe('completed');
            expect(live.error).toBeUndefined();
            expect(toProcessSummary(live).error).toBeUndefined();

            // A fresh store reads what was persisted.
            const reopened = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
            try {
                const proc = await reopened.getProcess('queue_resumed');
                expect(proc?.status).toBe('completed');
                expect(proc?.error).toBeUndefined();
                expect(toProcessSummary(proc!).error).toBeUndefined();
            } finally {
                reopened.close();
            }
        });

        it('keeps any other error on completion', async () => {
            await store.addProcess(chat('queue_other', { error: 'Claude Code process exited with code 1' }));
            await completeTurn('queue_other');
            expect((await store.getProcess('queue_other'))?.error).toBe('Claude Code process exited with code 1');
        });
    });

    describe('collectRestartIntentRuns', () => {
        it('records running runs once per chat, with workspace and provider', () => {
            const runs = collectRestartIntentRuns([
                task({ id: 't1' }),
                // A follow-up task continues an existing chat: the chat is the run.
                task({ id: 't2', payload: { kind: 'chat', prompt: 'more', processId: 'queue_t0', workspaceId: SANDBOX_WS } as any }),
                task({ id: 't3', processId: 'queue_t1' }),
                task({ id: 't4', status: 'queued' }),
            ], [], SHUTDOWN);
            expect(runs).toEqual([
                { processId: 'queue_t1', taskId: 't1', workspaceId: SANDBOX_WS, provider: 'claude', interruptedAt: new Date(SHUTDOWN).toISOString() },
                { processId: 'queue_t0', taskId: 't2', workspaceId: SANDBOX_WS, interruptedAt: new Date(SHUTDOWN).toISOString() },
            ]);
        });

        it('keeps a run whose provider child saw the signal first, not older failures', () => {
            const runs = collectRestartIntentRuns([], [
                task({ id: 'just-failed', status: 'failed', completedAt: SHUTDOWN - 200 }),
                task({ id: 'old-failure', status: 'failed', completedAt: SHUTDOWN - 60_000 }),
                task({ id: 'done', status: 'completed', completedAt: SHUTDOWN - 100 }),
                task({ id: 'cancelled', status: 'cancelled', completedAt: SHUTDOWN - 100 }),
            ], SHUTDOWN);
            expect(runs.map(r => r.processId)).toEqual(['queue_just-failed']);
        });

        it('lists a chat continued after Stop: its task is in history but its turn is live', () => {
            // Stop moves the running task to history at once. "Continue" runs the
            // next turn while that task id stays cancelled, so only the live turn shows it.
            const queue = new TaskQueueManager();
            const taskId = queue.enqueue({ type: 'chat', priority: 'normal', payload: { kind: 'chat', prompt: 'go', workspaceId: SANDBOX_WS }, config: {} } as any);
            queue.markStarted(taskId);
            queue.cancelTask(taskId);
            const other = queue.enqueue({ type: 'chat', priority: 'normal', payload: { kind: 'chat', prompt: 'b', workspaceId: SANDBOX_WS }, config: {} } as any);
            queue.markStarted(other);
            expect(queue.getRunning().map(t => t.id)).toEqual([other]);

            const live = [
                { processId: `queue_${taskId}`, provider: 'claude' },
                { processId: `queue_${other}`, provider: 'claude' },
            ];
            const queueOnly = collectRestartIntentRuns(queue.getRunning(), queue.getHistory(), SHUTDOWN);
            expect(queueOnly.map(r => r.processId)).toEqual([`queue_${other}`]);
            const runs = collectRestartIntentRuns(queue.getRunning(), queue.getHistory(), SHUTDOWN, live);
            expect(runs.map(r => r.processId)).toEqual([`queue_${other}`, `queue_${taskId}`]);
            expect(runs[1]).toEqual({ processId: `queue_${taskId}`, taskId: `queue_${taskId}`, provider: 'claude', interruptedAt: new Date(SHUTDOWN).toISOString() });
        });

        it('records live turns even when the queue cannot be read, and the queue when live turns throw', () => {
            const broken = { getRunning: () => { throw new Error('disposed'); }, getHistory: () => [] };
            expect(recordRestartIntent(dir, broken, 'shutdown', SHUTDOWN, () => [{ processId: 'queue_live' }])?.runs.map(r => r.processId))
                .toEqual(['queue_live']);
            fs.rmSync(path.join(dir, RESTART_INTENT_FILE));
            const queue = { getRunning: () => [task({ id: 'a' })], getHistory: () => [] };
            expect(recordRestartIntent(dir, queue, 'shutdown', SHUTDOWN, () => { throw new Error('gone'); })?.runs.map(r => r.processId))
                .toEqual(['queue_a']);
        });
    });

    describe('recordStartupRecovery', () => {
        it('saves swept chats into the intent once, keeping the runs already there', () => {
            expect(recordStartupRecovery(dir, [], SHUTDOWN)).toBeUndefined();
            expect(fs.existsSync(path.join(dir, RESTART_INTENT_FILE))).toBe(false);

            recordRestartIntent(dir, { getRunning: () => [task({ id: 'a' })], getHistory: () => [] }, 'restart', SHUTDOWN);
            const saved = recordStartupRecovery(dir, ['queue_swept', 'queue_a', 'queue_swept'], SHUTDOWN + 60_000);
            expect(saved?.runs.map(r => r.processId)).toEqual(['queue_a', 'queue_swept']);
            expect(saved?.runs[0].interruptedAt).toBe(new Date(SHUTDOWN).toISOString());
            expect(saved?.runs[1].interruptedAt).toBe(new Date(SHUTDOWN + 60_000).toISOString());
            expect(saved?.reason).toBe('restart');
            expect(readRestartIntent(dir)?.id).toBe(saved?.id);

            // A second save with nothing new keeps the same intent (same id to clear).
            expect(recordStartupRecovery(dir, ['queue_swept'], SHUTDOWN + 90_000)?.id).toBe(saved?.id);
        });

        it('merges candidates each once, in order', () => {
            expect(mergeRestartCandidates(['a', 'b'], ['b', 'c', 'a'])).toEqual(['a', 'b', 'c']);
        });
    });

    describe('intent file', () => {
        it('writes synchronously, merges an unconsumed intent and clears only the one read', () => {
            const first = recordRestartIntent(dir, { getRunning: () => [task({ id: 'a' })], getHistory: () => [] }, 'restart', SHUTDOWN);
            expect(first?.runs.map(r => r.processId)).toEqual(['queue_a']);
            expect(fs.existsSync(path.join(dir, RESTART_INTENT_FILE))).toBe(true);

            // A signal after the restart request: same process, earlier time and reason kept.
            const second = writeRestartIntent(dir, 'shutdown', collectRestartIntentRuns([task({ id: 'b' })], [], SHUTDOWN + 100), SHUTDOWN + 100);
            expect(second?.reason).toBe('restart');
            expect(second?.requestedAt).toBe(new Date(SHUTDOWN).toISOString());
            expect(second?.runs.map(r => r.processId)).toEqual(['queue_a', 'queue_b']);

            clearRestartIntent(dir, first!.id);
            expect(readRestartIntent(dir)?.id).toBe(second!.id);
            clearRestartIntent(dir, second!.id);
            expect(readRestartIntent(dir)).toBeUndefined();
        });

        it('still records the time when the queue cannot be read', () => {
            const intent = recordRestartIntent(dir, { getRunning: () => { throw new Error('disposed'); }, getHistory: () => [] }, 'shutdown', SHUTDOWN);
            expect(intent?.runs).toEqual([]);
            expect(readRestartIntent(dir)?.requestedAt).toBe(new Date(SHUTDOWN).toISOString());
        });

        it('ignores a corrupt file', () => {
            fs.writeFileSync(path.join(dir, RESTART_INTENT_FILE), '{not json');
            expect(readRestartIntent(dir)).toBeUndefined();
        });
    });

    describe('classifyRestartIntent', () => {
        it('marks an in-flight sandbox chat the shutdown failed as restart-interrupted', async () => {
            await store.addProcess(chat('queue_live'));
            const intent = writeRestartIntent(dir, 'shutdown', collectRestartIntentRuns([task({ id: 'live' })], [], SHUTDOWN), SHUTDOWN)!;

            const result = await classifyRestartIntent(intent, { store, workspaceExists: sandboxExists(new Set([SANDBOX_WS])) });

            expect(result.interrupted).toEqual(['queue_live']);
            const proc = await store.getProcess('queue_live');
            expect(proc?.status).toBe('failed');
            expect(proc?.error).toBe(`${RESTART_INTERRUPTED_ERROR} (Claude Code process exited with code 143)`);
        });

        it('leaves cancelled, finished, queued, deleted, archived, moved and removed-sandbox runs alone', async () => {
            await store.addProcess(chat('queue_cancelled', { status: 'cancelled', error: undefined }));
            await store.addProcess(chat('queue_done', { status: 'completed', error: undefined }));
            await store.addProcess(chat('queue_requeued', { status: 'queued', endTime: undefined }));
            await store.addProcess(chat('queue_archived', { archived: true }));
            await store.addProcess(chat('queue_moved', { metadata: { type: 'chat', workspaceId: 'sandbox-other' } }));
            await store.addProcess(chat('queue_gone_sandbox', { metadata: { type: 'chat', workspaceId: 'sandbox-removed' } }));
            const runs = collectRestartIntentRuns([
                task({ id: 'cancelled' }), task({ id: 'done' }), task({ id: 'requeued' }), task({ id: 'archived' }),
                task({ id: 'moved' }), task({ id: 'deleted' }),
                task({ id: 'gone_sandbox', repoId: 'sandbox-removed', payload: { kind: 'chat', prompt: 'x', workspaceId: 'sandbox-removed' } as any }),
            ], [], SHUTDOWN);
            const intent = writeRestartIntent(dir, 'shutdown', runs, SHUTDOWN)!;

            const result = await classifyRestartIntent(intent, { store, workspaceExists: sandboxExists(new Set([SANDBOX_WS, 'sandbox-other'])) });

            expect(result.interrupted).toEqual([]);
            expect(Object.fromEntries(result.skipped.map(s => [s.processId, s.reason]))).toEqual({
                queue_cancelled: 'cancelled',
                queue_done: 'completed',
                queue_requeued: 'queued',
                queue_archived: 'archived',
                queue_moved: 'workspace-moved',
                queue_deleted: 'deleted',
                queue_gone_sandbox: 'workspace-removed',
            });
            // Nothing was rewritten.
            expect((await store.getProcess('queue_archived'))?.error).toBe('Claude Code process exited with code 143');
        });

        it('keeps real provider failures: before the shutdown, or late with a real error', async () => {
            await store.addProcess(chat('queue_before', { endTime: new Date(SHUTDOWN - 60_000), error: 'Rate limited' }));
            await store.addProcess(chat('queue_late_real', { endTime: new Date(SHUTDOWN + 5 * 60_000), error: 'Model not available' }));
            await store.addProcess(chat('queue_late_kill', { endTime: new Date(SHUTDOWN + 5 * 60_000), error: 'Claude Code process exited with code 143' }));
            const intent = writeRestartIntent(dir, 'shutdown',
                collectRestartIntentRuns([task({ id: 'before' }), task({ id: 'late_real' }), task({ id: 'late_kill' })], [], SHUTDOWN), SHUTDOWN)!;

            const result = await classifyRestartIntent(intent, { store, workspaceExists: () => true });

            expect(result.interrupted).toEqual(['queue_late_kill']);
            expect(result.skipped).toEqual([
                { processId: 'queue_before', reason: 'provider-failure' },
                { processId: 'queue_late_real', reason: 'provider-failure' },
            ]);
            expect((await store.getProcess('queue_before'))?.error).toBe('Rate limited');
        });

        it('covers runs the orphan sweep failed (the process exited before the child)', async () => {
            await store.addProcess(chat('queue_orphan', { status: 'running', endTime: undefined, error: undefined }));
            const intent = writeRestartIntent(dir, 'restart', collectRestartIntentRuns([task({ id: 'orphan' })], [], SHUTDOWN), SHUTDOWN)!;
            const swept = await sweepOrphanedRunningProcesses(store);
            expect(swept.failedIds).toEqual(['queue_orphan']);

            const result = await classifyRestartIntent(intent, { store, workspaceExists: () => true });

            expect(result.interrupted).toEqual(['queue_orphan']);
            expect((await store.getProcess('queue_orphan'))?.error).toBe(RESTART_INTERRUPTED_ERROR);
        });

        it('is idempotent across repeated startups', async () => {
            await store.addProcess(chat('queue_live'));
            const intent = writeRestartIntent(dir, 'shutdown', collectRestartIntentRuns([task({ id: 'live' })], [], SHUTDOWN), SHUTDOWN)!;
            const deps = { store, workspaceExists: () => true };
            expect((await classifyRestartIntent(intent, deps)).interrupted).toEqual(['queue_live']);
            expect((await classifyRestartIntent(intent, deps)).interrupted).toEqual(['queue_live']);
            expect((await store.getProcess('queue_live'))?.error).toBe(`${RESTART_INTERRUPTED_ERROR} (Claude Code process exited with code 143)`);
        });
    });

    describe('startup recovery with restart resume', () => {
        let enqueued: WakeupEnqueueOptions[];
        let cancelled: string[];
        let now: number;

        const service = () => new RestartResumeService({
            store,
            getWakeups: () => ({ enqueue: (o: WakeupEnqueueOptions) => { enqueued.push(o); }, cancel: (id: string) => { cancelled.push(id); return true; } }),
            isEnabled: () => true,
            now: () => now,
        });

        /**
         * What `createExecutionServer` does at startup: sweep, save the swept
         * chats into the intent, classify, schedule, clear. `crash` stops after
         * the given step, like a server that died during recovery.
         */
        async function startup(crash?: 'after-sweep' | 'after-schedule', wakeups = service()): Promise<string[]> {
            const { failedIds } = await sweepOrphanedRunningProcesses(store, { error: 'Process orphaned by server restart' });
            const intent = recordStartupRecovery(dir, failedIds, now);
            if (crash === 'after-sweep') return failedIds;
            let ids = failedIds;
            if (intent) {
                ids = mergeRestartCandidates(failedIds, (await classifyRestartIntent(intent, { store, workspaceExists: () => true })).interrupted);
            }
            await wakeups.scheduleInterrupted(ids);
            if (crash === 'after-schedule') return ids;
            if (intent) clearRestartIntent(dir, intent.id);
            return ids;
        }

        beforeEach(() => {
            enqueued = [];
            cancelled = [];
            now = SHUTDOWN + 30_000;
        });

        it('resumes a sandbox chat a shutdown failed once, on its own session and workspace', async () => {
            await store.addProcess(chat('queue_live'));
            await store.addProcess(chat('queue_idle', { status: 'completed', error: undefined, endTime: new Date(SHUTDOWN - 3_600_000) }));
            recordRestartIntent(dir, { getRunning: () => [task({ id: 'live' })], getHistory: () => [] }, 'shutdown', SHUTDOWN);

            expect(await startup()).toEqual(['queue_live']);

            expect(enqueued).toHaveLength(1);
            expect(enqueued[0]).toMatchObject({ processId: 'queue_live', workspaceId: SANDBOX_WS });
            const state = readRestartResumeState((await store.getProcess('queue_live'))?.metadata);
            expect(state).toMatchObject({ attempt: 1, wakeupId: enqueued[0].wakeupId });
            expect(readRestartResumeState((await store.getProcess('queue_idle'))?.metadata)).toBeUndefined();
            expect(readRestartIntent(dir)).toBeUndefined();
        });

        it('a duplicate startup keeps exactly one pending resume', async () => {
            await store.addProcess(chat('queue_live'));
            recordRestartIntent(dir, { getRunning: () => [task({ id: 'live' })], getHistory: () => [] }, 'shutdown', SHUTDOWN);
            const intent = readRestartIntent(dir)!;

            // First startup schedules, then dies before clearing the intent.
            const { failedIds } = await sweepOrphanedRunningProcesses(store);
            const first = await classifyRestartIntent(intent, { store, workspaceExists: () => true });
            await service().scheduleInterrupted([...failedIds, ...first.interrupted]);
            expect(readRestartIntent(dir)?.id).toBe(intent.id);

            await startup();

            expect(enqueued).toHaveLength(2);
            expect(cancelled).toEqual([enqueued[0].wakeupId]);
            const state = readRestartResumeState((await store.getProcess('queue_live'))?.metadata);
            expect(state).toMatchObject({ attempt: 1, wakeupId: enqueued[1].wakeupId });
            expect(state?.fired).toBeFalsy();
        });

        it('repeated restarts during the resume count up and stop at the limit', async () => {
            await store.addProcess(chat('queue_live', { endTime: new Date(now + 360) }));
            for (let round = 1; round <= MAX_RESTART_RESUMES + 1; round++) {
                recordRestartIntent(dir, { getRunning: () => [task({ id: 'live' })], getHistory: () => [] }, 'restart', now);
                await startup();
                const state = readRestartResumeState((await store.getProcess('queue_live'))?.metadata);
                if (round <= MAX_RESTART_RESUMES) {
                    expect(state?.attempt).toBe(round);
                    // The resume starts when due, then the next restart cuts it off too.
                    now += RESTART_RESUME_DELAY_MS;
                    await store.updateProcess('queue_live', { status: 'running', endTime: undefined });
                    service().onProcessChanged(await store.getProcess('queue_live'));
                    await vi.waitFor(async () => expect(readRestartResumeState((await store.getProcess('queue_live'))?.metadata)?.fired).toBe(true));
                    now += 60_000;
                    await store.updateProcess('queue_live', { status: 'failed', endTime: new Date(now + 300), error: 'Claude Code process exited with code 143' });
                } else {
                    expect(state).toBeUndefined();
                }
            }
            expect(enqueued).toHaveLength(MAX_RESTART_RESUMES);
        });

        it('resumes a running chat the intent missed, and a chat both list only once', async () => {
            // The intent lists one chat; the stopped-then-continued chat is missing
            // from it but still `running` in the store.
            await store.addProcess(chat('queue_listed'));
            await store.addProcess(chat('queue_missed', { status: 'running', endTime: undefined, error: undefined }));
            await store.addProcess(chat('queue_both', { status: 'running', endTime: undefined, error: undefined }));
            recordRestartIntent(dir, { getRunning: () => [task({ id: 'listed' }), task({ id: 'both' })], getHistory: () => [] }, 'shutdown', SHUTDOWN);

            const ids = await startup();

            expect(ids.sort()).toEqual(['queue_both', 'queue_listed', 'queue_missed']);
            expect(enqueued.map(w => w.processId).sort()).toEqual(['queue_both', 'queue_listed', 'queue_missed']);
            expect(cancelled).toEqual([]);
            expect(readRestartIntent(dir)).toBeUndefined();
        });

        it('resumes with no intent at all (a crash wrote none)', async () => {
            await store.addProcess(chat('queue_running', { status: 'running', endTime: undefined, error: undefined }));
            expect(await startup()).toEqual(['queue_running']);
            expect(enqueued.map(w => w.processId)).toEqual(['queue_running']);
        });

        it('a startup that dies after its sweep: the next startup still resumes the swept chat', async () => {
            // Incident 2026-12-15: a startup failed the chat as orphaned and died
            // before scheduling; the next startup only saw the old intent.
            await store.addProcess(chat('queue_listed'));
            await store.addProcess(chat('queue_missed', { status: 'running', endTime: undefined, error: undefined }));
            recordRestartIntent(dir, { getRunning: () => [task({ id: 'listed' })], getHistory: () => [] }, 'shutdown', SHUTDOWN);

            expect(await startup('after-sweep')).toEqual(['queue_missed']);
            expect((await store.getProcess('queue_missed'))?.status).toBe('failed');
            expect(enqueued).toHaveLength(0);

            now += 14 * 60_000;
            const ids = await startup();

            expect(ids.sort()).toEqual(['queue_listed', 'queue_missed']);
            expect(enqueued.map(w => w.processId).sort()).toEqual(['queue_listed', 'queue_missed']);
            expect((await store.getProcess('queue_missed'))?.error).toMatch(/^Interrupted by server restart/);
            expect(readRestartIntent(dir)).toBeUndefined();
        });

        it('a startup that dies after scheduling: the next one re-plans without a second resume', async () => {
            await store.addProcess(chat('queue_missed', { status: 'running', endTime: undefined, error: undefined }));
            const statuses = new Map<string, 'pending' | 'fired' | 'cancelled'>();
            const tracked = () => new RestartResumeService({
                store,
                getWakeups: () => ({
                    enqueue: (o: WakeupEnqueueOptions) => { enqueued.push(o); statuses.set(o.wakeupId, 'pending'); },
                    cancel: (id: string) => {
                        if (statuses.get(id) !== 'pending') return false;
                        cancelled.push(id); statuses.set(id, 'cancelled'); return true;
                    },
                    status: (id: string) => statuses.get(id),
                }),
                isEnabled: () => true,
                now: () => now,
            });

            await startup('after-schedule', tracked());
            expect(enqueued).toHaveLength(1);
            expect(readRestartIntent(dir)?.runs.map(r => r.processId)).toEqual(['queue_missed']);

            // Its wakeup fired before this startup re-read the intent: no second resume.
            statuses.set(enqueued[0].wakeupId, 'fired');
            await startup(undefined, tracked());
            expect(enqueued).toHaveLength(1);
            expect(readRestartIntent(dir)).toBeUndefined();
        });

        it('a lost wakeup is planned again as the same attempt', async () => {
            await store.addProcess(chat('queue_missed', { status: 'running', endTime: undefined, error: undefined }));
            const lost = new RestartResumeService({
                store,
                getWakeups: () => ({ enqueue: (o: WakeupEnqueueOptions) => { enqueued.push(o); }, cancel: () => false, status: () => undefined }),
                isEnabled: () => true,
                now: () => now,
            });
            await startup('after-schedule', lost);
            await startup(undefined, lost);
            expect(enqueued).toHaveLength(2);
            expect(readRestartResumeState((await store.getProcess('queue_missed'))?.metadata)).toMatchObject({ attempt: 1, wakeupId: enqueued[1].wakeupId });
        });

        it('does not resume archived chats or chats the user stopped, completed or cancelled', async () => {
            await store.addProcess(chat('queue_archived', { status: 'running', endTime: undefined, error: undefined, archived: true } as Partial<AIProcess>));
            await store.addProcess(chat('queue_stopping', { status: 'cancelling', endTime: undefined, error: undefined }));
            await store.addProcess(chat('queue_stopped', { status: 'cancelled', error: undefined }));
            await store.addProcess(chat('queue_done', { status: 'completed', error: undefined }));
            recordRestartIntent(dir, { getRunning: () => [], getHistory: () => [] }, 'shutdown', SHUTDOWN, () => [
                { processId: 'queue_stopping' }, { processId: 'queue_stopped' }, { processId: 'queue_done' },
            ]);

            await startup();

            expect(enqueued).toHaveLength(0);
            expect((await store.getProcess('queue_stopping'))?.status).toBe('cancelled');
        });

        it('does not resume a chat the user cancelled during shutdown', async () => {
            await store.addProcess(chat('queue_cancel', { status: 'cancelling', endTime: undefined, error: undefined }));
            recordRestartIntent(dir, { getRunning: () => [task({ id: 'cancel' })], getHistory: () => [] }, 'shutdown', SHUTDOWN);

            expect(await startup()).toEqual([]);

            expect(enqueued).toHaveLength(0);
            expect((await store.getProcess('queue_cancel'))?.status).toBe('cancelled');
        });
    });
});
