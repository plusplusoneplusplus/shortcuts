import type { ClientGoalCheck, ClientTimelineItem } from '../../../types/dashboard';

/** The `/goal` checks recorded on a turn's timeline, in order. */
export function goalChecks(timeline: ClientTimelineItem[] | undefined): ClientGoalCheck[] {
    return (timeline ?? [])
        .filter(item => item.type === 'goal-check' && item.goalCheck)
        .map(item => item.goalCheck!);
}

/** One line of text for a goal check. */
export function describeGoalCheck(check: ClientGoalCheck, streaming: boolean): string {
    const reason = check.reason ? ` · ${check.reason}` : '';
    switch (check.phase) {
        case 'checking': return streaming ? `Round ${check.round} · Checking the goal…` : `Round ${check.round} · Goal check did not finish`;
        case 'not_met': return `Round ${check.round} · Not met yet${reason}`;
        case 'met': return `Goal met after ${check.round} ${check.round === 1 ? 'round' : 'rounds'}${reason}`;
        case 'impossible': return `Goal impossible${reason}`;
        case 'error': return `Goal stopped${reason}`;
    }
}

/**
 * Add a goal check to a timeline, or update the item with the same id in
 * place (fields the update leaves out are kept).
 */
export function upsertGoalCheckTimelineItem(
    timeline: ClientTimelineItem[],
    goalCheck: ClientGoalCheck,
): ClientTimelineItem[] {
    const index = timeline.findIndex(item => item.type === 'goal-check' && item.goalCheck?.id === goalCheck.id);
    if (index === -1) {
        return [...timeline, { type: 'goal-check', timestamp: new Date().toISOString(), goalCheck }];
    }
    const next = [...timeline];
    next[index] = { ...next[index], goalCheck: { ...next[index].goalCheck!, ...goalCheck } };
    return next;
}
