import { useState, useEffect, useCallback } from 'react';
import type { TokenUsageStatsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { useAdminServer } from '../../../admin/adminTarget';
import { usageStatsApi } from '../../../api/usageStats';
import { locale } from '../../../../i18n';

export function useTokenUsageStats(days?: number): {
    data: TokenUsageStatsResponse | null;
    loading: boolean;
    error: string | null;
    reload: () => void;
} {
    const adminServer = useAdminServer();
    const [data, setData] = useState<TokenUsageStatsResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            // Days follow this browser's calendar, not UTC.
            const tz = viewerTimeZone();
            const result = await usageStatsApi(adminServer.client).tokenUsage({ ...(days ? { days } : {}), ...(tz ? { tz } : {}) });
            setData(result);
        } catch (e) {
            setError(String(e));
        } finally {
            setLoading(false);
        }
    }, [adminServer, days]);

    useEffect(() => { load(); }, [load]);

    return { data, loading, error, reload: load };
}

/** The browser's IANA time zone, or undefined when it does not report one. */
export function viewerTimeZone(): string | undefined {
    try {
        return Intl.DateTimeFormat(locale).resolvedOptions().timeZone || undefined;
    } catch {
        return undefined;
    }
}
