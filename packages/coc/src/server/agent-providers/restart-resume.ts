/**
 * Restart resume.
 *
 * At startup the orphan sweep fails every chat that was mid-turn when the
 * server stopped. For each of those chats this schedules a durable wakeup that
 * sends a "continue" follow-up on the chat's own provider session a few
 * seconds later, so work cut off by a deploy or crash picks up on its own.
 *
 * Limits: only turns active in the last 24 hours, at most
 * {@link MAX_RESTART_RESUMES} resumes in a row (a resume that is itself cut
 * off counts up), and nothing when Cron & Wakeups is off or the setting is off.
 * A user message before the wakeup fires, a finished turn, or Cancel ends it.
 *
 * The plan is recorded as `metadata.restartResume` so clients can show it.
 */

import { randomUUID } from 'crypto';
import { getProcessInfo, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';
import { type RestartResumeState } from '@plusplusoneplusplus/coc-shared/coc';
import { readRestartResumeState, RESTART_RESUME_METADATA_KEY, RESTART_RESUME_WAKEUP_PREFIX } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { WakeupEnqueueOptions } from '../cron/enqueue-wakeup';

export const RESTART_RESUME_PROMPT =
    'Continue where you left off. The CoC server restarted during your last turn, so it stopped partway. '
    + 'Check the current state of files and commands before repeating work.';

/** Wait after startup so providers and remote connections are ready. */
export const RESTART_RESUME_DELAY_MS = 10_000;
/** Turns idle longer than this are not resumed. */
export const RESTART_RESUME_WINDOW_MS = 24 * 60 * 60_000;
/** Resumes in a row before giving up (a crash loop must not spin forever). */
export const MAX_RESTART_RESUMES = 2;
/** A turn that starts this close to the planned time is the resume itself. */
const OWN_FIRE_TOLERANCE_MS = 5_000;

export interface RestartResumeWakeups {
    enqueue(opts: WakeupEnqueueOptions): void;
    cancel(wakeupId: string): boolean;
    /** Saved status of a wakeup; undefined when it is not in the store. */
    status?(wakeupId: string): 'pending' | 'fired' | 'failed' | 'cancelled' | undefined;
}

export interface RestartResumeDeps {
    store: ProcessStore;
    /** Wakeup plumbing; undefined when Cron & Wakeups is off. */
    getWakeups: () => RestartResumeWakeups | undefined;
    isEnabled: () => boolean;
    now?: () => number;
}

function toMs(value: Date | string | undefined | null): number | undefined {
    if (!value) return undefined;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
}

export class RestartResumeService {
    private readonly now: () => number;

    constructor(private readonly deps: RestartResumeDeps) {
        this.now = deps.now ?? Date.now;
    }

    /**
     * Schedule resumes for the chats the startup sweep failed. Never throws.
     * Returns how many were scheduled.
     */
    async scheduleInterrupted(processIds: readonly string[]): Promise<number> {
        // Reconcile markers saved by an earlier server, even when this startup
        // did not interrupt that chat. Completion must survive reconnect/restart.
        try {
            for (const process of await this.deps.store.getAllProcesses({ status: ['completed', 'cancelled'], exclude: ['conversation', 'toolCalls'] })) {
                if (readRestartResumeState(process.metadata)) await this.handleChange(process);
            }
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[RestartResume] Could not reconcile saved recovery: ${err instanceof Error ? err.message : String(err)}`);
        }
        let scheduled = 0;
        // The sweep and the restart intent can both list a chat: one resume each.
        for (const id of new Set(processIds)) {
            try {
                if (await this.scheduleOne(id)) scheduled++;
            } catch (err) {
                getLogger().warn(LogCategory.AI, `[RestartResume] ${id}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (scheduled > 0) getLogger().info(LogCategory.AI, `[RestartResume] scheduled ${scheduled} chat resume(s)`);
        return scheduled;
    }

    /** Process-store change hook. Never throws. */
    onProcessChanged(process: AIProcess | undefined): void {
        if (!process || !readRestartResumeState(process.metadata)) return;
        void this.handleChange(process).catch(err => {
            getLogger().warn(LogCategory.AI, `[RestartResume] ${process.id}: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    /** Send a pending resume now. Returns false when none is pending. */
    async resumeNow(processId: string): Promise<boolean> {
        const process = await this.readHeader(processId);
        const state = readRestartResumeState(process?.metadata as Record<string, unknown> | undefined);
        const wakeups = this.deps.getWakeups();
        if (!process || !state || state.fired || !wakeups) return false;
        if (process.status !== 'failed') {
            await this.handleChange(process);
            return false;
        }
        wakeups.cancel(state.wakeupId);
        const wakeupId = this.newWakeupId();
        await this.writeState(processId, { ...state, wakeupId, firesAt: new Date(this.now()).toISOString() });
        wakeups.enqueue({ processId, wakeupId, prompt: RESTART_RESUME_PROMPT, delayMs: 0, ...this.workspaceOf(process) });
        return true;
    }

    /** Cancel a pending resume. Returns false when none is pending. */
    async cancel(processId: string): Promise<boolean> {
        const process = await this.readHeader(processId);
        const state = readRestartResumeState(process?.metadata as Record<string, unknown> | undefined);
        if (!state || state.fired) return false;
        this.deps.getWakeups()?.cancel(state.wakeupId);
        await this.writeState(processId, undefined);
        return true;
    }

    private async scheduleOne(processId: string): Promise<boolean> {
        const wakeups = this.deps.getWakeups();
        if (!wakeups || !this.deps.isEnabled()) return false;
        const process = await this.readHeader(processId);
        if (!process || process.status !== 'failed' || process.archived) return false;
        if ((process.metadata?.type ?? 'chat') !== 'chat') return false;
        if (!process.sdkSessionId) return false; // nothing to continue

        const now = this.now();
        const lastActive = await this.lastActivityMs(process);
        if (lastActive === undefined || now - lastActive > RESTART_RESUME_WINDOW_MS) return false;

        const previous = readRestartResumeState(process.metadata as Record<string, unknown> | undefined);
        if (previous && !previous.fired && !wakeups.cancel(previous.wakeupId)) {
            // An earlier startup planned this resume (this one restarted during
            // recovery). Its wakeup already fired: the "continue" is on its way,
            // so another would resume twice. Cancelled: someone stopped it. A
            // missing or failed wakeup is planned again below.
            const status = wakeups.status?.(previous.wakeupId);
            if (status === 'fired' || status === 'cancelled') return false;
        }
        // Re-planning an unfired resume is the same attempt, not a new one.
        const attempt = previous ? (previous.fired ? previous.attempt + 1 : previous.attempt) : 1;
        if (attempt > MAX_RESTART_RESUMES) {
            await this.writeState(processId, undefined);
            getLogger().warn(LogCategory.AI, `[RestartResume] ${processId}: cut off ${attempt} times in a row, not resuming`);
            return false;
        }

        const wakeupId = this.newWakeupId();
        const state: RestartResumeState = {
            interruptedAt: new Date(now).toISOString(),
            firesAt: new Date(now + RESTART_RESUME_DELAY_MS).toISOString(),
            attempt,
            wakeupId,
        };
        await this.writeState(processId, state);
        wakeups.enqueue({
            processId, wakeupId, prompt: RESTART_RESUME_PROMPT,
            delayMs: RESTART_RESUME_DELAY_MS, ...this.workspaceOf(process),
        });
        return true;
    }

    private async handleChange(process: AIProcess): Promise<void> {
        // A previous event may have awaited a store read while this chat
        // finished. Never restore a fired marker from an older running event.
        process = await this.readHeader(process.id) ?? process;
        const state = readRestartResumeState(process.metadata as Record<string, unknown> | undefined);
        if (!state) return;
        if (process.status === 'running' || process.status === 'queued') {
            if (state.fired) return;
            const firesAt = Date.parse(state.firesAt);
            if (Number.isFinite(firesAt) && firesAt > this.now() + OWN_FIRE_TOLERANCE_MS) {
                // The user continued the chat before the resume was due.
                await this.cancel(process.id);
            } else {
                await this.writeState(process.id, { ...state, fired: true });
            }
        } else if (process.status === 'completed' || process.status === 'cancelled') {
            if (!state.fired) this.deps.getWakeups()?.cancel(state.wakeupId);
            await this.writeState(process.id, undefined);
        }
        // 'failed': keep the state. A later restart sweep counts the attempt up;
        // any other failure leaves a fired marker that the next success clears.
    }

    /** Latest of the last turn's timestamp, the process end time and its start time. */
    private async lastActivityMs(process: AIProcess): Promise<number | undefined> {
        let turnMs: number | undefined;
        try {
            const turns = typeof this.deps.store.getConversationTurns === 'function'
                ? await this.deps.store.getConversationTurns(process.id)
                : process.conversationTurns;
            const last = turns?.[turns.length - 1];
            turnMs = toMs(last?.timestamp as Date | string | undefined);
        } catch {
            // Fall back to process timestamps.
        }
        const candidates = [turnMs, toMs(process.endTime as Date | string | undefined), toMs(process.startTime as Date | string | undefined)]
            .filter((ms): ms is number => ms !== undefined);
        return candidates.length ? Math.max(...candidates) : undefined;
    }

    private async writeState(processId: string, state: RestartResumeState | undefined): Promise<void> {
        const current = await this.readHeader(processId);
        if (!current) return;
        if (state && (current.status === 'completed' || current.status === 'cancelled')) {
            this.deps.getWakeups()?.cancel(state.wakeupId);
            state = undefined;
        }
        const metadata = { ...(current.metadata ?? { type: 'chat' }) } as NonNullable<AIProcess['metadata']>;
        if (state) metadata[RESTART_RESUME_METADATA_KEY] = state;
        else if (RESTART_RESUME_METADATA_KEY in metadata) delete metadata[RESTART_RESUME_METADATA_KEY];
        else return;
        await this.deps.store.updateProcess(processId, { metadata });
    }

    /** Every read here needs status and metadata only, never the turns. */
    private readHeader(processId: string): Promise<AIProcess | undefined> {
        return getProcessInfo(this.deps.store, processId);
    }

    private workspaceOf(process: AIProcess): { workspaceId?: string } {
        const workspaceId = process.metadata?.workspaceId;
        return typeof workspaceId === 'string' ? { workspaceId } : {};
    }

    private newWakeupId(): string {
        return `${RESTART_RESUME_WAKEUP_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
}
