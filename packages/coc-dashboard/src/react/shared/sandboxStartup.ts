/**
 * Sandbox startup timings, as the thread hover card and Admin > Sandboxes show them: each preparation step (measured
 * on the sandbox's host) and, for a project thread, when its first message was queued and its first run started.
 */

import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { SandboxStartup, SandboxStartupStep, SandboxThread } from '@plusplusoneplusplus/coc-api';
import { tr } from '../../i18n';

export interface StartupRow {
    label: string;
    ms: number;
    failed?: boolean;
}

export interface ThreadStartupTimes {
    /** Each timed step, in order. */
    steps: StartupRow[];
    /** The longest step, when there is more than one. */
    slowest?: StartupRow;
    /** Time from the thread's start to each milestone it reached. */
    milestones: StartupRow[];
}

const STEP_LABELS: Record<string, string> = {
    slot: tr('shared.waitForAFreePrepareSlot'),
    clone: tr('shared.clone'),
    fetch: tr('shared.fetch'),
    base: tr('shared.findBaseCommit'),
    worktree: tr('shared.createWorktree'),
    submodules: tr('shared.initSubmodules'),
    warm: tr('shared.resetPrewarmedCheckout'),
    copy: tr('shared.copyIgnoredFiles'),
    setup: tr('shared.setupCommand'),
    finish: tr('shared.finishSignInHooks'),
};

/** "320 ms", "4.2 s", "1 m 12 s", "1 h 3 m". */
export function formatStepDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} m ${s % 60} s`;
    return `${Math.floor(m / 60)} h ${m % 60} m`;
}

export function startupStepLabel(step: Pick<SandboxStartupStep, 'step' | 'repo'>): string {
    const label = STEP_LABELS[step.step] ?? step.step;
    return step.repo ? `${label} · ${step.repo}` : label;
}

/** The steps of a sandbox's startup, and the slowest one. */
export function startupSteps(startup: SandboxStartup | undefined): { steps: StartupRow[]; slowest?: StartupRow; totalMs?: number } {
    const steps = (startup?.steps ?? []).map(step => ({
        label: startupStepLabel(step), ms: Number(step.durationMs), ...(step.failed ? { failed: true } : {}),
    }));
    const slowest = steps.length > 1 ? steps.reduce((a, b) => (b.ms > a.ms ? b : a)) : undefined;
    const totalMs = startup && startup.totalMs > 0n ? Number(startup.totalMs) : undefined;
    return { steps, ...(slowest ? { slowest } : {}), ...(totalMs !== undefined ? { totalMs } : {}) };
}

const millis = (t?: Timestamp): number | undefined => (t ? timestampDate(t).getTime() : undefined);

/**
 * A project thread's startup: its sandbox's steps, and how long after the thread was recorded the sandbox was ready,
 * its first message was queued and its first run started. Undefined when nothing was timed (older threads).
 */
export function threadStartupTimes(
    thread: Pick<SandboxThread, 'startup' | 'recordMs' | 'createdAt' | 'chatQueuedAt' | 'chatStartedAt'>,
): ThreadStartupTimes | undefined {
    const { steps, slowest, totalMs } = startupSteps(thread.startup);
    const recordMs = Number(thread.recordMs ?? 0n);
    const created = millis(thread.createdAt);
    // Milestones count from the request: recording it took recordMs before createdAt.
    const since = (at?: Timestamp) => {
        const when = millis(at);
        return when !== undefined && created !== undefined ? Math.max(0, when - created) + recordMs : undefined;
    };
    const milestones: StartupRow[] = [];
    if (recordMs > 0) milestones.push({ label: tr('shared.threadRecorded'), ms: recordMs });
    if (totalMs !== undefined) {
        // A failed setup command, copy or submodule init leaves the sandbox ready; any other failed step fails it.
        const failed = (thread.startup?.steps ?? []).some(step => step.failed && step.step !== 'setup' && step.step !== 'copy' && step.step !== 'submodules');
        milestones.push({ label: failed ? tr('shared.sandboxFailed') : tr('shared.sandboxReady'), ms: totalMs + recordMs, ...(failed ? { failed: true } : {}) });
    }
    const queued = since(thread.chatQueuedAt);
    if (queued !== undefined) milestones.push({ label: tr('shared.firstMessageQueued'), ms: queued });
    const started = since(thread.chatStartedAt);
    if (started !== undefined) milestones.push({ label: tr('shared.firstRunStarted'), ms: started });
    if (steps.length === 0 && milestones.length === 0) return undefined;
    return { steps, ...(slowest ? { slowest } : {}), milestones };
}
