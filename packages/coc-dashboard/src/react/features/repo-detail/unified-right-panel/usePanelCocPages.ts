/** The tool pages of the panel (`coc://` addresses): who owns the page a tab shows, and opening one. */

import { useCallback, useEffect, useState } from 'react';
import { formatCocAddress, type CocAddress, type CocPage } from './unifiedPanelAddresses';
import { useWorkspaceSettingsOwner } from '../../repo-settings/WorkspaceSettingsHost';
import { openPanelWorkspaceResource, panelNotesInput } from './unifiedPanelWorkspaceResources';
import { browserOpenInput, canvasPageInput, isSameCocPageTab } from './unifiedBrowserTabs';
import { unifiedTabId } from './unifiedPanelTabsModel';
import { tr } from '../../../../i18n';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelOwners } from './usePanelOwners';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelCocPagesOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'routingRef' | 'dock'>,
    Pick<UnifiedPanelTabsApi, 'state' | 'tabs' | 'automationId' | 'activate' | 'open'>,
    Pick<PanelOwners, 'targetRoutingRef' | 'targetLabel'> {
    chatId: string | null;
    /** The server whose settings this window can show. */
    settingsOwner: ReturnType<typeof useWorkspaceSettingsOwner>;
    setMenuOpen: (open: boolean) => void;
}

export function usePanelCocPages({
    workspaceId, routingRef, chatId, dock, state, tabs, automationId, activate, open, targetRoutingRef, targetLabel, settingsOwner, setMenuOpen,
}: UsePanelCocPagesOptions) {
    const { target } = dock;
    // Terminal, Settings and Canvas are `coc://` pages in web tabs. The text never names an owner: Settings uses the
    // panel scope, Terminal and Canvas the web tab's own owner. A canvas page stays with the chat stored on the tab.
    const settingsAvailable = settingsOwner === (routingRef ?? workspaceId);
    const resolveCocPage = useCallback((address: CocAddress, tab: { id?: string; ownerWorkspaceId: string; ownerRoutingRef?: string | null; browserChatId?: string; repoLabel?: string }): CocPage | string => {
        if (address.kind === 'settings') {
            return settingsAvailable ? { kind: 'settings', ownerKey: routingRef ?? workspaceId } : tr('repoDetail.settingsIsNotAvailableForThis');
        }
        if (address.kind === 'terminal') {
            return { kind: 'terminal', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef };
        }
        if (address.kind === 'canvas' || address.kind === 'artifact') {
            const pageChat = tab.browserChatId ?? chatId;
            if (!pageChat) return address.kind === 'canvas' ? tr('repoDetail.openAChatToViewA') : tr('repoDetail.openAChatToViewAn');
            return {
                kind: 'canvas', canvasId: address.kind === 'canvas' ? address.canvasId : address.artifactId, ownerWorkspaceId: tab.ownerWorkspaceId,
                ownerRoutingRef: tab.ownerRoutingRef, scopeWorkspaceId: workspaceId, chatId: pageChat,
                ...(tab.repoLabel ? { repoLabel: tab.repoLabel } : {}),
            };
        }
        if (address.kind === 'notes') {
            return {
                kind: 'notes', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef ?? null,
                notePath: address.notePath ?? null,
            };
        }
        if (address.kind === 'ralph') {
            return { kind: 'ralph', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef, sessionId: address.sessionId };
        }
        if (address.kind === 'automation') {
            const pageChat = tab.browserChatId ?? chatId;
            return pageChat ? { kind: 'automation', chatId: pageChat } : tr('repoDetail.openAChatToSeeIts');
        }
        return {
            kind: 'git', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef,
            ...(address.gitMemberId === undefined ? {} : { gitMemberId: address.gitMemberId }),
            ...(address.view === undefined ? {} : { view: address.view }),
        };
    }, [settingsAvailable, routingRef, workspaceId, chatId]);
    // The "+" menu and outside links open a page in a web tab, or focus the visible tab already showing it. A To-do
    // item address always opens anew. Explicit Terminal opens are ephemeral requests; restored tabs never create
    // PTYs.
    const [cocOpenRequests, setCocOpenRequests] = useState<Record<string, number>>({});
    useEffect(() => {
        setCocOpenRequests(prev => {
            const retained = Object.fromEntries(Object.entries(prev).filter(([id]) => state.workspaceTabs.some(tab => tab.id === id)));
            return Object.keys(retained).length === Object.keys(prev).length ? prev : retained;
        });
    }, [state.workspaceTabs]);
    const openCocPage = useCallback((address: CocAddress): string | void => {
        if (address.kind === 'automation') {
            // Every chat already shows its one Automation tab; focus it.
            if (automationId === null) return tr('repoDetail.openAChatToSeeIts');
            setMenuOpen(false);
            activate(automationId);
            return;
        }
        if (address.kind === 'notes') {
            setMenuOpen(false);
            open(panelNotesInput({ workspaceId, routingRef: routingRef ?? null, chatId }, address.notePath));
            return;
        }
        if (address.kind === 'git') {
            // The workspace's one Git page, so its detail follows the address:
            // a plain web tab at this address would show no commit.
            setMenuOpen(false);
            openPanelWorkspaceResource('git', { workspaceId, routingRef: routingRef ?? null, chatId },
                { gitMemberId: address.gitMemberId, view: address.view });
            return;
        }
        if (address.kind === 'canvas' || address.kind === 'artifact') {
            if (chatId === null) return address.kind === 'canvas' ? tr('repoDetail.openAChatToViewA') : tr('repoDetail.openAChatToViewAn');
            setMenuOpen(false);
            const input = canvasPageInput(address.kind === 'canvas'
                ? { id: address.canvasId }
                : { id: address.artifactId, artifact: true }, {
                ownerWorkspaceId: workspaceId,
                ...(routingRef === undefined ? {} : { ownerRoutingRef: routingRef }),
                chatId,
                browserChatId: chatId,
            });
            const existing = tabs.find(tab => isSameCocPageTab(tab, input));
            if (existing) activate(existing.id);
            else open(input);
            return;
        }
        const owner = address.kind === 'settings' ? { ownerWorkspaceId: workspaceId, ownerRoutingRef: routingRef ?? null }
            : { ownerWorkspaceId: target, ownerRoutingRef: targetRoutingRef };
        const page = resolveCocPage(address, owner);
        if (typeof page === 'string') return page;
        setMenuOpen(false);
        const input = browserOpenInput({
            ...owner,
            chatId,
            browserChatId: null,
            ...(page.kind === 'terminal' && target !== workspaceId && targetLabel ? { repoLabel: targetLabel } : {}),
        }, formatCocAddress(address));
        const existing = tabs.find(tab => isSameCocPageTab(tab, input));
        if (existing) activate(existing.id);
        else open(input);
        if (page.kind !== 'terminal') return;
        const id = existing?.id ?? unifiedTabId(input);
        setCocOpenRequests(prev => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
    }, [workspaceId, routingRef, target, targetRoutingRef, targetLabel, chatId, resolveCocPage, tabs, open, activate, automationId]);

    return { settingsAvailable, resolveCocPage, cocOpenRequests, openCocPage };
}
