import { encodeSegment, repoHashBase } from '../layout/routePath';
import { ensureQueueProcessId } from '../utils/queue-process-id';
import type { QueueJob } from './hooks/useRepoQueueStats';

/** Matches the existing activity selection routes. */
export function queueJobHash(routeId: string, job: QueueJob, tab = 'chats'): string {
    const id = job.processId ?? ensureQueueProcessId(job.id);
    return `${repoHashBase(routeId)}/${tab}/${encodeSegment(id)}`;
}
