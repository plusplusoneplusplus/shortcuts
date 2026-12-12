import { useEffect, useState } from 'react';
import type { SandboxCapabilities, SandboxManagerStatus } from '@plusplusoneplusplus/coc-client';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';

const GB = 1024 ** 3;

/** Formats a byte count as GB with one decimal place. */
export function formatGb(bytes: number): string {
    return `${(bytes / GB).toFixed(1)} GB`;
}

/**
 * Live disk usage for the sandbox location on the configured machine. New
 * sandboxes are refused when their checkout would leave less than the
 * "Keep free on disk" amount free there.
 */
export function SandboxDiskCard() {
    const server = useAdminServer();
    const [caps, setCaps] = useState<SandboxCapabilities | null>(null);
    const [status, setStatus] = useState<SandboxManagerStatus | null>(null);
    const [error, setError] = useState(false);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        setError(false);
        void (async () => {
            try {
                const response = await server.fetch(`${server.apiBase}/sandboxes/capabilities`, { cache: 'no-store', signal: controller.signal });
                if (!response.ok) throw new Error('Sandbox status unavailable');
                const next = await response.json() as SandboxCapabilities;
                if (!controller.signal.aborted) setCaps(next);
                // Cache and sign-in details; a machine on an older build has no status route.
                const detail = await server.fetch(`${server.apiBase}/sandboxes/status`, { cache: 'no-store', signal: controller.signal })
                    .then(more => more.ok ? more.json() as Promise<SandboxManagerStatus> : null)
                    .catch(() => null);
                if (!controller.signal.aborted) setStatus(detail?.version === 1 ? detail : null);
            } catch {
                if (!controller.signal.aborted) setError(true);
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
                            Clone cache: {formatGb(status.disk.cacheBytes)} for {status.cachedRepos.length} {status.cachedRepos.length === 1 ? 'repo' : 'repos'}. Parked sandboxes: {status.capacity.parked}.
                        </p>
                        {status.auth.length > 0 && (
                            <p className="ar-hint" data-testid="sandbox-auth">
                                Sign-ins: {status.auth.map(entry => `${entry.host} ${entry.ok ? 'ok' : 'not signed in'}${entry.how && entry.how !== 'git' ? ` (${entry.how})` : ''}`).join(', ')}
                            </p>
                        )}
                    </>}
                    {low && <p className="ar-teams-error" role="alert">Free space is below the amount to keep free, so new sandboxes will be refused.</p>}
                </>}
                {error && <p className="ar-teams-error" role="alert">Unable to read sandbox status from the configured machine. Refresh to retry.</p>}
            </div>
        </SettingsCard>
    );
}
