/** Select a conversation's newest execution, independent of queue/history order. */
export function latestConversationRun<T extends {
    id: string;
    processId?: string;
    createdAt?: number;
    startedAt?: number;
    payload?: { processId?: string; kind?: string };
}>(runs: readonly T[], processId: string): T | undefined {
    let latest: T | undefined;
    const ids = new Set([processId, processId.startsWith('queue_') ? processId.slice(6) : `queue_${processId}`]);
    const started = (run: T) => Math.max(run.startedAt ?? 0, run.createdAt ?? 0);
    for (const run of runs) {
        if (run.payload?.kind === 'compact' && !ids.has(run.id)) continue;
        if (!ids.has(run.id) && !ids.has(run.processId ?? '') && !ids.has(run.payload?.processId ?? '')) continue;
        if (!latest) {
            latest = run;
            continue;
        }
        // Completion time cannot order executions: an older run may settle late.
        const order = started(run) - started(latest)
            || (run.createdAt ?? 0) - (latest.createdAt ?? 0)
            || run.id.localeCompare(latest.id);
        if (order > 0) latest = run;
    }
    return latest;
}
