import { useEffect, useState } from 'react';
import { normalizeApiBasePath } from '@plusplusoneplusplus/coc-client';

/**
 * Sentinel next steps are always on for local chats. A remote owner must
 * advertise the capability, since owners older than the feature lack it.
 */
export function useSentinelNextStepsEnabled(baseUrl?: string): boolean {
    const [remote, setRemote] = useState<{ baseUrl: string; enabled: boolean }>();
    useEffect(() => {
        if (!baseUrl) return;
        let cancelled = false;
        const apiBasePath = (window as Window & { __DASHBOARD_CONFIG__?: { apiBasePath?: string } })
            .__DASHBOARD_CONFIG__?.apiBasePath;
        const url = `${baseUrl.replace(/\/+$/, '')}${normalizeApiBasePath(apiBasePath)}/config/runtime`;
        void (async () => {
            let enabled = false;
            try {
                const response = await fetch(url);
                if (response.ok) enabled = (await response.json())?.features?.sentinelNextStepsEnabled === true;
            } catch { /* Owners that are unreachable or do not advertise the flag stay off. */ }
            if (!cancelled) setRemote({ baseUrl, enabled });
        })();
        return () => { cancelled = true; };
    }, [baseUrl]);
    return baseUrl ? remote?.baseUrl === baseUrl && remote.enabled : true;
}
