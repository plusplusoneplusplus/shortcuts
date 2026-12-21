import { useEffect, useState } from 'react';
import { dashboardRemoteBaseUrl } from '@plusplusoneplusplus/coc-shared/coc';
import { normalizeApiBasePath } from '../../../api/coc-client';
import * as config from '../../../utils/config';
import { fetchRuntimeConfig } from '../../../api/runtimeConfig';
import { getCocClientFor } from '../../../api/cocClient';
import { subscribeServerChanges, subscribeServerConnected } from '../../../api/serverChanges';

/**
 * Owners last confirmed to page. Remembering a positive answer lets a revisit
 * open the chat at once instead of waiting a round trip for the probe, which
 * still runs and corrects a changed owner. Failures and `false` are never kept.
 */
const confirmedPagingOwners = new Set<string>();

/**
 * Capabilities belong to the conversation's server, never the page origin.
 * The local server always pages; remote owners advertise it in runtime features.
 */
export function useChatHistoryPagingEnabled(baseUrl?: string, available = true, selectionKey = ''): boolean | null {
    const [remote, setRemote] = useState<{ baseUrl: string; selectionKey: string; enabled: boolean } | null>(null);
    const [version, setVersion] = useState(0);
    useEffect(() => {
        const update = () => setVersion(v => v + 1);
        // A remote owner's settings change (or a reconnect, when one may have been missed).
        const remote = baseUrl ? getCocClientFor(baseUrl) : null;
        const stops = remote ? [subscribeServerChanges(remote, 'config', update), subscribeServerConnected(remote, update)] : [];
        window.addEventListener(config.DASHBOARD_CONFIG_UPDATED_EVENT, update);
        return () => {
            window.removeEventListener(config.DASHBOARD_CONFIG_UPDATED_EVENT, update);
            for (const stop of stops) stop();
        };
    }, [baseUrl]);
    useEffect(() => {
        if (!baseUrl || !available) return;
        const controller = new AbortController();
        const apiBase = normalizeApiBasePath((window as any).__DASHBOARD_CONFIG__?.apiBasePath);
        const transportBase = dashboardRemoteBaseUrl(baseUrl, globalThis.location?.origin);
        void fetchRuntimeConfig({ apiBase: `${transportBase}${apiBase}` }, { signal: controller.signal })
            .then(data => {
                const enabled = data?.features?.chatHistoryPagingEnabled === true;
                if (enabled) confirmedPagingOwners.add(baseUrl); else confirmedPagingOwners.delete(baseUrl);
                if (!controller.signal.aborted) setRemote({ baseUrl, selectionKey, enabled });
            })
            .catch(() => {
                confirmedPagingOwners.delete(baseUrl);
                if (!controller.signal.aborted) setRemote({ baseUrl, selectionKey, enabled: false });
            });
        return () => controller.abort();
    }, [baseUrl, available, version, selectionKey]);
    if (!available) return null;
    if (!baseUrl) return true;
    if (remote?.baseUrl === baseUrl && remote.selectionKey === selectionKey) return remote.enabled;
    return confirmedPagingOwners.has(baseUrl) ? true : null;
}
