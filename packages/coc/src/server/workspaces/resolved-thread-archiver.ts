/**
 * Resolved-thread archiver — keeps a project's thread list short.
 *
 * Archives (never deletes) a project's chats that have been resolved for
 * longer than `chat.resolvedThreadArchive.days`. Age counts from the thread's
 * Resolve mark, or from its last activity when it has none (cancelled chats,
 * and chats resolved by the project's adoptedAt). Archived chats keep their
 * history: `get_conversation` reads them and `search_conversations` finds them
 * with `include_archived`.
 *
 * Kept: open threads, running/queued/cancelling chats and chats in the queue,
 * the orchestrator, pinned and bot-controlled chats, chats waiting on the
 * user (open questions or decisions), and chats with a bound pull request (PR state is not stored locally,
 * so any bound PR counts as possibly open).
 *
 * Candidates are read in pages from the unarchived terminal chats whose last
 * activity is before the cutoff (a resolve mark is never earlier than the
 * activity it resolves), and each page is archived before the next is read,
 * yielding to the event loop in between.
 */

import { dueResolvedThreads, ProjectChatsStore, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { bareTaskIdForProcess } from '../processes/record-pull-request-binding';
import { isRepoGroupWorkspaceId, readRepoGroup, type RepoGroupFile } from './repo-group-workspace';

export const RESOLVED_THREAD_ARCHIVE_EVERY_MS = 24 * 60 * 60 * 1000;
export const RESOLVED_THREAD_ARCHIVE_BATCH = 100;

const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const;

export interface ResolvedThreadArchiverDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces' | 'getProcessSummaries'> & {
        archiveProcesses(ids: string[]): void;
    };
    /** Live `chat.resolvedThreadArchive` settings, read at the start of each run. */
    settings: () => { enabled: boolean; days: number };
    /** Process ids running or queued in a workspace's queue; absent = none. */
    readActiveIds?: (workspaceId: string) => Promise<Set<string>>;
    /** Of `taskIds` (bare task ids), the ones bound to a pull request. */
    pullRequestTaskIds: (taskIds: string[]) => Set<string>;
    /** Group file reader; defaults to {@link readRepoGroup}. */
    readGroup?: (dataDir: string, groupId: string) => Pick<RepoGroupFile, 'adoptedAt' | 'threadMarks' | 'orchestratorProcessId'> | undefined;
    now?: () => number;
    batchSize?: number;
    /** Runs between pages; defaults to a `setImmediate` yield. */
    yieldBetweenBatches?: () => Promise<void>;
    log?: (message: string) => void;
}

export interface ArchiveResolvedThreadsResult {
    archived: number;
    /** Projects whose chats were read. */
    projects: number;
}

const nextTick = () => new Promise<void>(resolve => setImmediate(resolve));

export async function archiveResolvedThreads(
    deps: ResolvedThreadArchiverDeps,
    signal?: AbortSignal,
): Promise<ArchiveResolvedThreadsResult> {
    const result: ArchiveResolvedThreadsResult = { archived: 0, projects: 0 };
    const { enabled, days } = deps.settings();
    if (!enabled || !(days >= 1) || !deps.store.getProcessSummaries) return result;
    const cutoff = (deps.now?.() ?? Date.now()) - days * DAY_MS;
    const batchSize = Math.max(1, deps.batchSize ?? RESOLVED_THREAD_ARCHIVE_BATCH);
    const pause = deps.yieldBetweenBatches ?? nextTick;
    const readGroup = deps.readGroup ?? readRepoGroup;
    const projects = (await deps.store.getWorkspaces()).filter((ws: WorkspaceInfo) => isRepoGroupWorkspaceId(ws.id));
    for (const project of projects) {
        if (signal?.aborted) break;
        const group = readGroup(deps.dataDir, project.id);
        if (!group) continue;
        result.projects++;
        const active = (await deps.readActiveIds?.(project.id)) ?? new Set<string>();
        // Rows archived from a page leave the filter, so only kept rows advance the offset.
        let offset = 0;
        for (;;) {
            if (signal?.aborted) break;
            const { entries } = await deps.store.getProcessSummaries({
                workspaceId: project.id,
                status: [...TERMINAL_STATUSES],
                archived: false,
                until: new Date(cutoff),
                limit: batchSize,
                offset,
            });
            if (entries.length === 0) break;
            const due = dueResolvedThreads({ entries, group, active, cutoff });
            const bound = due.length ? deps.pullRequestTaskIds(due.map(bareTaskIdForProcess)) : new Set<string>();
            const ids = due.filter(id => !bound.has(bareTaskIdForProcess(id)));
            if (ids.length) {
                deps.store.archiveProcesses(ids);
                result.archived += ids.length;
            }
            offset += entries.length - ids.length;
            if (entries.length < batchSize) break;
            await pause();
        }
    }
    if (result.archived > 0) deps.log?.(`Archived ${result.archived} resolved project thread(s) older than ${days} day(s).`);
    return result;
}

/**
 * Of `taskIds`, the ones bound to a pull request (any repo origin). Without a
 * database nothing can be checked, so every id counts as bound and is kept.
 */
export function pullRequestTaskIdsFromDatabase(db: NativeDatabase | undefined, taskIds: string[]): Set<string> {
    return db ? new Set(new ProjectChatsStore(db).pullRequestCounts(taskIds).keys()) : new Set(taskIds);
}
