import { useEffect, useMemo, useState } from 'react';
import { fetchRuntimeConfig, runtimeTargetOf } from '../../../api/runtimeConfig';
import { getCocClientFor } from '../../../api/cocClient';
import { subscribeServerChanges, subscribeServerConnected } from '../../../api/serverChanges';
import { useCloneBaseUrl } from '../../../repos/cloneRouting';
import { resolveCloneRoute } from '../../../repos/cloneRegistry';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isBrowserAppPreviewEnabled, isBrowserShareSignInEnabled, isServerBrowserEnabled } from '../../../utils/config';
import { acquireServerBrowser, appViewId, bindServerBrowserPage, boundServerBrowserChat, showServerBrowserChat, type ServerBrowserChat } from './serverBrowser';
import { browserLabelForUrl, browserOpenInput } from './unifiedBrowserTabs';
import { useCanvasTabGuestHost, useUnifiedPanelHost } from './unifiedPanelHost';
import { openUnifiedPanelTab } from './unifiedPanelOpen';
import { tr } from '../../../../i18n';

interface ServerBrowserSettings { enabled: boolean; signIns: boolean; apps: boolean }

/** Whether the server that owns `ref` runs its chats' browser itself, accepts shared sign-ins and runs their apps; undefined until it answers. */
function useServerBrowserSettings(ref: string | undefined): ServerBrowserSettings | undefined {
    const baseUrl = useCloneBaseUrl(ref);
    const [state, setState] = useState<{ ref?: string; baseUrl?: string; settings?: ServerBrowserSettings }>({});
    useEffect(() => {
        if (!ref) return;
        let disposed = false;
        const set = (settings: ServerBrowserSettings | undefined) => { if (!disposed) setState({ ref, baseUrl, settings }); };
        if (!baseUrl) {
            const read = () => set(resolveCloneRoute(ref).kind === 'local' ? { enabled: isServerBrowserEnabled(), signIns: isBrowserShareSignInEnabled(), apps: isBrowserAppPreviewEnabled() } : undefined);
            read();
            window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, read);
            return () => { disposed = true; window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, read); };
        }
        const client = getCocClientFor(baseUrl);
        const read = () => {
            fetchRuntimeConfig(runtimeTargetOf(client))
                .then(({ features }) => set({
                    enabled: features?.browserControlEnabled === true && features.serverBrowserEnabled === true,
                    signIns: features?.browserShareSignInEnabled === true,
                    apps: features?.browserAppPreviewEnabled === true,
                }),
                    // A reconnect asks again.
                    () => {});
        };
        read();
        const stops = [subscribeServerChanges(client, 'config', read), subscribeServerConnected(client, read)];
        return () => { disposed = true; for (const stop of stops) stop(); };
    }, [ref, baseUrl]);
    return state.ref === ref && state.baseUrl === baseUrl ? state.settings : undefined;
}

/**
 * A chat on screen: local pages opened in the panel beside it go to its server's browser, and pages
 * the agent (or another page) opens there show up as panel tabs.
 */
export function useServerBrowserChat(workspaceId: string | undefined, routingRef: string | undefined, processId: string | null): void {
    const panel = useUnifiedPanelHost();
    const guest = useCanvasTabGuestHost();
    const host = panel ?? guest;
    const scope = host?.workspaceId;
    const panelChatId = host?.chatId ?? null;
    const settings = useServerBrowserSettings(scope ? routingRef : undefined);
    const enabled = settings?.enabled;
    const signIns = settings?.signIns === true;
    const apps = settings?.apps === true;
    const chat = useMemo<ServerBrowserChat | null>(() => (
        workspaceId && routingRef && processId ? { workspaceId, routingRef, processId } : null
    ), [workspaceId, routingRef, processId]);

    useEffect(() => {
        if (!scope || !chat || enabled === false) return;
        return showServerBrowserChat({ scope, chat, state: enabled ? 'on' : 'unknown', signIns, apps });
    }, [scope, chat, enabled, signIns, apps]);

    useEffect(() => {
        if (!scope || !chat || !enabled) return;
        const { connection, release } = acquireServerBrowser(chat);
        let known: Set<string> | undefined;
        const sync = () => {
            const { tabs } = connection.getSnapshot();
            if (!tabs) return;
            for (const tab of tabs) {
                if (known?.has(tab.id) || boundServerBrowserChat(tab.id)) continue;
                bindServerBrowserPage(tab.id, chat);
                openUnifiedPanelTab(scope, {
                    ...browserOpenInput({ ownerWorkspaceId: chat.workspaceId, ownerRoutingRef: chat.routingRef, chatId: panelChatId }, tab.url),
                    resourceId: tab.id,
                    label: tab.id === appViewId(chat.processId) ? tr('repoDetail.app') : tab.title || browserLabelForUrl(tab.url),
                // Pages that were already open when the chat came on screen wait in the strip.
                }, known ? undefined : { reveal: false, activate: false });
            }
            known = new Set(tabs.map(tab => tab.id));
        };
        sync();
        const unsubscribe = connection.subscribe(sync);
        return () => { unsubscribe(); release(); };
    }, [scope, chat, enabled, panelChatId]);
}
