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
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProviderQuotaResult } from '@plusplusoneplusplus/coc-client';
import { getExhaustedQuotaResetAt, isUsageLimitError, parseUsageLimitResetAt } from '@plusplusoneplusplus/coc-client';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { WakeupEnqueueOptions } from '../cron/enqueue-wakeup';
import { resolveActiveProvider } from '../processes/active-provider-session';

export const USAGE_LIMIT_RETRY_METADATA_KEY = 'usageLimitRetry';
export const USAGE_LIMIT_RETRY_WAKEUP_PREFIX = 'usage-retry_';
export const USAGE_LIMIT_RETRY_PROMPT =
    'Continue where you left off. Your last turn stopped because the usage limit was reached, and it has now reset.';

/** Delay added after the stated reset so the provider has really reset. */
const RESET_GRACE_MS = 60_000;
/** Extra random spread so many waiting chats do not fire in the same second. */
const RESET_JITTER_MS = 60_000;
/** Back-off when no reset time is known: 15 min, doubling, capped at 4 h. */
const BACKOFF_BASE_MS = 15 * 60_000;
const BACKOFF_MAX_MS = 4 * 60 * 60_000;
/** A pending retry further away than this was not what started the turn. */
const OWN_FIRE_TOLERANCE_MS = 5_000;

export type UsageLimitResetSource = 'error' | 'quota' | 'backoff';

/** `metadata.usageLimitRetry` on a chat waiting for its provider's limit to reset. */
export interface UsageLimitRetryState {
    provider: string;
    /** End time of the failed turn this retry answers (dedupes change events). */
    failedAt: string;
    firesAt: string;
    /** The provider's stated reset time, when one was found. */
    resetsAt?: string;
    resetSource: UsageLimitResetSource;
    /** 1 for the first retry, counting up while the limit keeps failing turns. */
    attempt: number;
    wakeupId: string;
}

export interface UsageLimitRetryWakeups {
    enqueue(opts: WakeupEnqueueOptions): void;
    cancel(wakeupId: string): boolean;
}

export interface UsageLimitRetryDeps {
    store: ProcessStore;
    /** Wakeup plumbing; undefined when Cron & Wakeups is off. */
    getWakeups: () => UsageLimitRetryWakeups | undefined;
    isEnabled: () => boolean;
    /** Fresh quota for one provider, used when the error states no reset time. */
    getProviderQuota?: (provider: string) => Promise<ProviderQuotaResult | undefined>;
    now?: () => number;
    random?: () => number;
}

export function readUsageLimitRetryState(process: Pick<AIProcess, 'metadata'> | undefined): UsageLimitRetryState | undefined {
    const raw = process?.metadata?.[USAGE_LIMIT_RETRY_METADATA_KEY];
    if (!raw || typeof raw !== 'object') return undefined;
    const state = raw as Partial<UsageLimitRetryState>;
    return typeof state.wakeupId === 'string' && typeof state.firesAt === 'string' ? state as UsageLimitRetryState : undefined;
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
        const process = await this.deps.store.getProcess(processId);
        const state = readUsageLimitRetryState(process);
        const wakeups = this.deps.getWakeups();
        if (!process || !state || !wakeups) return false;
        wakeups.cancel(state.wakeupId);
        const wakeupId = this.newWakeupId();
        await this.writeState(processId, { ...state, wakeupId, firesAt: new Date(this.now()).toISOString() });
        wakeups.enqueue({
            processId, wakeupId, prompt: USAGE_LIMIT_RETRY_PROMPT, delayMs: 0,
            ...this.workspaceOf(process),
        });
        return true;
    }

    /** Cancel a pending retry. Returns false when none is pending. */
    async cancel(processId: string): Promise<boolean> {
        const process = await this.deps.store.getProcess(processId);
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
        const firesAt = Date.parse(state.firesAt);
        const firesLater = Number.isFinite(firesAt) && firesAt > this.now() + OWN_FIRE_TOLERANCE_MS;
        if (process.status === 'running' || process.status === 'queued') {
            // A turn started before our wakeup was due: the user resumed the chat.
            if (firesLater) await this.cancel(process.id);
        } else if (process.status === 'completed' || process.status === 'cancelled') {
            if (firesLater) this.deps.getWakeups()?.cancel(state.wakeupId);
            await this.writeState(process.id, undefined);
        }
    }

    private async handleFailure(process: AIProcess, state: UsageLimitRetryState | undefined): Promise<void> {
        const failedAt = toIso(process.endTime);
        if (!failedAt || state?.failedAt === failedAt) return;
        if ((process.metadata?.type ?? 'chat') !== 'chat') return;
        const key = `${process.id}@${failedAt}`;
        if (this.handling.has(key)) return;

        const wakeups = this.deps.getWakeups();
        if (!this.deps.isEnabled() || !wakeups || !isUsageLimitError(process.error)) {
            if (state) await this.cancel(process.id);
            return;
        }

        this.handling.add(key);
        try {
            const provider = resolveActiveProvider(process);
            const attempt = (state?.attempt ?? 0) + 1;
            const { resetsAt, source } = await this.resolveReset(provider, process.error, attempt);
            const now = this.now();
            const firesAtMs = source === 'backoff'
                ? resetsAt
                : Math.max(now, resetsAt) + RESET_GRACE_MS + Math.floor(this.random() * RESET_JITTER_MS);

            if (state) wakeups.cancel(state.wakeupId);
            const wakeupId = this.newWakeupId();
            const next: UsageLimitRetryState = {
                provider,
                failedAt,
                firesAt: new Date(firesAtMs).toISOString(),
                ...(source !== 'backoff' ? { resetsAt: new Date(resetsAt).toISOString() } : {}),
                resetSource: source,
                attempt,
                wakeupId,
            };
            await this.writeState(process.id, next);
            wakeups.enqueue({
                processId: process.id, wakeupId, prompt: USAGE_LIMIT_RETRY_PROMPT,
                delayMs: Math.max(0, firesAtMs - now),
                ...this.workspaceOf(process),
            });
            getLogger().info(
                LogCategory.AI,
                `[UsageLimitRetry] ${process.id}: ${provider} usage limit, retry #${attempt} at ${next.firesAt} (${source})`,
            );
        } finally {
            this.handling.delete(key);
        }
    }

    private async resolveReset(provider: string, error: string | undefined, attempt: number): Promise<{ resetsAt: number; source: UsageLimitResetSource }> {
        const now = this.now();
        const fromError = parseUsageLimitResetAt(error, now);
        if (fromError !== undefined && fromError > now) return { resetsAt: fromError, source: 'error' };
        try {
            const quota = await this.deps.getProviderQuota?.(provider);
            const fromQuota = getExhaustedQuotaResetAt(quota, now);
            if (fromQuota !== undefined) return { resetsAt: fromQuota, source: 'quota' };
        } catch {
            // Quota lookup is best-effort; fall through to back-off.
        }
        const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt - 1, 10));
        return { resetsAt: now + backoff, source: 'backoff' };
    }

    private async writeState(processId: string, state: UsageLimitRetryState | undefined): Promise<void> {
        const current = await this.deps.store.getProcess(processId);
        if (!current) return;
        const metadata = { ...(current.metadata ?? { type: 'chat' }) } as NonNullable<AIProcess['metadata']>;
        if (state) metadata[USAGE_LIMIT_RETRY_METADATA_KEY] = state;
        else if (USAGE_LIMIT_RETRY_METADATA_KEY in metadata) delete metadata[USAGE_LIMIT_RETRY_METADATA_KEY];
        else return;
        await this.deps.store.updateProcess(processId, { metadata });
    }

    private workspaceOf(process: AIProcess): { workspaceId?: string } {
        const workspaceId = process.metadata?.workspaceId;
        return typeof workspaceId === 'string' ? { workspaceId } : {};
    }

    private newWakeupId(): string {
        return `${USAGE_LIMIT_RETRY_WAKEUP_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
}
