/**
 * RepoMentionMenu — autocomplete dropdown for `#repo_name` mentions in a repo-group chat composer.
 *
 * Visual style and keyboard model mirror `ModelCommandMenu` so the three composer popovers (`/`, model picker, `#`)
 * read as one family.
 */

import { Fragment } from 'react';
import { ComposerPopup, POPUP_HINT, PopupGlyph, popupRowClass } from './ComposerPopup';
import { tr } from '../../../i18n';

/** One row of the `#` picker. */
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
 * Slug of a remote server label as it appears after `@` in a handle: lower-case, with every run of characters outside
 * `[a-z0-9_.-]` collapsed to one `-`. Must match `remoteServerSlug` in the server's `remote-repo-refs.ts`, which
 * resolves the handle at dispatch.
 */
export function remoteServerSlug(serverLabel: string): string {
    return serverLabel
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'server';
}

/** Filter entries for the `#` picker. */
export function filterRepoMembers<T extends RepoMentionEntry>(members: T[], prefix: string): T[] {
    const named = members.filter(m => !!m.name);
    if (!prefix) return named;
    const lc = prefix.toLowerCase();
    return named.filter(m => repoMentionText(m).toLowerCase().includes(lc));
}

export function RepoMentionMenu({
    members,
    onSelect,
    onDismiss,
    visible,
    highlightIndex,
}: RepoMentionMenuProps) {
    if (!visible || members.length === 0) return null;

    return (
        <ComposerPopup
            visible={visible}
            onDismiss={onDismiss}
            highlightIndex={highlightIndex}
            minWidth={220}
            maxWidth={480}
            ariaLabel={tr('chat.mentionARepo')}
            testId="repo-mention-menu"
        >
            {members.map((member, i) => {
                const isHighlighted = i === highlightIndex;
                // A header row before the first entry of each remote server.
                // It is not a `data-menu-item`, so keyboard indices are unchanged.
                const sectionHeader = member.remoteServer && members[i - 1]?.remoteServer !== member.remoteServer
                    ? (
                        <div
                            className="px-2 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-ink-faint dark:text-ink-dark-faint truncate"
                            data-testid="repo-mention-remote-header"
                        >
                            {tr('chat.remoteRemoteServer', { remoteServer: member.remoteServer })}
                        </div>
                    )
                    : null;
                return (
                    <Fragment key={member.workspaceId}>
                    {sectionHeader}
                    <button
                        type="button"
                        role="option"
                        aria-selected={isHighlighted}
                        data-menu-item
                        data-testid={`repo-mention-item-${repoMentionText(member)}`}
                        className={popupRowClass(isHighlighted)}
                        onMouseDown={e => { e.preventDefault(); onSelect(repoMentionText(member)); }}
                    >
                        <PopupGlyph className="text-ink-faint dark:text-ink-dark-faint">
                            <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h7A1.5 1.5 0 0 1 12 3.5V14l-4.25-2.25L3.5 14V3.5Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                        </PopupGlyph>
                        <span className="font-medium leading-tight truncate">{member.name}</span>
                        {member.stale && (
                            // Same wording the group Settings tab uses for a member
                            // whose workspace or path went away.
                            <span
                                className="text-[10px] font-medium text-[#b58900] dark:text-[#d7ba7d] shrink-0"
                                data-testid="repo-mention-stale"
                            >
                                {tr('chat.stale')}
                            </span>
                        )}
                        {member.remoteServer && (
                            <span
                                className={`${POPUP_HINT} truncate min-w-0`}
                                data-testid="repo-mention-remote"
                            >
                                @{member.remoteServer}
                            </span>
                        )}
                        {member.description && (
                            <span className={`${POPUP_HINT} truncate min-w-0`}>
                                {member.description}
                            </span>
                        )}
                    </button>
                    </Fragment>
                );
            })}
        </ComposerPopup>
    );
}
