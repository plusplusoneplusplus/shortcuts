/**
 * Factory for the read-only `list_workspaces` tool: lets the model discover
 * dispatchable directory IDs or read-only dashboard-visible workspace identities.
 *
 * Built alongside `send_message` (same addon, same gate) and backed by
 * the route-layer {@link WorkspaceDirectory} and owner-scoped dashboard relay. The repo list is fetched at call
 * time only — it never enters the system prompt or the tool schema.
 */

import type { DashboardDiscoveryRuntime, DashboardVisibleWorkspace, DashboardWorkspaceTarget } from '@plusplusoneplusplus/coc-shared/coc';
import type {
    WorkspaceGitSummary,
    WorkspaceGitTarget,
    WorkspaceDirectory,
    WorkspaceDirectoryEntry,
    WorkspaceDirectoryServer,
} from '../servers/workspace-directory';
import { nativeTool } from './native-tool';

export interface ListWorkspacesArgs {
    /** Case-insensitive substring over repo name and server name. */
    query?: string;
    /** Dashboard observations are read-only and separate from dispatchable directory IDs. */
    source?: 'registered' | 'dashboard';
}

export interface ListWorkspacesSuccess {
    workspaces: Array<WorkspaceDirectoryEntry & { git?: WorkspaceGitSummary }>;
    /** Every server consulted, including offline ones with zero repos. */
    servers: WorkspaceDirectoryServer[];
    /** Matching entries before the cap. */
    total: number;
    truncated: boolean;
}

export interface DashboardWorkspacesSuccess {
    source: 'dashboard';
    workspaces: Array<DashboardVisibleWorkspace & { target?: DashboardWorkspaceTarget; git?: WorkspaceGitSummary }>;
    total: number;
    truncated: boolean;
}

export type ListWorkspacesResult = ListWorkspacesSuccess | DashboardWorkspacesSuccess | { error: string };

/**
 * Git summaries of `targets`, in order: one deadline for all of them, at most
 * four owner reads in flight.
 */
async function gitSummaries(directory: WorkspaceDirectory, targets: WorkspaceGitTarget[], signal?: AbortSignal): Promise<WorkspaceGitSummary[]> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('Git summary timed out')), 4_000);
    const result: WorkspaceGitSummary[] = [];
    let next = 0;
    const stopped = new Promise<WorkspaceGitSummary>(resolve => {
        if (controller.signal.aborted) resolve({ state: 'unavailable' });
        else controller.signal.addEventListener('abort', () => resolve({ state: 'unavailable' }), { once: true });
    });
    try {
        await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
            while (next < targets.length) {
                const index = next++;
                result[index] = controller.signal.aborted ? { state: 'unavailable' }
                    : !directory.getGitSummary ? { state: 'unsupported' }
                    : await Promise.race([
                        directory.getGitSummary(targets[index], controller.signal).catch((): WorkspaceGitSummary => ({ state: 'unavailable' })),
                        stopped,
                    ]);
            }
        }));
        return result;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

export function createListWorkspacesTool(options: {
    directory: WorkspaceDirectory;
    /** Invoking workspace, never accepted from tool arguments. */
    workspaceId?: string;
    getDashboardDiscovery?: () => DashboardDiscoveryRuntime | undefined;
}) {
    const { directory, workspaceId, getDashboardDiscovery } = options;
    const tool = nativeTool<ListWorkspacesArgs>('list_workspaces', {
        served: true,
        context: () => ({ workspaceId }),
        host: {
            'directory.list': () => directory.list(),
            'dashboard.workspaces': id => getDashboardDiscovery?.()?.listWorkspaces(id),
        },
        invocationHost: invocation => ({
            'workspaces.git': targets => gitSummaries(directory, targets, invocation?.signal),
        }),
    });
    return { tool };
}
