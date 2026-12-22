/**
 * remoteConnectionStatus — the live "is this remote CoC server connected?" signal behind the remote status dot (green
 * / yellow / red).
 *
 * Two inputs, both already tracked elsewhere:
 *   - the server registry's runtime status (`idle | connecting | online | offline | failed`), polled from
 *     `servers.list()` by `RemoteConnectionPoller` so the dot never goes stale while the Servers page is closed;
 *   - the browser's own live `/ws` link to each online server, reported by `RemoteCloneEventBridge`. A link that
 *     opened and then dropped turns the dot yellow ("Reconnecting") straight away, before the next poll.
 *
 * The store is module-level so every dot reads the same state; components subscribe through `useRemoteConnection`
 * (useSyncExternalStore).
 */

import { useSyncExternalStore } from 'react';
import type { RemoteServerKind, RemoteServerRuntimeStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../../i18n';

export type RemoteConnectionDot = 'connected' | 'connecting' | 'reconnecting' | 'offline';

/** Browser `/ws` link state for one server base URL. `dropped` = was open, now closed. */
export type RemoteSocketState = 'open' | 'dropped';

export interface RemoteServerConnectionEntry {
    serverId: string;
    label: string;
    status: RemoteServerRuntimeStatus;
    kind?: RemoteServerKind;
    baseUrl?: string;
    /** Where an SSH server's tunnel is served while it has no baseUrl (it is down). Used to match Watch lanes only. */
    tunnelUrl?: string;
    /** When the registry last probed the server (ms since epoch). */
    lastChecked?: number;
    lastError?: string;
}

export interface RemoteConnectionInfo {
    dot: RemoteConnectionDot;
    /** Server display label, when the registry knows the server. */
    label?: string;
}

/**
 * Fold the registry status and the browser link into one dot state. `offline`/`failed` win; a not-yet-online server
 * is connecting; an online server whose live link dropped is reconnecting; otherwise connected.
 */
export function deriveConnectionDot(
    status: RemoteServerRuntimeStatus | undefined,
    socket: RemoteSocketState | undefined,
    reachable?: boolean,
): RemoteConnectionDot {
    if (status === 'offline' || status === 'failed') return 'offline';
    if (status !== 'online') return 'connecting';
    // The registry may not have noticed yet that the server stopped answering.
    if (reachable === false) return 'offline';
    return socket === 'dropped' ? 'reconnecting' : 'connected';
}

export function connectionDotLabel(dot: RemoteConnectionDot): string {
    switch (dot) {
        case 'connected': return tr('common.connected');
        case 'connecting': return tr('layout.connecting');
        case 'reconnecting': return tr('layout.reconnecting');
        case 'offline': return tr('layout.offline2');
    }
}

let servers = new Map<string, RemoteServerConnectionEntry>();
const sockets = new Map<string, RemoteSocketState>();
/** Whether the last read of a server's data got an answer. Absent until a read ran. */
const reachability = new Map<string, boolean>();
/** When each server last answered a data read (ms since epoch). */
const lastAnswered = new Map<string, number>();
const RECENT_ANSWER_MS = 60_000;
const listeners = new Set<() => void>();
let version = 0;

function emit(): void {
    version++;
    for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

function getVersion(): number { return version; }

/** Replace the registry snapshot. Returns true when any server's status changed (or a server came or went). */
export function setRemoteServerStatuses(entries: readonly RemoteServerConnectionEntry[]): boolean {
    const next = new Map(entries.map(entry => [entry.serverId, entry]));
    let changed = next.size !== servers.size;
    let statusChanged = changed;
    for (const [id, entry] of next) {
        const prev = servers.get(id);
        if (!prev || prev.status !== entry.status) statusChanged = true;
        if (!prev || prev.status !== entry.status || prev.label !== entry.label || prev.kind !== entry.kind
            || prev.baseUrl !== entry.baseUrl || prev.tunnelUrl !== entry.tunnelUrl || prev.lastChecked !== entry.lastChecked
            || prev.lastError !== entry.lastError) changed = true;
    }
    servers = next;
    for (const id of [...reachability.keys()]) {
        if (!next.has(id)) { reachability.delete(id); changed = true; }
    }
    if (changed) emit();
    return statusChanged;
}

/** Record the browser's live link to a server. `undefined` forgets it (socket closed on purpose). */
export function setRemoteSocketState(baseUrl: string, state: RemoteSocketState | undefined): void {
    if (sockets.get(baseUrl) === state) return;
    if (state) sockets.set(baseUrl, state); else sockets.delete(baseUrl);
    emit();
}

/** Record whether the latest read of a server's data got an answer (from the project list load; no extra request). */
export function setRemoteReachability(serverId: string, reachable: boolean): void {
    if (reachability.get(serverId) === reachable) return;
    reachability.set(serverId, reachable);
    emit();
}

export function markRemoteAnswered(serverId: string): void {
    lastAnswered.set(serverId, Date.now());
}

/** True when a read from this server was answered within the last minute. */
export function remoteAnsweredRecently(serverId: string): boolean {
    const at = lastAnswered.get(serverId);
    return at !== undefined && Date.now() - at < RECENT_ANSWER_MS;
}

export function getRemoteReachability(serverId: string): boolean | undefined {
    return reachability.get(serverId);
}

export function getRemoteServerEntry(serverId: string | undefined): RemoteServerConnectionEntry | undefined {
    return serverId ? servers.get(serverId) : undefined;
}

export function useRemoteServerEntry(serverId: string | undefined): RemoteServerConnectionEntry | undefined {
    useSyncExternalStore(subscribe, getVersion, getVersion);
    return getRemoteServerEntry(serverId);
}

export function getRemoteSocketState(baseUrl: string): RemoteSocketState | undefined {
    return sockets.get(baseUrl);
}

/** Display label of the registry server at a base URL, when the registry knows it. */
export function remoteServerLabelForUrl(baseUrl: string | undefined): string | undefined {
    const wanted = normalizeUrl(baseUrl);
    if (!wanted) return undefined;
    for (const entry of servers.values()) {
        if (normalizeUrl(entry.baseUrl) === wanted) return entry.label;
    }
    return undefined;
}

/** The registry's view of a server by display label: offline when its status is offline or failed. */
export function remoteServerOfflineByLabel(label: string | undefined): { offline: boolean; lastChecked?: number } {
    if (!label) return { offline: false };
    for (const entry of servers.values()) {
        if (entry.label === label) {
            return { offline: entry.status === 'offline' || entry.status === 'failed', ...(entry.lastChecked ? { lastChecked: entry.lastChecked } : {}) };
        }
    }
    return { offline: false };
}

/**
 * What the registry says about the server behind a Watch `apiBase`: `down` when
 * every registry entry at that address is offline or failed, `up` when one is
 * not, `unknown` when the registry has no entry (the local server, or not yet polled).
 */
export function remoteServerStateForApiBase(apiBase: string): 'up' | 'down' | 'unknown' {
    const target = normalizeUrl(apiBase);
    if (!target) return 'unknown';
    let down = false;
    for (const entry of servers.values()) {
        const base = normalizeUrl(entry.baseUrl ?? entry.tunnelUrl);
        if (!base || (target !== base && !target.startsWith(`${base}/`))) continue;
        if (entry.status !== 'offline' && entry.status !== 'failed') return 'up';
        down = true;
    }
    return down ? 'down' : 'unknown';
}

/** Call `listener` whenever the registry snapshot or a retry request changes. Returns the unsubscribe. */
export function subscribeRemoteStatus(listener: () => void): () => void {
    return subscribe(listener);
}

const retryListeners = new Set<() => void>();

/** "Try again": paused Watch lanes reconnect now, whatever the registry says. */
export function requestRemoteWatchRetry(): void {
    for (const listener of [...retryListeners]) listener();
}

export function subscribeRemoteWatchRetry(listener: () => void): () => void {
    retryListeners.add(listener);
    return () => { retryListeners.delete(listener); };
}

function normalizeUrl(url: string | undefined): string | undefined {
    return url ? url.replace(/\/+$/, '') : undefined;
}

function socketFor(baseUrl: string | undefined): RemoteSocketState | undefined {
    const wanted = normalizeUrl(baseUrl);
    if (!wanted) return undefined;
    for (const [url, state] of sockets) {
        if (normalizeUrl(url) === wanted) return state;
    }
    return undefined;
}

/** Current dot for a server, looked up by registry id. */
export function getRemoteConnection(
    serverId: string | undefined,
    fallback: { status?: RemoteServerRuntimeStatus; baseUrl?: string } = {},
): RemoteConnectionInfo {
    const entry = serverId ? servers.get(serverId) : undefined;
    const status = entry?.status ?? fallback.status;
    const socket = socketFor(entry?.baseUrl ?? fallback.baseUrl);
    return { dot: deriveConnectionDot(status, socket, serverId ? reachability.get(serverId) : undefined), label: entry?.label };
}

/** React binding for `getRemoteConnection`; re-renders on every store change. */
export function useRemoteConnection(
    serverId: string | undefined,
    fallback: { status?: RemoteServerRuntimeStatus; baseUrl?: string } = {},
): RemoteConnectionInfo {
    useSyncExternalStore(subscribe, getVersion, getVersion);
    return getRemoteConnection(serverId, fallback);
}

/** Re-render on every store change, for callers that read many servers with `getRemoteConnection`. */
export function useRemoteConnectionVersion(): number {
    return useSyncExternalStore(subscribe, getVersion, getVersion);
}

/** Test seam: clear all state. */
export function resetRemoteConnectionStoreForTests(): void {
    servers = new Map();
    sockets.clear();
    reachability.clear();
    lastAnswered.clear();
    emit();
}
