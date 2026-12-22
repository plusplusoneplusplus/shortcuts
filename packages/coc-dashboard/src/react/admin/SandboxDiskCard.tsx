import { useEffect, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { SandboxCapabilities } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxService, type GetSandboxCapacityResponse } from '@plusplusoneplusplus/coc-api';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { createRpcClient } from '../api/rpc';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

const GB = 1024 ** 3;

/** Formats a byte count as GB with one decimal place. */
export function formatGb(bytes: number): string {
    return `${(bytes / GB).toFixed(1)} GB`;
}

/** Live disk usage for the sandbox location on the configured machine. */
export function SandboxDiskCard() {
    const server = useAdminServer();
    const [caps, setCaps] = useState<SandboxCapabilities | null>(null);
    const [status, setStatus] = useState<GetSandboxCapacityResponse | null>(null);
    const [error, setError] = useState('');
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        setError('');
        void (async () => {
            try {
                const next = await createRpcClient(SandboxService, { apiBase: server.apiBase, fetch: (url, init) => server.fetch(url, { ...init, signal: controller.signal }) })
                    .getSandboxCapacity({});
                if (controller.signal.aborted) {return;}
                setCaps({
                    enabled: next.enabled, maxSandboxes: next.max, activeSandboxes: next.active,
                    maxPerRepo: next.maxPerRepo, location: next.location,
                    ...(next.freeBytes ? { freeBytes: Number(next.freeBytes) } : {}), minFreeBytes: Number(next.minFreeBytes),
                });
                setStatus(next);
            } catch (reason) {
                // The server says why no sandbox can be made there, such as a WSL distribution without Git.
                if (!controller.signal.aborted) setError(reason instanceof ConnectError && reason.code === Code.Unavailable
                    ? reason.rawMessage : tr('admin.unableToReadSandboxStatusFrom'));
            }
        })();
        return () => controller.abort();
    }, [server, refresh]);

    const low = caps?.freeBytes !== undefined && caps.freeBytes < caps.minFreeBytes;
    return (
        <SettingsCard title={tr('admin.diskSpace')} description={tr('admin.freeSpaceWhereSandboxesAreMade')}
            data-testid="sandbox-disk-card">
            <div className="ar-teams">
                <div className="ar-teams-overview">
                    <span className={`ar-badge ${low ? 'ar-badge-warning' : caps ? 'ar-badge-success' : ''}`} role="status" data-testid="sandbox-disk-free">
                        {caps
                            ? caps.freeBytes === undefined ? tr('admin.freeSpaceUnknown') : tr('admin.freeBytesFree', { freeBytes: formatGb(caps.freeBytes) })
                            : error ? tr('admin.statusUnavailable') : tr('common.loadingDots')}
                    </span>
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRefresh(value => value + 1)}>
                        {tr('common.refresh')}
                    </button>
                </div>
                {caps && <>
                    <p className="ar-hint" data-testid="sandbox-disk-location"><Tr k="admin.locationLocation" vars={{ location: caps.location }} tags={{ code: <code /> }} /></p>
                    <p className="ar-hint">
                        {tr('admin.keepsMinFreeBytesFreeActiveSandboxesActiveSandboxes', { minFreeBytes: formatGb(caps.minFreeBytes), activeSandboxes: caps.activeSandboxes, maxSandboxes: caps.maxSandboxes, maxPerRepo: caps.maxPerRepo })}
                    </p>
                    {status && <>
                        <p className="ar-hint" data-testid="sandbox-cache">
                            {tr('admin.cloneCacheCacheBytesForCountRepos', { count: status.cachedRepos.length, cacheBytes: formatGb(Number(status.cacheBytes)), parked: status.parked })}
                        </p>
                        {status.signIns.length > 0 && (
                            <p className="ar-hint" data-testid="sandbox-auth">
                                {tr('admin.signInsValue', { value: status.signIns.map(entry => `${entry.host} ${entry.ok ? tr('admin.signInOk') : tr('admin.notSignedIn')}${entry.how && entry.how !== 'git' ? ` (${entry.how})` : ''}`).join(', ') })}
                            </p>
                        )}
                    </>}
                    {low && <p className="ar-teams-error" role="alert">{tr('admin.freeSpaceIsBelowTheAmount')}</p>}
                </>}
                {error && <p className="ar-teams-error" role="alert">{error}</p>}
            </div>
        </SettingsCard>
    );
}
