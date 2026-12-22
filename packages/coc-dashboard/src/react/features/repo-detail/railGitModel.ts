/**
 * railGitModel — pure model for the collapsed workspace rail's Git tiles.
 *
 * Inputs are the owner's own reads: `git-info` (branch, upstream ahead/behind, detached HEAD) and the working-tree
 * read (de-duplicated changed paths and merge/rebase conflicts). Group scope uses one `git-info` per member and never
 * names a group branch. Unknown data never renders as clean or 0/0.
 */
import type { GitWorkingTreeChangesResponse } from '@plusplusoneplusplus/coc-shared/coc';
import type { RepoGit } from '../../repos/repoGitRead';
import { tr } from '../../../i18n';

export type RailGitTone = 'clean' | 'changed' | 'conflict' | 'muted';

/** One rail tile: compact text, its tone, and the full accessible description. */
export interface RailGitTile {
    text: string;
    tone: RailGitTone;
    label: string;
}

export interface RailWorkingTreeSummary {
    /** Distinct changed paths; a path both staged and modified counts once. */
    paths: number;
    staged: number;
    modified: number;
    untracked: number;
    conflicts: string[];
    /** `merge`, `rebase`, `cherry-pick`, … or `none`. */
    operation: string;
}

/** Last successful read plus the outcome of the latest attempt. */
export interface RailGitRead<T> {
    data?: T;
    readAt?: number;
    loading: boolean;
    /** The latest attempt failed; `data` (if any) is last known. */
    failed: boolean;
}

export interface RepoRailGitInput {
    info: RailGitRead<RepoGit>;
    tree: RailGitRead<RailWorkingTreeSummary>;
}

export interface GroupRailGitMember {
    id: string;
    name: string;
    /** Registry reports the member missing/unreadable. */
    stale: boolean;
    /** Undefined: no read yet; null: the owner had no data for this member. */
    info: RepoGit | null | undefined;
}

export interface GroupRailGitInput {
    members: readonly GroupRailGitMember[] | undefined;
    read: RailGitRead<unknown>;
}

export function summarizeWorkingTree(response: GitWorkingTreeChangesResponse): RailWorkingTreeSummary {
    const staged = new Set<string>();
    const modified = new Set<string>();
    const untracked = new Set<string>();
    for (const change of response.changes ?? []) {
        const set = change.stage === 'staged' ? staged : change.stage === 'untracked' ? untracked : modified;
        set.add(change.filePath);
    }
    const all = new Set([...staged, ...modified, ...untracked]);
    // A capped untracked list reports its true total separately.
    const hiddenUntracked = response.untrackedTruncated && typeof response.untrackedTotal === 'number'
        ? Math.max(0, response.untrackedTotal - untracked.size)
        : 0;
    return {
        paths: all.size + hiddenUntracked,
        staged: staged.size,
        modified: modified.size,
        untracked: untracked.size + hiddenUntracked,
        conflicts: [...new Set(response.repoState?.conflictFiles ?? [])],
        operation: response.repoState?.operation ?? 'none',
    };
}

const capped = (n: number) => (n > 99 ? '99+' : String(n));
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export function repoChangesTile({ tree }: RepoRailGitInput): RailGitTile {
    const data = tree.data;
    if (!data) {
        return tree.loading
            ? { text: '…', tone: 'muted', label: tr('repoDetail.workingChangesReadingGitStatus') }
            : { text: '?', tone: 'muted', label: tr('repoDetail.workingChangesGitStatusUnavailable') };
    }
    const lastKnown = tree.failed ? `${tr('repoDetail.lastKnown')} ` : '';
    if (data.conflicts.length > 0) {
        return {
            text: '!' + capped(data.conflicts.length),
            tone: 'conflict',
            label: tr('repoDetail.workingChangesLastKnownCountConflictedFiles', { count: data.conflicts.length, lastKnown, value: data.operation !== 'none' ? tr('repoDetail.operationInProgress', { operation: data.operation }) : '' }),
        };
    }
    if (data.paths > 0) {
        return { text: '~' + capped(data.paths), tone: 'changed', label: tr('repoDetail.workingChangesLastKnownCountChangedPaths', { count: data.paths, lastKnown }) };
    }
    return { text: '✓', tone: 'clean', label: tr('repoDetail.workingChangesLastKnownWorkingTreeClean', { lastKnown }) };
}

/** Upstream comparison for one repo's git-info; undefined fields stay unknown. */
export function syncState(info: RepoGit | null | undefined):
    | { kind: 'unknown' }
    | { kind: 'detached' }
    | { kind: 'no-upstream' }
    | { kind: 'compared'; upstream: string; ahead: number; behind: number } {
    if (!info || !info.isGitRepo) return { kind: 'unknown' };
    if (info.detached) return { kind: 'detached' };
    if (!info.upstream) return { kind: 'no-upstream' };
    return { kind: 'compared', upstream: info.upstream, ahead: info.ahead ?? 0, behind: info.behind ?? 0 };
}

export function repoSyncTile({ info }: RepoRailGitInput): RailGitTile {
    if (!info.data) {
        return info.loading
            ? { text: '↕…', tone: 'muted', label: tr('repoDetail.syncStatusReadingGitStatus') }
            : { text: '↕?', tone: 'muted', label: tr('repoDetail.syncStatusUnavailable') };
    }
    const lastKnown = info.failed ? `${tr('repoDetail.lastKnown')} ` : '';
    const sync = syncState(info.data);
    switch (sync.kind) {
        case 'unknown':
            return { text: '↕?', tone: 'muted', label: tr('repoDetail.syncStatusUpstreamComparisonUnavailable') };
        case 'detached':
            return { text: '↕—', tone: 'muted', label: tr('repoDetail.syncStatusDetachedHeadNoUpstream') };
        case 'no-upstream':
            return { text: '↕—', tone: 'muted', label: tr('repoDetail.syncStatusNoUpstreamConfigured') };
        case 'compared':
            return {
                text: `↑${capped(sync.ahead)}↓${capped(sync.behind)}`,
                tone: sync.ahead || sync.behind ? 'changed' : 'clean',
                label: tr('repoDetail.syncStatusLastKnownAheadAheadBehind', { lastKnown, ahead: sync.ahead, behind: sync.behind, upstream: sync.upstream }),
            };
    }
}

export function repoBranchTile({ info }: RepoRailGitInput): RailGitTile {
    const data = info.data;
    if (!data) {
        return info.loading
            ? { text: tr('repoDetail.git2'), tone: 'muted', label: tr('repoDetail.branchReadingGitStatus') }
            : { text: tr('repoDetail.git3'), tone: 'muted', label: tr('repoDetail.branchUnavailable') };
    }
    if (!data.isGitRepo) return { text: tr('repoDetail.git3'), tone: 'muted', label: tr('repoDetail.branchGitStatusUnavailable') };
    if (data.detached) return { text: tr('repoDetail.detachedHead'), tone: 'muted', label: tr('repoDetail.branchDetachedHead') };
    if (!data.branch) return { text: tr('repoDetail.git3'), tone: 'muted', label: tr('repoDetail.branchUnknown') };
    return { text: data.branch, tone: 'muted', label: info.failed ? tr('repoDetail.branchLastKnownBranch', { branch: data.branch }) : tr('repoDetail.branchBranch', { branch: data.branch }) };
}

function liveMembers(members: readonly GroupRailGitMember[] | undefined): GroupRailGitMember[] {
    return (members ?? []).filter(member => !member.stale);
}

/** Members whose git-info is usable; the rest are listed as unknown. */
function knownMembers(input: GroupRailGitInput): GroupRailGitMember[] {
    return liveMembers(input.members).filter(member => member.info?.isGitRepo === true);
}

function groupPending(input: GroupRailGitInput): RailGitTile | null {
    if (input.members === undefined || (!input.read.data && input.read.loading)) {
        return { text: '…', tone: 'muted', label: tr('repoDetail.readingMemberRepositories') };
    }
    if (!input.read.data) return { text: '?', tone: 'muted', label: tr('repoDetail.memberGitStatusUnavailable') };
    if (liveMembers(input.members).length === 0) return { text: '—', tone: 'muted', label: tr('repoDetail.noLiveMemberRepositories') };
    return null;
}

function unknownSuffix(input: GroupRailGitInput, known: number): string {
    const unknown = liveMembers(input.members).length - known;
    return unknown > 0 ? tr('repoDetail.unknownUnknown', { unknown }) : '';
}

export function groupChangesTile(input: GroupRailGitInput): RailGitTile {
    const pending = groupPending(input);
    if (pending) return { ...pending, label: tr('repoDetail.repositoryChangesLabel', { label: pending.label }) };
    const known = knownMembers(input);
    if (known.length === 0) return { text: '?', tone: 'muted', label: tr('repoDetail.repositoryChangesMemberGitStatusUnavailable') };
    const dirty = known.filter(member => member.info!.dirty).length;
    const lastKnown = input.read.failed ? `${tr('repoDetail.lastKnown')} ` : '';
    const label = tr('repoDetail.repositoryChangesLastKnownDirtyOfCount', { count: liveMembers(input.members).length, lastKnown, dirty, input: unknownSuffix(input, known.length) });
    if (dirty > 0) return { text: 'R' + capped(dirty), tone: 'changed', label };
    return known.length === liveMembers(input.members).length
        ? { text: '✓', tone: 'clean', label }
        : { text: 'R0', tone: 'muted', label };
}

export function groupSyncTile(input: GroupRailGitInput): RailGitTile {
    const pending = groupPending(input);
    if (pending) return { text: '↕' + pending.text, tone: 'muted', label: tr('repoDetail.repositorySyncLabel', { label: pending.label }) };
    const compared = liveMembers(input.members).map(member => syncState(member.info)).filter(sync => sync.kind === 'compared');
    const diverged = compared.filter(sync => sync.kind === 'compared' && (sync.ahead > 0 || sync.behind > 0)).length;
    const uncompared = liveMembers(input.members).length - compared.length;
    const label = tr('repoDetail.repositorySyncValueDivergedOfCount', { count: compared.length, value: input.read.failed ? `${tr('repoDetail.lastKnown')} ` : '', diverged, value2: uncompared > 0 ? tr('repoDetail.uncomparedWithoutAnUpstreamComparison', { uncompared }) : '' });
    if (compared.length === 0) return { text: '↕?', tone: 'muted', label };
    return { text: '↕' + capped(diverged), tone: diverged > 0 ? 'changed' : uncompared > 0 ? 'muted' : 'clean', label };
}

export function groupBranchTile(input: GroupRailGitInput): RailGitTile {
    if (input.members === undefined) return { text: tr('repoDetail.repos'), tone: 'muted', label: tr('repoDetail.memberRepositoriesLoading') };
    const count = liveMembers(input.members).length;
    return {
        text: tr('repoDetail.countRepos', { count }),
        tone: 'muted',
        label: tr('repoDetail.countMemberRepositoriesEachHasIts', { count }),
    };
}

/** Preview line for one group member — always that member's own branch/state. */
export function describeGroupMember(member: GroupRailGitMember): { branch: string; changes: string; sync: string } {
    if (member.stale) return { branch: tr('repoDetail.unavailable'), changes: tr('repoDetail.memberRepositoryIsMissingOrUnreadable'), sync: '' };
    const info = member.info;
    if (info === undefined) return { branch: tr('repoDetail.reading'), changes: '', sync: '' };
    if (!info || !info.isGitRepo) return { branch: tr('repoDetail.unavailable'), changes: tr('repoDetail.gitStatusUnavailable'), sync: '' };
    const sync = syncState(info);
    return {
        branch: info.detached ? tr('repoDetail.detachedHead') : info.branch || tr('repoDetail.unknownBranch'),
        changes: info.dirty ? tr('repoDetail.uncommittedChanges') : tr('repoDetail.workingTreeClean'),
        sync: sync.kind === 'compared'
            ? tr('repoDetail.aheadBehindVsUpstream', { ahead: sync.ahead, behind: sync.behind, upstream: sync.upstream })
            : sync.kind === 'no-upstream' ? tr('repoDetail.noUpstream') : sync.kind === 'detached' ? tr('repoDetail.noUpstreamComparison') : tr('repoDetail.syncUnknown'),
    };
}
