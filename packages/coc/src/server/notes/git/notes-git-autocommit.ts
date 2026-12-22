/**
 * Notes Git Auto-Commit — in-process background timer.
 *
 * `NotesAutoCommitTimer` runs the native notes repo's commit on a `setInterval`
 * so auto-commits are silent (no shell scripts, no Activity-tab entries).
 * Calls `.unref()` on the interval so the timer does not block process exit.
 */

import { notesGitRepo } from '@plusplusoneplusplus/coc-native';

/**
 * In-process background timer that commits the notes repo at a regular interval.
 *
 * Lifecycle:
 *   1. `new NotesAutoCommitTimer(notesDir, intervalMs)`
 *   2. `start()` — begins firing; calls `.unref()` on the interval.
 *   3. `stop()` — clears the interval.
 *   4. `runOnce()` — can be called manually (e.g. for testing).
 *   5. `getLastResult()` — returns the timestamp of the last successful commit and any error.
 */
export class NotesAutoCommitTimer {
    private timer: ReturnType<typeof setInterval> | null = null;
    /** The tick's commit still running, if any. */
    private inFlight: Promise<void> | null = null;
    private lastCommittedAt: string | null = null;
    private lastError: string | null = null;

    constructor(
        private readonly notesDir: string,
        readonly intervalMs: number,
    ) {}

    start(): void {
        if (this.timer !== null) return;
        this.timer = setInterval(() => {
            // A commit runs several git commands. When they take longer than the
            // interval (Windows process spawns, short test intervals), overlapping
            // runs fight over .git/index.lock and can all fail, so a tick that
            // finds the previous commit still running skips.
            if (this.inFlight) return;
            this.inFlight = this.runOnce()
                .catch(() => { /* best-effort */ })
                .finally(() => { this.inFlight = null; });
        }, this.intervalMs);
        // Don't prevent Node.js from exiting cleanly
        if ((this.timer as any).unref) (this.timer as any).unref();
    }

    stop(): void {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    async runOnce(): Promise<void> {
        try {
            const timestamp = new Date().toISOString();
            const result = await notesGitRepo(this.notesDir).commit(`auto: ${timestamp}`);
            if (result.committed) {
                this.lastCommittedAt = timestamp;
            }
            this.lastError = null;
        } catch (err: any) {
            this.lastError = err?.message ?? String(err);
        }
    }

    getLastResult(): { committedAt: string | null; error: string | null } {
        return { committedAt: this.lastCommittedAt, error: this.lastError };
    }
}
