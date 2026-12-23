import { toQueueProcessId, type ProcessStore } from '@plusplusoneplusplus/forge';
import { isRalphTask, queueChatJobModes } from '@plusplusoneplusplus/coc-native';
import type { ChatMode } from '../tasks/task-types';

interface ModeJob {
    id: string;
    type?: string;
    repoId?: string;
    processId?: string;
    payload?: { processId?: string; workspaceId?: string; mode?: unknown; context?: unknown };
}

/** Compact owner-verified modes for an existing queue snapshot, without reading transcripts. */
export function projectQueueJobModes<T extends ModeJob>(store: Pick<ProcessStore, 'getDatabase'> | undefined, jobs: readonly T[]): Map<T, ChatMode | null> {
    const chats = jobs.filter(job => job.type === 'chat');
    const text = (value: unknown) => typeof value === 'string' ? value : undefined;
    const modes = queueChatJobModes(store?.getDatabase(), chats.map(job => ({
        processId: job.payload?.processId ?? job.processId ?? toQueueProcessId(job.id),
        owner: text(job.payload?.workspaceId ?? job.repoId),
        ralph: isRalphTask(job),
        mode: text(job.payload?.mode),
    })));
    return new Map(chats.map((job, index) => [job, modes[index]]));
}
