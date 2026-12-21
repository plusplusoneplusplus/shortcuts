import { useEffect, useMemo, useState } from 'react';
import { SandboxCapacityState, SandboxService, type GetSandboxCapacityResponse } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from '../../api/rpc';
import { startLiveRead } from '../../api/liveRead';

const POLL_INTERVAL_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;

/** Where to ask one server for its sandbox status. */
export interface SandboxUsageSource {
    /** Server row id (`local` for the machine being configured). */
    id: string;
    /** REST base of the server, e.g. `http://localhost:4100/api`. */
    apiBase: string;
    /** Optional fetch bound to the server (Admin's scoped fetch for the local row). */
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** One server's sandbox usage: the status it answered, or that it could not answer. */
export type SandboxUsage =
    | { state: 'loaded'; status: GetSandboxCapacityResponse }
    | { state: 'error' };

/** Totals across servers that answered, for the summary strip. */
export interface SandboxUsageTotals {
    active: number;
    max: number;
    /** Servers that answered. 0 means nothing to show yet. */
    servers: number;
}

export function sumSandboxUsage(usage: Record<string, SandboxUsage>): SandboxUsageTotals {
    let active = 0;
    let max = 0;
    let servers = 0;
    for (const entry of Object.values(usage)) {
        if (entry.state !== 'loaded') { continue; }
        active += entry.status.active;
        max += entry.status.max;
        servers += 1;
    }
    return { active, max, servers };
}

/** True when a new sandbox would be refused now, or every slot is taken. */
export function isSandboxFull(status: GetSandboxCapacityResponse): boolean {
    return status.state === SandboxCapacityState.FULL || (status.max > 0 && status.active >= status.max);
}

async function readStatus(source: SandboxUsageSource): Promise<GetSandboxCapacityResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const baseFetch = source.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
    try {
        return await createRpcClient(SandboxService, {
            apiBase: source.apiBase,
            fetch: (url, init) => baseFetch(url, { ...init, signal: controller.signal }),
        }).getSandboxCapacity({});
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Polls each server's sandbox status (`SandboxService.GetSandboxCapacity`)
 * every 30 s. Servers that fail keep an `error` entry so the page can show
 * "—" instead of a stale number.
 */
export function useServerSandboxUsage(sources: SandboxUsageSource[]): Record<string, SandboxUsage> {
    const [usage, setUsage] = useState<Record<string, SandboxUsage>>({});
    // Re-run only when the set of servers or their endpoints change.
    const key = sources.map(s => `${s.id}=${s.apiBase}`).join('\n');
    const stable = useMemo(() => sources, [key]);

    useEffect(() => {
        let cancelled = false;
        // Drop entries for servers no longer listed.
        setUsage(prev => {
            const next: Record<string, SandboxUsage> = {};
            for (const s of stable) { if (prev[s.id]) { next[s.id] = prev[s.id]; } }
            return next;
        });
        if (stable.length === 0) { return () => { cancelled = true; }; }

        const poll = async () => {
            await Promise.all(stable.map(async source => {
                let entry: SandboxUsage;
                try {
                    entry = { state: 'loaded', status: await readStatus(source) };
                } catch {
                    entry = { state: 'error' };
                }
                if (!cancelled) { setUsage(prev => ({ ...prev, [source.id]: entry })); }
            }));
        };
        const live = startLiveRead({ read: poll, everyMs: POLL_INTERVAL_MS, inAdmin: true });
        return () => { cancelled = true; live.stop(); };
    }, [stable]);

    return usage;
}
