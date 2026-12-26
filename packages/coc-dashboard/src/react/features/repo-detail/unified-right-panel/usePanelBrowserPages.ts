/** Web tabs of the panel: where they navigate, and the links and pages that open one from elsewhere. */

import { useCallback, useEffect, useRef } from 'react';
import { setWorkspaceDockOpen, type DockTarget } from '../WorkspaceDockToggle';
import { artifactIdOfAddress, canvasIdOfAddress, parseCocAddress } from './unifiedPanelAddresses';
import { opensInServerBrowser } from './serverBrowser';
import { attachBrowserWebview } from './browserWebviewLayerStore';
import { browserLabelForUrl, browserOpenInput, browserSessionKey, normalizeBrowserUrl } from './unifiedBrowserTabs';
import { desktopBrowserBridge, OPEN_BROWSER_URL_EVENT, type OpenBrowserUrlDetail } from '../../../shared/file-path/browser-bridge';
import { desktopHtmlPageBridge, type OpenHtmlPageDetail } from '../../../shared/file-path/html-page-bridge';
import { openUnifiedPanelTab } from './unifiedPanelOpen';
import { fileNameOf } from './unifiedTabLabels';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelBrowserPagesOptions extends Pick<UnifiedPanelTabsApi, 'state' | 'open' | 'updateBrowser'> {
    workspaceId: string;
    chatId: string | null;
    targetOptions: readonly DockTarget[];
    /** Owner of a web tab opened by hand. */
    browserOwner: { ownerWorkspaceId: string; ownerRoutingRef?: string | null; repoLabel?: string };
    openGitDetail: () => void;
}

export function usePanelBrowserPages({
    workspaceId, chatId, state, open, updateBrowser, targetOptions, browserOwner, openGitDetail,
}: UsePanelBrowserPagesOptions) {
    const workspaceTabsRef = useRef(state.workspaceTabs);
    workspaceTabsRef.current = state.workspaceTabs;
    const navigateBrowser = useCallback(
        (id: string, url: string) => {
            const current = workspaceTabsRef.current.find(tab => tab.id === id);
            const address = parseCocAddress(url);
            if ('kind' in address && address.kind === 'git' && address.view) openGitDetail();
            const recordId = (address: string | undefined) => canvasIdOfAddress(address) ?? artifactIdOfAddress(address);
            const canvasId = recordId(url);
            // Staying on the same canvas or artifact keeps its title; a new page takes the address label.
            const keepLabel = canvasId !== null && canvasId === recordId(current?.browserUrl);
            updateBrowser(id, keepLabel ? { url } : { url, label: browserLabelForUrl(url) });
        },
        [updateBrowser, openGitDetail],
    );
    const followBrowserPage = useCallback(
        (id: string, page: { url: string; title: string }) =>
            updateBrowser(id, { url: page.url, label: page.title || browserLabelForUrl(page.url) }),
        [updateBrowser],
    );

    // A page's new-window link opens as another browser tab with the opener's owner and conversation, so it shares
    // the opener's site session even if the dock target moved since. An opener hidden in another conversation still
    // counts. A page an AI turn drives unseen opens its tab unseen too: no selection change, and the guest is created
    // here because the tab does not mount.
    useEffect(() => {
        const bridge = desktopBrowserBridge();
        if (!bridge) return;
        return bridge.onNewTab(({ openerViewId, viewId, url, engine, background }) => {
            const opener = workspaceTabsRef.current.find(tab => tab.kind === 'browser' && tab.resourceId === openerViewId);
            const normalized = normalizeBrowserUrl(url);
            if (!opener || !normalized.ok) return;
            const input = { ...browserOpenInput({
                ownerWorkspaceId: opener.ownerWorkspaceId,
                ownerRoutingRef: opener.ownerRoutingRef,
                chatId: opener.browserChatId ?? chatId,
                repoLabel: opener.repoLabel,
                browserChatId: opener.browserChatId ?? null,
            }, normalized.url), ...(viewId ? { resourceId: viewId } : {}), browserEngine: engine };
            if (background !== true) { open(input); return; }
            openUnifiedPanelTab(workspaceId, input, { reveal: false, activate: false });
            attachBrowserWebview(input.resourceId, normalized.url, browserSessionKey(opener), bridge, engine);
        });
    }, [chatId, open, workspaceId]);

    // A web link clicked in a chat opens as a new browser tab with the panel's
    // browser owner; a link in a resource (a canvas) names its own owner and scope.
    useEffect(() => {
        const onOpenUrl = (event: Event) => {
            const detail = (event as CustomEvent<OpenBrowserUrlDetail>).detail;
            if (!detail || detail.handled || !(desktopBrowserBridge() || opensInServerBrowser(workspaceId, detail.url))) return;
            const owner = detail.owner;
            if (owner && owner.scopeWorkspaceId !== workspaceId) return;
            const normalized = normalizeBrowserUrl(detail.url);
            if (!normalized.ok) return;
            detail.handled = true;
            if (!owner) {
                open(browserOpenInput({ ...browserOwner, chatId }, normalized.url));
            } else {
                const repoLabel = targetOptions.find(option => option.workspaceId === owner.workspaceId)?.label;
                open(browserOpenInput({
                    ownerWorkspaceId: owner.workspaceId,
                    ...(owner.routingRef === undefined ? {} : { ownerRoutingRef: owner.routingRef }),
                    chatId: owner.chatId,
                    ...(owner.workspaceId !== workspaceId && repoLabel ? { repoLabel } : {}),
                }, normalized.url));
            }
            setWorkspaceDockOpen(workspaceId, true);
        };
        window.addEventListener(OPEN_BROWSER_URL_EVENT, onOpenUrl);
        return () => window.removeEventListener(OPEN_BROWSER_URL_EVENT, onOpenUrl);
    }, [browserOwner, chatId, open, targetOptions, workspaceId]);

    useEffect(() => {
        const onOpenPage = (event: Event) => {
            const detail = (event as CustomEvent<OpenHtmlPageDetail>).detail;
            if (!detail || detail.scopeWsId !== workspaceId || !desktopHtmlPageBridge()) return;
            if (detail.chatId && detail.chatId !== chatId) return;
            detail.handled = true;
            open({
                kind: 'html-page',
                ownerWorkspaceId: detail.wsId,
                ownerRoutingRef: null,
                chatId,
                resourceId: detail.filePath,
                label: fileNameOf(detail.filePath.replace(/\\/g, '/')),
                htmlPageId: detail.pageId,
            });
            setWorkspaceDockOpen(workspaceId, true);
        };
        window.addEventListener('coc-open-html-page', onOpenPage);
        return () => window.removeEventListener('coc-open-html-page', onOpenPage);
    }, [chatId, open, workspaceId]);

    return { navigateBrowser, followBrowserPage };
}
