import { useEffect, useState } from 'react';
import { normalizeApiBasePath } from '@plusplusoneplusplus/coc-client';
import * as config from '../../../utils/config';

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
        const remoteUpdate = (event: Event) => {
            const detail = (event as CustomEvent).detail;
            if (detail?.baseUrl === baseUrl && (detail?.message ?? detail?.data)?.type === 'config-changed') update();
        };
        const reconnect = (event: Event) => {
            if ((event as CustomEvent).detail?.baseUrl === baseUrl) update();
        };
        window.addEventListener(config.DASHBOARD_CONFIG_UPDATED_EVENT, update);
        window.addEventListener('coc-remote-ws-message', remoteUpdate);
        window.addEventListener('coc-remote-ws-connect', reconnect);
        return () => {
            window.removeEventListener(config.DASHBOARD_CONFIG_UPDATED_EVENT, update);
            window.removeEventListener('coc-remote-ws-message', remoteUpdate);
            window.removeEventListener('coc-remote-ws-connect', reconnect);
        };
    }, [baseUrl]);
    useEffect(() => {
        if (!baseUrl || !available) return;
        const controller = new AbortController();
        const apiBase = normalizeApiBasePath(window.__DASHBOARD_CONFIG__?.apiBasePath);
        void fetch(`${baseUrl.replace(/\/+$/, '')}${apiBase}/config/runtime`, { signal: controller.signal })
            .then(response => {
                if (!response.ok) throw new Error('Capability unavailable');
                return response.json();
            })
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
