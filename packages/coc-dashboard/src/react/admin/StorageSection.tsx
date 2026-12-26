/** StorageSection — displays the SQLite storage backend's location and size. */

import { useState, useEffect } from 'react';
import { ServerService, type ServerDataStats } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { Spinner } from '../ui';
import { useAdminServer } from './adminTarget';
import { tr } from '../../i18n';

const sectionHeadClass = 'text-xs font-semibold text-ink-soft dark:text-ink-dark-faint uppercase tracking-wide mb-2';
const statusTextClass = 'text-xs text-ink-faint';

export default function StorageSection() {
    const adminServer = useAdminServer();
    const [status, setStatus] = useState<ServerDataStats | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        createRpcClient(ServerService, rpcTargetOf(adminServer.client)).getServer({ readMask: { paths: ['data_stats'] } })
            .then(({ server }) => { if (!cancelled) setStatus(server?.dataStats ?? null); })
            .catch(() => { /* render the "unable to load" state */ })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [adminServer]);

    return (
        <div>
            <div className={sectionHeadClass}>{tr('admin.storageBackend')}</div>
            {loading ? (
                <Spinner size="sm" />
            ) : status ? (
                <div className="flex flex-col gap-1">
                    <span className={statusTextClass}>
                        {tr('admin.currentSQLiteProcessesProcessesWorkspacesWorkspaces', { processes: Number(status.stats?.processes ?? 0), workspaces: Number(status.stats?.workspaces ?? 0) })}
                    </span>
                    {status.dbPath && <span className={statusTextClass}>{tr('admin.databaseDbPath', { dbPath: status.dbPath })}</span>}
                </div>
            ) : (
                <span className={statusTextClass}>{tr('admin.unableToLoadStorageStatus')}</span>
            )}
        </div>
    );
}
