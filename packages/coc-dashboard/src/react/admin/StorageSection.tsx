/**
 * StorageSection — displays the SQLite storage backend's location and size.
 *
 * Loaded lazily in DataOperationsPanel via React.lazy.
 */

import { useState, useEffect } from 'react';
import type { AdminStorageStatusResponse } from '@plusplusoneplusplus/coc-client';
import { Spinner } from '../ui';
import { useAdminServer } from './adminTarget';

const sectionHeadClass = 'text-xs font-semibold text-[#616161] dark:text-[#999] uppercase tracking-wide mb-2';
const statusTextClass = 'text-xs text-[#848484]';

export default function StorageSection() {
    const adminServer = useAdminServer();
    const [status, setStatus] = useState<AdminStorageStatusResponse | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        adminServer.client.admin.getStorageStatus()
            .then(data => { if (!cancelled) setStatus(data); })
            .catch(() => { /* render the "unable to load" state */ })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [adminServer]);

    return (
        <div>
            <div className={sectionHeadClass}>Storage Backend</div>
            {loading ? (
                <Spinner size="sm" />
            ) : status ? (
                <div className="flex flex-col gap-1">
                    <span className={statusTextClass}>
                        Current: SQLite ({status.stats?.processes ?? 0} processes, {status.stats?.workspaces ?? 0} workspaces)
                    </span>
                    {status.dbPath && <span className={statusTextClass}>Database: {status.dbPath}</span>}
                </div>
            ) : (
                <span className={statusTextClass}>Unable to load storage status</span>
            )}
        </div>
    );
}
