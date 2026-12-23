import { getMostConstrainedProviderQuota, providerQuotaPause, type TightestProviderQuota } from '@plusplusoneplusplus/coc-native';
import type { AgentProviderId } from '@plusplusoneplusplus/coc-shared/coc';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { AgentProvidersQuotaCache } from './quota-cache';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { QueueGlobalState } from '../routes/queue-shared';

export interface QuotaPauseRule {
    enabled: boolean;
    /** Remaining-fraction threshold (0..1). Pause when remaining ≤ this. */
    threshold: number;
    action: 'autopilot' | 'all';
    /** When true (default), skip auto-pause if usageAllowedWithExhaustedQuota. */
    respectOverage: boolean;
}

export class QuotaPauseWatcher {
    private intervalTimer: ReturnType<typeof setInterval> | null = null;

    constructor(
        private readonly deps: {
            quotaCache: AgentProvidersQuotaCache;
            bridge: MultiRepoQueueRouter;
            state: QueueGlobalState;
            getRule: () => QuotaPauseRule;
            enabledProviderIds?: () => AgentProviderId[];
            intervalMs?: number;
            now?: () => number;
        },
    ) {}

    start(): void {
        if (this.intervalTimer) {
            return;
        }
        const intervalMs = this.deps.intervalMs ?? 5 * 60 * 1000;
        this.intervalTimer = setInterval(() => {
            try {
                this.evaluate();
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                getLogger().warn(LogCategory.AI, `[QuotaPauseWatcher] evaluate error: ${msg}`);
            }
        }, intervalMs);
        const timer = this.intervalTimer;
        if (typeof timer === 'object' && 'unref' in timer && typeof (timer as NodeJS.Timeout).unref === 'function') {
            (timer as NodeJS.Timeout).unref();
        }
    }

    dispose(): void {
        if (!this.intervalTimer) {
            return;
        }
        clearInterval(this.intervalTimer);
        this.intervalTimer = null;
    }

    evaluate(): void {
        const rule = this.deps.getRule();
        if (!rule.enabled) {
            return;
        }

        const quotaData = this.deps.quotaCache.getCached();
        if (!quotaData) {
            return;
        }

        const tightest = getMostConstrainedProviderQuota(quotaData, this.deps.enabledProviderIds?.())?.quotaType;
        const quota = tightest && {
            remaining: tightest.remainingPercentage,
            allowedWhenExhausted: tightest.usageAllowedWithExhaustedQuota,
            resetsAt: tightest.resetDate ? Date.parse(tightest.resetDate) : undefined,
        };
        const queues = () => this.deps.bridge.registry.getAllQueues().values();

        if (rule.action === 'autopilot') {
            this.applyRule(rule, quota, 'globalAutopilotPaused', 'globalAutopilotPausedUntil', 'globalAutopilotPauseSource',
                until => { for (const m of queues()) {m.pauseAutopilot(until);} },
                () => { for (const m of queues()) {m.resumeAutopilot();} });
        } else {
            this.applyRule(rule, quota, 'globalPaused', 'globalPausedUntil', 'globalPauseSource',
                until => { for (const m of queues()) {m.pause(until);} },
                () => { for (const m of queues()) {m.resume();} });
        }
    }

    private applyRule(
        rule: QuotaPauseRule,
        quota: TightestProviderQuota | undefined,
        pausedKey: 'globalPaused' | 'globalAutopilotPaused',
        pausedUntilKey: 'globalPausedUntil' | 'globalAutopilotPausedUntil',
        pauseSourceKey: 'globalPauseSource' | 'globalAutopilotPauseSource',
        doPause: (until: number) => void,
        doResume: () => void,
    ): void {
        const state = this.deps.state;
        const pausedByQuota = state[pausedKey] ? state[pauseSourceKey] === 'quota' : undefined;
        const { pauseUntil, resume } = providerQuotaPause(quota, rule, pausedByQuota, this.deps.now?.() ?? Date.now());

        if (pauseUntil !== undefined) {
            state[pausedKey] = true;
            state[pausedUntilKey] = pauseUntil;
            state[pauseSourceKey] = 'quota';
            doPause(pauseUntil);
            getLogger().info(
                LogCategory.AI,
                `[QuotaPauseWatcher] auto-paused (${pauseSourceKey}) until ${new Date(pauseUntil).toISOString()}`,
            );
        } else if (resume) {
            state[pausedKey] = false;
            state[pausedUntilKey] = undefined;
            state[pauseSourceKey] = undefined;
            doResume();
            getLogger().info(LogCategory.AI, `[QuotaPauseWatcher] auto-resumed (${pauseSourceKey})`);
        }
    }
}
