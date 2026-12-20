/**
 * A chat whose reply is finished but whose background work (a dev server, a
 * test run, a subagent) is still running. Either the turn stays open — the
 * provider would report the work when it ends — yet the agent itself is idle,
 * so lists must not show the chat as plain "Working"; or the turn ended and a
 * shell command it started still runs (the line then stays on the finished
 * chat until the command exits).
 *
 * The server writes {@link formatResidualTasksStatus} as the chat's live
 * status line (`metadata.liveStatus`); summaries carry it to every list, local
 * or remote, and {@link isResidualTasksStatus} lets a list tell this state
 * apart from active work without a separate wire field.
 */

export const RESIDUAL_TASKS_STATUS_PREFIX = 'Reply finished · still running: ';

export interface ResidualTask {
    type?: string;
    description?: string;
}

/** Status line naming the background work still running after the reply. */
export function formatResidualTasksStatus(tasks: readonly ResidualTask[]): string {
    const names = tasks.map(task => (task.description?.trim() || task.type?.trim() || 'task'));
    const shown = names.slice(0, 3).join(', ');
    const more = names.length > 3 ? ` +${names.length - 3} more` : '';
    return `${RESIDUAL_TASKS_STATUS_PREFIX}${shown || `${tasks.length} task${tasks.length === 1 ? '' : 's'}`}${more}`.slice(0, 200);
}

/** True when a live status line says only background work is left. */
export function isResidualTasksStatus(text: string | undefined | null): boolean {
    return typeof text === 'string' && text.startsWith(RESIDUAL_TASKS_STATUS_PREFIX);
}
