/**
 * RepoGroupMemberList — the group's member repos with an inline-editable
 * description and a read-only toggle per row.
 *
 * A description says what the repo is for inside THIS group; the server appends
 * it to the member listing it injects into new chats, so it is the one place a
 * user can tell the model "this one is the API, that one is the UI".
 *
 * Editing is deliberately plain: type in the row's single-line field, then Enter
 * or blur to save, Escape to cancel. The save is optimistic — the typed text
 * stays on screen while the PATCH is in flight and is rolled back to the last
 * known value, with the server's message shown under the row, if it fails.
 *
 * The read-only checkbox saves the same way, minus the editing step: ticking it
 * PATCHes immediately, the box flips before the request resolves, and a failure
 * flips it back with the server's message under the row. Provider tools enforce
 * the saved policy for every group-chat turn.
 *
 * The component never refetches: `members` is the loaded snapshot, and locally
 * saved descriptions and flags are held as overrides on top of it, so a save
 * does not cost a round-trip through the parent.
 */

import { useCallback, useRef, useState } from 'react';
import {
    memberRepos,
    updateProject,
    REPO_GROUP_DESCRIPTION_MAX_LENGTH,
    type RepoGroupMember,
} from './repoGroupService';
import { getRepositoryApiErrorMessage } from './repositoryService';
import type { RepoAccess } from '@plusplusoneplusplus/coc-api';
import { useRepoGroupAccess } from './useRepoGroupAccess';
import { getRepoGroupWriterConflicts, repoAccessOf } from './repoGroupAccess';
import { RepoGroupAccessStatus } from './RepoGroupAccessStatus';
import { parseRemoteCloneKey } from './cloneIdentity';
import { useWorkspaceOwner } from './workspaceOwnerContext';

/** Muted prompt shown in an empty description field. */
export const REPO_GROUP_DESCRIPTION_PLACEHOLDER = 'Add description';

/** Checkbox label, reused by the create/edit dialog's per-member row. */
export const REPO_GROUP_READ_ONLY_LABEL = 'Read-only';

/** Label suffix explaining why a member is unusable; mirrors RepoGroupView. */
function staleBadgeLabel(reason: RepoGroupMember['staleReason']): string {
    return reason === 'workspace-removed' ? 'removed' : 'path missing';
}

export interface RepoGroupMemberListProps {
    /** The `group-<slug>` workspace id owning these members. */
    workspaceId: string;
    selectionId?: string;
    /** Base URL of the server owning the group; omit for a local group. */
    baseUrl?: string;
    /** Members as resolved by `GET /api/repo-groups/:id`. */
    members: readonly RepoGroupMember[];
}

export function RepoGroupMemberList({ workspaceId, selectionId = workspaceId, baseUrl, members }: RepoGroupMemberListProps) {
    const client = useWorkspaceOwner(workspaceId)?.client;
    // A note or flag patch names the whole membership; the other members keep theirs.
    const saveGroup = useCallback((patch: Parameters<typeof memberRepos>[1]) =>
        updateProject(workspaceId, { repos: memberRepos(members.map(m => m.workspaceId), patch) }, ['repos'], baseUrl, client),
    [workspaceId, baseUrl, client, members]);
    const sharing = useRepoGroupAccess(workspaceId, baseUrl);
    const [conflicts, setConflicts] = useState<RepoAccess[]>([]);
    // Text being typed, per member — absent means "not editing, show the saved
    // value". `saved` holds descriptions this component has written since the
    // snapshot in `members` was loaded.
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [saved, setSaved] = useState<Record<string, string>>({});
    // Read-only flags written since the snapshot, same override role as `saved`.
    const [savedReadOnly, setSavedReadOnly] = useState<Record<string, boolean>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [savingReadOnly, setSavingReadOnly] = useState<Set<string>>(new Set());
    const [readOnlyErrors, setReadOnlyErrors] = useState<Record<string, string>>({});
    // Escape reverts and blurs the field; the blur handler must not then treat
    // the (already dropped) draft as a save.
    const skipBlur = useRef<Set<string>>(new Set());

    const committed = useCallback((member: RepoGroupMember): string => {
        return saved[member.workspaceId] ?? member.description ?? '';
    }, [saved]);

    const isReadOnly = useCallback((member: RepoGroupMember): boolean => {
        return savedReadOnly[member.workspaceId] ?? member.readOnly === true;
    }, [savedReadOnly]);

    const clearError = useCallback((memberId: string) => {
        setErrors(prev => {
            if (!(memberId in prev)) return prev;
            const rest = { ...prev };
            delete rest[memberId];
            return rest;
        });
    }, []);

    const dropDraft = useCallback((memberId: string) => {
        setDrafts(prev => {
            if (!(memberId in prev)) return prev;
            const next = { ...prev };
            delete next[memberId];
            return next;
        });
    }, []);

    const commit = useCallback(async (member: RepoGroupMember) => {
        const memberId = member.workspaceId;
        const draft = drafts[memberId];
        dropDraft(memberId);
        if (draft === undefined) return;
        const next = draft.trim();
        const previous = committed(member);
        if (next === previous) return;

        setSaved(prev => ({ ...prev, [memberId]: next }));
        clearError(memberId);
        try {
            await saveGroup({ descriptions: { [memberId]: next } });
        } catch (err: unknown) {
            setSaved(prev => ({ ...prev, [memberId]: previous }));
            setErrors(prev => ({
                ...prev,
                [memberId]: getRepositoryApiErrorMessage(err, 'Failed to save description'),
            }));
        }
    }, [drafts, dropDraft, committed, clearError, saveGroup]);

    const toggleReadOnly = useCallback(async (member: RepoGroupMember) => {
        const memberId = member.workspaceId;
        const previous = isReadOnly(member);
        const next = !previous;
        setSavedReadOnly(current => ({ ...current, [memberId]: next }));
        setConflicts(current => current.filter(conflict => conflict.repoId !== memberId));
        setSavingReadOnly(current => new Set(current).add(memberId));
        setReadOnlyErrors(current => {
            if (!(memberId in current)) return current;
            const rest = { ...current };
            delete rest[memberId];
            return rest;
        });
        try {
            await saveGroup({ readOnly: { [memberId]: next } });
            sharing.refresh();
        } catch (err: unknown) {
            setConflicts(current => [...current.filter(conflict => conflict.repoId !== memberId), ...getRepoGroupWriterConflicts(err)]);
            sharing.refresh();
            setSavedReadOnly(current => ({ ...current, [memberId]: previous }));
            setReadOnlyErrors(current => ({
                ...current,
                [memberId]: getRepositoryApiErrorMessage(err, 'Failed to save read-only policy'),
            }));
        } finally {
            setSavingReadOnly(current => {
                const nextSaving = new Set(current);
                nextSaving.delete(memberId);
                return nextSaving;
            });
        }
    }, [isReadOnly, sharing.refresh, saveGroup]);

    if (members.length === 0) {
        return (
            <div className="text-xs text-[#848484] px-3 py-2" data-testid="repo-group-members-empty">
                This project has no member repos yet. Add some from the project menu → Edit project.
            </div>
        );
    }

    return (
        <div className="flex flex-col" data-testid="repo-group-member-list">
            {sharing.access?.exclusiveWriter && <p className="text-xs px-3 py-2">Saved access applies on the next turn; running turns continue. Revoke the writer first, then grant another project access.</p>}
            {sharing.error && <p role="status" className="text-xs px-3 py-2">{sharing.error}</p>}
            {members.map(member => {
                const memberId = member.workspaceId;
                const value = drafts[memberId] ?? committed(member);
                const readOnly = isReadOnly(member);
                const error = errors[memberId];
                const readOnlyError = readOnlyErrors[memberId];
                return (
                    <div
                        key={memberId}
                        className="flex flex-col gap-0.5 px-3 py-1.5 text-xs border-b border-[#f0f0f0] dark:border-[#2a2a2a] last:border-b-0"
                        data-testid={`repo-group-member-row-${memberId}`}
                    >
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className="font-medium text-[#1e1e1e] dark:text-[#cccccc] break-words min-w-0">
                                {member.name || memberId}
                            </span>
                            {member.stale && (
                                <span
                                    data-testid="repo-group-stale-badge"
                                    title={member.staleReason === 'workspace-removed'
                                        ? 'This workspace is no longer registered in CoC'
                                        : 'The repo folder no longer exists on disk'}
                                    className="px-1 rounded text-[10px] font-semibold bg-[#fff1e5] text-[#bc4c00] dark:bg-[#bc4c00]/20 dark:text-[#f0883e]"
                                >
                                    {staleBadgeLabel(member.staleReason)}
                                </span>
                            )}
                            {readOnly && (
                                <span
                                    data-testid={`repo-group-read-only-badge-${memberId}`}
                                    title="Provider tools enforce this repo as read-only"
                                    className="px-1 rounded text-[10px] font-semibold bg-[#eef2ff] text-[#3538cd] dark:bg-[#3538cd]/20 dark:text-[#a5b4fc]"
                                >
                                    read-only
                                </span>
                            )}
                            {member.rootPath && (
                                <span className="text-[#848484] truncate">{member.rootPath}</span>
                            )}
                        </div>
                        {(sharing.access?.exclusiveWriter || conflicts.some(conflict => conflict.repoId === memberId)) && (
                            <RepoGroupAccessStatus
                                access={repoAccessOf(sharing.access, memberId)}
                                readOnly={readOnly}
                                conflicts={conflicts.filter(conflict => conflict.repoId === memberId).flatMap(conflict => conflict.writers)}
                                serverId={parseRemoteCloneKey(selectionId)?.serverId}
                            />
                        )}
                        <div className="flex items-center gap-3">
                            <input
                                type="text"
                                value={value}
                                maxLength={REPO_GROUP_DESCRIPTION_MAX_LENGTH}
                                placeholder={REPO_GROUP_DESCRIPTION_PLACEHOLDER}
                                aria-label={`Description for ${member.name || memberId}`}
                                data-testid={`repo-group-member-description-${memberId}`}
                                onChange={e => setDrafts(prev => ({ ...prev, [memberId]: e.target.value }))}
                                onKeyDown={e => {
                                    if (e.key === 'Enter') {
                                        e.preventDefault();
                                        skipBlur.current.add(memberId);
                                        void commit(member);
                                        (e.target as HTMLInputElement).blur();
                                    } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        skipBlur.current.add(memberId);
                                        dropDraft(memberId);
                                        (e.target as HTMLInputElement).blur();
                                    }
                                }}
                                onBlur={() => {
                                    if (skipBlur.current.delete(memberId)) return;
                                    void commit(member);
                                }}
                                className="min-w-0 flex-1 px-1.5 py-0.5 rounded border border-transparent bg-transparent text-[#1e1e1e] dark:text-[#cccccc] placeholder:text-[#a0a0a0] dark:placeholder:text-[#6a6a6a] outline-none hover:border-[#e0e0e0] dark:hover:border-[#3c3c3c] focus:border-[#5b4bdb] focus:bg-white dark:focus:bg-[#1e1e1e]"
                            />
                            <label
                                className="flex shrink-0 items-center gap-1.5 text-[11px] text-[#616161] dark:text-[#999]"
                                htmlFor={`repo-group-member-read-only-${memberId}`}
                            >
                                <input
                                    type="checkbox"
                                    role="switch"
                                    id={`repo-group-member-read-only-${memberId}`}
                                    checked={readOnly}
                                    disabled={savingReadOnly.has(memberId)}
                                    aria-label={`Read-only ${member.name || memberId}`}
                                    data-testid={`repo-group-member-read-only-${memberId}`}
                                    onChange={() => void toggleReadOnly(member)}
                                />
                                {REPO_GROUP_READ_ONLY_LABEL}
                            </label>
                        </div>
                        {error && (
                            <div
                                className="text-[11px] text-red-700 dark:text-red-400 px-1.5"
                                data-testid={`repo-group-member-description-error-${memberId}`}
                            >
                                {error}
                            </div>
                        )}
                        {readOnlyError && (
                            <div
                                className="text-[11px] text-red-700 dark:text-red-400 px-1.5"
                                data-testid={`repo-group-member-read-only-error-${memberId}`}
                            >
                                {readOnlyError}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}
