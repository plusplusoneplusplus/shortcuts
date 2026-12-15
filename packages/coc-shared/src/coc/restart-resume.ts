/**
 * Restart resume: a chat whose turn was cut off by a server restart gets a
 * "continue" follow-up shortly after the server starts again.
 *
 * Shared by the server (which schedules the resume) and the dashboard (which
 * shows the pending resume with Resume now / Cancel).
 */

/** Id prefix of the wakeups that carry restart resumes. */
export const RESTART_RESUME_WAKEUP_PREFIX = 'restart-resume_';

/** Key of the chat metadata entry that holds a restart resume. */
export const RESTART_RESUME_METADATA_KEY = 'restartResume';

/** `metadata.restartResume` on a chat whose turn a server restart cut off. */
export interface RestartResumeState {
    /** When the startup sweep found the interrupted turn (ISO). */
    interruptedAt: string;
    /** When the resume turn is (or was) sent (ISO). */
    firesAt: string;
    /** 1 for the first resume of a request; counts up if resumes are interrupted too. */
    attempt: number;
    wakeupId: string;
    /** True once the resume turn has started; the dashboard shows nothing then. */
    fired?: boolean;
}

/** The restart resume recorded on a chat's metadata, if any. */
export function readRestartResumeState(metadata: Record<string, unknown> | undefined | null): RestartResumeState | undefined {
    const raw = metadata?.[RESTART_RESUME_METADATA_KEY];
    if (!raw || typeof raw !== 'object') return undefined;
    const state = raw as Partial<RestartResumeState>;
    return typeof state.wakeupId === 'string' && typeof state.firesAt === 'string' && typeof state.attempt === 'number'
        ? state as RestartResumeState
        : undefined;
}

/** A resume that is scheduled but has not started yet. */
export function readPendingRestartResume(metadata: Record<string, unknown> | undefined | null, status?: string): RestartResumeState | undefined {
    // The startup sweep leaves an interrupted turn failed until its resume starts.
    // Old snapshots may still carry the marker after a later turn has finished.
    if (status !== undefined && status !== 'failed') return undefined;
    const state = readRestartResumeState(metadata);
    return state && !state.fired ? state : undefined;
}
