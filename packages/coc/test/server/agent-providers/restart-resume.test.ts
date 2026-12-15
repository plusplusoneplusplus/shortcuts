import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRestartResumeState } from '@plusplusoneplusplus/coc-shared/coc';
import {
    RestartResumeService,
    RESTART_RESUME_DELAY_MS,
    RESTART_RESUME_PROMPT,
    MAX_RESTART_RESUMES,
} from '../../../src/server/agent-providers/restart-resume';
import type { WakeupEnqueueOptions } from '../../../src/server/cron/enqueue-wakeup';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function chat(overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id: 'p1',
        type: 'clarification',
        promptPreview: '',
        fullPrompt: '',
        status: 'failed',
        startTime: new Date(NOW - 5 * MIN),
        endTime: new Date(NOW),
        error: 'Process orphaned by server restart',
        sdkSessionId: 'sess-1',
        metadata: { type: 'chat', provider: 'claude', workspaceId: 'ws1' },
        ...overrides,
    } as AIProcess;
}

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('RestartResumeService', () => {
    it('persists cleanup across database reopen and reconnect reads', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'restart-recovery-'));
        const dbPath = join(dir, 'processes.db');
        let store = new SqliteProcessStore({ dbPath });
        try {
            await store.addProcess(chat({ status: 'completed', metadata: { type: 'chat', restartResume: {
                interruptedAt: new Date(NOW).toISOString(), firesAt: new Date(NOW + RESTART_RESUME_DELAY_MS).toISOString(), attempt: 1, wakeupId: 'restart-resume_old',
            } } }));
            store.close();
            store = new SqliteProcessStore({ dbPath });
            const enqueue = vi.fn();
            const cancel = vi.fn();
            const recovery = new RestartResumeService({ store, getWakeups: () => ({ enqueue, cancel }), isEnabled: () => true });
            await recovery.scheduleInterrupted([]);
            expect(readRestartResumeState((await store.getProcess('p1'))?.metadata)).toBeUndefined();
            expect(enqueue).not.toHaveBeenCalled();
            expect(cancel).toHaveBeenCalledWith('restart-resume_old');
            store.close();
            store = new SqliteProcessStore({ dbPath });
            expect((await store.getProcess('p1'))?.metadata?.restartResume).toBeUndefined();
            expect((await store.getProcessSummaries()).entries[0].status).toBe('completed');
        } finally {
            store.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
    let enqueued: WakeupEnqueueOptions[];
    let cancelled: string[];
    let enabled: boolean;
    let wakeupsOn: boolean;
    let now: number;

    beforeEach(() => {
        enqueued = [];
        cancelled = [];
        enabled = true;
        wakeupsOn = true;
        now = NOW;
    });

    function setup(process: AIProcess, turns?: Array<{ timestamp: Date }>) {
        const processes = new Map<string, AIProcess>([[process.id, process]]);
        const store = {
            getProcess: vi.fn(async (id: string) => processes.get(id)),
            getAllProcesses: vi.fn(async () => [...processes.values()].filter(p => p.status === 'completed' || p.status === 'cancelled')),
            updateProcess: vi.fn(async (id: string, updates: Partial<AIProcess>) => {
                const current = processes.get(id);
                if (current) processes.set(id, { ...current, ...updates });
            }),
            ...(turns ? { getConversationTurns: vi.fn(async () => turns) } : {}),
        } as unknown as ProcessStore;
        const service = new RestartResumeService({
            store,
            getWakeups: () => wakeupsOn ? {
                enqueue: (opts) => { enqueued.push(opts); },
                cancel: (id) => { cancelled.push(id); return true; },
            } : undefined,
            isEnabled: () => enabled,
            now: () => now,
        });
        const change = async (p: AIProcess) => { processes.set(p.id, p); service.onProcessChanged(p); await flush(); };
        const state = () => readRestartResumeState(processes.get('p1')?.metadata as Record<string, unknown>);
        return { service, processes, change, state };
    }

    it('schedules a continue wakeup for a chat the sweep failed', async () => {
        const { service, state } = setup(chat());
        expect(await service.scheduleInterrupted(['p1'])).toBe(1);
        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]).toMatchObject({ processId: 'p1', prompt: RESTART_RESUME_PROMPT, delayMs: RESTART_RESUME_DELAY_MS, workspaceId: 'ws1' });
        expect(state()).toMatchObject({ attempt: 1, wakeupId: enqueued[0].wakeupId, firesAt: new Date(NOW + RESTART_RESUME_DELAY_MS).toISOString() });
        expect(state()?.fired).toBeUndefined();
    });

    it('skips when the setting or wakeups are off, or the chat cannot be continued', async () => {
        enabled = false;
        expect(await setup(chat()).service.scheduleInterrupted(['p1'])).toBe(0);
        enabled = true;
        wakeupsOn = false;
        expect(await setup(chat()).service.scheduleInterrupted(['p1'])).toBe(0);
        wakeupsOn = true;
        expect(await setup(chat({ sdkSessionId: undefined })).service.scheduleInterrupted(['p1'])).toBe(0);
        expect(await setup(chat({ metadata: { type: 'pipeline' } as AIProcess['metadata'] })).service.scheduleInterrupted(['p1'])).toBe(0);
        expect(await setup(chat({ status: 'completed' })).service.scheduleInterrupted(['p1'])).toBe(0);
        expect(await setup(chat()).service.scheduleInterrupted(['missing'])).toBe(0);
        expect(enqueued).toHaveLength(0);
    });

    it('resumes a chat listed twice (sweep and restart intent) once, and never an archived chat', async () => {
        const { service } = setup(chat());
        expect(await service.scheduleInterrupted(['p1', 'p1'])).toBe(1);
        expect(enqueued).toHaveLength(1);
        expect(cancelled).toEqual([]);
        expect(await setup(chat({ archived: true } as Partial<AIProcess>)).service.scheduleInterrupted(['p1'])).toBe(0);
        expect(enqueued).toHaveLength(1);
    });

    it('skips turns idle for more than 24 hours, judged by the last turn', async () => {
        const old = chat({ startTime: new Date(NOW - 30 * HOUR), endTime: undefined });
        expect(await setup(old, [{ timestamp: new Date(NOW - 25 * HOUR) }]).service.scheduleInterrupted(['p1'])).toBe(0);
        expect(await setup(old, [{ timestamp: new Date(NOW - 2 * HOUR) }]).service.scheduleInterrupted(['p1'])).toBe(1);
    });

    it('marks the resume fired when its turn starts, and clears it when the turn completes', async () => {
        const { service, processes, change, state } = setup(chat());
        await service.scheduleInterrupted(['p1']);
        now = NOW + RESTART_RESUME_DELAY_MS;
        await change({ ...processes.get('p1')!, status: 'running' });
        expect(state()?.fired).toBe(true);
        expect(cancelled).toHaveLength(0);
        await change({ ...processes.get('p1')!, status: 'completed' });
        expect(state()).toBeUndefined();
    });

    it('cancels the plan when the user continues the chat first', async () => {
        const { service, processes, change, state } = setup(chat());
        await service.scheduleInterrupted(['p1']);
        // A turn starting well before the resume is due is the user's own.
        now = NOW + 1_000;
        await change({ ...processes.get('p1')!, status: 'queued' });
        expect(state()).toBeUndefined();
        expect(cancelled).toEqual([enqueued[0].wakeupId]);
    });

    it.each(['completed', 'cancelled'] as const)('clears persisted stale recovery on startup for %s chats without scheduling work', async status => {
        const first = setup(chat());
        await first.service.scheduleInterrupted(['p1']);
        const persisted = { ...first.processes.get('p1')!, status };
        enqueued = [];
        const restarted = setup(persisted);
        await restarted.service.scheduleInterrupted([]);
        expect(restarted.state()).toBeUndefined();
        expect(enqueued).toEqual([]);
        expect(cancelled).toContain(first.state()!.wakeupId);
    });

    it('does not resume a completed chat carrying an old pending marker', async () => {
        const { service, processes, state } = setup(chat());
        await service.scheduleInterrupted(['p1']);
        processes.set('p1', { ...processes.get('p1')!, status: 'completed' });
        expect(await service.resumeNow('p1')).toBe(false);
        expect(enqueued).toHaveLength(1);
        expect(state()).toBeUndefined();
    });

    it('does not restore recovery from a delayed running event after completion', async () => {
        const { service, processes, state } = setup(chat());
        await service.scheduleInterrupted(['p1']);
        const running = { ...processes.get('p1')!, status: 'running' as const };
        processes.set('p1', { ...running, status: 'completed' });
        service.onProcessChanged(running);
        await flush();
        expect(state()).toBeUndefined();
    });

    it('counts up when a resume is cut off again and stops after the cap', async () => {
        const { service, processes, change, state } = setup(chat());
        for (let attempt = 1; attempt <= MAX_RESTART_RESUMES; attempt++) {
            expect(await service.scheduleInterrupted(['p1'])).toBe(1);
            expect(state()?.attempt).toBe(attempt);
            now += RESTART_RESUME_DELAY_MS;
            await change({ ...processes.get('p1')!, status: 'running' });
            processes.set('p1', { ...processes.get('p1')!, status: 'failed' });
        }
        expect(await service.scheduleInterrupted(['p1'])).toBe(0);
        expect(state()).toBeUndefined();
        expect(enqueued).toHaveLength(MAX_RESTART_RESUMES);
    });

    it('resumeNow fires immediately and cancel drops a pending resume', async () => {
        const { service, state } = setup(chat());
        await service.scheduleInterrupted(['p1']);
        const first = enqueued[0].wakeupId;
        expect(await service.resumeNow('p1')).toBe(true);
        expect(cancelled).toEqual([first]);
        expect(enqueued[1]).toMatchObject({ delayMs: 0, prompt: RESTART_RESUME_PROMPT });
        expect(state()?.wakeupId).toBe(enqueued[1].wakeupId);
        expect(await service.cancel('p1')).toBe(true);
        expect(state()).toBeUndefined();
        expect(await service.cancel('p1')).toBe(false);
        expect(await service.resumeNow('p1')).toBe(false);
    });
});
