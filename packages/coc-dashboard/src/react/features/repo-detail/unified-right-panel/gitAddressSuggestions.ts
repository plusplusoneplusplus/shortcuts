/**
 * gitAddressSuggestions — what the `coc://git` page's address box suggests and
 * how it names repo group members.
 *
 * The address box of a Git page offers, as you type: the group's repositories
 * (by name), the current repository's Branch changes and Uncommitted changes,
 * and its loaded commits. A member is shown by its friendly name
 * (`coc://git/member/shortcuts/...`); a typed name resolves back to the
 * member's workspace id when exactly one healthy member has it, so tab state
 * and links keep the stable id form.
 *
 * The suggestion data has two owners in unrelated subtrees: the panel knows the
 * group's members, while the commit list and branch range live in the
 * `RepoGitTab` that hosts the Git detail. That tab publishes its data here,
 * keyed by the git workspace id it shows, through a tiny cross-tree store (the
 * same pattern as `unifiedGitTabHost`).
 */

import { useSyncExternalStore } from 'react';
import type { RepoGroupMember } from '../../../repos/repoGroupService';
import type { PersistedGitView } from '../../git/repoGitTab/types';
import { formatCocAddress, isCocAddressText, parseCocAddress, type CocAddress } from './unifiedPanelAddresses';

type GitAddress = Extract<CocAddress, { kind: 'git' }>;

/** One row of an address box's local suggestion list. */
export interface AddressSuggestion {
    /** The address the row opens (and shows in the box while highlighted). */
    url: string;
    title: string;
    detail?: string;
    /** Rows are listed under a header per group, in order. */
    group?: string;
}

/** What a mounted `RepoGitTab` publishes for its workspace's Git page address box. */
export interface GitAddressData {
    commits: readonly { hash: string; shortHash: string; subject: string }[];
    branchRange: { commitCount: number; baseRef: string; branchName?: string } | null;
}

// ── Cross-tree store ────────────────────────────────────────────────────────

const published = new Map<string, GitAddressData>();
const listeners = new Map<string, Set<() => void>>();

function notify(workspaceId: string): void {
    for (const listener of listeners.get(workspaceId) ?? []) listener();
}

/** Publish a git workspace's address data (its commits and branch range). */
export function setGitAddressData(workspaceId: string, data: GitAddressData): void {
    if (published.get(workspaceId) === data) return;
    published.set(workspaceId, data);
    notify(workspaceId);
}

/** Withdraw `data`; a no-op when a newer publish already replaced it. */
export function clearGitAddressData(workspaceId: string, data: GitAddressData): void {
    if (published.get(workspaceId) !== data) return;
    published.delete(workspaceId);
    notify(workspaceId);
}

export function getGitAddressData(workspaceId: string): GitAddressData | null {
    return published.get(workspaceId) ?? null;
}

/** A git workspace's published address data; null while no Git panel for it is mounted. */
export function useGitAddressData(workspaceId: string | undefined): GitAddressData | null {
    return useSyncExternalStore(
        listener => {
            if (!workspaceId) return () => {};
            let set = listeners.get(workspaceId);
            if (!set) listeners.set(workspaceId, set = new Set());
            set.add(listener);
            return () => {
                set!.delete(listener);
                if (set!.size === 0) listeners.delete(workspaceId);
            };
        },
        () => (workspaceId ? getGitAddressData(workspaceId) : null),
        () => null,
    );
}

// ── Friendly member names ───────────────────────────────────────────────────

function memberName(member: RepoGroupMember): string | undefined {
    return member.name?.trim() || undefined;
}

/**
 * The healthy member a typed `gitMemberId` names: an exact id, else the one
 * healthy member whose name matches case-insensitively. Undefined when nothing
 * or more than one member matches.
 */
export function resolveGitMemberRef(ref: string, members: readonly RepoGroupMember[] | undefined): string | undefined {
    if (!members) return undefined;
    if (members.some(member => member.workspaceId === ref)) return ref;
    const wanted = ref.toLowerCase();
    const matches = members.filter(member => !member.stale && memberName(member)?.toLowerCase() === wanted);
    return matches.length === 1 ? matches[0].workspaceId : undefined;
}

/**
 * The text an address box shows for a member: its name when that name resolves
 * back to it alone (and does not collide with another member's id), else its id.
 */
export function gitMemberDisplayRef(memberId: string, members: readonly RepoGroupMember[] | undefined): string {
    const member = members?.find(candidate => candidate.workspaceId === memberId);
    const name = member && memberName(member);
    if (!name || members!.some(candidate => candidate.workspaceId === name)) return memberId;
    return resolveGitMemberRef(name, members) === memberId ? name : memberId;
}

/** A Git address as its address box shows it: members by name where unambiguous. */
export function formatGitAddressForDisplay(address: GitAddress, members: readonly RepoGroupMember[] | undefined): string {
    if (!address.gitMemberId) return formatCocAddress(address);
    return formatCocAddress({ ...address, gitMemberId: gitMemberDisplayRef(address.gitMemberId, members) });
}

/**
 * Typed address text with a member name replaced by its workspace id, so the
 * page resolves the stable id form. Anything else (web URLs, other pages, an
 * id, an unknown name) passes through unchanged.
 */
export function resolveGitAddressText(text: string, members: readonly RepoGroupMember[] | undefined): string {
    if (!members || !isCocAddressText(text)) return text;
    const address = parseCocAddress(text);
    if ('error' in address || address.kind !== 'git' || !address.gitMemberId) return text;
    const memberId = resolveGitMemberRef(address.gitMemberId, members);
    if (!memberId || memberId === address.gitMemberId) return text;
    return formatCocAddress({ ...address, gitMemberId: memberId });
}

// ── Suggestions ─────────────────────────────────────────────────────────────

const MAX_SUGGESTIONS = 8;
const MAX_REPOS = 4;

export interface GitAddressSuggestionInput {
    /** The group's members; undefined for a single repository. */
    members?: readonly RepoGroupMember[];
    /** The member the page shows now (a group), if any. */
    currentMemberId?: string;
    /** The shown repository's published data; null while it has not loaded. */
    data: GitAddressData | null;
}

function viewAddress(memberId: string | undefined, view: PersistedGitView, members: readonly RepoGroupMember[] | undefined): string {
    return formatGitAddressForDisplay({ kind: 'git', ...(memberId ? { gitMemberId: memberId } : {}), view }, members);
}

/**
 * The address box's rows for `query`: repositories, then the current repo's
 * views, then its commits; at most 8. An empty query lists everything. A query
 * that is a `coc://` address matches rows whose address starts with it; any
 * other query matches names, labels, subjects and hash prefixes,
 * case-insensitively, by every word.
 */
export function gitAddressSuggestions(query: string, input: GitAddressSuggestionInput): AddressSuggestion[] {
    const { members, currentMemberId, data } = input;
    const rows: (AddressSuggestion & { search: string; hash?: string })[] = [];
    for (const member of members ?? []) {
        if (member.stale || member.workspaceId === currentMemberId) continue;
        const name = memberName(member) ?? member.workspaceId;
        rows.push({
            group: 'Repositories',
            title: name,
            detail: member.rootPath,
            url: viewAddress(member.workspaceId, { type: 'branch-range' }, members),
            search: `${name} ${member.rootPath ?? ''}`,
        });
    }
    if (data?.branchRange) {
        const { commitCount, baseRef, branchName } = data.branchRange;
        rows.push({
            group: 'Views',
            title: 'Branch changes',
            detail: `${branchName ? `${branchName} · ` : ''}${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} vs ${baseRef}`,
            url: viewAddress(currentMemberId, { type: 'branch-range' }, members),
            search: 'branch changes',
        });
    }
    if (data) {
        rows.push({
            group: 'Views',
            title: 'Uncommitted changes',
            detail: 'Staged, unstaged and untracked',
            url: viewAddress(currentMemberId, { type: 'working-tree-all' }, members),
            search: 'uncommitted changes working staged unstaged untracked',
        });
        for (const commit of data.commits) {
            rows.push({
                group: 'Commits',
                title: commit.subject,
                detail: commit.shortHash,
                url: viewAddress(currentMemberId, { type: 'commit', hash: commit.hash }, members),
                search: commit.subject,
                hash: commit.hash,
            });
        }
    }

    const trimmed = query.trim();
    let matched = rows;
    if (trimmed && isCocAddressText(trimmed)) {
        const prefix = trimmed.toLowerCase();
        matched = rows.filter(row => row.url.toLowerCase().startsWith(prefix));
    } else if (trimmed) {
        const words = trimmed.toLowerCase().split(/\s+/);
        matched = rows.filter(row => {
            const text = row.search.toLowerCase();
            return words.every(word => text.includes(word) || (row.hash?.toLowerCase().startsWith(word) ?? false));
        });
    }
    // Repositories first but capped, so commits still show for a large group.
    const repos = matched.filter(row => row.group === 'Repositories').slice(0, MAX_REPOS);
    const rest = matched.filter(row => row.group !== 'Repositories');
    return [...repos, ...rest].slice(0, MAX_SUGGESTIONS).map(({ search: _search, hash: _hash, ...row }) => row);
}
