/**
 * Periodically checks for running queue tasks that appear stuck/stale
 * and force-fails them. A task is considered stale when it has been
 * running for longer than its configured timeout plus a grace period.
 * A zero timeout is unlimited and exempt from elapsed-time detection.
 *
 * This handles the case where tasks are killed externally (e.g., server
 * killed via signal, process crash) without going through the normal
 * cancellation flow, leaving them stuck in 'running' state.
 */

import { TaskQueueManager } from '@plusplusoneplusplus/forge';
import { DEFAULT_AI_TIMEOUT_MS } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { staleTaskVerdicts } from '@plusplusoneplusplus/coc-native';
import { finalizeOrphanedProcess } from './finalize-orphaned-turn';
import type { BackgroundScheduler } from '../schedule/background-scheduler';

const STALE_TASKS_JOB_ID = 'stale-tasks';

// ============================================================================
// Types
// ============================================================================

export interface StaleTaskDetectorOptions {
    /** How often to check for stale tasks, in milliseconds (default: 60000 = 1 minute) */
    checkIntervalMs?: number;
    /** Grace period added to task timeout before considering it stale (default: 300000 = 5 minutes) */
    gracePeriodMs?: number;
    /** Fallback timeout for tasks without a configured timeout (default: DEFAULT_AI_TIMEOUT_MS) */
    defaultTimeoutMs?: number;
}

const DEFAULT_CHECK_INTERVAL_MS = 60_000;    // 1 minute
const DEFAULT_GRACE_PERIOD_MS = 5 * 60_000;  // 5 minutes

// ============================================================================
// StaleTaskDetector
// ============================================================================

export class StaleTaskDetector {
    private readonly queueManager: TaskQueueManager;
    private readonly store?: ProcessStore;
    private readonly checkIntervalMs: number;
    private readonly gracePeriodMs: number;
    private readonly defaultTimeoutMs: number;
    private scheduler: BackgroundScheduler | undefined;

    constructor(
        queueManager: TaskQueueManager,
        store?: ProcessStore,
        options: StaleTaskDetectorOptions = {}
    ) {
        this.queueManager = queueManager;
        this.store = store;
        this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
        this.gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
        this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
    }

    /**
     * Start periodic stale task detection.
     */
    start(scheduler: BackgroundScheduler): void {
        if (this.scheduler) return;
        this.scheduler = scheduler;
        // The scheduler logs a failed pass; the next one still runs.
        scheduler.register({ id: STALE_TASKS_JOB_ID, when: { every: this.checkIntervalMs }, run: () => this.detectAndFailStale().then(() => undefined) });
    }

    /**
     * Stop periodic detection.
     */
    stop(): void {
        this.scheduler?.cancel(STALE_TASKS_JOB_ID);
        this.scheduler = undefined;
    }

    /**
     * Run a single detection pass — mark tasks stale when they exceed their task timeout
     * (but before the grace period expires). Does NOT force-fail tasks.
     * @returns Number of tasks newly marked stale
     */
    async detectAndMarkStale(): Promise<number> {
        const running = this.queueManager.getRunning();
        if (running.length === 0) return 0;

        let count = 0;
        const verdicts = this.verdicts(running);
        for (const [i, task] of running.entries()) {
            // Only mark stale if exceeded task timeout but not yet grace period
            if (verdicts[i].kind !== 'past-timeout') continue;
            const processId = task.processId;
            if (this.store && processId) {
                try {
                    await this.store.updateProcess(processId, { stale: true });
                } catch {
                    // Non-fatal
                }
            }
            count++;
        }

        return count;
    }

    /**
     * Run a single detection pass — check all running tasks and force-fail stale ones.
     * @returns Number of tasks force-failed
     */
    async detectAndFailStale(): Promise<number> {
        const running = this.queueManager.getRunning();
        if (running.length === 0) return 0;

        let count = 0;
        const verdicts = this.verdicts(running);
        for (const [i, task] of running.entries()) {
            const verdict = verdicts[i];
            if (verdict.kind !== 'stale') continue;
            const processId = task.processId;

            this.queueManager.forceFailTask(task.id, verdict.error);

            // Also update linked process in the store. Finalize any
            // orphaned streaming turn so the UI doesn't show perpetual
            // streaming, and so accumulated assistant content survives.
            if (this.store && processId) {
                await finalizeOrphanedProcess(this.store, processId, verdict.error);
            }

            process.stderr.write(`[StaleTaskDetector] Force-failed task ${task.id} (${task.displayName || task.type}) — running for ${verdict.elapsed}\n`);
            count++;
        }

        return count;
    }

    private verdicts(running: ReturnType<TaskQueueManager['getRunning']>) {
        return staleTaskVerdicts(running, { now: Date.now(), defaultTimeoutMs: this.defaultTimeoutMs, gracePeriodMs: this.gracePeriodMs });
    }

    /**
     * Dispose the detector — stop the timer.
     */
    dispose(): void {
        this.stop();
    }
}
