import { readTeamsReactionOutcome, type TeamsReactionResult } from '@plusplusoneplusplus/coc-native';
import { toQueueProcessId, type ProcessStore } from '@plusplusoneplusplus/forge';

/** Outcomes report dispatcher execution; they do not independently certify provider state. */
export async function resolveTeamsReactionOutcome(
    store: Pick<ProcessStore, 'getProcess'>,
    job: { requestId: string; workspaceId: string; processId: string; status: 'completed' | 'failed' | 'cancelled' },
    signal: AbortSignal,
): Promise<TeamsReactionResult> {
    signal.throwIfAborted();
    const { requestId, workspaceId, processId, status } = job;
    if (!/^teams-reaction-[a-zA-Z0-9_-]{1,128}$/.test(requestId)
        || processId !== toQueueProcessId(requestId) || !workspaceId) {
        throw new Error('Invalid Teams reaction outcome job.');
    }
    if (status !== 'completed') return { kind: 'task', outcome: 'rejected' };
    const process = await store.getProcess(processId);
    signal.throwIfAborted();
    if (!process) return { kind: 'task', outcome: 'rejected' };
    if (process.id !== processId || process.type !== 'chat'
        || process.metadata?.workspaceId !== workspaceId
        || process.metadata.queueTaskId !== requestId || process.metadata.mode !== 'ask') {
        throw new Error('Teams reaction outcome ownership mismatch.');
    }
    const turns = (process.conversationTurns ?? []).filter(turn => !turn.historical && !turn.displayOnly);
    const users = turns.filter(turn => turn.role === 'user');
    const answer = turns.at(-1);
    if (process.status !== 'completed' || users.length !== 1 || turns[0] !== users[0]
        || users[0].relayRequestId !== requestId || users[0].deletedAt
        || !answer || answer.role !== 'assistant' || answer.streaming || answer.interrupted || answer.deletedAt) {
        return { kind: 'task', outcome: 'rejected' };
    }
    return readTeamsReactionOutcome(answer.content, requestId) ?? { kind: 'task', outcome: 'rejected' };
}
