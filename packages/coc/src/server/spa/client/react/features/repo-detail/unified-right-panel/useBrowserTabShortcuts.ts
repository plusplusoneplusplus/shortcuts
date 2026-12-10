/**
 * useBrowserTabShortcuts — the unified right panel's browser-style keys:
 * Ctrl/Cmd+T opens a web tab, Ctrl/Cmd+1–9 picks one (with hints while the
 * modifier is held, `features.browserTabShortcuts`), and Ctrl/Cmd+Shift+T
 * reopens the newest closed web tab. Native browser views forward the same
 * keys through the desktop bridge.
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { isEditableTarget } from '../../../hooks/useScopedFindShortcut';
import { desktopBrowserBridge } from '../../../shared/file-path/browser-bridge';
import type { DockTarget } from '../WorkspaceDockToggle';
import {
    BROWSER_TAB_HINT_DELAY_MS, browserTabForDigit, browserTabShortcutDigit, browserTabShortcutModifierDown,
    browserTabShortcutsMac, isBrowserTabShortcutModifier,
} from './browserTabShortcuts';
import { popClosedBrowserTab, reopenBrowserTabInput, reopenClosedTabShortcut } from './unifiedClosedBrowserTabs';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import { unifiedTabId, type OpenUnifiedTabInput, type UnifiedPanelTab } from './unifiedPanelTabsModel';

export interface BrowserTabShortcutsOptions {
    /** `features.browserTabShortcuts`: Ctrl/Cmd+1–9 and their hints. */
    enabled: boolean;
    isOpen: boolean;
    active: UnifiedPanelTab | null;
    panelRootRef: RefObject<HTMLElement | null>;
    /** The "+" menu; focus inside it still belongs to the panel. */
    menuRef: RefObject<HTMLElement | null>;
    workspaceId: string;
    routingRef: string | null | undefined;
    chatId: string | null;
    closedTabScopeKey: string;
    targetOptions: readonly DockTarget[];
    open: (input: OpenUnifiedTabInput) => void;
    openBrowserFromShortcut: (url?: string) => void;
    activateWithNavigation: (tabId: string) => void;
    setMenuOpen: (open: boolean) => void;
    setFocusTabId: (id: string | null) => void;
}

export function useBrowserTabShortcuts({
    enabled, isOpen, active, panelRootRef, menuRef, workspaceId, routingRef, chatId, closedTabScopeKey,
    targetOptions, open, openBrowserFromShortcut, activateWithNavigation, setMenuOpen, setFocusTabId,
}: BrowserTabShortcutsOptions): { tabHintsVisible: boolean } {
    // Whether SPA focus hands browser-style tab shortcuts (Ctrl/Cmd+T, Ctrl/Cmd+1–9) to this panel.
    const ownsBrowserTabShortcut = useCallback((): boolean => {
        const root = panelRootRef.current;
        const focused = document.activeElement;
        if (!isOpen || !root || root.offsetParent === null || !focused) { return false; }
        if (focused === document.body) {
            // Empty panels have no focused resource. Claim neutral focus only
            // when there is one visible panel, never an arbitrary workspace.
            const visiblePanels = Array.from(document.querySelectorAll<HTMLElement>(
                '[data-testid="unified-right-panel"][data-open="true"]',
            )).filter(panel => panel.offsetParent !== null);
            return visiblePanels.length === 1 && visiblePanels[0] === root;
        }
        if (!root.contains(focused)) { return false; }
        const inBrowser = active?.kind === 'browser'
            && focused.closest('[data-testid^="unified-panel-view-"]')?.getAttribute('data-testid')
                === `unified-panel-view-${active.id}`
            && !focused.closest('[data-testid="browser-coc-page"]');
        // Browser address editing uses browser shortcuts; other editors and
        // terminal inputs, including those on a `coc://` page, retain their own bindings.
        return inBrowser || !!menuRef.current?.contains(focused) || !(isEditableTarget(focused)
            || focused.closest('[contenteditable="true"], .monaco-editor, .xterm'));
    }, [isOpen, active]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing
                || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey
                || event.key.toLowerCase() !== 't') { return; }
            if (!ownsBrowserTabShortcut()) { return; }
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) { openBrowserFromShortcut(); }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [ownsBrowserTabShortcut, openBrowserFromShortcut]);

    // Ctrl/Cmd+1–9 (`features.browserTabShortcuts`): the digit picks a web tab
    // by the number its strip hint shows (9 is the last), read from the
    // rendered strip so reorder, close and folded groups never disagree with it.
    // Holding the modifier alone reveals the hints; release, another chord,
    // blur, a hidden page and any owner change hide them again.
    const [tabHintsVisible, setTabHintsVisible] = useState(false);
    const selectBrowserTabByDigit = useCallback((digit: number): boolean => {
        const browserTabs = Array.from(panelRootRef.current?.querySelectorAll<HTMLElement>(
            '[data-testid="unified-panel-tab-list"] [role="tab"][data-kind="browser"]',
        ) ?? []);
        const tab = browserTabForDigit(browserTabs, digit);
        const id = tab?.dataset.tabId;
        if (!tab || !id) return false;
        activateWithNavigation(id);
        tab.focus();
        return true;
    }, [activateWithNavigation]);
    // Latest values for the listeners below, so a tab switch mid-hold keeps the hints.
    const tabShortcutState = useRef({ active, owns: ownsBrowserTabShortcut, select: selectBrowserTabByDigit });
    tabShortcutState.current = { active, owns: ownsBrowserTabShortcut, select: selectBrowserTabByDigit };
    // Re-subscribing on an owner change (workspace, clone or chat) hides the hints.
    useEffect(() => {
        if (!enabled || !isOpen) return;
        const mac = browserTabShortcutsMac();
        let timer: ReturnType<typeof setTimeout> | null = null;
        const hide = () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            setTabHintsVisible(false);
        };
        const reveal = () => {
            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                setTabHintsVisible(true);
            }, BROWSER_TAB_HINT_DELAY_MS);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (isBrowserTabShortcutModifier(event, mac)) {
                if (!event.repeat && tabShortcutState.current.owns()) reveal();
                return;
            }
            const digit = browserTabShortcutDigit(event, mac);
            if (digit === null || event.defaultPrevented || event.isComposing || !tabShortcutState.current.owns()) {
                hide();
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) tabShortcutState.current.select(digit);
        };
        const onKeyUp = (event: KeyboardEvent) => {
            if (!browserTabShortcutModifierDown(event, mac)) hide();
        };
        const onVisibility = () => { if (document.visibilityState === 'hidden') hide(); };
        // A focused page cannot bubble keys here; only this panel's active,
        // visible web view is honoured, and its hold ends with its release.
        const offNative = desktopBrowserBridge()?.onTabShortcut?.(event => {
            const root = panelRootRef.current;
            const { active: current, select } = tabShortcutState.current;
            if (!root || root.offsetParent === null || current?.kind !== 'browser' || current.resourceId !== event.viewId) return;
            if (typeof event.digit === 'number') select(event.digit);
            else if (event.held === true) reveal();
            else if (event.held === false) hide();
        });
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keyup', onKeyUp, true);
        window.addEventListener('blur', hide);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            offNative?.();
            document.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('keyup', onKeyUp, true);
            window.removeEventListener('blur', hide);
            document.removeEventListener('visibilitychange', onVisibility);
            hide();
        };
    }, [enabled, isOpen, workspaceId, routingRef, chatId]);
    // Native pages forward these keys only after this window opts in.
    useEffect(() => {
        desktopBrowserBridge()?.setTabShortcuts?.(enabled);
    }, [enabled]);

    // Native guests send this source-qualified event after returning host focus.
    useEffect(() => desktopBrowserBridge()?.onOpenMenuRequested?.(({ viewId }) => {
        const root = panelRootRef.current;
        if (!isOpen || !root || root.offsetParent === null
            || active?.kind !== 'browser' || active.resourceId !== viewId) { return; }
        openBrowserFromShortcut();
    }), [isOpen, active, openBrowserFromShortcut]);

    // Ctrl/Cmd+Shift+T restores this exact panel scope's newest closed web tab
    // through the ordinary open path (fresh view id), then focuses its strip tab.
    // An entry whose owner is no longer a target here is dropped, never retargeted.
    const reopenClosedBrowserTab = useCallback((): boolean => {
        const entry = popClosedBrowserTab(closedTabScopeKey);
        if (entry === null) return false;
        const ownerAvailable = entry.ownerWorkspaceId === workspaceId
            || targetOptions.some(option => option.workspaceId === entry.ownerWorkspaceId && !option.disabled);
        if (!ownerAvailable || (entry.ownerRoutingRef ?? null)
            !== (routingRefForPanelOwner(routingRef, entry.ownerWorkspaceId) ?? null)) { return false; }
        setMenuOpen(false);
        const input = reopenBrowserTabInput(entry);
        open(input);
        setFocusTabId(unifiedTabId(input));
        return true;
    }, [closedTabScopeKey, workspaceId, targetOptions, routingRef, open]);
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing || reopenClosedTabShortcut(event) === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            if (!isOpen || !root || root.offsetParent === null || !focused
                || focused === document.body || !root.contains(focused)) { return; }
            // Focus is ours: an empty stack still keeps the outer browser's reopen.
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) reopenClosedBrowserTab();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, reopenClosedBrowserTab]);
    // A focused native page cannot bubble keys here; only the event naming this
    // panel's active browser view is honoured. A restore makes that view
    // inactive, so `restored` drops requests that land before the re-render.
    useEffect(() => {
        let restored = false;
        return desktopBrowserBridge()?.onReopenClosedRequested?.(({ viewId }) => {
            const root = panelRootRef.current;
            if (restored || !isOpen || !root || root.offsetParent === null
                || active?.kind !== 'browser' || active.resourceId !== viewId) { return; }
            restored = reopenClosedBrowserTab();
        });
    }, [isOpen, active, reopenClosedBrowserTab]);

    return { tabHintsVisible };
}
