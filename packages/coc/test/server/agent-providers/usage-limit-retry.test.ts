import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProviderQuotaResult } from '@plusplusoneplusplus/coc-shared/coc';
import {
    UsageLimitRetryService,
    USAGE_LIMIT_RETRY_PROMPT,
    readUsageLimitRetryState,
    type UsageLimitRetryDeps,
} from '../../../src/server/agent-providers/usage-limit-retry';
import type { WakeupEnqueueOptions } from '../../../src/server/cron/enqueue-wakeup';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const MIN = 60_000;

function makeStore(initial: AIProcess) {
    const processes = new Map<string, AIProcess>([[initial.id, initial]]);
    const store = {
        getProcess: vi.fn(async (id: string) => processes.get(id)),
        updateProcess: vi.fn(async (id: string, updates: Partial<AIProcess>) => {
            const current = processes.get(id);
            if (current) processes.set(id, { ...current, ...updates });
        }),
    };
    return { store: store as unknown as ProcessStore, processes };
}

function chat(overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id: 'p1',
        type: 'clarification',
        promptPreview: '',
        fullPrompt: '',
        status: 'failed',
        startTime: new Date(NOW - 5 * MIN),
        endTime: new Date(NOW - MIN),
        error: "You've hit your limit · resets 3pm",
        metadata: { type: 'chat', provider: 'claude', workspaceId: 'ws1' },
        ...overrides,
    } as AIProcess;
}

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('UsageLimitRetryService', () => {
    let enqueued: WakeupEnqueueOptions[];
    let cancelled: string[];
    let quota: ProviderQuotaResult | undefined;
    let enabled: boolean;

    beforeEach(() => {
        enqueued = [];
        cancelled = [];
        quota = undefined;
        enabled = true;
    });

    function setup(process: AIProcess, extra: Partial<UsageLimitRetryDeps> = {}) {
        const { store, processes } = makeStore(process);
        const service = new UsageLimitRetryService({
            store,
            getWakeups: () => ({
                enqueue: (opts) => { enqueued.push(opts); },
                cancel: (id) => { cancelled.push(id); return true; },
            }),
            isEnabled: () => enabled,
            getProviderQuota: async () => quota,
            now: () => NOW,
            random: () => 0,
            ...extra,
        });
        const change = async (p: AIProcess) => { processes.set(p.id, p); service.onProcessChanged(p); await flush(); };
        const state = () => readUsageLimitRetryState(processes.get('p1'));
        return { service, processes, change, state };
    }

    it('schedules a retry at the quota reset time plus a grace minute', async () => {
        quota = {
            id: 'claude',
            quotaTypes: [{ type: 'five_hour', isUnlimitedEntitlement: false, usedRequests: 100, entitlementRequests: 100,
                remainingPercentage: 0, usageAllowedWithExhaustedQuota: false, overage: 0, resetDate: '2026-12-11T15:00:00Z' }],
        };
        const { change, state } = setup(chat());
        await change(chat());

        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]).toMatchObject({ processId: 'p1', prompt: USAGE_LIMIT_RETRY_PROMPT, workspaceId: 'ws1' });
        expect(enqueued[0].delayMs).toBe(3 * 60 * MIN + MIN);
        expect(state()).toMatchObject({
            provider: 'claude', attempt: 1, resetSource: 'quota',
            resetsAt: '2026-12-11T15:00:00.000Z', firesAt: '2026-12-11T15:01:00.000Z',
            wakeupId: enqueued[0].wakeupId,
        });
    });

    it('prefers a reset time stated in the error', async () => {
        const p = chat({ error: 'Copilot is rate limited. Retry after 30 seconds.' });
        const { change, state } = setup(p);
        await change(p);
        expect(state()?.resetSource).toBe('error');
        expect(enqueued[0].delayMs).toBe(30_000 + MIN);
    });

    it('backs off when no reset time is known, doubling per attempt', async () => {
        const { change, state, processes } = setup(chat());
        await change(chat());
        expect(state()).toMatchObject({ resetSource: 'backoff', attempt: 1 });
        expect(enqueued[0].delayMs).toBe(15 * MIN);

        // The retry turn fails on the limit again.
        const again = { ...processes.get('p1')!, endTime: new Date(NOW), status: 'failed' as const };
        await change(again);
        expect(state()).toMatchObject({ attempt: 2 });
        expect(enqueued[1].delayMs).toBe(30 * MIN);
        expect(cancelled).toEqual([enqueued[0].wakeupId]);
    });

    it('ignores repeated change events for the same failure', async () => {
        const { change, processes } = setup(chat());
        await change(chat());
        await change(processes.get('p1')!);
        expect(enqueued).toHaveLength(1);
    });

    it('does nothing for other errors, non-chat processes, or when disabled', async () => {
        const other = chat({ error: 'ENOENT: no such file' });
        await setup(other).change(other);
        const ralph = chat({ metadata: { type: 'ralph' } });
        await setup(ralph).change(ralph);
        enabled = false;
        await setup(chat()).change(chat());
        expect(enqueued).toHaveLength(0);
    });

    it('asks isEnabled about the failed chat itself (per-project override)', async () => {
        const isEnabled = vi.fn().mockReturnValue(false);
        const { change } = setup(chat(), { isEnabled });
        await change(chat());
        expect(isEnabled).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
        expect(enqueued).toHaveLength(0);
    });

    it('does nothing when wakeups are unavailable', async () => {
        const { change } = setup(chat(), { getWakeups: () => undefined });
        await change(chat());
        expect(enqueued).toHaveLength(0);
    });

    it.each(['running', 'completed', 'failed'] as const)('plans no retry when the chat went on (%s) while the quota was read', async status => {
        let answer!: (quota: undefined) => void;
        const { change, state } = setup(chat(), { getProviderQuota: () => new Promise(resolve => { answer = resolve; }) });
        await change(chat());
        await change(chat({ status, endTime: status === 'running' ? undefined : new Date(NOW), error: 'Internal error' }));
        answer(undefined);
        await flush();
        expect(state()).toBeUndefined();
        expect(enqueued).toHaveLength(0);
    });

    it('retryNow sends nothing while the retry already runs', async () => {
        const { service, change, processes } = setup(chat());
        await change(chat());
        processes.set('p1', { ...processes.get('p1')!, status: 'running' });
        expect(await service.retryNow('p1')).toBe(false);
        expect(enqueued).toHaveLength(1);
    });

    it('cancels the pending retry when the user starts a turn first', async () => {
        const { change, state, processes } = setup(chat());
        await change(chat());
        const wakeupId = enqueued[0].wakeupId;
        await change({ ...processes.get('p1')!, status: 'running' });
        expect(cancelled).toEqual([wakeupId]);
        expect(state()).toBeUndefined();
    });

    it('keeps the plan while its own retry turn runs, then clears it on success', async () => {
        let clock = NOW;
        const { change, state, processes } = setup(chat(), { now: () => clock });
        await change(chat());
        clock += 16 * MIN; // past firesAt
        await change({ ...processes.get('p1')!, status: 'running' });
        expect(cancelled).toEqual([]);
        expect(state()).toBeDefined();
        await change({ ...processes.get('p1')!, status: 'completed' });
        expect(state()).toBeUndefined();
        expect(cancelled).toEqual([]);
    });

    it('stops the cycle when a retry fails with a different error', async () => {
        const { change, state, processes } = setup(chat());
        await change(chat());
        await change({ ...processes.get('p1')!, endTime: new Date(NOW), error: 'Internal error' });
        expect(state()).toBeUndefined();
        expect(enqueued).toHaveLength(1);
    });

    it('retryNow re-arms immediately and cancel clears the plan', async () => {
        const { service, change, state } = setup(chat());
        await change(chat());
        const first = enqueued[0].wakeupId;

        expect(await service.retryNow('p1')).toBe(true);
        expect(cancelled).toEqual([first]);
        expect(enqueued[1].delayMs).toBe(0);
        expect(state()?.wakeupId).toBe(enqueued[1].wakeupId);

        expect(await service.cancel('p1')).toBe(true);
        expect(cancelled).toEqual([first, enqueued[1].wakeupId]);
        expect(state()).toBeUndefined();
        expect(await service.cancel('p1')).toBe(false);
        expect(await service.retryNow('p1')).toBe(false);
    });
});
