/**
 * RailGitSummary — Git tiles on the collapsed workspace rail: working changes, upstream sync and a vertical branch
 * spine, sharing `RailHoverPreview`'s hover/focus preview. A repo group shows member counts and lists each member's
 * own branch; it never presents a group branch.
 */
import { useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import type { GitCommit } from '@plusplusoneplusplus/coc-shared/coc';
import { BranchPickerModal } from '../git/branches/BranchPickerModal';
import { isExplorerDirty } from './explorer/explorerDirtyStore';
import { parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { cn } from '../../ui';
import { useApp, type AppAction } from '../../contexts/AppContext';
import { formatRelativeTime } from '../../utils/format';
import { RailControlsContext, RailHoverPreview, type RailControls, type RailPreviewControl } from './RailHoverPreview';
import {
    describeGroupMember,
    groupBranchTile,
    groupChangesTile,
    groupSyncTile,
    repoBranchTile,
    repoChangesTile,
    repoSyncTile,
    syncState,
    type GroupRailGitInput,
    type RailGitTile,
    type RailGitTone,
    type RepoRailGitInput,
} from './railGitModel';
import { useGroupRailGit, useRepoRailGit } from './useRailGitSummary';
import { RailOutgoingCommits } from './RailOutgoingCommits';
import { routingRefForPanelOwner } from './unified-right-panel/unifiedPanelOwnerRouting';
import { openPanelGitBranchChanges, openPanelGitCommit, openPanelGitMember, openPanelGitWorkingChanges } from './unified-right-panel/panelGitCommit';
import type { PersistedGitView } from '../git/repoGitTab/types';
import { tr } from '../../../i18n';

const TONE_CLASS: Record<RailGitTone, string> = {
    clean: 'text-[#16825d] dark:text-[#3fb950]',
    changed: 'text-[#b45309] dark:text-[#e2c08d]',
    conflict: 'text-[#b42318] dark:text-[#f48771]',
    muted: 'text-[#656d76] dark:text-[#aaa]',
};
const TILE_CLASS = 'border-[#e5e5e5] bg-transparent hover:bg-[#e8e8e8] dark:border-[#3c3c3c] dark:hover:bg-[#2d2d2d]';
const COMPACT_ACTION_CLASS = 'rounded border border-[#d0d7de] px-1.5 py-0.5 text-[10px] text-[#5b4bdb] hover:bg-[#f2f1fd] focus-visible:outline focus-visible:outline-[#5b4bdb] dark:border-[#3c3c3c] dark:text-[#8577f5] dark:hover:bg-[#2b2752]';
const ACTION_CLASS = cn(COMPACT_ACTION_CLASS, 'mt-1.5 mr-1');
const ROW_CLASS = 'border-b border-[#e5e5e5] px-3 py-2 text-[11px] last:border-0 dark:border-[#3c3c3c]';
const GROUP_ROW_CLASS = 'border-b border-[#e5e5e5] px-2 py-1 text-[11px] last:border-0 dark:border-[#3c3c3c]';
const META_CLASS = 'text-[10px] text-[#656d76] dark:text-[#aaa]';
/** Re-read on preview at most this often; hover alone can retrigger it. */
const PREVIEW_REFRESH_MS = 5000;

function openOutgoingCommit(rail: RailControls, dispatch: (action: AppAction) => void,
    routeWorkspaceId: string, workspaceId: string, sourceSelectionId: string, commit: GitCommit) {
    rail.onOpenGit?.('branch', 'detail');
    // Keep the workspace shell and supplied metadata: generic hash navigation
    // switches tabs and republishes the route without the already-read commit.
    openPanelGitCommit(dispatch, { routeWorkspaceId, workspaceId, sourceSelectionId }, commit.hash, commit);
}

interface Tiles {
    changes: RailGitTile;
    sync: RailGitTile;
    branch: RailGitTile;
    stale: boolean;
}

interface Actions {
    openChanges: () => void;
    openSync: () => void;
}

function useRail(refresh: () => void): RailControls | null {
    const rail = useContext(RailControlsContext);
    const last = useRef(0);
    const onPreview = rail?.onPreview;
    const preview = useCallback(() => {
        onPreview?.();
        if (Date.now() - last.current < PREVIEW_REFRESH_MS) return;
        last.current = Date.now();
        refresh();
    }, [onPreview, refresh]);
    return rail && { ...rail, onPreview: preview };
}

function StaleMark({ stale }: { stale: boolean }) {
    return stale ? <span aria-hidden="true" className="absolute -right-1 -top-1 text-[8px] leading-none text-[#848484]">◷</span> : null;
}

function buildControls(tiles: Tiles, group: boolean, actions: Actions, body: (dismiss: () => void, syncPreview: boolean) => ReactNode): RailPreviewControl[] {
    const base = {
        count: 1,
        headingCount: false,
        closeLabel: tr('repoDetail.closeGitPreview'),
        description: tr('repoDetail.focusToPreviewClickOpensGit'),
        badgeClassName: '',
        icon: null,
    };
    const tile = (key: string, value: RailGitTile, heading: string, onClick: () => void, text: ReactNode): RailPreviewControl => ({
        ...base,
        key,
        renderRows: (dismiss) => body(dismiss, key === 'git-sync'),
        label: value.label,
        heading,
        onClick,
        className: cn(TILE_CLASS, TONE_CLASS[value.tone]),
        content: <>{text}<StaleMark stale={tiles.stale} /></>,
    });
    const syncText = tiles.sync.text;
    return [
        tile('git-changes', tiles.changes, group ? tr('repoDetail.repositoryChanges') : tr('repoDetail.workingChanges'), actions.openChanges,
            <span className="font-mono text-[10px] font-semibold leading-none" aria-hidden="true">{tiles.changes.text}</span>),
        tile('git-sync', tiles.sync, group ? tr('repoDetail.repositorySync') : tr('repoDetail.syncStatus'), actions.openSync,
            <span className={cn('font-mono leading-none tracking-tighter', syncText.length > 4 ? 'text-[7px]' : 'text-[9px]')} aria-hidden="true">{syncText}</span>),
        {
            ...tile('git-branch', tiles.branch, group ? tr('repoDetail.memberRepositories') : tr('repoDetail.branch'), actions.openSync,
                <span className="overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[10px] leading-none" style={{ writingMode: 'vertical-rl' }} aria-hidden="true">{tiles.branch.text}</span>),
            sizeClassName: 'w-7 min-h-12 max-h-40 flex-shrink overflow-hidden py-1.5',
            className: cn(TILE_CLASS, TONE_CLASS.muted),
        },
    ];
}

function Freshness({ readAt, failed, onRetry }: { readAt?: number; failed: boolean; onRetry: () => void }) {
    return (
        <li className={ROW_CLASS}>
            <div className={META_CLASS}>
                {readAt ? tr('repoDetail.readToISOString', { toISOString: formatRelativeTime(new Date(readAt).toISOString()) }) : tr('repoDetail.notReadYet')}
                {failed && (readAt ? ` ${tr('repoDetail.latestReadFailedShowingLastKnown')}` : ` ${tr('repoDetail.gitStatusCouldNotBeRead')}`)}
            </div>
            {failed && <button type="button" className={ACTION_CLASS} onClick={onRetry}>{tr('repoDetail.retryRead')}</button>}
        </li>
    );
}

interface RepoProps {
    workspaceId: string;
    routingRef: string;
    client: CocClient;
    scopeLabel: string;
    /** Open (or focus) the workspace panel's Git tab on a view. */
    onRevealGitView?: (view: PersistedGitView) => void;
}

/** Rail Git tiles for one repository on its owning server. */
export function RepoRailGit({ workspaceId, routingRef, client, scopeLabel, onRevealGitView }: RepoProps) {
    const status = useRepoRailGit({ client, routingRef, workspaceId, enabled: true });
    return <RepoRailGitView workspaceId={workspaceId} routingRef={routingRef} client={client} scopeLabel={scopeLabel} onRevealGitView={onRevealGitView} status={status} />;
}

export function RepoRailGitView({ workspaceId, routingRef, client, scopeLabel, onRevealGitView, status }: RepoProps & { status: ReturnType<typeof useRepoRailGit> }) {
    const { input } = status;
    const refresh = useCallback(() => { void status.refresh(); }, [status.refresh]);
    const rail = useRail(refresh);
    const { dispatch } = useApp();
    if (!rail) return null;
    const tiles: Tiles = {
        changes: repoChangesTile(input),
        sync: repoSyncTile(input),
        branch: repoBranchTile(input),
        stale: (input.info.failed && !!input.info.data) || (input.tree.failed && !!input.tree.data),
    };
    const actions: Actions = {
        openChanges: () => rail.onOpenGit?.('changes'),
        openSync: () => {
            rail.onOpenGit?.('branch');
            openPanelGitBranchChanges(dispatch, { routeWorkspaceId: workspaceId, workspaceId, sourceSelectionId: routingRef });
        },
    };
    const canSwitch = !!input.info.data?.isGitRepo && !(parseRemoteCloneKey(routingRef) && !client.options?.baseUrl);
    const openCommit = (commit: GitCommit) => {
        openOutgoingCommit(rail, dispatch, workspaceId, workspaceId, routingRef, commit);
    };
    // Conflicts stay in the sidebar list, where they are resolved.
    const openWorkingTree = onRevealGitView && !input.tree.data?.conflicts.length ? () => {
        rail.onOpenGit?.('changes', 'detail');
        onRevealGitView({ type: 'working-tree-all' });
        openPanelGitWorkingChanges(dispatch, { routeWorkspaceId: workspaceId, workspaceId, sourceSelectionId: routingRef });
    } : actions.openChanges;
    const body = (dismiss: () => void, syncPreview: boolean) => (
        <RepoPreviewBody key={`${routingRef}:${client.options?.baseUrl ?? 'local'}:${workspaceId}`}
            routingRef={routingRef} workspaceId={workspaceId} client={client} canSwitch={canSwitch}
            input={input} tiles={tiles} actions={actions} dismiss={dismiss} onRetry={refresh} syncPreview={syncPreview} onOpenCommit={openCommit}
            onOpenWorkingTree={openWorkingTree} />
    );
    return <RailHoverPreview controls={buildControls(tiles, false, actions, body)} scopeLabel={scopeLabel} {...rail} />;
}

function RepoPreviewBody({ workspaceId, routingRef, client, canSwitch, input, tiles, actions, dismiss, onRetry, syncPreview, onOpenCommit, onOpenWorkingTree }: { workspaceId: string; routingRef: string; client: CocClient; canSwitch: boolean; input: RepoRailGitInput; tiles: Tiles; actions: Actions; dismiss: () => void; onRetry: () => void; syncPreview: boolean; onOpenCommit: (commit: GitCommit) => void; onOpenWorkingTree: () => void }) {
    const [pickerOpen, setPickerOpen] = useState(false);
    const branchButton = useRef<HTMLButtonElement>(null);
    const closePicker = () => { setPickerOpen(false); branchButton.current?.focus(); };
    const tree = input.tree.data;
    const sync = syncState(input.info.data);
    const go = (action: () => void) => () => { dismiss(); action(); };
    return <>
        <li className={ROW_CLASS}>
            <button ref={branchButton} type="button" className="w-full text-left break-all font-mono text-xs font-medium hover:text-[#5b4bdb] focus-visible:outline"
                data-testid="rail-git-branch" aria-label={tr('repoDetail.switchBranchText', { text: tiles.branch.text })} aria-expanded={pickerOpen} aria-haspopup="dialog"
                disabled={!canSwitch} onClick={() => setPickerOpen(open => !open)}>{tiles.branch.text} ▾</button>
            {pickerOpen && <BranchPickerModal workspaceId={workspaceId} client={client} currentBranch={input.info.data?.branch ?? ''}
                inline isOpen onClose={closePicker} onSwitched={onRetry} beforeSwitch={() => {
                    if (isExplorerDirty(routingRef)) throw new Error(tr('repoDetail.saveYourEditorChangesBeforeSwitching'));
                }} />}
        </li>
        <li className={ROW_CLASS} data-testid="rail-git-changes-detail">
            <div className={cn('font-medium', TONE_CLASS[tiles.changes.tone])}>{tiles.changes.label.replace(/^Working changes: /, '')}</div>
            {tree && tree.paths > 0 && (
                <div className={cn(META_CLASS, 'mt-0.5 font-mono')}>
                    {[tree.staged && tr('repoDetail.stagedStaged', { staged: tree.staged }), tree.modified && tr('repoDetail.modifiedModified', { modified: tree.modified }), tree.untracked && tr('repoDetail.untrackedUntracked', { untracked: tree.untracked })].filter(Boolean).join(' · ')}
                </div>
            )}
            {tree && tree.conflicts.length > 0 && (
                <ul className="mt-0.5 font-mono text-[10px]">
                    {tree.conflicts.slice(0, 5).map(file => <li key={file} className="truncate" title={file}>{file}</li>)}
                    {tree.conflicts.length > 5 && <li className={META_CLASS}>{tr('repoDetail.countMore', { count: tree.conflicts.length - 5 })}</li>}
                </ul>
            )}
            <button type="button" className={ACTION_CLASS} onClick={go(onOpenWorkingTree)}>{tree?.conflicts.length ? tr('repoDetail.openConflicts') : tr('repoDetail.openWorkingTree')}</button>
        </li>
        <li className={ROW_CLASS} data-testid="rail-git-sync-detail">
            <div className="font-medium">{tiles.sync.label.replace(/^Sync status: /, '')}</div>
            <div className={cn(META_CLASS, 'mt-0.5')}>
                {sync.kind === 'compared'
                    ? tr('repoDetail.comparedWithUpstreamUpstreamAsOf', { upstream: sync.upstream })
                    : tr('repoDetail.aheadBehindNeedsAnUpstreamComparison')}
            </div>
            <button type="button" className={ACTION_CLASS} onClick={go(actions.openSync)}>{tr('repoDetail.openBranchOverview')}</button>
            {syncPreview && <RailOutgoingCommits client={client} routingRef={routingRef} workspaceId={workspaceId}
                info={input.info.data} readAt={input.info.readAt} loading={input.info.loading} failed={input.info.failed}
                onOpen={commit => { dismiss(); onOpenCommit(commit); }} onRetry={onRetry} />}
        </li>
        <Freshness readAt={input.tree.readAt ?? input.info.readAt} failed={input.info.failed || input.tree.failed} onRetry={onRetry} />
    </>;
}

interface GroupProps {
    /** Group selection id; the Git route page owner `RepoGroupGitTab` matches. */
    selectionId: string;
    routingRef: string;
    client: CocClient;
    members: readonly Repo[] | undefined;
    scopeLabel: string;
}

/** Rail Git tiles for a repo group: member counts plus a per-member preview. */
export function GroupRailGit({ selectionId, routingRef, client, members, scopeLabel }: GroupProps) {
    const status = useGroupRailGit({ client, routingRef, members, enabled: true });
    return <GroupRailGitView selectionId={selectionId} routingRef={routingRef} client={client} members={members} scopeLabel={scopeLabel} status={status} />;
}

export function GroupRailGitView({ selectionId, routingRef, client, scopeLabel, status }: GroupProps & { status: ReturnType<typeof useGroupRailGit> }) {
    const { input } = status;
    const refresh = useCallback(() => { void status.refresh(); }, [status.refresh]);
    const rail = useRail(refresh);
    const { dispatch } = useApp();
    if (!rail) return null;
    const tiles: Tiles = {
        changes: groupChangesTile(input),
        sync: groupSyncTile(input),
        branch: groupBranchTile(input),
        stale: input.read.failed && !!input.read.data,
    };
    const openGit = () => rail.onOpenGit?.('changes');
    const actions: Actions = { openChanges: openGit, openSync: openGit };
    const openMember = (memberId: string, commit?: GitCommit) => {
        if (commit) {
            openOutgoingCommit(rail, dispatch, selectionId, memberId,
                routingRefForPanelOwner(routingRef, memberId) ?? memberId, commit);
            return;
        }
        rail.onOpenGit?.('branch');
        openPanelGitMember(dispatch, {
            routeWorkspaceId: selectionId, workspaceId: memberId,
            sourceSelectionId: routingRefForPanelOwner(routingRef, memberId) ?? memberId,
        });
    };
    const body = (dismiss: () => void, syncPreview: boolean) => <GroupPreviewBody key={`${routingRef}:${client.options?.baseUrl ?? 'local'}`}
        input={input} tiles={tiles} dismiss={dismiss} onOpenMember={openMember} onRetry={refresh}
        client={client} routingRef={routingRef} syncPreview={syncPreview} />;
    return <RailHoverPreview controls={buildControls(tiles, true, actions, body)} scopeLabel={scopeLabel} {...rail} />;
}

function GroupPreviewBody({ input, tiles, dismiss, onOpenMember, onRetry, client, routingRef, syncPreview }: { input: GroupRailGitInput; tiles: Tiles; dismiss: () => void; onOpenMember: (id: string, commit?: GitCommit) => void; onRetry: () => void; client: CocClient; routingRef: string; syncPreview: boolean }) {
    return <>
        <li className={cn(GROUP_ROW_CLASS, META_CLASS, 'break-words')} title={tr('repoDetail.countsAreRepositoriesEachMemberKeeps')}>
            <div>{tiles.changes.label.replace(/^Repository changes: /, '')}</div>
            <div>{tiles.sync.label.replace(/^Repository sync: /, '')}</div>
        </li>
        {(input.members ?? []).map(member => {
            const line = describeGroupMember(member);
            return (
                <li key={member.id} className={GROUP_ROW_CLASS} data-testid="rail-git-member" data-member={member.id}>
                    <div className="flex min-w-0 items-center gap-2">
                        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5">
                            <span className="min-w-0 break-all font-medium">{member.name}</span>
                            <span className={cn(META_CLASS, 'min-w-0 break-all font-mono')}>{line.branch}</span>
                        </div>
                        {!member.stale && member.info?.isGitRepo && (
                            <button type="button" className={cn(COMPACT_ACTION_CLASS, 'inline-flex h-6 min-w-6 shrink-0 items-center justify-center leading-none')} aria-label={tr('repoDetail.openNameGit', { name: member.name })} title={tr('repoDetail.openNameGit', { name: member.name })} onClick={() => { dismiss(); onOpenMember(member.id); }}>{tr('repoDetail.git')}</button>
                        )}
                    </div>
                    <div className={cn(META_CLASS, 'break-all leading-tight')}>{[line.changes, line.sync].filter(Boolean).join(' · ')}</div>
                    {syncPreview && <RailOutgoingCommits compact client={client} routingRef={routingRef} workspaceId={member.id}
                        info={member.info} readAt={input.read.readAt} loading={input.read.loading} failed={member.stale || input.read.failed}
                        onOpen={commit => { dismiss(); onOpenMember(member.id, commit); }} onRetry={onRetry} />}
                </li>
            );
        })}
        <Freshness readAt={input.read.readAt} failed={input.read.failed} onRetry={onRetry} />
    </>;
}
