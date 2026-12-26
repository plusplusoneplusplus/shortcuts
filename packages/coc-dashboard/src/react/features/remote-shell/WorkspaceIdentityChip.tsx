/**
 * WorkspaceIdentityChip — the active-workspace identity pill: status dot, provider badge, remote-group name, `⧉N`
 * clone-count badge, and a chevron that opens the remote-group picker (`RepoPickerPopover`) with the add-repository
 * actions.
 *
 * The picker's rows, sections, search predicate, dialogs and row menus come from the shared `useScopePickerModel`
 * hook — the same model the mobile `ScopePickerSheet` and `MobileScopeList` render — so the desktop and mobile shells
 * cannot drift into different picker behavior.
 */
import { useCallback, useRef, useState } from 'react';
import type { RepoData } from '../../repos/repoGrouping';
import { ContextMenu, type ContextMenuItem } from '../../tasks/comments/ContextMenu';
import { WorkspaceCloneLabel, getWorkspaceCloneLabel } from './WorkspaceCloneLabel';
import { RemoteProviderBadge } from './RemoteProviderBadge';
import { RemoteServerBadge } from './RemoteServerBadge';
import { useDropdownPopover } from './useDropdownPopover';
import { WslBadge } from './WslBadge';
import { PickerEmpty, PickerRow, PickerSection, RepoPickerPopover } from './RepoPickerPopover';
import type { PinnedScopeRef } from './pinnedScopes';
import {
    CloneCountBadge,
    CloneGlyph,
    Chevron,
    KebabGlyph,
    PinGlyph,
    PlusIcon,
    RepoGroupGlyph,
    UnseenBadge,
} from './scopePickerGlyphs';
import {
    useScopePickerModel,
    type ScopePickerFooterAction,
    type ScopePickerGroupRow,
    type ScopePickerRemoteRow,
} from './useScopePickerModel';
import { tr } from '../../../i18n';

export { resolveRepoCopyPath } from './useScopePickerModel';

export interface WorkspaceIdentityChipProps {
    repo?: RepoData;
    repos: RepoData[];
    /**
     * When set, the chip is showing an *inactive* workspace (a virtual scope like My Work / My Life is the active
     * scope). Clicking the identity body then switches back to this workspace instead of opening the picker; the
     * chevron keeps opening the remote-group picker.
     */
    onSwitchBack?: () => void;
    /**
     * When set, the chip shows a *repo-group virtual workspace*'s identity (🗂️ + group name) instead of the repo's:
     * neutral status dot, no provider badge and no `⧉N` clone badge, since none of those describe the group — they
     * belong to whatever repo happens to be remembered underneath.
     */
    groupIdentity?: { id: string; name: string; unread?: number; partial?: boolean };
    /**
     * When true the chip renders as a bare picker trigger (chevron only, no dot / name / badges). Set by
     * `ScopeSlideSwitcher` when a *pinned* segment is already showing this exact identity — otherwise the same remote
     * name would appear twice in one bar, once as the active pin and once here.
     */
    identitySuppressed?: boolean;
}

/** Footer-action leading glyph, keyed off the model's icon token. */
function FooterActionIcon({ icon }: { icon: ScopePickerFooterAction['icon'] }) {
    if (icon === 'clone') return <CloneGlyph />;
    if (icon === 'group') return <RepoGroupGlyph />;
    return <PlusIcon />;
}

export function WorkspaceIdentityChip({ repo, repos, onSwitchBack, groupIdentity, identitySuppressed }: WorkspaceIdentityChipProps) {
    const [rowMenu, setRowMenu] = useState<{ repo: RepoData; x: number; y: number } | null>(null);
    const [groupMenu, setGroupMenu] = useState<{ workspace: any; x: number; y: number } | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const { open, toggle, close, searchRef } = useDropdownPopover(rootRef, triggerRef);

    const model = useScopePickerModel(repos, { onClose: close, addTargetRepo: repo });
    const {
        query,
        setQuery,
        showAll,
        setShowAll,
        showAllCount,
        activeGroupKey,
        activeGroup,
        activeSummary,
        groupRows,
        remoteRows,
        isPinned,
        pinsFull,
        togglePin,
        footerActions,
    } = model;

    /** The pin toggle rendered on a picker row. */
    // Keep pinning visible on every row, including multi-clone rows without a
    // per-clone menu and touch layouts where hover cannot reveal an action.
    const renderPinToggle = useCallback((ref: PinnedScopeRef, label: string) => {
        const pinned = isPinned(ref);
        const blocked = !pinned && pinsFull;
        return (
            <button
                data-testid="scope-pin-toggle"
                data-pin-kind={ref.kind}
                data-pin-key={ref.key}
                aria-pressed={pinned}
                disabled={blocked}
                aria-label={`${pinned ? tr('layout.unpin2') : tr('layout.pin')} ${label}`}
                title={blocked ? tr('layout.pinLimitReached') : pinned ? tr('layout.unpinFromTheScopeSwitcher') : tr('layout.pinToTheScopeSwitcher')}
                onClick={e => { e.stopPropagation(); togglePin(ref); }}
                className={
                    'flex-shrink-0 inline-flex items-center justify-center w-6 h-6 rounded '
                    + (pinned
                        ? 'text-accent dark:text-[#79c0ff]'
                        : 'text-ink-faint dark:text-[#777] disabled:opacity-30')
                    + ' hover:bg-black/[0.06] dark:hover:bg-white/[0.10]'
                }
            >
                <PinGlyph filled={pinned} />
            </button>
        );
    }, [isPinned, pinsFull, togglePin]);

    // The model's menu items close the popover; clearing the menu itself stays with the surface that opened it.
    const withMenuDismiss = useCallback((items: ContextMenuItem[], dismiss: () => void): ContextMenuItem[] =>
        items.map(item => ({ ...item, onClick: () => { dismiss(); item.onClick(); } })), []);

    // Group rows never surface an offline state: a remote group aggregates clones with independent connection states,
    // so offline is only meaningful per-clone (handled by the virtual repo picker). The aggregate status color dot is
    // shown instead.
    const renderRemoteRow = (row: ScopePickerRemoteRow) => {
        const pinToggle = renderPinToggle(row.pinRef, row.summary.name);
        // Removal is per clone, never per group: a group row only offers Remove when it *is* a single clone.
        // Multi-clone groups drill into the clone list (the clone popover), which offers Remove per clone.
        const kebab = row.soleClone ? (
            <button
                data-testid="remote-dropdown-row-menu"
                data-remote-key={row.key}
                aria-label={tr('layout.moreActionsForName', { name: row.summary.name })}
                title={tr('layout.moreActions')}
                onClick={e => {
                    e.stopPropagation();
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setRowMenu({ repo: row.soleClone!, x: rect.left, y: rect.bottom });
                }}
                className="flex-shrink-0 inline-flex items-center justify-center w-6 h-6 mr-1 rounded text-ink-faint dark:text-[#777] hover:bg-black/[0.06] dark:hover:bg-white/[0.10]"
            >
                <KebabGlyph />
            </button>
        ) : null;
        return (
            <PickerRow
                key={row.key}
                testId="remote-dropdown-item"
                remoteKey={row.key}
                active={row.active}
                colorDot={row.summary.color}
                name={row.summary.name}
                sublabel={row.group.label}
                onClick={() => model.chooseGroup(row.group)}
                rowMenu={pinToggle || kebab ? <>{pinToggle}{kebab}</> : undefined}
                badges={
                    <>
                        {row.remoteServers.length > 0 && <RemoteServerBadge servers={row.remoteServers} />}
                        {row.wsl && <WslBadge distro={row.wsl.distro} />}
                        {row.summary.cloneCount > 1 && <CloneCountBadge count={row.summary.cloneCount} />}
                        {row.summary.unseen > 0 && <UnseenBadge count={row.summary.unseen} />}
                    </>
                }
            />
        );
    };

    const renderGroupRow = (row: ScopePickerGroupRow) => {
        // A remote group carries the aggregation's marker; a local one has none. `offline` follows the contributing
        // server, and an offline group is read-only — no ⋮ menu, so Edit and Delete are simply unavailable until it
        // reconnects.
        const pinToggle = renderPinToggle(row.pinRef, row.name);
        // Offline groups are read-only, so they keep no ⋮ menu — but pinning is local state and stays available.
        const kebab = row.offline ? null : (
            <button
                data-testid="repo-group-row-menu"
                data-remote-key={row.id}
                aria-label={tr('layout.moreActionsForName', { name: row.name })}
                title={tr('layout.moreActions')}
                onClick={e => {
                    e.stopPropagation();
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setGroupMenu({ workspace: row.workspace, x: rect.left, y: rect.bottom });
                }}
                className="flex-shrink-0 inline-flex items-center justify-center w-6 h-6 mr-1 rounded text-ink-faint dark:text-[#777] hover:bg-black/[0.06] dark:hover:bg-white/[0.10]"
            >
                <KebabGlyph />
            </button>
        );
        return (
            // Row click switches the dashboard to the group's virtual workspace (RepoGroupView) through the same
            // target-aware navigation repos use; for a remote group its server-qualified selection resolves to the
            // owning server's baseUrl, so every request from the view routes there.
            <PickerRow
                key={row.id}
                testId="repo-group-item"
                remoteKey={row.id}
                active={row.active}
                name={row.name}
                sublabel={row.sublabel}
                offline={row.offline}
                onClick={() => model.selectScope(row.id)}
                badges={
                    <>
                        <RepoGroupGlyph />
                        {row.isRemote && (
                            <RemoteServerBadge
                                testId="repo-group-server-badge"
                                servers={row.serverLabel ? [row.serverLabel] : []}
                            />
                        )}
                    </>
                }
                rowMenu={pinToggle || kebab ? <>{pinToggle}{kebab}</> : undefined}
            />
        );
    };

    const displayName = groupIdentity
        ? groupIdentity.name
        : (activeSummary?.name ?? (repo?.workspace.name ?? tr('layout.selectRepository')));
    const identityLabel = !groupIdentity && repo ? getWorkspaceCloneLabel(repo, displayName) : displayName;
    const chipTitle = groupIdentity
        ? groupIdentity.name
        : (!repo ? (activeGroup?.label ?? displayName) : identityLabel);
    // The dot + provider badge + name + `⧉N` cluster, shared by the single-button (workspace active) and split
    // (virtual scope active) layouts.
    //
    // In group mode every repo-derived part is dropped rather than reused: the remembered repo's health color, its
    // provider and its clone count would all read as facts about the group. The chip has no member data of its own,
    // so it shows a neutral dot and the 🗂️ marker every other repo-group surface (`getRepoGroupHeaderConfig`, the
    // inline and shell headers) already uses.
    const identityInner = (
        <>
            <span className="inline-block w-2 h-2 rounded-full flex-shrink-0" style={{ background: groupIdentity ? '#848484' : (activeSummary?.color ?? '#848484') }} aria-hidden />
            {groupIdentity ? (
                <span data-testid="remote-chip-group-icon" aria-hidden>🗂️</span>
            ) : (
                <RemoteProviderBadge
                    normalizedUrl={activeGroup?.normalizedUrl}
                    testId="remote-provider-badge"
                    className="hidden xl:inline-flex items-center text-[9.5px] font-bold uppercase tracking-[0.08em] text-ink-faint dark:text-[#777]"
                />
            )}
            {!groupIdentity && repo ? <WorkspaceCloneLabel repo={repo} name={displayName} /> : <span className="truncate">{displayName}</span>}
            {groupIdentity && ((groupIdentity.unread ?? 0) > 0 || groupIdentity.partial) &&
                <UnseenBadge count={groupIdentity.unread ?? 0} partial={groupIdentity.partial} testId="group-scope-unseen-badge" />}
            {!groupIdentity && activeSummary && activeSummary.cloneCount > 1 && (
                <CloneCountBadge count={activeSummary.cloneCount} className="hidden lg:inline-flex shrink-0" />
            )}
        </>
    );

    return (
        <div className="relative flex items-center min-w-0 flex-shrink-0" ref={rootRef}>
            {identitySuppressed ? (
                // A pinned segment already owns this identity — render only the
                // affordance the pin cannot replace: the picker trigger.
                <button
                    ref={triggerRef}
                    data-testid="remote-chip"
                    data-identity-suppressed="true"
                    data-remote-key={activeGroupKey ?? ''}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    aria-label={tr('layout.openRemotePicker')}
                    title={tr('layout.switchRemote')}
                    onClick={toggle}
                    className="relative inline-flex items-center h-[26px] px-1.5 rounded-md text-gh-ink-soft dark:text-ink-dark-faint hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                >
                    <Chevron />
                </button>
            ) : onSwitchBack ? (
                // Inactive workspace under a virtual scope: identity body switches back to this workspace, chevron
                // opens the picker.
                <div className="relative inline-flex items-center rounded-md text-[12.5px] font-semibold text-gh-ink dark:text-ink-dark max-w-[360px]">
                    <button
                        data-testid="remote-chip"
                        data-remote-key={activeGroupKey ?? ''}
                        data-repo-group-id={groupIdentity?.id}
                        title={tr('layout.switchToChipTitle', { chipTitle })}
                        aria-label={tr('layout.switchToIdentityLabel', { identityLabel })}
                        onClick={onSwitchBack}
                        className="group/identity relative inline-flex items-center min-w-0 gap-1.5 h-[26px] pl-2 pr-1 rounded-l-md hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    >
                        {identityInner}
                    </button>
                    <button
                        ref={triggerRef}
                        data-testid="remote-chip-chevron"
                        aria-haspopup="menu"
                        aria-expanded={open}
                        aria-label={tr('layout.openRemotePicker')}
                        title={tr('layout.switchRemote')}
                        onClick={toggle}
                        className="relative inline-flex items-center h-[26px] pl-1 pr-2 rounded-r-md hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    >
                        <Chevron />
                    </button>
                </div>
            ) : (
                <button
                    ref={triggerRef}
                    data-testid="remote-chip"
                    data-remote-key={activeGroupKey ?? ''}
                    data-repo-group-id={groupIdentity?.id}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    title={chipTitle}
                    aria-label={identityLabel}
                    onClick={toggle}
                    className="group/identity relative inline-flex items-center min-w-0 gap-1.5 h-[26px] px-2 rounded-md text-[12.5px] font-semibold text-gh-ink dark:text-ink-dark hover:bg-black/[0.04] dark:hover:bg-white/[0.06] max-w-[360px]"
                >
                    {identityInner}
                    <Chevron />
                </button>
            )}

            <RepoPickerPopover
                open={open}
                dropdownTestId="remote-dropdown"
                searchTestId="remote-search-input"
                searchRef={searchRef}
                searchPlaceholder={tr('layout.searchRemotesAndProjects')}
                query={query}
                onQueryChange={setQuery}
                footer={
                    <div className="mt-1 pt-1 border-t border-[#eaeef2] dark:border-line-dark">
                        <div className="px-2 pb-1 text-[10px] font-bold uppercase tracking-[0.07em] text-ink-faint dark:text-[#777]">{tr('layout.addRepository')}</div>
                        {footerActions.map(action => (
                            <button
                                key={action.key}
                                data-testid={action.testId}
                                role="menuitem"
                                className="w-full flex items-center gap-2 text-left px-2 py-1.5 rounded-md text-xs text-ink dark:text-ink-dark hover:bg-accent/10 dark:hover:bg-accent-dark/10"
                                onClick={action.onClick}
                            >
                                <FooterActionIcon icon={action.icon} />
                                {action.label}
                            </button>
                        ))}
                    </div>
                }
            >
                <PickerSection label={tr('layout.projects')} />
                {groupRows.length > 0 ? (
                    groupRows.map(row => renderGroupRow(row))
                ) : (
                    <PickerEmpty>{tr('layout.noProjects')}</PickerEmpty>
                )}

                <div className="mt-1 border-t border-[#eaeef2] dark:border-line-dark" />

                <PickerSection label={query.trim() ? tr('layout.searchResults') : tr('layout.recentRemotes')} />
                {remoteRows.length > 0 ? (
                    remoteRows.map(row => renderRemoteRow(row))
                ) : (
                    <PickerEmpty>{tr('layout.noRemotesFound')}</PickerEmpty>
                )}
                {!query.trim() && showAllCount > 0 && (
                    <button
                        data-testid="remote-show-all-btn"
                        role="menuitem"
                        onClick={() => setShowAll(v => !v)}
                        className="mt-1 w-full flex items-center justify-between px-2 py-1.5 rounded-md text-[12px] font-semibold text-gh-ink-soft dark:text-ink-dark-faint hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    >
                        <span>{showAll ? tr('layout.hideAll') : tr('layout.showAllShowAllCount', { showAllCount })}</span>
                        <Chevron />
                    </button>
                )}
            </RepoPickerPopover>

            {model.dialogs}

            {rowMenu && (
                <ContextMenu
                    position={{ x: rowMenu.x, y: rowMenu.y }}
                    items={withMenuDismiss(model.buildRowMenuItems(rowMenu.repo), () => setRowMenu(null))}
                    onClose={() => setRowMenu(null)}
                />
            )}
            {groupMenu && (
                <ContextMenu
                    position={{ x: groupMenu.x, y: groupMenu.y }}
                    items={withMenuDismiss(model.buildGroupMenuItems(groupMenu.workspace), () => setGroupMenu(null))}
                    onClose={() => setGroupMenu(null)}
                />
            )}
        </div>
    );
}
