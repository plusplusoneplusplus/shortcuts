/**
 * Usage-limit auto-retry.
 *
 * When a chat turn fails because its provider hit a usage limit, schedule a
 * durable wakeup into that chat for the moment the limit resets. The wakeup
 * sends a "continue" follow-up on the same provider; if that turn hits the
 * limit again, the next failure schedules the next attempt. There is no retry
 * cap: the chat keeps waiting until quota is restored, and any other outcome
 * (success, a different error, the user sending a message, a cancel) ends the
 * cycle.
 *
 * The plan is recorded on the chat as `metadata.usageLimitRetry` so the
 * dashboard can show it; the wakeup row is what makes it survive restarts.
 */

import { randomUUID } from 'crypto';
import { getProcessInfo, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProviderQuotaResult, UsageLimitRetryState } from '@plusplusoneplusplus/coc-shared/coc';
import { getExhaustedQuotaResetAt, isUsageLimitError, parseUsageLimitResetAt, readUsageLimitRetryState as readRetryStateFromMetadata, USAGE_LIMIT_RETRY_METADATA_KEY, USAGE_LIMIT_RETRY_WAKEUP_PREFIX, usageRetryChange, usageRetryPlan, type UsageRetryPlan } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { WakeupEnqueueOptions } from '../cron/enqueue-wakeup';
import { resolveActiveProvider } from '../processes/active-provider-session';

export const USAGE_LIMIT_RETRY_PROMPT =
    'Continue where you left off. Your last turn stopped because the usage limit was reached, and it has now reset.';

export interface UsageLimitRetryWakeups {
    enqueue(opts: WakeupEnqueueOptions): void;
    cancel(wakeupId: string): boolean;
    /** Saved status of a wakeup; undefined when it is not in the store. */
    status?(wakeupId: string): 'pending' | 'fired' | 'failed' | 'cancelled' | undefined;
}

export interface UsageLimitRetryDeps {
    store: ProcessStore;
    /** Wakeup plumbing; undefined when Cron & Wakeups is off. */
    getWakeups: () => UsageLimitRetryWakeups | undefined;
    /** Whether to retry this chat: the global setting, or its project's override. */
    isEnabled: (process: AIProcess) => boolean;
    /** Fresh quota for one provider, used when the error states no reset time. */
    getProviderQuota?: (provider: string) => Promise<ProviderQuotaResult | undefined>;
    now?: () => number;
    random?: () => number;
}

export function readUsageLimitRetryState(process: Pick<AIProcess, 'metadata'> | undefined): UsageLimitRetryState | undefined {
    return readRetryStateFromMetadata(process?.metadata);
}

function toIso(value: Date | string | undefined): string | undefined {
    if (!value) return undefined;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export class UsageLimitRetryService {
    private readonly now: () => number;
    private readonly random: () => number;
    /** Failures being handled right now, keyed `<processId>@<failedAt>`. */
    private readonly handling = new Set<string>();

    constructor(private readonly deps: UsageLimitRetryDeps) {
        this.now = deps.now ?? Date.now;
        this.random = deps.random ?? Math.random;
    }

    /** Process-store change hook. Never throws. */
    onProcessChanged(process: AIProcess | undefined): void {
        if (!process) return;
        void this.handle(process).catch(err => {
            getLogger().warn(LogCategory.AI, `[UsageLimitRetry] ${process.id}: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    /** Fire a pending retry now instead of at reset time. Returns false when none is pending. */
    async retryNow(processId: string): Promise<boolean> {
        const process = await getProcessInfo(this.deps.store, processId);
        const state = readUsageLimitRetryState(process);
        const wakeups = this.deps.getWakeups();
        if (!process || !state || !wakeups) return false;
        wakeups.cancel(state.wakeupId);
        const wakeupId = this.newWakeupId();
        const next = { ...state, wakeupId, firesAt: new Date(this.now()).toISOString() };
        if (!await this.writeState(processId, next, process)) return false;
        wakeups.enqueue({
            processId, wakeupId, prompt: USAGE_LIMIT_RETRY_PROMPT, delayMs: 0,
            ...this.workspaceOf(process),
        });
        return true;
    }

    /** Cancel a pending retry. Returns false when none is pending. */
    async cancel(processId: string): Promise<boolean> {
        const process = await getProcessInfo(this.deps.store, processId);
        const state = readUsageLimitRetryState(process);
        if (!state) return false;
        this.deps.getWakeups()?.cancel(state.wakeupId);
        await this.writeState(processId, undefined);
        return true;
    }

    private async handle(process: AIProcess): Promise<void> {
        const state = readUsageLimitRetryState(process);
        if (process.status === 'failed') {
            await this.handleFailure(process, state);
            return;
        }
        if (!state) return;
        const change = usageRetryChange(process.status, Date.parse(state.firesAt), this.now());
        if (change === 'cancel') await this.cancel(process.id);
        else if (change === 'clear') await this.writeState(process.id, undefined);
    }

    private async handleFailure(process: AIProcess, state: UsageLimitRetryState | undefined): Promise<void> {
        const failedAt = toIso(process.endTime);
        if (!failedAt || state?.failedAt === failedAt) return;
        if ((process.metadata?.type ?? 'chat') !== 'chat') return;
        const key = `${process.id}@${failedAt}`;
        if (this.handling.has(key)) return;

        const wakeups = this.deps.getWakeups();
        if (!this.deps.isEnabled(process) || !wakeups || !isUsageLimitError(process.error)) {
            if (state) await this.cancel(process.id);
            return;
        }

        this.handling.add(key);
        try {
            const provider = resolveActiveProvider(process);
            const plan = await this.plan(provider, process.error, state?.attempt);
            const now = this.now();

            if (state) wakeups.cancel(state.wakeupId);
            const wakeupId = this.newWakeupId();
            const next: UsageLimitRetryState = {
                provider,
                failedAt,
                firesAt: new Date(plan.firesAt).toISOString(),
                ...(plan.resetsAt !== undefined ? { resetsAt: new Date(plan.resetsAt).toISOString() } : {}),
                resetSource: plan.source,
                attempt: plan.attempt,
                wakeupId,
            };
            // The user may have gone on while the quota was read.
            if (!await this.writeState(process.id, next, process)) return;
            wakeups.enqueue({
                processId: process.id, wakeupId, prompt: USAGE_LIMIT_RETRY_PROMPT,
                delayMs: Math.max(0, plan.firesAt - now),
                ...this.workspaceOf(process),
            });
            getLogger().info(
                LogCategory.AI,
                `[UsageLimitRetry] ${process.id}: ${provider} usage limit, retry #${plan.attempt} at ${next.firesAt} (${plan.source})`,
            );
        } finally {
            this.handling.delete(key);
        }
    }

    /** The provider's quota is asked only when the error states no reset. */
    private async plan(provider: string, error: string | undefined, previousAttempt: number | undefined): Promise<UsageRetryPlan> {
        const now = this.now();
        const facts = { previousAttempt, errorReset: parseUsageLimitResetAt(error, now), now, random: this.random() };
        const stated = usageRetryPlan(facts);
        if (stated) return stated;
        let resetsAt: number | undefined;
        try {
            resetsAt = getExhaustedQuotaResetAt(await this.deps.getProviderQuota?.(provider), now);
        } catch {
            // Quota lookup is best-effort; fall through to back-off.
        }
        return usageRetryPlan({ ...facts, quota: { resetsAt } })!;
    }

    /** Store a plan, unless the chat went on since it `failed`, or drop the stored one. Returns whether it did. */
    private async writeState(processId: string, state: UsageLimitRetryState, failed: AIProcess): Promise<boolean>;
    private async writeState(processId: string, state: undefined): Promise<boolean>;
    private async writeState(processId: string, state: UsageLimitRetryState | undefined, failed?: AIProcess): Promise<boolean> {
        const current = await getProcessInfo(this.deps.store, processId);
        if (!current) return false;
        if (failed && (current.status !== 'failed' || toIso(current.endTime) !== toIso(failed.endTime))) return false;
        const metadata = { ...(current.metadata ?? { type: 'chat' }) } as NonNullable<AIProcess['metadata']>;
        if (state) metadata[USAGE_LIMIT_RETRY_METADATA_KEY] = state;
        else if (USAGE_LIMIT_RETRY_METADATA_KEY in metadata) delete metadata[USAGE_LIMIT_RETRY_METADATA_KEY];
        else return false;
        await this.deps.store.updateProcess(processId, { metadata }, current.metadata);
        return true;
    }

    private workspaceOf(process: AIProcess): { workspaceId?: string } {
        const workspaceId = process.metadata?.workspaceId;
        return typeof workspaceId === 'string' ? { workspaceId } : {};
    }

    private newWakeupId(): string {
        return `${USAGE_LIMIT_RETRY_WAKEUP_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
}
