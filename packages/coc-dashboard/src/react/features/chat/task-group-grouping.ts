/**
 * task-group-grouping — shared helpers for grouping chat history around
 * hierarchical task groups (Ralph sessions and future group types).
 *
 * Pure utility: no React, no side effects. Groups are formed from the tasks
 * themselves; Ralph keeps its bespoke phase/title logic in
 * ralph-session-grouping but shares the helpers below.
 */

/** Generic task-group membership tag (`payload.context.taskGroup` on live tasks, `taskGroup` on history items). */
export interface TaskGroupTaskRef {
    groupId: string;
    groupType: string;
    role?: string;
    itemKey?: string;
    workspaceId?: string;
}

export function getTaskGroupRef(task: any): TaskGroupTaskRef | undefined {
    const ref = task?.payload?.context?.taskGroup ?? task?.taskGroup;
    if (!ref || typeof ref !== 'object') {return undefined;}
    const candidate = ref as Partial<TaskGroupTaskRef>;
    if (typeof candidate.groupId !== 'string' || !candidate.groupId.trim()) {return undefined;}
    if (typeof candidate.groupType !== 'string' || !candidate.groupType.trim()) {return undefined;}
    return candidate as TaskGroupTaskRef;
}

/** Resolve the group ID a task belongs to for one specific group type, from the generic tag. */
export function getTaskGroupIdForType(task: any, groupType: string): string | undefined {
    const ref = getTaskGroupRef(task);
    return ref && ref.groupType === groupType ? ref.groupId : undefined;
}

/** Activity timestamp: prefers live conversation activity, falls back to lifecycle times. */
export function getTaskTimestamp(task: any): number {
    const ts = task?.lastActivityAt
        ?? task?.endTime
        ?? task?.completedAt
        ?? task?.startedAt
        ?? task?.startTime
        ?? task?.createdAt
        ?? 0;
    return typeof ts === 'number' ? ts : +new Date(ts);
}

/**
 * End timestamp: ignores `lastActivityAt` so finished groups stop floating
 * when late server-side turn appends bump activity after completion.
 */
export function getTaskEndTimestamp(task: any): number {
    const ts = task?.endTime
        ?? task?.completedAt
        ?? task?.startedAt
        ?? task?.startTime
        ?? task?.createdAt
        ?? 0;
    return typeof ts === 'number' ? ts : +new Date(ts);
}

export function getTaskIds(task: any): string[] {
    return [task?.id, task?.processId].filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export function isUnseenTask(task: any, unseenIds?: Set<string>): boolean {
    if (!unseenIds) {return false;}
    return getTaskIds(task).some(id => unseenIds.has(id));
}
