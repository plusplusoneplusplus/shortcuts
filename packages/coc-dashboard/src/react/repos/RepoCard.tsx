/**
 * RepoCard — single repo entry in the sidebar.
 * Shows color dot, name, branch badge, truncated path, and stats.
 */

import type { RepoData } from './repoGrouping';
import { truncatePath, isRemoteRepo, getServerHashColor } from './repoGrouping';
import { blendRemoteCloneStatus, cloneStatusColor } from '../features/remote-shell/shellModel';
import { Card, cn } from '../ui';
import { useRepoQueueStats } from '../queue/hooks/useRepoQueueStats';
import type { RemoteWorkspaceMarker } from './remoteWorkspaceAggregation';
import { useCocClient } from './cloneRouting';
import { getRepoSelectionId } from './cloneIdentity';
import { useHoverPrefetch } from './useHoverPrefetch';

interface RepoCardProps {
    repo: RepoData;
    isSelected: boolean;
    inGroup?: boolean;
    onClick: () => void;
}

export function RepoCard({ repo, isSelected, inGroup, onClick }: RepoCardProps) {
    const ws = repo.workspace;
    const color = ws.color || '#848484';
    const branch = repo.gitInfo?.branch || 'n/a';
    const gitInfoLoading = repo.gitInfoLoading ?? false;
    const pipelineCount = repo.workflows?.length || 0;
    const stats = repo.stats || { success: 0, failed: 0, running: 0 };
    const truncPath = truncatePath(ws.rootPath || '', 24);
    const taskCount = repo.taskCount || 0;
    const queueClient = useCocClient(ws);
    const queueStats = useRepoQueueStats(ws.id, queueClient, getRepoSelectionId(repo));

    // Remote-workspace distinction (AC-03): aggregated remote checkouts carry a
    // `remote` marker (server label + connection/queue, set by AC-01). Surface a
    // compact, truncated server-label badge with an inline status dot whose color
    // is the connection-first blended status (shellModel) — so a remote row is
    // scannable and an offline server reads as offline rather than disappearing
    // silently (AC-01 DoD). Local cards take none of this branch and are unchanged.
    const isRemote = isRemoteRepo(repo);
    const remote: RemoteWorkspaceMarker | null = isRemote
        ? (ws as { remote: RemoteWorkspaceMarker }).remote
        : null;
    const remoteStatus = remote ? blendRemoteCloneStatus(remote) : null;
    const isOffline = remoteStatus === 'offline';
    const serverLabel = remote?.serverLabel ? String(remote.serverLabel) : null;
    const remoteDotColor = cloneStatusColor(remoteStatus ?? undefined, color);
    const prefetchHandlers = useHoverPrefetch()({
        workspaceId: ws.id, selectionId: getRepoSelectionId(repo), client: queueClient, disabled: isSelected || isOffline,
    });

    return (
        <Card
            onClick={onClick}
            {...prefetchHandlers}
            className={cn(
                'repo-item p-1.5',
                inGroup && 'ml-4',
                isSelected && 'ring-2 ring-[#0078d4] dark:ring-[#3794ff]'
            )}
        >
            {/* Line 1 — identity: dot + name + branch badge + task count */}
            <div className="flex items-center gap-1.5">
                <span
                    className="repo-color-dot inline-block w-2.5 h-2.5 rounded-full flex-shrink-0"
                    style={{ background: color }}
                />
                <span className="repo-item-name text-xs font-medium text-[#1e1e1e] dark:text-[#cccccc] truncate">
                    {ws.name}
                </span>
                {gitInfoLoading ? (
                    <span
                        data-testid="git-info-loading"
                        className="text-[10px] px-1 py-px rounded bg-[#e0e0e0] dark:bg-[#3c3c3c] text-transparent animate-pulse flex-shrink-0 select-none"
                        aria-label="Loading branch info"
                    >
                        {'···'}
                    </span>
                ) : branch !== 'n/a' && (
                    <span className="text-[10px] px-1 py-px rounded bg-[#e0e0e0] dark:bg-[#3c3c3c] text-[#616161] dark:text-[#999] flex-shrink-0">
                        {branch}
                    </span>
                )}
                {taskCount > 0 && (
                    <span className="text-[10px] text-[#848484] flex-shrink-0">· {taskCount}</span>
                )}
                {isRemote && serverLabel && (
                    <span
                        data-testid="repo-card-remote-badge"
                        data-offline={isOffline ? 'true' : 'false'}
                        data-remote-status={remoteStatus ?? 'idle'}
                        title={isOffline
                            ? `Remote · ${serverLabel} · offline (server unreachable)`
                            : `Remote · ${serverLabel}`}
                        style={isOffline ? undefined : { color: getServerHashColor(serverLabel), backgroundColor: `${getServerHashColor(serverLabel)}1f` }}
                        className={cn(
                            'ml-auto inline-flex items-center gap-1 max-w-[96px] min-w-0 text-[9px] font-bold uppercase tracking-[0.04em] px-1 py-px rounded',
                            isOffline && 'bg-[#8c959f]/15 text-[#6e7781] dark:text-[#8c959f]'
                        )}
                    >
                        <span
                            data-testid="repo-card-remote-status-dot"
                            className="inline-block w-1.5 h-1.5 rounded-full flex-shrink-0"
                            style={{ background: remoteDotColor }}
                            aria-hidden
                        />
                        <span className="truncate">{serverLabel}</span>
                    </span>
                )}
            </div>

            {/* Line 2 — path + stats */}
            <div className="flex items-center gap-2 mt-0.5 text-[10px] text-[#848484]">
                <span className="truncate min-w-0" title={ws.rootPath || ''}>{truncPath}</span>
                <span className="flex-shrink-0">Workflows: {pipelineCount}</span>
                {(queueStats.running > 0 || queueStats.queued > 0) && (
                    <span className="queue-status flex-shrink-0" data-testid="repo-card-queue-status">
                        {queueStats.running > 0 && <span data-testid="repo-card-queue-running">⏳{queueStats.running}</span>}
                        {queueStats.running > 0 && queueStats.queued > 0 && ' '}
                        {queueStats.queued > 0 && <span data-testid="repo-card-queue-queued">⏸{queueStats.queued}</span>}
                    </span>
                )}
                <span className="repo-stat-counts ml-auto flex-shrink-0">
                    ✓{stats.success} ✗{stats.failed} ⏗{stats.running}
                </span>
            </div>
        </Card>
    );
}
