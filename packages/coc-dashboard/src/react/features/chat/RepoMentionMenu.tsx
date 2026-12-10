/**
 * RepoMentionMenu — autocomplete dropdown for `#repo_name` mentions in a
 * repo-group chat composer.
 *
 * Lists the group's members first, then the repos of every online remote CoC
 * server, one section per server. Picking a row inserts plain text: `#<name> `
 * for a member, `#<name>@<server-slug> ` for a remote repo. The server resolves
 * remote handles when the turn is dispatched (`remote-repo-refs.ts`) and tells
 * the model which remote repos they name; nothing else about the message
 * payload, routing, or repo scoping changes.
 *
 * Visual style and keyboard model mirror `ModelCommandMenu` so the three
 * composer popovers (`/`, model picker, `#`) read as one family.
 */

import { Fragment, useEffect, useRef } from 'react';
import { cn } from '../../ui/cn';

/**
 * One row of the `#` picker. A repo-group member as-is, or a remote server's
 * repo, which also carries `remoteServer` (its display label) and `handle`
 * (the text inserted after `#`).
 */
export interface RepoMentionEntry {
    /** Member workspace id; the `remote:<serverId>:<id>` clone key for a remote repo. */
    workspaceId: string;
    /** Absent for a member whose workspace was removed; such rows are dropped. */
    name?: string;
    stale?: boolean;
    description?: string;
    /** Remote server display label; absent for group members. */
    remoteServer?: string;
    /** Text inserted after `#` when it differs from `name` (`name@server-slug`). */
    handle?: string;
}

export interface RepoMentionMenuProps {
    members: RepoMentionEntry[];
    /** Receives the text to insert after `#` (see {@link repoMentionText}). */
    onSelect: (mention: string) => void;
    onDismiss: () => void;
    visible: boolean;
    highlightIndex: number;
}

/** The text a picked row inserts after `#`. */
export function repoMentionText(entry: RepoMentionEntry): string {
    return entry.handle ?? entry.name ?? '';
}

/**
 * Slug of a remote server label as it appears after `@` in a handle:
 * lower-case, with every run of characters outside `[a-z0-9_.-]` collapsed to
 * one `-`. Must match `remoteServerSlug` in the server's `remote-repo-refs.ts`,
 * which resolves the handle at dispatch.
 */
export function remoteServerSlug(serverLabel: string): string {
    return serverLabel
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'server';
}

/**
 * Filter entries for the `#` picker.
 *
 * Case-insensitive substring match on the inserted text (`name`, or
 * `name@server` for a remote repo, so typing the server narrows the list),
 * matching how `filterModels` treats the model list. Members whose workspace
 * was removed from the registry have no `name` and are dropped — there is
 * nothing to insert for them.
 */
export function filterRepoMembers<T extends RepoMentionEntry>(members: T[], prefix: string): T[] {
    const named = members.filter(m => !!m.name);
    if (!prefix) return named;
    const lc = prefix.toLowerCase();
    return named.filter(m => repoMentionText(m).toLowerCase().includes(lc));
}

/** Repository glyph — a small folder/branch mark, matching the menu's 11px icons. */
function RepoIcon({ className }: { className?: string }) {
    return (
        <svg
            width="11"
            height="11"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className={cn('shrink-0', className)}
        >
            <path
                d="M2 3.5A1.5 1.5 0 0 1 3.5 2h7A1.5 1.5 0 0 1 12 3.5V14l-4.25-2.25L3.5 14V3.5Z"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinejoin="round"
            />
        </svg>
    );
}

export function RepoMentionMenu({
    members,
    onSelect,
    onDismiss,
    visible,
    highlightIndex,
}: RepoMentionMenuProps) {
    const menuRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!visible) return;
        const handler = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                onDismiss();
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, [visible, onDismiss]);

    useEffect(() => {
        if (!visible || !menuRef.current) return;
        const items = menuRef.current.querySelectorAll('[data-menu-item]');
        const item = items[highlightIndex] as HTMLElement | undefined;
        item?.scrollIntoView({ block: 'nearest' });
    }, [highlightIndex, visible]);

    if (!visible || members.length === 0) return null;

    return (
        <div
            ref={menuRef}
            className={cn(
                'absolute z-[10000] py-0.5 rounded-md shadow-lg overflow-y-auto',
                'bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]',
                'max-h-48',
            )}
            style={{
                bottom: '100%',
                marginBottom: '4px',
                left: 0,
                minWidth: 220,
                maxWidth: 480,
            }}
            role="listbox"
            aria-label="Mention a repo"
            data-testid="repo-mention-menu"
        >
            {members.map((member, i) => {
                const isHighlighted = i === highlightIndex;
                // A header row before the first entry of each remote server.
                // It is not a `data-menu-item`, so keyboard indices are unchanged.
                const sectionHeader = member.remoteServer && members[i - 1]?.remoteServer !== member.remoteServer
                    ? (
                        <div
                            className="px-2 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#848484] dark:text-[#999] truncate"
                            data-testid="repo-mention-remote-header"
                        >
                            Remote · {member.remoteServer}
                        </div>
                    )
                    : null;
                return (
                    <Fragment key={member.workspaceId}>
                    {sectionHeader}
                    <button
                        type="button"
                        type="button"
                        role="option"
                        aria-selected={isHighlighted}
                        data-menu-item
                        data-testid={`repo-mention-item-${repoMentionText(member)}`}
                        className={cn(
                            'w-full flex items-center gap-1.5 px-2 py-1.5 text-left text-[12px] cursor-pointer transition-colors min-w-0',
                            isHighlighted
                                ? 'bg-[#f3f3f3] dark:bg-[#2a2d2e] text-[#1e1e1e] dark:text-[#cccccc]'
                                : 'text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e]',
                        )}
                        onMouseDown={e => { e.preventDefault(); onSelect(repoMentionText(member)); }}
                    >
                        <RepoIcon className="text-[#848484] dark:text-[#999]" />
                        <span className="font-medium leading-tight truncate">{member.name}</span>
                        {member.stale && (
                            // Same wording the group Settings tab uses for a member
                            // whose workspace or path went away.
                            <span
                                className="text-[10px] font-medium text-[#b58900] dark:text-[#d7ba7d] shrink-0"
                                data-testid="repo-mention-stale"
                            >
                                stale
                            </span>
                        )}
                        {member.remoteServer && (
                            <span
                                className="text-[10px] text-[#848484] dark:text-[#999] truncate min-w-0"
                                data-testid="repo-mention-remote"
                            >
                                @{member.remoteServer}
                            </span>
                        )}
                        {member.description && (
                            <span className="text-[10px] text-[#848484] dark:text-[#999] truncate min-w-0">
                                {member.description}
                            </span>
                        )}
                    </button>
                    </Fragment>
                );
            })}
        </div>
    );
}
