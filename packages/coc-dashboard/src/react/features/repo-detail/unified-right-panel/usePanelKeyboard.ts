/** The panel's keys and mouse buttons: Quick Open, find in the tree, close a tab, back and forward. */

import { useEffect } from 'react';
import { explorerQuickOpenHasFocus, isExplorerQuickOpenMounted, quickOpenOwner, quickOpenShortcut } from './quickOpenRouting';
import { closeTabOutcome, closeTabShortcut } from './closeTabRouting';
import { findFilterOwner, findFilterShortcut } from './findRouting';
import { returnToDiffDefinitionOrigin } from '../../git/diff/diffDefinitionReturn';
import { keyboardNavigationDirection, mouseNavigationDirection, panelOwnsFileNavigation, tabStripClaimsKey } from './fileNavigationRouting';
import { cocPageKindOf } from './unifiedPanelAddresses';
import type { RefObject } from 'react';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelFileOpening } from './usePanelFileOpening';
import type { PanelNavigator } from './usePanelNavigator';
import type { PanelQuickOpen } from './usePanelQuickOpen';
import type { PanelTabClosing } from './usePanelTabClosing';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelKeyboardOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'repoGroup' | 'dock'>,
    Pick<UnifiedPanelTabsApi, 'active' | 'activeId'>,
    Pick<PanelQuickOpen, 'quickOpenVisible' | 'setQuickOpenVisible' | 'setPaletteMode' | 'exactOpenVisible' | 'setExactOpenVisible'>,
    Pick<PanelNavigator, 'modeColumnVisible'>,
    Pick<PanelTabClosing, 'requestClose'>,
    Pick<PanelFileOpening, 'navigateFileHistory'> {
    panelRootRef: RefObject<HTMLDivElement | null>;
}

export function usePanelKeyboard({
    workspaceId, repoGroup, dock, panelRootRef, active, activeId, modeColumnVisible, requestClose, navigateFileHistory,
    quickOpenVisible, setQuickOpenVisible, setPaletteMode, exactOpenVisible, setExactOpenVisible,
}: UsePanelKeyboardOptions): void {
    const { isOpen, mode } = dock;
    // Claimed in the CAPTURE phase, and stopped when this panel wins. That is what keeps a single keypress to a
    // single dialog: the Explorer sub-tab's own listener sits on `document` in the bubble phase, so stopping here
    // suppresses it — and it also beats Monaco, whose handlers live on the editor's own DOM, so Ctrl+P inside a code
    // buffer in this panel opens this dialog rather than Monaco's command palette.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const shortcut = quickOpenShortcut(event);
            if (shortcut === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            // The dialogs portal to `document.body`, so containment alone would
            // hand the panel's own open dialog back to the Explorer tab.
            const dialogOpen = quickOpenVisible || exactOpenVisible;
            const panelHasFocus = dialogOpen || (
                root !== null && focused !== null && focused !== document.body && root.contains(focused)
            );
            const owner = quickOpenOwner({
                panelOpen: isOpen,
                panelHasFocus,
                explorerMounted: isExplorerQuickOpenMounted(),
                explorerHasFocus: explorerQuickOpenHasFocus(),
                panelEligibleWhenClosed: shortcut !== 'exact' && repoGroup !== undefined,
            });
            if (owner !== 'panel') return;
            event.preventDefault();
            event.stopPropagation();
            if (shortcut === 'exact') {
                setQuickOpenVisible(false);
                setExactOpenVisible(true);
            } else {
                setExactOpenVisible(false);
                setPaletteMode(shortcut === 'goto' ? 'symbols' : 'files');
                setQuickOpenVisible(true);
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, quickOpenVisible, exactOpenVisible, repoGroup]);

    // The visible Explorer navigator owns Ctrl/Cmd+F only while focus is inside that column. Capture beats
    // ExplorerPanel's bubble listener without taking the shortcut from Monaco, diffs, terminals, or panel chrome.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (findFilterShortcut(event) === null) return;
            const root = panelRootRef.current;
            const column = root?.querySelector<HTMLElement>(
                '[data-testid="unified-panel-explorer-mode"]',
            ) ?? null;
            const filter = column?.querySelector<HTMLInputElement>(
                '[data-testid="explorer-search-input"]',
            ) ?? null;
            const focused = document.activeElement;
            const outcome = findFilterOwner({
                panelOpen: isOpen,
                explorerNavigatorVisible: mode === 'explorer' && modeColumnVisible,
                focusInNavigatorColumn: column !== null
                    && focused !== null
                    && focused !== document.body
                    && column.contains(focused),
                filterPresent: filter !== null,
            });
            if (outcome === 'ignore') return;
            event.preventDefault();
            event.stopPropagation();
            filter?.focus();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, mode, modeColumnVisible]);

    // ------------------------------------------------------------------
    // Close the active tab (Ctrl/Cmd+W)
    // ------------------------------------------------------------------
    //
    // Same capture-phase listener idiom as Quick Open above, and for the same
    // reason: it has to beat Monaco's own handlers inside a code buffer. The
    // routing rule — including the terminal carve-out and the "focused with an
    // empty strip still swallows it" case — lives in `closeTabRouting`, and the
    // close itself goes through `requestClose`, never `closeTab`, so a live PTY
    // or an unsaved buffer still gets its prompt.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (closeTabShortcut(event) === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            const panelHasFocus = (
                root !== null
                && root.offsetParent !== null
                && focused !== null
                && focused !== document.body
                && root.contains(focused)
            );
            // "Inside the active terminal" is the tab's own mounted view, not the panel: focus parked on the strip's
            // tab button is not somebody typing at a prompt, so it must not fall through to the browser.
            const activeView = focused?.closest('[data-testid^="unified-panel-view-"]') ?? null;
            const focusedViewId = activeView?.getAttribute('data-testid')?.slice('unified-panel-view-'.length) ?? null;
            const outcome = closeTabOutcome({
                panelOpen: isOpen,
                panelHasFocus,
                focusInActiveTerminal: cocPageKindOf(active?.browserUrl) === 'terminal' && focusedViewId === activeId
                    && !!focused?.closest('[data-testid="browser-coc-page"]'),
                metaKey: event.metaKey,
                hasActiveTab: activeId !== null,
            });
            if (outcome === 'ignore') return;
            event.preventDefault();
            event.stopPropagation();
            if (outcome === 'close' && activeId !== null) requestClose(activeId);
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, active, activeId, requestClose]);

    // Alt+Left/Right belongs to the panel only when focus is inside a visible file view (a focused strip tab keeps
    // Alt+Arrow for reordering) and the requested history destination can actually be restored.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const direction = keyboardNavigationDirection(event);
            if (direction === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            if (tabStripClaimsKey(event, focused)) return;
            if (!panelOwnsFileNavigation({
                panelVisible: isOpen && root?.offsetParent !== null,
                interactionOwned: root !== null
                    && focused !== null
                    && focused !== document.body
                    && root.contains(focused),
                activeFile: active?.kind === 'file',
            })) return;
            // A file a diff's go to definition opened goes back to that diff first.
            const handled = (direction === 'back' && active !== null && returnToDiffDefinitionOrigin(workspaceId, active.id))
                || navigateFileHistory(direction);
            if (!handled) return;
            event.preventDefault();
            event.stopPropagation();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [active, isOpen, navigateFileHistory, workspaceId]);

    // Browser/Electron auxiliary buttons are 3 (Back) and 4 (Forward). A successful mousedown performs the step and
    // claims its matching mouseup; an invalid destination never suppresses either native event.
    useEffect(() => {
        const claimedButtons = new Set<number>();
        const onMouseDown = (event: MouseEvent) => {
            const direction = mouseNavigationDirection(event);
            if (direction === null) return;
            const root = panelRootRef.current;
            if (!panelOwnsFileNavigation({
                panelVisible: isOpen && root?.offsetParent !== null,
                interactionOwned: root !== null
                    && event.target instanceof Node
                    && root.contains(event.target),
                activeFile: active?.kind === 'file',
            })) return;
            if (!navigateFileHistory(direction)) return;
            claimedButtons.add(event.button);
            event.preventDefault();
            event.stopPropagation();
        };
        const onMouseUp = (event: MouseEvent) => {
            if (!claimedButtons.delete(event.button)) return;
            event.preventDefault();
            event.stopPropagation();
        };
        document.addEventListener('mousedown', onMouseDown, true);
        document.addEventListener('mouseup', onMouseUp, true);
        return () => {
            document.removeEventListener('mousedown', onMouseDown, true);
            document.removeEventListener('mouseup', onMouseUp, true);
        };
    }, [active?.kind, isOpen, navigateFileHistory]);

    // A collapsed panel has no dialog to show: dismiss rather than leave one
    // floating over the chat with nothing behind it.
    useEffect(() => {
        if (isOpen) return;
        setQuickOpenVisible(false);
        setExactOpenVisible(false);
    }, [isOpen]);

}
