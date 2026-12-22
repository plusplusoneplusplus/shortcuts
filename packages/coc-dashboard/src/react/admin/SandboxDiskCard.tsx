import { useEffect, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { SandboxCapabilities } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxService, type GetSandboxCapacityResponse } from '@plusplusoneplusplus/coc-api';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { createRpcClient } from '../api/rpc';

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
                    ? reason.rawMessage : 'Unable to read sandbox status from the configured machine. Refresh to retry.');
            }
        })();
        return () => controller.abort();
    }, [server, refresh]);

    const low = caps?.freeBytes !== undefined && caps.freeBytes < caps.minFreeBytes;
    return (
        <SettingsCard title="Disk space" description="Free space where sandboxes are made, measured now on the configured machine."
            data-testid="sandbox-disk-card">
            <div className="ar-teams">
                <div className="ar-teams-overview">
                    <span className={`ar-badge ${low ? 'ar-badge-warning' : caps ? 'ar-badge-success' : ''}`} role="status" data-testid="sandbox-disk-free">
                        {caps
                            ? caps.freeBytes === undefined ? 'Free space unknown' : `${formatGb(caps.freeBytes)} free`
                            : error ? 'Status unavailable' : 'Loading...'}
                    </span>
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRefresh(value => value + 1)}>
                        Refresh
                    </button>
                </div>
                {caps && <>
                    <p className="ar-hint" data-testid="sandbox-disk-location">Location: <code>{caps.location}</code></p>
                    <p className="ar-hint">
                        Keeps {formatGb(caps.minFreeBytes)} free. Active sandboxes: {caps.activeSandboxes} of {caps.maxSandboxes}, at most {caps.maxPerRepo} per repo.
                    </p>
                    {status && <>
                        <p className="ar-hint" data-testid="sandbox-cache">
                            Clone cache: {formatGb(Number(status.cacheBytes))} for {status.cachedRepos.length} {status.cachedRepos.length === 1 ? 'repo' : 'repos'}. Parked sandboxes: {status.parked}.
                        </p>
                        {status.signIns.length > 0 && (
                            <p className="ar-hint" data-testid="sandbox-auth">
                                Sign-ins: {status.signIns.map(entry => `${entry.host} ${entry.ok ? 'ok' : 'not signed in'}${entry.how && entry.how !== 'git' ? ` (${entry.how})` : ''}`).join(', ')}
                            </p>
                        )}
                    </>}
                    {low && <p className="ar-teams-error" role="alert">Free space is below the amount to keep free, so new sandboxes will be refused.</p>}
                </>}
                {error && <p className="ar-teams-error" role="alert">{error}</p>}
            </div>
        </SettingsCard>
    );
}
