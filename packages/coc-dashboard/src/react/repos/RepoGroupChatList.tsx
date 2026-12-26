/**
 * RepoGroupChatList — the repo group's combined chat list (canvas option B).
 *
 * A member row carries a plain, muted `repo /` prefix on the title line; group-owned rows show only the title.
 *
 * Mutations always target the row or run's concrete source owner.
 */
import { useMemo, useState } from 'react';
import { cn, Dialog } from '../ui';
import { applyRepoGroupChatAction, applyRepoGroupQueueControl, groupChatActionAllowed, type RepoGroupChatAction, type RepoGroupChatActionResult } from './repoGroupChatActions';
import { groupRepoGroupChatRows } from './repoGroupChatHierarchy';
import { useRepoGroupChatHierarchy } from './useRepoGroupChatHierarchy';
import { RepoGroupChatContainer, type RepoGroupChatRowOptions } from './RepoGroupChatContainer';
import { buildRepoGroupChatHash } from '../layout/dashboardRoutes';
import { repoHashBase } from '../layout/routePath';
import { buildRemoteCloneKey, parseRemoteCloneKey } from './cloneIdentity';
import { formatRelativeTime, statusLabel } from '../utils/format';
import { getTaskModeKey, getTaskModeLabel } from '../features/chat/ChatListPane';
import { getChatRowTitle } from '../features/chat/chatRowHelpers';
import { getTaskTimestamp } from '../features/chat/task-group-grouping';
import { useTaskGroupExpansion } from '../features/chat/task-group-expansion';
import { getTaskChatProvider } from '../features/chat/ProviderBadge';
import {
    CHAT_ROW_LAYOUT_CLASSES,
    CHAT_ROW_SELECTED_CLASSES,
    getChatRowDotClasses,
    getChatRowModeBadgeClasses,
} from '../features/chat/chat-row-style';
import type { RepoGroupChatFeedState } from './useRepoGroupChatFeed';
import type { RepoGroupChatFeedFilters } from './useRepoGroupChatFeed';
import { RepoGroupChatFilters } from './RepoGroupChatFilters';
import type { RepoGroupChatRow } from './repoGroupChatFeed';
import {
    buildRepoGroupOwnerLabels,
    isUnseenGroupChat,
    partitionPinnedRows,
    type RepoGroupOwnerLabel,
} from './repoGroupChatRowLabels';
import { tr } from '../../i18n';

export interface RepoGroupChatListProps {
    feed: Pick<RepoGroupChatFeedState, 'model' | 'status' | 'error' | 'loadingMore' | 'loadMore'>;
    /** Owning server, named in the header and every row's owner details. */
    serverLabel: string;
    selectedKey: string | null;
    onSelect: (row: RepoGroupChatRow) => void;
    filters?: RepoGroupChatFeedFilters;
    onFiltersChange?: (filters: RepoGroupChatFeedFilters) => void;
    baseUrl?: string;
    refresh?: () => Promise<void>;
    groupSelectionId?: string;
}

type SectionKey = 'running' | 'queued' | 'pinned' | 'history' | 'search';

const SECTION_LABELS: Record<SectionKey, string> = {
    running: tr('repos.running'),
    queued: tr('repos.queued'),
    pinned: tr('repos.pinned'),
    history: tr('repos.history'),
    search: tr('repos.searchResults'),
};

function rowTime(row: RepoGroupChatRow): string {
    const item = row.item;
    if (row.section === 'running') return statusLabel('running', item?.type);
    const ts = item?.completedAt ?? item?.endTime ?? item?.startedAt ?? item?.startTime ?? item?.createdAt;
    return ts ? formatRelativeTime(new Date(ts).toISOString()) : '';
}

function GroupChatRow({ row, owner, serverLabel, selected, onSelect, snippet, unavailable, groupSelectionId,
    isGroupChild, leadingElement }: {
    row: RepoGroupChatRow;
    owner: RepoGroupOwnerLabel | undefined;
    serverLabel: string;
    selected: boolean;
    onSelect: (row: RepoGroupChatRow) => void;
    snippet?: string;
    unavailable?: boolean;
    groupSelectionId?: string;
} & RepoGroupChatRowOptions) {
    const task = row.item;
    const isRunning = row.section === 'running';
    const isQueued = row.section === 'queued';
    const isFailed = !isRunning && task?.status === 'failed';
    const isUnseen = isUnseenGroupChat(row);
    const isPinned = !!task?.pinnedAt && !isQueued;
    const title = getChatRowTitle(task);
    const ownerName = owner?.full ?? row.ownerName ?? row.ownerWorkspaceId;
    const ownerDetails = `${ownerName} · ${serverLabel}`;
    const modeKey = getTaskModeKey(task);
    return (
        <div
            role="option"
            tabIndex={0}
            aria-selected={selected}
            aria-label={`${title} — ${ownerDetails}${unavailable ? ' — unavailable' : ''}${snippet ? ` — ${snippet}` : ''}`}
            title={`${title}\n${snippet ? `${snippet}\n` : ''}${ownerDetails}`}
            className={cn(
                CHAT_ROW_LAYOUT_CLASSES,
                'outline-none focus-visible:ring-2 focus-visible:ring-accent/60',
                task?.archived && 'opacity-70',
                isPinned && 'border-l-2 border-l-amber-400 dark:border-l-amber-500',
                selected && CHAT_ROW_SELECTED_CLASSES,
                isGroupChild && !isPinned && 'border-l-2 border-l-line dark:border-l-line-dark',
            )}
            onClick={() => onSelect(row)}
            onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(row);
                }
            }}
            data-testid="repo-group-chat-row"
            data-chat-key={row.key}
            data-owner={row.ownerWorkspaceId}
            data-owner-role={row.ownerRole}
            data-section={row.section}
            data-unseen={isUnseen || undefined}
            data-unavailable={unavailable || undefined}
            data-group-child={isGroupChild || undefined}
        >
            {leadingElement ?? <span
                className={getChatRowDotClasses({ isRunning, isQueued, isFailed, provider: getTaskChatProvider(task) })}
                aria-hidden="true"
            />}
            <span className={getChatRowModeBadgeClasses(modeKey, isGroupChild)} aria-hidden="true">{getTaskModeLabel(task)}</span>
            <span className="min-w-0 flex items-center gap-1 overflow-hidden">
                {isUnseen && (
                    <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-accent dark:bg-accent-dark" data-testid="unseen-dot" />
                )}
                {isPinned && (
                    <span className="shrink-0 text-[10px] text-amber-500 dark:text-amber-400" aria-hidden="true">📌</span>
                )}
                {owner?.prefix && (
                    <span
                        className="shrink-0 whitespace-nowrap text-ink-faint dark:text-[#8f8f8f]"
                        data-testid="repo-group-chat-owner-prefix"
                    >
                        {owner.prefix} /
                    </span>
                )}
                <span
                    className={cn(
                        'chat-title truncate text-ink dark:text-ink-dark',
                        isUnseen && 'font-semibold',
                        isFailed && 'text-red-700 dark:text-red-400',
                    )}
                >
                    {title}
                    {unavailable && <span className="ml-1 text-amber-700 text-[10px]">{tr('repos.unavailable')}</span>}
                    {snippet && <span className="ml-2 font-normal text-ink-faint" data-testid="repo-group-search-snippet">{snippet}</span>}
                </span>
                {groupSelectionId && task.parentProcessId && task.parentOwnerWorkspaceId
                    && (task.parentOwnerWorkspaceId !== row.ownerWorkspaceId || snippet) && <a
                        className="text-[10px] text-ink-faint shrink-0"
                        onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}
                        href={task.parentOwnerWorkspaceId === task.groupWorkspaceId
                            ? repoHashBase(groupSelectionId) + '/chats/' + encodeURIComponent(task.parentProcessId)
                            : buildRepoGroupChatHash(groupSelectionId, task.parentOwnerWorkspaceId, task.parentProcessId)}>
                        {task.parentOwnerWorkspaceId !== row.ownerWorkspaceId ? tr('repos.delegatedFrom') : tr('repos.parentChat')}
                    </a>}
            </span>
            <span className="chat-row-when text-[10.5px] font-mono tabular-nums whitespace-nowrap text-ink-faint dark:text-ink-dark-faint">
                {rowTime(row)}
            </span>
        </div>
    );
}

export function RepoGroupChatList({ feed, serverLabel, selectedKey, onSelect, filters, onFiltersChange, baseUrl, refresh, groupSelectionId }: RepoGroupChatListProps) {
    const { model, status, error, loadingMore, loadMore } = feed;
    const [collapsed, setCollapsed] = useState<Set<SectionKey>>(() => new Set());
    const hierarchy = useRepoGroupChatHierarchy(model, baseUrl, !!filters?.q?.trim());
    const expansion = useTaskGroupExpansion(model ? `${model.serverKey}|${model.groupId}` : undefined);
    const [collapsedSpawned, setCollapsedSpawned] = useState<Record<string, Set<string>>>({});
    const [selecting, setSelecting] = useState(false);
    const [selection, setSelection] = useState<Set<string>>(() => new Set());
    const [pendingAction, setPendingAction] = useState<RepoGroupChatAction | null>(null);
    const [busy, setBusy] = useState(false);
    const [actionResult, setActionResult] = useState<RepoGroupChatActionResult | null>(null);
    const allRows = model ? [...model.running, ...model.queued, ...model.history] : [];
    const selectedRows = allRows.filter(row => selection.has(row.key));
    const perform = async (action: RepoGroupChatAction) => {
        if (busy) return;
        setBusy(true);
        try {
            const result = await applyRepoGroupChatAction(selectedRows, action, model?.sources ?? [], baseUrl);
            setActionResult(result);
            setSelection(new Set(result.failed.map(failure => failure.key)));
            try { await refresh?.(); } catch (error) {
                setActionResult({ ...result, failed: [...result.failed, {
                    key: '', ownerWorkspaceId: '', error: error instanceof Error ? error.message : tr('repos.couldNotRefreshProjectChats'),
                }] });
            }
        } finally { setBusy(false); setPendingAction(null); }
    };
    const select = (row: RepoGroupChatRow) => {
        if (!selecting) { onSelect(row); return; }
        setSelection(prev => {
            const next = new Set(prev);
            if (next.has(row.key)) next.delete(row.key); else next.add(row.key);
            return next;
        });
    };
    const owners = useMemo(() => buildRepoGroupOwnerLabels(model?.sources ?? []), [model?.sources]);
    const sections = useMemo(() => {
        const sections = (['running', 'queued', 'pinned', 'history'] as const).map(key => ({
            key, rows: [] as RepoGroupChatRow[], containers: [] as ReturnType<typeof groupRepoGroupChatRows>,
        }));
        if (!model) return sections;
        if (filters?.q?.trim()) {
            const rows = [...model.running, ...model.queued, ...model.history].sort((a, b) =>
                getTaskTimestamp(b.item) - getTaskTimestamp(a.item)
                || a.ownerWorkspaceId.localeCompare(b.ownerWorkspaceId)
                || a.canonicalId.localeCompare(b.canonicalId));
            return rows.length ? [{
                key: 'search' as const, rows, containers: groupRepoGroupChatRows(rows, true),
            }] : [];
        }
        const { pinned, rest } = partitionPinnedRows(model.history);
        const containers = groupRepoGroupChatRows([...model.running, ...model.queued, ...pinned, ...rest], false, hierarchy.owners);
        for (const container of containers) {
            const runStatus = container.summary?.status;
            const key: SectionKey = container.rows.some(row => row.section === 'running') || runStatus === 'running' ? 'running'
                : container.rows.some(row => row.section === 'queued') ? 'queued'
                : container.groupPinnedAt || container.rows.some(row => row.item.pinnedAt && !row.item.archived) ? 'pinned' : 'history';
            const section = sections.find(section => section.key === key)!;
            section.containers.push(container);
            section.rows.push(...container.rows);
        }
        sections.find(section => section.key === 'pinned')!.containers.sort((a, b) =>
            Date.parse(b.groupPinnedAt ?? b.rows[0].item.pinnedAt) - Date.parse(a.groupPinnedAt ?? a.rows[0].item.pinnedAt)
            || a.key.localeCompare(b.key));
        return sections.filter(section => section.rows.length);
    }, [model, filters?.q, hierarchy.owners]);
    const unavailable = (model?.sources ?? []).filter(source => !source.available);

    const toggle = (key: SectionKey) => setCollapsed(prev => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
    });

    return (
        <div className="flex flex-col h-full min-h-0" data-testid="repo-group-chat-list">
            {filters && onFiltersChange && <RepoGroupChatFilters filters={filters} sources={model?.sources ?? []} onChange={onFiltersChange} />}
            <div
                className="flex items-center gap-1.5 px-3 py-1 text-[10px] text-ink-faint dark:text-ink-dark-soft border-b border-line/80 dark:border-line-dark/80"
                data-testid="repo-group-chat-list-header"
            >
                <span className="truncate" title={tr('repos.projectOwnedByServerLabel', { serverLabel })} data-testid="repo-group-chat-server">
                    {serverLabel}
                </span>
                {model && (
                    <span className="ml-auto font-mono tabular-nums" data-testid="repo-group-chat-total">
                        {model.counts.total}{model.counts.partial || unavailable.length > 0 ? '+' : ''}
                    </span>
                )}
                {model?.counts.unread !== undefined && <span aria-label={model.counts.partial ? tr('repos.unreadUnreadChatsPartial', { unread: model.counts.unread }) : tr('repos.unreadUnreadChats', { unread: model.counts.unread })}
                    data-testid="repo-group-chat-unread">{model.counts.partial ? tr('repos.unreadUnread', { unread: model.counts.unread }) : tr('repos.unreadUnread2', { unread: model.counts.unread })}</span>}
                <button type="button" onClick={() => { setSelecting(!selecting); setSelection(new Set()); }}
                    aria-pressed={selecting}>{tr('repos.selectChats')}</button>
            </div>
            {selecting && <div className="flex flex-wrap gap-2 px-2 py-1 text-xs" aria-label={tr('repos.selectedChatActions')}>
                <span>{tr('repos.countSelected', { count: selectedRows.length })}</span>
                {(['pin', 'unpin', 'archive', 'unarchive', 'delete', 'cancel'] as const).map(action =>
                    <button key={action} disabled={busy || !selectedRows.length || !selectedRows.some(row =>
                        groupChatActionAllowed(row, action, model?.sources ?? []))}
                        onClick={() => action === 'delete' || action === 'cancel' ? setPendingAction(action) : void perform(action)}>
                        {action}
                    </button>)}
            </div>}
            {actionResult && <div role="status" className="px-2 text-xs">
                {tr('repos.countSucceeded', { count: actionResult.succeeded.length })}{' '}{Object.entries(actionResult.succeededByOwner ?? {}).map(([owner, count]) =>
                    `${tr('repos.fullCountSucceeded', { full: owners.get(owner)?.full ?? owner, count })} `)}
                {actionResult.failed.map(failure =>
                    `${owners.get(failure.ownerWorkspaceId)?.full ?? failure.ownerWorkspaceId}: ${failure.error}`).join('; ')}
            </div>}
            {hierarchy.error && <div role="status" className="px-2 text-xs">{hierarchy.error}</div>}
            {groupSelectionId && <details className="px-2 text-xs">
                <summary>{tr('repos.ownerQueues')}</summary>
                <div>{tr('repos.queueControlsAffectOneOwnerOnly')}</div>
                {model?.sources.map(source => <div key={source.workspaceId} className="flex flex-wrap gap-2">
                    <span>{source.role === 'group' ? tr('repos.group') : source.name ?? source.workspaceId}</span>
                    {(['pause', 'resume', 'delay'] as const).map(action => <button key={action}
                        disabled={busy || !source.available || source.stale}
                        onClick={() => {
                            setBusy(true);
                            void applyRepoGroupQueueControl(source, action, model.serverKey, baseUrl, action === 'delay' ? 1 : 0)
                                .then(() => refresh?.())
                                .catch(error => setActionResult({ succeeded: [], failed: [{
                                    key: '', ownerWorkspaceId: source.workspaceId, error: error instanceof Error ? error.message : tr('repos.queueActionFailed'),
                                }] }))
                                .finally(() => setBusy(false));
                        }}>{action === 'delay' ? tr('repos.delay1Minute') : action}</button>)}
                    <a href={repoHashBase(parseRemoteCloneKey(groupSelectionId)
                        ? buildRemoteCloneKey(parseRemoteCloneKey(groupSelectionId)!.serverId, source.workspaceId)
                        : source.workspaceId) + '/chats'}>{tr('repos.openQueueInRepo')}</a>
                </div>)}
            </details>}
            <Dialog open={!!pendingAction} title={pendingAction === 'delete' ? tr('repos.deleteCountChats', { count: selectedRows.length }) : tr('repos.cancelCountChats', { count: selectedRows.length })}
                onClose={() => { if (!busy) setPendingAction(null); }} disableClose={busy}
                footer={<button disabled={busy} onClick={() => pendingAction && void perform(pendingAction)}>{tr('repos.confirm')}</button>}>
                {pendingAction === 'delete' ? tr('repos.requestsGoToEachSelectedChats') : tr('repos.requestsGoToEachSelectedChats2')}
            </Dialog>
            {unavailable.length > 0 && (
                <div className="px-3 py-1 text-[10px] text-amber-700 dark:text-amber-400" role="status" data-testid="repo-group-chat-partial">
                    {tr('repos.partialValueUnavailable', { value: unavailable.map(source => owners.get(source.workspaceId)?.full ?? source.workspaceId).join(', ') })}
                </div>
            )}
            <div className="flex-1 min-h-0 overflow-y-auto" role="listbox" aria-label={tr('repos.projectChats')}>
                {status === 'loading' && !model && (
                    <div className="p-4 text-sm text-ink-faint" data-testid="repo-group-chat-loading">{tr('repos.loadingChats')}</div>
                )}
                {status === 'error' && !model && (
                    <div className="p-4 text-sm text-red-600 dark:text-red-400" role="alert" data-testid="repo-group-chat-error">
                        {tr('repos.couldNotLoadProjectChatsValue', { value: error ? `: ${error}` : '' })}
                    </div>
                )}
                {model && sections.length === 0 && (
                    <div className="p-4 text-sm text-ink-faint" data-testid="repo-group-chat-empty">
                        {unavailable.length > 0 ? tr('repos.noChatsFromTheAvailableRepos') : tr('repos.noChatsYet')}
                    </div>
                )}
                {sections.map(section => {
                    const open = !collapsed.has(section.key);
                    return (
                        <div key={section.key} data-section={section.key} role="group" aria-label={SECTION_LABELS[section.key]}>
                            <div className="sticky top-0 z-[2] flex items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                                <button
                                    type="button"
                                    className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark"
                                    onClick={() => toggle(section.key)}
                                    aria-expanded={open}
                                    data-testid={`repo-group-${section.key}-section-toggle`}
                                >
                                    <span className="text-[10px]">{open ? '▼' : '▶'}</span>
                                    {SECTION_LABELS[section.key]}
                                </button>
                                <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">
                                    {section.rows.length}
                                </span>
                            </div>
                            {open && section.containers.map(container => {
                                const ownerId = container.rows[0].ownerWorkspaceId;
                                const ownerKey = `${model?.serverKey}|${model?.groupId}|${ownerId}`;
                                const source = model?.sources.find(source => source.workspaceId === ownerId);
                                const canAct = !!source?.available && !source.stale && (model?.serverKey === 'local' || !!baseUrl);
                                const runRoute = container.groupType === 'ralph-session' || container.groupType === 'ralph' ? 'ralph' : undefined;
                                const pinType = container.groupType === 'ralph' ? 'ralph-session' : container.groupType;
                                return <RepoGroupChatContainer key={container.key} container={container}
                                    expanded={expansion.expandedIds('parent').has(container.key)}
                                    onToggleExpanded={() => expansion.toggle('parent', container.key)}
                                    collapsedNodes={collapsedSpawned[ownerKey] ?? new Set()}
                                    onToggleCollapsed={id => setCollapsedSpawned(previous => {
                                        const next = new Set(previous[ownerKey]);
                                        if (next.has(id)) next.delete(id); else next.add(id);
                                        return { ...previous, [ownerKey]: next };
                                    })}
                                    prefix={owners.get(ownerId)?.prefix}
                                    ownerDetails={`${owners.get(ownerId)?.full ?? ownerId} · ${serverLabel}${source && (!source.available || source.stale) ? ' · unavailable' : ''}`}
                                    selecting={selecting} selectedKeys={selection}
                                    onSelectGroup={() => setSelection(previous => {
                                        const next = new Set(previous);
                                        const remove = container.rows.every(row => next.has(row.key));
                                        for (const row of container.rows) if (remove) next.delete(row.key); else next.add(row.key);
                                        return next;
                                    })}
                                    onTogglePin={canAct && pinType && container.groupId && !busy ? () => {
                                        setBusy(true);
                                        void hierarchy.togglePin(ownerId, pinType, container.groupId!, !container.groupPinnedAt)
                                            .catch(error => setActionResult({ succeeded: [], failed: [{
                                                key: container.key, ownerWorkspaceId: ownerId,
                                                error: error instanceof Error ? error.message : tr('repos.projectPinFailed'),
                                            }] })).finally(() => setBusy(false));
                                    } : undefined}
                                    onOpenOwner={runRoute ? () => {
                                        const ownerSelection = model?.serverKey !== 'local'
                                            ? buildRemoteCloneKey(model!.serverKey, ownerId) : ownerId;
                                        window.location.hash = repoHashBase(ownerSelection) + '/chats/' + runRoute + '/' + encodeURIComponent(container.groupId!);
                                    } : undefined}
                                    renderRow={(row, options) => <GroupChatRow
                                    key={row.key}
                                    row={row}
                                    snippet={model?.snippets?.[row.ownerWorkspaceId]?.[row.canonicalId]}
                                    unavailable={source?.available === false || source?.stale}
                                    groupSelectionId={groupSelectionId}
                                    owner={owners.get(row.ownerWorkspaceId)}
                                    serverLabel={serverLabel}
                                    selected={selecting ? selection.has(row.key) : row.key === selectedKey}
                                    onSelect={select}
                                    {...options}
                                />} />;
                            })}
                        </div>
                    );
                })}
                {model?.hasMore && (
                    <div className="px-4 py-2">
                        <button
                            type="button"
                            onClick={() => void loadMore()}
                            disabled={loadingMore}
                            className="w-full text-xs text-ink-faint dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed py-1"
                            data-testid="repo-group-chat-load-more"
                        >
                            {loadingMore ? tr('common.loading') : tr('repos.loadMore')}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
