/** Opening files as tabs, from the tree, breadcrumbs, search, links and definitions, and stepping back and forward. */

import { useFileIdentityOpen } from '../../language-servers/useFileIdentityOpen';
import { decodeSegment, tokenizeHash } from '../../../layout/routePath';
import { useCallback, useEffect, useRef } from 'react';
import { TRUSTED_PATH_PREFIX } from '../explorer/ExactOpen';
import { WORKSPACE_PREVIEW_PREFIX } from '../../../shared/file-viewer/workspacePreview';
import { explorerFileTabInput } from './unifiedExplorerFiles';
import { isRepoGroupWorkspaceId } from '../../../repos/virtualWorkspaceIds';
import { dropReplayedNavigationEntry, navigationHistoryDestination, navigationReopenInput, stepNavigationHistory, type NavigationDirection } from './unifiedPanelNavigationHistory';
import { unifiedTabId, type OpenUnifiedPreviewTabInput } from './unifiedPanelTabsModel';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { useFileNavigationHistory } from './useFileNavigationHistory';
import type { PanelHostTabs } from './usePanelHostTabs';
import type { PanelNavigator } from './usePanelNavigator';
import type { PanelOwners } from './usePanelOwners';
import type { PanelTabClosing } from './usePanelTabClosing';
import type { PanelTreeReveal } from './usePanelTreeReveal';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelFileOpeningOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'routingRef' | 'dock'>,
    Pick<UnifiedPanelTabsApi, 'active' | 'activeId' | 'activate' | 'open' | 'openPreview' | 'previewToReplace'>,
    Pick<ReturnType<typeof useFileNavigationHistory>, 'navigationHistoryRef' | 'setNavigationHistory' | 'pendingNavigationReason'
        | 'navigationControllers' | 'pendingReplay' | 'activeIdRef' | 'tabsRef' | 'restoreNavigationLocation' | 'prepareFileNavigation'>,
    Pick<PanelTabClosing, 'pendingPreviewOpen' | 'requestClose' | 'closeTab'>,
    Pick<PanelOwners, 'targetRoutingRef' | 'targetLabel'>,
    Pick<PanelHostTabs, 'setNavigatorRequested'>,
    Pick<PanelNavigator, 'showExplorer'>,
    Pick<PanelTreeReveal, 'setTreeRevealRequest'> {
    chatId: string | null;
    dirtyIds: ReadonlySet<string>;
    errorIds: ReadonlySet<string>;
    fileIdentity: ReturnType<typeof useFileIdentityOpen>;
}

export function usePanelFileOpening({
    workspaceId, routingRef, chatId, dock, active, activeId, activate, open, openPreview, previewToReplace,
    navigationHistoryRef, setNavigationHistory, pendingNavigationReason, navigationControllers, pendingReplay,
    activeIdRef, tabsRef, restoreNavigationLocation, prepareFileNavigation, pendingPreviewOpen, requestClose, closeTab,
    targetRoutingRef, targetLabel, setNavigatorRequested, showExplorer, setTreeRevealRequest, dirtyIds, errorIds, fileIdentity,
}: UsePanelFileOpeningOptions) {
    const { target } = dock;
    // Reusing the preview slot destroys the outgoing buffer, so it goes through the same unsaved-edits guard a close
    // does. Cancel or a failed save leaves the old buffer, and the queued open is dropped with the prompt.
    const openPreviewGuarded = useCallback((input: OpenUnifiedPreviewTabInput, openIt: () => void) => {
        const outgoing = previewToReplace(input);
        if (outgoing !== null && dirtyIds.has(outgoing.id)) {
            pendingPreviewOpen.current = { tabId: outgoing.id, open: openIt };
            requestClose(outgoing.id);
            return;
        }
        openIt();
    }, [dirtyIds, previewToReplace, requestClose]);

    // Back/Forward. A destination whose tab is still visible is activated; a
    // closed one reopens as a preview in the current chat's view (VS Code).
    const navigateFileHistory = useCallback((direction: NavigationDirection): boolean => {
        const destination = navigationHistoryDestination(navigationHistoryRef.current, direction, workspaceId);
        if (destination === null) return false;

        const replay = (tabId: string, reopen: OpenUnifiedPreviewTabInput | null) => {
            const step = stepNavigationHistory(navigationHistoryRef.current, direction, workspaceId);
            if (step === null) return;
            setNavigationHistory(step.history);
            pendingNavigationReason.current = null;
            const location = { ...step.location, tabId };
            const controller = navigationControllers.current.get(tabId);
            if (reopen === null && controller && activeIdRef.current === tabId) {
                restoreNavigationLocation(location, controller);
                return;
            }
            pendingReplay.current = { ...location, direction, reopened: reopen !== null };
            if (reopen === null) activate(tabId);
            else openPreview(reopen);
        };

        if (tabsRef.current.some(tab => tab.kind === 'file' && tab.id === destination.tabId)) {
            replay(destination.tabId, null);
            return true;
        }
        const reopen = navigationReopenInput(destination, chatId);
        const commit = (path: string, signal?: AbortSignal) => {
            const input = { ...reopen, resourceId: path,
                label: path === reopen.resourceId ? reopen.label : path.split('/').pop()! };
            openPreviewGuarded(input, () => {
                if (!signal?.aborted) replay(unifiedTabId({ kind: 'file', ...input }), input);
            });
        };
        if (reopen.resourceId.startsWith(TRUSTED_PATH_PREFIX) || reopen.resourceId.startsWith(WORKSPACE_PREVIEW_PREFIX)) {
            commit(reopen.resourceId);
        } else {
            fileIdentity.open({ workspaceId: reopen.ownerWorkspaceId, routingRef: reopen.ownerRoutingRef }, reopen.resourceId,
                () => tabsRef.current.filter(tab => tab.kind === 'file'
                    && tab.ownerWorkspaceId === reopen.ownerWorkspaceId
                    && (tab.ownerRoutingRef ?? null) === (reopen.ownerRoutingRef ?? null)
                    && tab.chatId === reopen.chatId).map(tab => tab.resourceId), commit);
        }
        return true;
    }, [
        activate, chatId, openPreview, openPreviewGuarded, restoreNavigationLocation,
        setNavigationHistory, workspaceId, fileIdentity.open,
    ]);

    // A replayed file that fails to read is gone: drop its entries and keep stepping the same way. With nothing left
    // the key has already been taken — the read only fails after the keypress.
    useEffect(() => {
        const replay = pendingReplay.current;
        if (replay === null || replay.tabId !== activeId || !errorIds.has(replay.tabId)) return;
        pendingReplay.current = null;
        setNavigationHistory(dropReplayedNavigationEntry(navigationHistoryRef.current, replay.direction));
        if (replay.reopened) closeTab(replay.tabId);
        navigateFileHistory(replay.direction);
    }, [activeId, closeTab, errorIds, navigateFileHistory, setNavigationHistory]);

    // A file picked in the tree opens against the dock's target, exactly as an Explorer navigator tab's selection
    // does — same descriptor builder, so the tree column and the `+` menu file the same kind of tab.
    const openFileForOwner = useCallback(
        (
            file: { path: string; name: string; line?: number; column?: number },
            options: { preview: boolean },
            ownerWorkspaceId: string,
            ownerRoutingRef?: string | null,
            ownerLabel?: string,
            reason: 'navigation' | 'jump' = 'navigation',
        ) => {
            const commit = (resolvedPath: string, signal?: AbortSignal) => {
                const input = explorerFileTabInput({ ...file, path: resolvedPath, name: resolvedPath === file.path ? file.name : resolvedPath.split('/').pop()! }, {
                    ownerWorkspaceId,
                    ownerRoutingRef,
                    scopeWorkspaceId: workspaceId,
                    ownerLabel,
                    chatId,
                });
                if (input === null) return;
                // A double click (or any other permanent entry point) opens a normal tab; only the tree's single
                // click takes the preview slot.
                if (!options.preview) {
                    prepareFileNavigation(unifiedTabId(input), reason);
                    open(input);
                    return;
                }
                const { kind: _kind, ...previewInput } = input;
                // Reusing the slot destroys the outgoing buffer, so it goes through the same unsaved-edits guard a
                // close does.
                openPreviewGuarded(previewInput, () => {
                    if (signal?.aborted) return;
                    prepareFileNavigation(unifiedTabId({ kind: 'file', ...previewInput }), reason);
                    openPreview(previewInput);
                });
            };
            if (file.path.startsWith(TRUSTED_PATH_PREFIX)) { commit(file.path); return; }
            fileIdentity.open({ workspaceId: ownerWorkspaceId, routingRef: ownerRoutingRef }, file.path,
                () => tabsRef.current.filter(tab => tab.kind === 'file'
                    && tab.ownerWorkspaceId === ownerWorkspaceId
                    && (tab.ownerRoutingRef ?? null) === (ownerRoutingRef ?? null)
                    && tab.chatId === chatId).map(tab => tab.resourceId), commit);
        },
        [workspaceId, chatId, open, openPreview, openPreviewGuarded, prepareFileNavigation, fileIdentity.open],
    );
    const openTreeFile = useCallback(
        (
            file: { path: string; name: string; line?: number },
            options: { preview: boolean },
        ) => {
            setNavigatorRequested(false);
            openFileForOwner(file, options, target, targetRoutingRef, targetLabel);
        },
        [openFileForOwner, target, targetRoutingRef, targetLabel],
    );
    // Retained Explorer links address this panel, never a standalone page that replaces the chat list. Read on mount
    // too, so repo switches and reloads restore the owning panel even if the hash event precedes its subscription.
    const explorerRouteRef = useRef<string | null>(null);
    // The panel's own Explorer writes these routes on selection; recording them
    // stops a preview click from being replayed as a pinned deep-link open.
    const recordExplorerRoute = useCallback((hash: string) => { explorerRouteRef.current = hash; }, []);
    useEffect(() => {
        const restoreExplorer = () => {
            const { segments } = tokenizeHash(location.hash);
            if (segments[0] !== 'repos' || !segments[1] || segments[2] !== 'explorer'
                || decodeSegment(segments[1]) !== (routingRef ?? workspaceId)
                || isRepoGroupWorkspaceId(workspaceId)) {
                explorerRouteRef.current = null;
                return;
            }
            if (explorerRouteRef.current === location.hash) return;
            explorerRouteRef.current = location.hash;
            showExplorer();
            const path = decodeSegment(segments.slice(3).join('/'));
            if (!path) return;
            const name = path.split('/').pop() ?? '';
            setTreeRevealRequest(prev => ({
                ownerWorkspaceId: workspaceId, path,
                directory: !name.includes('.'), nonce: (prev?.nonce ?? 0) + 1,
            }));
            // Match the Explorer's existing deep-link file/directory convention.
            if (name.includes('.')) {
                openFileForOwner({ path, name }, { preview: false }, workspaceId, routingRef ?? null);
            }
        };
        restoreExplorer();
        window.addEventListener('hashchange', restoreExplorer);
        return () => window.removeEventListener('hashchange', restoreExplorer);
    }, [workspaceId, routingRef, showExplorer, openFileForOwner]);
    const openBreadcrumbFile = useCallback((file: { path: string; name: string }) => {
        if (!active || active.kind !== 'file') {
            return;
        }
        openFileForOwner(
            file,
            { preview: true },
            active.ownerWorkspaceId,
            active.ownerRoutingRef,
            active.repoLabel,
        );
    }, [active, openFileForOwner]);
    const openSearchMatch = useCallback((path: string, line: number) => {
        const name = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
        openTreeFile({ path, name, line }, { preview: true });
    }, [openTreeFile]);

    /**
     * A language-server jump out of an open file tab. It opens a permanent tab against the SOURCE tab's owner rather
     * than the dock's current target, so a definition found in a group member's file keeps hitting that member's
     * host, and it reuses the origin tab's repo label so the new tab reads the same way in the strip.
     */
    const openNavigationFile = useCallback(
        (
            file: { path: string; name: string; line: number; column: number; symbolCandidate?: true },
            origin: { ownerWorkspaceId: string; ownerRoutingRef?: string | null; repoLabel?: string },
        ) => {
            openFileForOwner(file, { preview: false }, origin.ownerWorkspaceId,
                origin.ownerRoutingRef, origin.repoLabel ?? (origin.ownerWorkspaceId === target ? targetLabel : undefined), 'jump');
        },
        [openFileForOwner, target, targetLabel],
    );

    /**
     * A definition that landed outside every workspace — a standard-library header, a dependency source. It opens as
     * a pinned external tab owned by the member and concrete clone whose language server produced it, because that
     * host is the only one holding the capability behind it.
     */
    const openNavigationExternal = useCallback(
        (
            source: { resourceId: string; name: string; line: number; column: number },
            origin: { ownerWorkspaceId: string; ownerRoutingRef?: string | null; repoLabel?: string },
        ) => {
            open({
                kind: 'external',
                ownerWorkspaceId: origin.ownerWorkspaceId,
                ...(origin.ownerRoutingRef === undefined ? {} : { ownerRoutingRef: origin.ownerRoutingRef }),
                chatId,
                resourceId: source.resourceId,
                label: source.name,
                ...(origin.repoLabel === undefined ? {} : { repoLabel: origin.repoLabel }),
                line: source.line,
                column: source.column,
            });
        },
        [open, chatId],
    );

    return {
        navigateFileHistory, openFileForOwner, openTreeFile, openBreadcrumbFile, openSearchMatch,
        openNavigationFile, openNavigationExternal, recordExplorerRoute,
    };
}

export type PanelFileOpening = ReturnType<typeof usePanelFileOpening>;
