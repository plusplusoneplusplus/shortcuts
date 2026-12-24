import { useEffect, useSyncExternalStore, useState } from 'react';
import { SandboxService, type GetSandboxCapacityResponse } from '@plusplusoneplusplus/coc-api';
import { dashboardRemoteBaseUrl } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from '../api/rpc';
import { getApiBase } from '../utils/config';
import { getDashboardTopology, subscribeDashboardTopology } from '../shared/dashboard-discovery/topology';
import { buildProcessLink } from '../shared/dashboard-discovery/process-link';
import { tr } from '../../i18n';
import { formatRelativeTime } from '../utils/format';
import { formatGb } from '../admin/SandboxDiskCard';

const POLL_MS = 60_000;
type HostWarning = { identity: string; host: string; status: GetSandboxCapacityResponse };

export function SandboxDiskWarningBanner(): JSX.Element | null {
    const topology = useSyncExternalStore(subscribeDashboardTopology, getDashboardTopology, getDashboardTopology);
    const [hosts, setHosts] = useState<HostWarning[]>([]);
    useEffect(() => {
        let stopped = false;
        let reading = false;
        const poll = async () => {
            if (reading) return;
            reading = true;
            try {
                const results = await Promise.all(topology.servers.filter(server => server.online
                    && (server.serverKind === 'local' || !!server.baseUrl)).map(async server => {
                    try {
                        const apiBase = server.serverKind === 'local' ? getApiBase()
                            : dashboardRemoteBaseUrl(server.baseUrl!, globalThis.location?.origin);
                        const status = await createRpcClient(SandboxService, { apiBase }).getSandboxCapacity({});
                        return { identity: server.serverIdentity, host: status.diskWarningHostName || server.serverLabel, status };
                    } catch {
                        return undefined;
                    }
                }));
                if (!stopped) {
                    const eligible = new Set(topology.servers.map(server => server.serverIdentity));
                    setHosts(previous => {
                        const current = new Map(previous.filter(item => eligible.has(item.identity)).map(item => [item.identity, item]));
                        for (const item of results) if (item) current.set(item.identity, item);
                        return [...current.values()];
                    });
                }
            } finally {
                reading = false;
            }
        };
        void poll();
        const timer = window.setInterval(() => { void poll(); }, POLL_MS);
        return () => { stopped = true; window.clearInterval(timer); };
    }, [topology.revision]);

    const notices = hosts.flatMap(({ identity, host, status }) => {
        if (!status.diskWarningsEnabled) return [];
        const largest = [...status.largestSandboxes].sort((a, b) => a.measuredSizeBytes === b.measuredSizeBytes ? 0 : a.measuredSizeBytes > b.measuredSizeBytes ? -1 : 1).slice(0, 3);
        const measuredAboveLimit = largest.filter(item => item.measuredSizeBytes > status.diskWarningMaxSandboxBytes);
        const notices: JSX.Element[] = [];
        if (status.diskWarningLowFree) {
            notices.push(<Notice key={`${identity}:free`} host={host} kind="free" freeBytes={status.freeBytesKnown ? Number(status.freeBytes) : undefined} largest={largest} identity={identity} />);
        }
        else if (measuredAboveLimit.length) {
            notices.push(<Notice key={`${identity}:size`} host={host} kind="size" threshold={formatGb(Number(status.diskWarningMaxSandboxBytes))} largest={largest} identity={identity} />);
        }
        return notices;
    });
    return notices.length ? <div className="w-full" data-testid="sandbox-disk-notices">{notices}</div> : null;
}

function Notice({ host, kind, freeBytes, threshold, largest, identity }: {
    host: string;
    kind: 'free' | 'size';
    freeBytes?: number;
    threshold?: string;
    largest: GetSandboxCapacityResponse['largestSandboxes'];
    identity: string;
}): JSX.Element {
    return (
        <div role="alert" aria-live="polite" data-testid={`sandbox-disk-warning-${kind}`}
            className="w-full border-b border-amber-500/50 bg-amber-50 px-4 py-2 text-amber-950 dark:bg-amber-950/40 dark:text-amber-100">
            <div className="text-sm leading-snug">
                <strong>{kind === 'free'
                    ? freeBytes === undefined ? tr('layout.sandboxDiskLowFreeUnknown', { host }) : tr('layout.sandboxDiskLowFree', { host, free: formatGb(freeBytes) })
                    : tr('layout.sandboxDiskLargeSandbox', { host, threshold: threshold ?? '' })}</strong>
                {largest.length === 0
                    ? <div className="mt-1">{tr('layout.sandboxDiskSizesNotMeasured')}</div>
                    : <><div className="mt-1">{tr('layout.sandboxDiskLargestSandboxes')}</div><ol className="flex flex-wrap gap-x-4 gap-y-1">
                    {largest.map(item => <li key={item.id}>
                        {item.chatId
                            ? <a href={buildProcessLink(item.chatId, identity)} className="underline underline-offset-2">{item.title}</a>
                            : <span>{item.title}</span>}
                        {' · '}{formatGb(Number(item.measuredSizeBytes))}
                        {' · '}{tr('layout.sandboxDiskMeasuredAgo', { age: formatRelativeTime(item.measuredAt ? new Date(Number(item.measuredAt.seconds) * 1000).toISOString() : null) })}
                    </li>)}
                </ol></>}
            </div>
        </div>
    );
}
