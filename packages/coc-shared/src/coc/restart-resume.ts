import type { RestartResumeState } from './generated-runtime-types';
export type { RestartResumeState } from './generated-runtime-types';
import { RESTART_RESUME_WAKEUP_PREFIX, RESTART_RESUME_METADATA_KEY } from './generated-runtime-types';
export { RESTART_RESUME_WAKEUP_PREFIX, RESTART_RESUME_METADATA_KEY } from './generated-runtime-types';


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
