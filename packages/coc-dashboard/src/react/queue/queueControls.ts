/**
 * Queue controls over ChatService, in proto terms: UpdateQueue for a repo's
 * queue (repo id "" = every repo's), UpdateChat `queue.*` paths for one
 * waiting task, StopChat to cancel one. Callers re-read the queue after.
 */

import { timestampFromMs, type Timestamp } from '@bufbuild/protobuf/wkt';
import { chatIdOfQueueTask, QueueScope } from '@plusplusoneplusplus/coc-api';
import type { ChatRpc } from '../api/chatRpc';

export type QueueScopeName = 'all' | 'autopilot';

/** How long a pause lasts: `durationHours` from now, or until `until` (ms or an ISO date). */
export interface PauseLength {
    durationHours?: number;
    until?: number | string;
}

const scopeOf = (name: QueueScopeName | undefined) =>
    name === 'autopilot' ? QueueScope.AUTOPILOT : name === 'all' ? QueueScope.ALL : QueueScope.UNSPECIFIED;

export function hoursFromNow(hours: number): Timestamp {
    return timestampFromMs(Date.now() + hours * 3_600_000);
}

function pauseEnd(length: PauseLength | undefined): Timestamp | undefined {
    if (length?.durationHours !== undefined) {return hoursFromNow(length.durationHours);}
    if (length?.until === undefined) {return undefined;}
    const ms = typeof length.until === 'number' ? length.until : Date.parse(length.until);
    return Number.isFinite(ms) ? timestampFromMs(ms) : undefined;
}

/** Pauses (until resumed, or for `length`) or resumes a queue; `autopilot` targets only autopilot tasks. */
export function setQueuePaused(rpc: ChatRpc, repoId: string, paused: boolean, options: { autopilot?: boolean; length?: PauseLength } = {}) {
    const until = paused ? pauseEnd(options.length) : undefined;
    return options.autopilot
        ? rpc.updateQueue({ repoId, controls: { autopilotPaused: paused, autopilotPausedUntil: until }, updateMask: { paths: ['autopilot_paused'] } })
        : rpc.updateQueue({ repoId, controls: { paused, pausedUntil: until }, updateMask: { paths: ['paused'] } });
}

/** Minutes between task starts for a scope (1 to 1440); null turns the delay off. */
export function setQueueTaskDelay(rpc: ChatRpc, repoId: string, scope: QueueScopeName, minutes: number | null) {
    return scope === 'all'
        ? rpc.updateQueue({ repoId, controls: { taskDelayMinutes: minutes ?? 0 }, updateMask: { paths: ['task_delay_minutes'] } })
        : rpc.updateQueue({ repoId, controls: { autopilotTaskDelayMinutes: minutes ?? 0 }, updateMask: { paths: ['autopilot_task_delay_minutes'] } });
}

export function skipQueueTaskDelay(rpc: ChatRpc, repoId: string, scope: QueueScopeName) {
    return rpc.updateQueue({ repoId, skipTaskDelay: scopeOf(scope) });
}

export function releaseRepoGate(rpc: ChatRpc, repoId: string) {
    return rpc.updateQueue({ repoId, releaseRepoGate: true });
}

/** Inserts a pause marker after the waiting task at `afterIndex` (-1 = at the end). */
export function addPauseMarker(rpc: ChatRpc, marker: { repoId?: string; afterIndex: number; durationHours?: number; scope?: QueueScopeName }) {
    return rpc.updateQueue({
        repoId: marker.repoId ?? '',
        addPauseMarker: { afterIndex: marker.afterIndex, durationHours: marker.durationHours ?? 0, scope: scopeOf(marker.scope) },
    });
}

export function removePauseMarker(rpc: ChatRpc, markerId: string) {
    return rpc.updateQueue({ removePauseMarkerId: markerId });
}

type QueuedTaskFields = { position?: number; priority?: string; frozen?: boolean; frozenUntil?: Timestamp; admitted?: boolean };

/** Writes the `queue.*` fields named in `paths` of one waiting task. */
function updateQueuedTask(rpc: ChatRpc, taskId: string, paths: string[], queue: QueuedTaskFields) {
    return rpc.updateChat({ chat: { id: chatIdOfQueueTask(taskId), queue: { position: -1, ...queue } }, updateMask: { paths } });
}

/** Moves a waiting task to `position` (0 = next to run). */
export function moveQueuedTask(rpc: ChatRpc, taskId: string, position: number) {
    return updateQueuedTask(rpc, taskId, ['queue.position'], { position });
}

/** Moves a waiting task to the front and raises it to high priority. */
export function moveQueuedTaskToTop(rpc: ChatRpc, taskId: string) {
    return updateQueuedTask(rpc, taskId, ['queue.position', 'queue.priority'], { position: 0, priority: 'high' });
}

/** Moves a waiting task one place up; a task already at the front stays. */
export async function moveQueuedTaskUp(rpc: ChatRpc, taskId: string) {
    const position = (await rpc.getChat({ id: chatIdOfQueueTask(taskId) })).chat?.queue?.position ?? -1;
    if (position > 0) {await moveQueuedTask(rpc, taskId, position - 1);}
}

/** Holds a waiting task back (for `forHours`, else until unfrozen), or lets it run again. */
export function freezeQueuedTask(rpc: ChatRpc, taskId: string, frozen: boolean, forHours?: number) {
    return updateQueuedTask(rpc, taskId, ['queue.frozen'], { frozen, frozenUntil: frozen && forHours !== undefined ? hoursFromNow(forHours) : undefined });
}

/** Lets a waiting task past its admission gate, or puts it back behind it. */
export function admitQueuedTask(rpc: ChatRpc, taskId: string, admitted: boolean) {
    return updateQueuedTask(rpc, taskId, ['queue.admitted'], { admitted });
}

/** Cancels a waiting or running task. */
export function cancelQueuedTask(rpc: ChatRpc, taskId: string, reason = '') {
    return rpc.stopChat({ id: chatIdOfQueueTask(taskId), reason });
}
