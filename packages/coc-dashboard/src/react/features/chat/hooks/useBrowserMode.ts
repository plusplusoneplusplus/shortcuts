import { useEffect, useState } from 'react';
import { useCocClient, useCloneBaseUrl } from '../../../repos/cloneRouting';
import { getWorkspaceIdFromSelectionId } from '../../../repos/cloneIdentity';
import { getCocClientFor, getSpaCocClient } from '../../../api/cocClient';
import { subscribeServerChanges, subscribeServerConnected } from '../../../api/serverChanges';
import { desktopBrowserBridge } from '../../../shared/file-path/browser-bridge';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isBrowserControlEnabled } from '../../../utils/config';
import { configCacheKey, invalidateConfig, subscribeConfigInvalidation } from '../../../api/staticConfigCache';
import { isLlmToolOn, listLlmTools } from '../../repo-settings/llmTools';

export function useBrowserToolEnabled(workspaceId?: string, routingRef?: string | null): boolean {
    const route = routingRef === null ? undefined : routingRef ?? workspaceId;
    const routedClient = useCocClient(route);
    const routedBaseUrl = useCloneBaseUrl(route);
    const client = routingRef === null ? getSpaCocClient() : routedClient;
    const baseUrl = routingRef === null ? undefined : routedBaseUrl;
    const rawWorkspaceId = workspaceId ? getWorkspaceIdFromSelectionId(workspaceId) : undefined;
    const owner = JSON.stringify([baseUrl, rawWorkspaceId, route, routingRef === null]);
    const [state, setState] = useState({ owner: '', enabled: false });
    const [revision, setRevision] = useState(0);
    const desktop = !!desktopBrowserBridge();
    const available = desktop && (!!baseUrl || isBrowserControlEnabled());
    useEffect(() => {
        if (!desktop || !rawWorkspaceId) return;
        const refresh = () => setRevision(value => value + 1);
        const key = configCacheKey.llmToolsConfig(rawWorkspaceId, baseUrl);
        // A remote owner's settings change (or a reconnect, when one may have been missed).
        const refreshRemote = () => invalidateConfig(key);
        const remote = baseUrl ? getCocClientFor(baseUrl) : null;
        const unsubscribeRemote = remote
            ? [subscribeServerChanges(remote, 'config', refreshRemote), subscribeServerConnected(remote, refreshRemote)]
            : [];
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, refresh);
        const unsubscribe = subscribeConfigInvalidation(key, refresh);
        return () => {
            window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, refresh);
            for (const stop of unsubscribeRemote) stop();
            unsubscribe();
        };
    }, [desktop, rawWorkspaceId, baseUrl]);
    useEffect(() => {
        setState({ owner, enabled: false });
        if (!rawWorkspaceId || !available) return;
        let disposed = false;
        listLlmTools(client, rawWorkspaceId).then(config => {
            if (!disposed) setState({ owner, enabled: isLlmToolOn(config, 'browser') });
        }).catch(() => {
            console.warn('Browser control availability lookup failed.');
            if (!disposed) setState({ owner, enabled: false });
        });
        return () => { disposed = true; };
    }, [rawWorkspaceId, available, client, revision, owner]);
    return available && state.owner === owner && state.enabled;
}
